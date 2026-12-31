package service

import (
	"bytes"
	"context"
	crand "crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"math"
	mrand "math/rand/v2"
	"net"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"tailscale-dashboard/internal/tailscale"
)

// ErrSTUNNotFound is returned when a requested STUN/DERP node key does not exist in derpMap.
var ErrSTUNNotFound = errors.New("stun node not found")

const (
	defaultSTUNPort      = 3478
	defaultDERPPort      = 443
	stunProbeTimeout     = 2500 * time.Millisecond
	stunRetryDelay       = 500 * time.Millisecond
	stunMagicCookie      = 0x2112A442
	stunBindingRequest   = 0x0001
	stunBindingSuccess   = 0x0101
	stunAttrSoftware     = 0x8022
	stunAttrFingerprint  = 0x8028
	stunFingerprintXOR   = 0x5354554e
	stunProbeConcurrency = 4
	stunProbeCooldown    = 3 * time.Second
)

// STUNNodeView holds a sanitized custom ACL STUN/DERP server entry and its latest probe status.
type STUNNodeView struct {
	Key        string     `json:"key"`
	RegionID   int        `json:"regionId"`
	RegionCode string     `json:"regionCode"`
	RegionName string     `json:"regionName"`
	NodeName   string     `json:"nodeName"`
	HostName   string     `json:"hostName"`
	Port       int        `json:"port"`
	STUNOnly   bool       `json:"stunOnly"`
	Status     string     `json:"status"` // "idle" | "probing" | "ok" | "timeout"
	LatencyMs  *float64   `json:"latencyMs,omitempty"`
	ProbeVia   string     `json:"probeVia,omitempty"`
	CheckedAt  *time.Time `json:"checkedAt,omitempty"`

	probeIPv4    string
	probeIPv6    string
	derpPort     int
	stunDisabled bool
}

// STUNListView is the response payload for /api/stun and /api/stun/probe.
type STUNListView struct {
	Nodes   []STUNNodeView `json:"nodes"`
	Probing bool           `json:"probing"`
}

type stunCacheEntry struct {
	ok        bool
	latencyMs float64
	via       string
	checkedAt time.Time
}

// STUNService discovers custom ACL STUN/DERP nodes from /localapi/v0/derpmap and measures UDP/TCP RTT.
type STUNService struct {
	client   tailscale.Client
	mockMode bool
	events   *EventLog

	mu          sync.Mutex
	cache       map[string]stunCacheEntry
	probing     bool
	lastProbeAt time.Time
}

// NewSTUNService constructs a STUNService.
func NewSTUNService(client tailscale.Client, mockMode bool, events *EventLog) *STUNService {
	return &STUNService{
		client:   client,
		mockMode: mockMode,
		events:   events,
		cache:    make(map[string]stunCacheEntry),
	}
}

// GetNodes reads the current custom STUN/DERP nodes and overlays cached probe latencies.
func (s *STUNService) GetNodes(ctx context.Context) (*STUNListView, error) {
	dm, err := s.client.DERPMap(ctx)
	if err != nil {
		return nil, err
	}

	nodes := extractCustomSTUNNodes(dm)
	s.mu.Lock()
	probing := s.probing
	for i := range nodes {
		if probing {
			nodes[i].Status = "probing"
		}
		if entry, ok := s.cache[nodes[i].Key]; ok {
			t := entry.checkedAt
			nodes[i].CheckedAt = &t
			if entry.ok {
				ms := math.Round(entry.latencyMs*10) / 10
				nodes[i].LatencyMs = &ms
				nodes[i].ProbeVia = entry.via
				nodes[i].Status = "ok"
			} else if !probing {
				nodes[i].Status = "timeout"
			}
		} else if !probing {
			nodes[i].Status = "idle"
		}
	}
	s.mu.Unlock()

	return &STUNListView{
		Nodes:   nodes,
		Probing: probing,
	}, nil
}

