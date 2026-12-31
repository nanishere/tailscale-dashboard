package service

import (
	"bytes"
	"context"
	crand "crypto/rand"
	"encoding/binary"
	"fmt"
	"math"
	mrand "math/rand/v2"
	"net"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"tailscale-dashboard/internal/tailscale"
)

const (
	defaultSTUNPort      = 3478
	stunProbeTimeout     = 2500 * time.Millisecond
	stunMagicCookie      = 0x2112A442
	stunBindingRequest   = 0x0001
	stunBindingSuccess   = 0x0101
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
	CheckedAt  *time.Time `json:"checkedAt,omitempty"`
}

// STUNListView is the response payload for /api/stun and /api/stun/probe.
type STUNListView struct {
	Nodes   []STUNNodeView `json:"nodes"`
	Probing bool           `json:"probing"`
}

type stunCacheEntry struct {
	ok        bool
	latencyMs float64
	checkedAt time.Time
}

// STUNService discovers custom ACL STUN/DERP nodes from /localapi/v0/derpmap and measures UDP RTT.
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

// ProbeAll probes all custom STUN/DERP nodes concurrently with RFC 5389 UDP binding requests.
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
	var wg sync.WaitGroup

	for _, n := range nodes {
		wg.Add(1)
		go func(node STUNNodeView) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()

			var (
				ms float64
				ok bool
			)
			if s.mockMode {
				ms, ok = mockProbeSTUN(ctx, node.RegionID)
			} else {
				ms, ok = probeSTUNUDP(ctx, node.HostName, node.Port)
			}

			s.mu.Lock()
			s.cache[node.Key] = stunCacheEntry{
				ok:        ok,
				latencyMs: ms,
				checkedAt: time.Now().UTC(),
			}
			s.mu.Unlock()
		}(n)
	}
	wg.Wait()
	if s.events != nil {
		s.events.Add("info", "stun", fmt.Sprintf("完成 %d 个自定义 STUN/DERP 节点探测", len(nodes)))
	}

	return s.GetNodes(ctx)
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
			if host == "" {
				host = strings.TrimSpace(n.IPv4)
			}
			if host == "" {
				continue
			}
			port := n.STUNPort
			if port <= 0 {
				port = defaultSTUNPort
			}
			name := strings.TrimSpace(n.Name)
			if name == "" {
				name = fmt.Sprintf("%d", r.RegionID)
			}
			key := fmt.Sprintf("%d:%s:%s:%d", r.RegionID, name, host, port)
			nodes = append(nodes, STUNNodeView{
				Key:        key,
				RegionID:   r.RegionID,
				RegionCode: strings.TrimSpace(r.RegionCode),
				RegionName: strings.TrimSpace(r.RegionName),
				NodeName:   name,
				HostName:   host,
				Port:       port,
				STUNOnly:   n.STUNOnly,
				Status:     "idle",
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

func probeSTUNUDP(ctx context.Context, host string, port int) (float64, bool) {
	addr := net.JoinHostPort(host, strconv.Itoa(port))
	pctx, cancel := context.WithTimeout(ctx, stunProbeTimeout)
	defer cancel()

	var dialer net.Dialer
	conn, err := dialer.DialContext(pctx, "udp", addr)
	if err != nil {
		return 0, false
	}
	defer conn.Close()

	if deadline, ok := pctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	} else {
		_ = conn.SetDeadline(time.Now().Add(stunProbeTimeout))
	}

	req := make([]byte, 20)
	binary.BigEndian.PutUint16(req[0:2], stunBindingRequest)
	binary.BigEndian.PutUint16(req[2:4], 0)
	binary.BigEndian.PutUint32(req[4:8], stunMagicCookie)
	if _, err := crand.Read(req[8:20]); err != nil {
		return 0, false
	}

	start := time.Now()
	if _, err := conn.Write(req); err != nil {
		return 0, false
	}

	resp := make([]byte, 512)
	n, err := conn.Read(resp)
	elapsed := time.Since(start)
	if err != nil || n < 20 {
		return 0, false
	}

	msgType := binary.BigEndian.Uint16(resp[0:2])
	cookie := binary.BigEndian.Uint32(resp[4:8])
	if msgType != stunBindingSuccess || cookie != stunMagicCookie {
		return 0, false
	}
	if !bytes.Equal(resp[8:20], req[8:20]) {
		return 0, false
	}

	return float64(elapsed.Microseconds()) / 1000.0, true
}