func stunNodeLabel(n STUNNodeView) string {
	if n.RegionCode != "" {
		return n.RegionCode
	}
	if n.RegionName != "" {
		return n.RegionName
	}
	return fmt.Sprintf("#%d", n.RegionID)
}

func (s *STUNService) runSingleProbe(ctx context.Context, node STUNNodeView) (float64, string, string, bool) {
	if s.mockMode {
		ms, ok := mockProbeSTUN(ctx, node.RegionID)
		if ok {
			return ms, "stun-v4", "", true
		}
		return 0, "", "timeout", false
	}
	return probeSTUNNode(ctx, node)
}

// ProbeOne probes a single custom STUN/DERP node identified by key (bypassing ProbeAll cooldown).
func (s *STUNService) ProbeOne(ctx context.Context, key string) (*STUNListView, error) {
	dm, err := s.client.DERPMap(ctx)
	if err != nil {
		return nil, err
	}
	nodes := extractCustomSTUNNodes(dm)
	var target *STUNNodeView
	for i := range nodes {
		if nodes[i].Key == key {
			target = &nodes[i]
			break
		}
	}
	if target == nil {
		return nil, ErrSTUNNotFound
	}

	ms, via, reason, ok := s.runSingleProbe(ctx, *target)
	s.mu.Lock()
	s.cache[target.Key] = stunCacheEntry{
		ok:        ok,
		latencyMs: ms,
		via:       via,
		checkedAt: time.Now().UTC(),
	}
	s.mu.Unlock()

	if s.events != nil {
		label := stunNodeLabel(*target)
		if ok {
			s.events.Add("info", "stun", fmt.Sprintf("单节点探测 %s：%.1f ms (%s)", label, ms, via))
		} else {
			if reason == "" {
				reason = "timeout"
			}
			s.events.Add("warn", "stun", fmt.Sprintf("单节点探测 %s 超时（%s）", label, reason))
		}
	}
	return s.GetNodes(ctx)
}

// ProbeAll probes all custom STUN/DERP nodes concurrently with Tailscale-compatible RFC 5389 UDP
// binding requests (preferring explicit IPv4/IPv6 from derpMap) and TCP handshake fallback for DERP nodes.
func (s *STUNService) ProbeAll(ctx context.Context) (*STUNListView, error) {
	dm, err := s.client.DERPMap(ctx)
	if err != nil {
		return nil, err
	}

	nodes := extractCustomSTUNNodes(dm)
	if len(nodes) == 0 {
		return &STUNListView{Nodes: []STUNNodeView{}, Probing: false}, nil
	}

	s.mu.Lock()
	if s.probing || (!s.lastProbeAt.IsZero() && time.Since(s.lastProbeAt) < stunProbeCooldown) {
		s.mu.Unlock()
		return s.GetNodes(ctx)
	}
	s.probing = true
	s.lastProbeAt = time.Now()
	s.mu.Unlock()

	defer func() {
		s.mu.Lock()
		s.probing = false
		s.mu.Unlock()
	}()

	sem := make(chan struct{}, stunProbeConcurrency)
	var (
		wg          sync.WaitGroup
		resMu       sync.Mutex
		okCount     int
		failedItems []string
	)

	for _, n := range nodes {
		wg.Add(1)
		go func(node STUNNodeView) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()

			ms, via, reason, ok := s.runSingleProbe(ctx, node)

			s.mu.Lock()
			s.cache[node.Key] = stunCacheEntry{
				ok:        ok,
				latencyMs: ms,
				via:       via,
				checkedAt: time.Now().UTC(),
			}
			s.mu.Unlock()

			resMu.Lock()
			if ok {
				okCount++
			} else {
				if reason == "" {
					reason = "timeout"
				}
				failedItems = append(failedItems, stunNodeLabel(node)+":"+reason)
			}
			resMu.Unlock()
		}(n)
	}
	wg.Wait()
	if s.events != nil {
		if len(failedItems) > 0 {
			sort.Strings(failedItems)
			s.events.Add("warn", "stun", fmt.Sprintf("STUN/DERP 探测完成：%d 成功，%d 超时（%s）", okCount, len(failedItems), strings.Join(failedItems, ", ")))
		} else {
			s.events.Add("info", "stun", fmt.Sprintf("完成 %d 个自定义 STUN/DERP 节点探测", okCount))
		}
	}

	return s.GetNodes(ctx)
}

func cleanDERPIP(raw string) string {
	v := strings.TrimSpace(raw)
	if v == "" || strings.EqualFold(v, "none") {
		return ""
	}
	return v
}

func extractCustomSTUNNodes(dm *tailscale.DERPMapResponse) []STUNNodeView {
	if dm == nil || len(dm.Regions) == 0 {
		return []STUNNodeView{}
	}

	nodes := make([]STUNNodeView, 0)
	for _, r := range dm.Regions {
		for _, n := range r.Nodes {
			// Tailscale reserves RegionID >= 900 for custom ACL derpMap regions.
			if r.RegionID < 900 && !n.STUNOnly {
				continue
			}
			host := strings.TrimSpace(n.HostName)
			ipv4 := cleanDERPIP(n.IPv4)
			ipv6 := cleanDERPIP(n.IPv6)
			displayHost := host
			if displayHost == "" {
				displayHost = ipv4
			}
			if displayHost == "" {
				displayHost = ipv6
			}
			if displayHost == "" {
				continue
			}

			derpPort := n.DERPPort
			if derpPort <= 0 {
				derpPort = defaultDERPPort
			}
			var (
				port         int
				stunDisabled bool
			)
			switch {
			case n.STUNPort < 0:
				stunDisabled = true
				port = derpPort
			case n.STUNPort == 0:
				port = defaultSTUNPort
			default:
				port = n.STUNPort
			}

			name := strings.TrimSpace(n.Name)
			if name == "" {
				name = fmt.Sprintf("%d", r.RegionID)
			}
			key := fmt.Sprintf("%d:%s:%s:%d", r.RegionID, name, displayHost, port)
			nodes = append(nodes, STUNNodeView{
				Key:          key,
				RegionID:     r.RegionID,
				RegionCode:   strings.TrimSpace(r.RegionCode),
				RegionName:   strings.TrimSpace(r.RegionName),
				NodeName:     name,
				HostName:     displayHost,
				Port:         port,
				STUNOnly:     n.STUNOnly,
				Status:       "idle",
				probeIPv4:    ipv4,
				probeIPv6:    ipv6,
				derpPort:     derpPort,
				stunDisabled: stunDisabled,
			})
		}
	}

	sort.Slice(nodes, func(i, j int) bool {
		if nodes[i].RegionID != nodes[j].RegionID {
			return nodes[i].RegionID < nodes[j].RegionID
		}
		return nodes[i].NodeName < nodes[j].NodeName
	})
	return nodes
}

func mockProbeSTUN(ctx context.Context, regionID int) (float64, bool) {
	select {
	case <-time.After(time.Duration(40+mrand.IntN(60)) * time.Millisecond):
	case <-ctx.Done():
		return 0, false
	}
	base := 22.0
	if regionID%2 == 1 {
		base = 38.5
	}
	ms := base + (mrand.Float64()-0.5)*5.0
	if ms < 1.0 {
		ms = 1.0
	}
	return ms, true
}

// buildSTUNRequest builds a 40-byte RFC 5389 STUN Binding Request matching Tailscale netcheck:
// 20-byte header + SOFTWARE("tailnode", 12B) + FINGERPRINT(CRC32 ^ 0x5354554e, 8B).
func buildSTUNRequest(txID []byte) []byte {
	pkt := make([]byte, 40)
	binary.BigEndian.PutUint16(pkt[0:2], stunBindingRequest)
	binary.BigEndian.PutUint16(pkt[2:4], 20)
	binary.BigEndian.PutUint32(pkt[4:8], stunMagicCookie)
	copy(pkt[8:20], txID[:12])
	binary.BigEndian.PutUint16(pkt[20:22], stunAttrSoftware)
	binary.BigEndian.PutUint16(pkt[22:24], 8)
	copy(pkt[24:32], "tailnode")
	fp := crc32.ChecksumIEEE(pkt[:32]) ^ stunFingerprintXOR
	binary.BigEndian.PutUint16(pkt[32:34], stunAttrFingerprint)
	binary.BigEndian.PutUint16(pkt[34:36], 4)
	binary.BigEndian.PutUint32(pkt[36:40], fp)
	return pkt
}

func classifyProbeErr(err error) string {
	if err == nil {
		return ""
	}
	var dnsErr *net.DNSError
	if errors.As(err, &dnsErr) {
		return "dns"
	}
	if errors.Is(err, syscall.ECONNREFUSED) {
		return "refused"
	}
	if errors.Is(err, syscall.ENETUNREACH) || errors.Is(err, syscall.EHOSTUNREACH) || errors.Is(err, syscall.EADDRNOTAVAIL) {
		return "unreachable"
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "timeout"
	}
	var ne net.Error
	if errors.As(err, &ne) && ne.Timeout() {
		return "timeout"
	}
	msg := strings.ToLower(err.Error())
	switch {
	case strings.Contains(msg, "no such host"), strings.Contains(msg, "lookup"):
		return "dns"
	case strings.Contains(msg, "connection refused"):
		return "refused"
	case strings.Contains(msg, "network is unreachable"), strings.Contains(msg, "no route"), strings.Contains(msg, "cannot assign"):
		return "unreachable"
	case strings.Contains(msg, "timeout"), strings.Contains(msg, "deadline exceeded"):
		return "timeout"
	default:
		return "error"
	}
}

func reasonPriority(r string) int {
	switch r {
	case "dns":
		return 4
	case "refused":
		return 3
	case "unreachable":
		return 2
	case "timeout":
		return 1
	default:
		return 0
	}
}

type probeCandidate struct {
	network string
	addr    string
	via     string
}

func buildCandidates(node STUNNodeView, port int, isTCP bool) []probeCandidate {
	portStr := strconv.Itoa(port)
	var (
		cands []probeCandidate
		seen  = make(map[string]struct{}, 4)
	)
	add := func(network, target, via string) {
		addr := net.JoinHostPort(target, portStr)
		k := network + "|" + addr
		if _, dup := seen[k]; dup {
			return
		}
		seen[k] = struct{}{}
		cands = append(cands, probeCandidate{network: network, addr: addr, via: via})
	}

	net4, via4 := "udp4", "stun-v4"
	net6, via6 := "udp6", "stun-v6"
	if isTCP {
		net4, via4 = "tcp4", "derp-tcp"
		net6, via6 = "tcp6", "derp-tcp"
	}

	if node.probeIPv4 != "" {
		add(net4, node.probeIPv4, via4)
	}
	if node.probeIPv6 != "" {
		add(net6, node.probeIPv6, via6)
	}
	if node.HostName != "" {
		if node.HostName != node.probeIPv4 && node.HostName != node.probeIPv6 {
			add(net4, node.HostName, via4)
			add(net6, node.HostName, via6)
		} else if node.probeIPv4 == "" && node.probeIPv6 == "" {
			add(net4, node.HostName, via4)
			add(net6, node.HostName, via6)
		}
	}
	return cands
}

type probeOutcome struct {
	ms     float64
	via    string
	reason string
	ok     bool
}

func probeSTUNNode(ctx context.Context, node STUNNodeView) (float64, string, string, bool) {
	bestReason := ""
	pickReason := func(r string) {
		if r == "" {
			return
		}
		if bestReason == "" || reasonPriority(r) > reasonPriority(bestReason) {
			bestReason = r
		}
	}

	if !node.stunDisabled {
		cands := buildCandidates(node, node.Port, false)
		ms, via, reason, ok := raceProbes(ctx, cands, probeSTUNCandidate)
		if ok {
			return ms, via, "", true
		}
		pickReason(reason)
	}
	if !node.STUNOnly {
		cands := buildCandidates(node, node.derpPort, true)
		ms, via, reason, ok := raceProbes(ctx, cands, probeTCPCandidate)
		if ok {
			return ms, via, "", true
		}
		pickReason(reason)
	}
	if bestReason == "" {
		bestReason = "timeout"
	}
	return 0, "", bestReason, false
}

func raceProbes(ctx context.Context, cands []probeCandidate, fn func(context.Context, probeCandidate) (float64, string, bool)) (float64, string, string, bool) {
	if len(cands) == 0 {
		return 0, "", "unreachable", false
	}
	pctx, cancel := context.WithTimeout(ctx, stunProbeTimeout)
	defer cancel()

	ch := make(chan probeOutcome, len(cands))
	for _, c := range cands {
		go func(cand probeCandidate) {
			ms, reason, ok := fn(pctx, cand)
			ch <- probeOutcome{ms: ms, via: cand.via, reason: reason, ok: ok}
		}(c)
	}

	bestReason := ""
	for range cands {
		res := <-ch
		if res.ok {
			cancel()
			return res.ms, res.via, "", true
		}
		if res.reason != "" && (bestReason == "" || reasonPriority(res.reason) > reasonPriority(bestReason)) {
			bestReason = res.reason
		}
	}
	if bestReason == "" {
		bestReason = "timeout"
	}
	return 0, "", bestReason, false
}

func probeSTUNCandidate(ctx context.Context, cand probeCandidate) (float64, string, bool) {
	var dialer net.Dialer
	conn, err := dialer.DialContext(ctx, cand.network, cand.addr)
	if err != nil {
		return 0, classifyProbeErr(err), false
	}
	defer conn.Close()

	txID := make([]byte, 12)
	if _, err := crand.Read(txID); err != nil {
		return 0, "error", false
	}
	req := buildSTUNRequest(txID)
	resp := make([]byte, 512)

	overallDeadline, hasDeadline := ctx.Deadline()
	if !hasDeadline {
		overallDeadline = time.Now().Add(stunProbeTimeout)
	}

	var lastErr error
	for attempt := 0; attempt < 2; attempt++ {
		if ctx.Err() != nil {
			return 0, classifyProbeErr(ctx.Err()), false
		}
		attemptDeadline := overallDeadline
		if attempt == 0 {
			retryAt := time.Now().Add(stunRetryDelay)
			if retryAt.Before(overallDeadline) {
				attemptDeadline = retryAt
			}
		}
		_ = conn.SetDeadline(attemptDeadline)

		start := time.Now()
		if _, err := conn.Write(req); err != nil {
			return 0, classifyProbeErr(err), false
		}
		n, err := conn.Read(resp)
		elapsed := time.Since(start)
		if err != nil {
			lastErr = err
			var ne net.Error
			if attempt == 0 && errors.As(err, &ne) && ne.Timeout() && time.Now().Before(overallDeadline) {
				continue
			}
			return 0, classifyProbeErr(err), false
		}
		if n < 20 {
			lastErr = errors.New("short stun response")
			continue
		}
		msgType := binary.BigEndian.Uint16(resp[0:2])
		cookie := binary.BigEndian.Uint32(resp[4:8])
		if msgType != stunBindingSuccess || cookie != stunMagicCookie || !bytes.Equal(resp[8:20], txID) {
			lastErr = errors.New("unexpected stun response")
			continue
		}
		return float64(elapsed.Microseconds()) / 1000.0, "", true
	}
	return 0, classifyProbeErr(lastErr), false
}

func probeTCPCandidate(ctx context.Context, cand probeCandidate) (float64, string, bool) {
	var dialer net.Dialer
	start := time.Now()
	conn, err := dialer.DialContext(ctx, cand.network, cand.addr)
	elapsed := time.Since(start)
	if err != nil {
		return 0, classifyProbeErr(err), false
	}
	_ = conn.Close()
	return float64(elapsed.Microseconds()) / 1000.0, "", true
}
