package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/netip"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"tailscale-dashboard/internal/tailscale"
)

// ErrPeerNotFound is returned when a requested peer ID is absent from the current status.
var ErrPeerNotFound = errors.New("peer not found")

const (
	pingCacheTTL       = 30 * time.Second
	pingMaxConcurrency = 4
	pingCooldown       = 2 * time.Second
	pingAllMaxWait     = 3500 * time.Millisecond
)

// Capabilities tells the frontend which features are supported by the active data source.
type Capabilities struct {
	LiveTraffic bool `json:"liveTraffic"`
	Ping        bool `json:"ping"`
	Taildrop    bool `json:"taildrop"`
	STUN        bool `json:"stun"`
}

// PingPrefs stores the shared ping scheduling mode across browser clients.
type PingPrefs struct {
	Mode  string `json:"mode"`  // "auto" | "manual"
	Value int    `json:"value"` // 1..999
	Unit  string `json:"unit"`  // "s" | "m" | "h"
}

// DefaultPingPrefs returns the default ping schedule.
func DefaultPingPrefs() PingPrefs {
	return PingPrefs{Mode: "auto", Value: 60, Unit: "s"}
}

// Normalize clamps PingPrefs fields to valid values.
func (p PingPrefs) Normalize() PingPrefs {
	out := p
	if out.Mode != "manual" {
		out.Mode = "auto"
	}
	if out.Unit != "m" && out.Unit != "h" {
		out.Unit = "s"
	}
	if out.Value < 1 {
		out.Value = 60
	} else if out.Value > 999 {
		out.Value = 999
	}
	return out
}

// ParsePingInterval parses strings like "60s", "5m", "1h", or plain integer seconds ("60").
func ParsePingInterval(raw string) (int, string, bool) {
	s := strings.ToLower(strings.TrimSpace(raw))
	if s == "" {
		return 0, "", false
	}
	unit := "s"
	if last := s[len(s)-1]; last == 's' || last == 'm' || last == 'h' {
		unit = string(last)
		s = strings.TrimSpace(s[:len(s)-1])
	}
	n, err := strconv.Atoi(s)
	if err != nil || n < 1 {
		return 0, "", false
	}
	if n > 999 {
		n = 999
	}
	return n, unit, true
}

// DashboardView is the strictly sanitized read-only payload returned to the frontend.
type DashboardView struct {
	Mode            string       `json:"mode"`
	UpdatedAt       time.Time    `json:"updatedAt"`
	Pinging         bool         `json:"pinging"`
	PingPrefs       PingPrefs    `json:"pingPrefs"`
	PrefsConfigured bool         `json:"prefsConfigured"`
	Capabilities    Capabilities `json:"capabilities"`
	Health       []string     `json:"health,omitempty"`
	Summary      SummaryView  `json:"summary"`
	Traffic      TrafficView  `json:"traffic"`
	Self         SelfView     `json:"self"`
	Peers        []PeerView   `json:"peers"`
}

// SummaryView holds aggregate counts.
type SummaryView struct {
	Online      int `json:"online"`
	Total       int `json:"total"`
	DirectCount int `json:"directCount"`
	RelayCount  int `json:"relayCount"`
}

// TrafficView holds instantaneous bytes-per-second throughput derived from status deltas.
type TrafficView struct {
	RxBps   float64 `json:"rxBps"`
	TxBps   float64 `json:"txBps"`
	TotalRx int64   `json:"totalRx"`
	TotalTx int64   `json:"totalTx"`
}

// SelfView holds sanitized local host information.
type SelfView struct {
	HostName        string   `json:"hostName"`
	OSHostName      string   `json:"osHostName,omitempty"`
	DNSName         string   `json:"dnsName"`
	IP              string   `json:"ip"`
	IPs             []string `json:"ips"`
	OS              string   `json:"os"`
	Relay           string   `json:"relay"`
	Version         string   `json:"version"`
	BackendState    string   `json:"backendState"`
	MagicDNSEnabled bool     `json:"magicDnsEnabled"`
	SubnetRouter    bool     `json:"subnetRouter"`
	ExitNodeOption  bool     `json:"exitNodeOption"`
	AllowedIPs      []string `json:"allowedIPs"`
}

// PeerView holds sanitized peer data and cached ping measurements.
type PeerView struct {
	ID             string     `json:"id"`
	HostName       string     `json:"hostName"`
	OSHostName     string     `json:"osHostName,omitempty"`
	DNSName        string     `json:"dnsName"`
	IP             string     `json:"ip"`
	OS             string     `json:"os"`
	Online         bool       `json:"online"`
	Active         bool       `json:"active"`
	ConnectionType string     `json:"connectionType"` // "direct" | "relay" | "peer-relay" | "offline"
	Via            string     `json:"via"`
	Relay          string     `json:"relay"`
	CurAddr        string     `json:"curAddr,omitempty"`
	PeerRelay      string     `json:"peerRelay,omitempty"`
	AllowedIPs     []string   `json:"allowedIPs"`
	RxBytes        int64      `json:"rxBytes"`
	TxBytes        int64      `json:"txBytes"`
	LatencyMs      *float64   `json:"latencyMs,omitempty"`
	PingStatus     string     `json:"pingStatus"` // "idle" | "pinging" | "ok" | "timeout"
	PingCheckedAt  *time.Time `json:"pingCheckedAt,omitempty"`
	LastSeen       *time.Time `json:"lastSeen,omitempty"`
	ExitNodeOption bool       `json:"exitNodeOption"`
}

type pingEntry struct {
	latencyMs float64
	via       string
	connType  string
	checkedAt time.Time
	ok        bool
}

type peerSnapshot struct {
	name     string
	online   bool
	connType string
	via      string
}

// Aggregator fetches read-only status snapshots, computes live B/s rates, and caches bounded pings.
type Aggregator struct {
	client tailscale.Client
	mode   string
	caps   Capabilities
	events *EventLog

	mu            sync.Mutex
	hasPrevSample bool
	prevSampleAt  time.Time
	prevTotalRx   int64
	prevTotalTx   int64
	lastRxBps     float64
	lastTxBps     float64
	prevPeers     map[string]peerSnapshot
	prevHealth    map[string]struct{}

	pingMu          sync.Mutex
	pingPrefs       PingPrefs
	prefsConfigured bool
	prefsFile       string
	pingCache       map[string]pingEntry
	inFlight        map[string]bool
	lastPingAllAt   time.Time
	activePingCount int
}

// NewAggregator constructs a new dashboard aggregator.
func NewAggregator(client tailscale.Client, mode string, caps Capabilities, events *EventLog) *Aggregator {
	return &Aggregator{
		client:     client,
		mode:       mode,
		caps:       caps,
		events:     events,
		prevPeers:  make(map[string]peerSnapshot),
		prevHealth: make(map[string]struct{}),
		pingPrefs:  DefaultPingPrefs(),
		pingCache:  make(map[string]pingEntry),
		inFlight:   make(map[string]bool),
	}
}

// ConfigurePingPrefs initializes ping scheduling defaults and optional JSON file persistence.
func (a *Aggregator) ConfigurePingPrefs(initial PingPrefs, configured bool, prefsFile string) {
	norm := initial.Normalize()
	path := strings.TrimSpace(prefsFile)
	loadedFromFile := false
	warnCorrupt := false

	if path != "" {
		if raw, err := os.ReadFile(path); err == nil {
			var parsed PingPrefs
			if jsonErr := json.Unmarshal(raw, &parsed); jsonErr == nil {
				norm = parsed.Normalize()
				configured = true
				loadedFromFile = true
			} else {
				warnCorrupt = true
			}
		} else if !errors.Is(err, os.ErrNotExist) {
			warnCorrupt = true
		}
	}

	a.pingMu.Lock()
	a.pingPrefs = norm
	a.prefsConfigured = configured
	a.prefsFile = path
	a.pingMu.Unlock()

	if a.events != nil {
		if loadedFromFile {
			a.events.Add("info", "system", "已从配置目录恢复测速策略")
		} else if warnCorrupt {
			a.events.Add("warn", "system", "无法读取配置文件 prefs.json，已使用默认配置")
		}
	}
}

// GetPingPrefs returns the current shared ping scheduling preferences.
func (a *Aggregator) GetPingPrefs() PingPrefs {
	a.pingMu.Lock()
	defer a.pingMu.Unlock()
	return a.pingPrefs
}

// SetPingPrefs normalizes, saves in memory, and optionally persists shared ping preferences to disk.
func (a *Aggregator) SetPingPrefs(p PingPrefs) PingPrefs {
	norm := p.Normalize()
	a.pingMu.Lock()
	a.pingPrefs = norm
	a.prefsConfigured = true
	filePath := a.prefsFile
	a.pingMu.Unlock()

	if filePath != "" {
		if err := writePingPrefsAtomic(filePath, norm); err != nil && a.events != nil {
			if !errors.Is(err, syscall.EROFS) && !errors.Is(err, os.ErrPermission) && !errors.Is(err, os.ErrNotExist) {
				a.events.Add("warn", "system", "测速策略写入 config 目录失败，当前仅保存在内存中")
			}
		}
	}
	return norm
}

func writePingPrefsAtomic(path string, prefs PingPrefs) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	data, err := json.MarshalIndent(prefs, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	tmp, err := os.CreateTemp(dir, ".tailmesh-prefs-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := func() { _ = os.Remove(tmpName) }
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		cleanup()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		cleanup()
		return err
	}
	if err := tmp.Close(); err != nil {
		cleanup()
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		cleanup()
		return err
	}
	return nil
}

// GetDashboard returns the current sanitized snapshot immediately without triggering pings.
// Ping refreshes are driven explicitly by TriggerPingAll (manual button or user-configured interval).
func (a *Aggregator) GetDashboard(ctx context.Context) (*DashboardView, error) {
	status, err := a.client.Status(ctx)
	if err != nil {
		return nil, err
	}

	view, _ := a.buildView(status)
	return view, nil
}

// TriggerPingAll forces a rate-limited ping pass across all online peers.
func (a *Aggregator) TriggerPingAll(ctx context.Context) (*DashboardView, error) {
	status, err := a.client.Status(ctx)
	if err != nil {
		return nil, err
	}

	onlineIPs := extractOnlineIPs(status)
	if !a.caps.Ping {
		view, _ := a.buildView(status)
		return view, nil
	}
	if len(onlineIPs) > 0 {
		a.pingMu.Lock()
		canTrigger := time.Since(a.lastPingAllAt) >= pingCooldown
		if canTrigger {
			a.lastPingAllAt = time.Now()
		}
		a.pingMu.Unlock()

		if canTrigger {
			done := a.schedulePings(onlineIPs, true)
			timer := time.NewTimer(pingAllMaxWait)
			defer timer.Stop()
			select {
			case <-done:
			case <-timer.C:
			case <-ctx.Done():
			}
		}
	}

	view, _ := a.buildView(status)
	return view, nil
}

// TriggerPingOne forces an immediate ping for a single online peer identified by peerID.
func (a *Aggregator) TriggerPingOne(ctx context.Context, peerID string) (*DashboardView, error) {
	status, err := a.client.Status(ctx)
	if err != nil {
		return nil, err
	}
	peer, ok := status.Peer[peerID]
	if !ok {
		return nil, ErrPeerNotFound
	}
	if a.caps.Ping && peer.Online {
		if ip := firstIPv4(peer.TailscaleIPs); ip != "" {
			done := a.schedulePings([]string{ip}, true)
			timer := time.NewTimer(pingAllMaxWait)
			defer timer.Stop()
			select {
			case <-done:
			case <-timer.C:
			case <-ctx.Done():
			}
		}
	}
	view, _ := a.buildView(status)
	return view, nil
}

func (a *Aggregator) buildView(status *tailscale.StatusResponse) (*DashboardView, []string) {
	now := time.Now().UTC()

	selfIP := firstIPv4(status.Self.TailscaleIPs)
	magicEnabled := status.CurrentTailnet != nil && status.CurrentTailnet.MagicDNSEnabled
	subnetRouter := hasSubnetRoute(status.Self.AllowedIPs)

	var totalRx, totalTx int64
	peers := make([]PeerView, 0, len(status.Peer))
	var staleIPs []string
	onlinePeers := 0
	directCount := 0
	relayCount := 0

	a.pingMu.Lock()
	pinging := a.activePingCount > 0
	for id, p := range status.Peer {
		totalRx += p.RxBytes
		totalTx += p.TxBytes

		ip := firstIPv4(p.TailscaleIPs)
		connType, via := inferConnection(p, a.caps.Ping)

		var latencyMs *float64
		var checkedAt *time.Time
		pingStatus := "idle"

		if p.Online {
			onlinePeers++
			if ip != "" {
				isInFlight := a.inFlight[ip]
				entry, exists := a.pingCache[ip]
				if !exists || time.Since(entry.checkedAt) >= pingCacheTTL {
					staleIPs = append(staleIPs, ip)
				}
				if isInFlight {
					pingStatus = "pinging"
				} else if exists && entry.ok {
					pingStatus = "ok"
				} else if exists && !entry.ok {
					pingStatus = "timeout"
				}
				if exists && entry.ok {
					ms := math.Round(entry.latencyMs*10) / 10
					latencyMs = &ms
					t := entry.checkedAt
					checkedAt = &t
					if entry.connType != "" {
						connType = entry.connType
					}
					if entry.via != "" {
						via = entry.via
					}
				} else if exists {
					t := entry.checkedAt
					checkedAt = &t
				}
			}
			if connType == "direct" {
				directCount++
			} else if connType == "relay" || connType == "peer-relay" {
				relayCount++
			}
		}

		var lastSeen *time.Time
		if !p.LastSeen.IsZero() {
			t := p.LastSeen.UTC()
			lastSeen = &t
		}

		dnsName := strings.TrimSuffix(strings.TrimSpace(p.DNSName), ".")
		rawOSHost := strings.TrimSpace(p.HostName)
		displayHost := machineName(dnsName, rawOSHost)
		osHost := ""
		if rawOSHost != "" && !strings.EqualFold(rawOSHost, displayHost) {
			osHost = rawOSHost
		}

		peers = append(peers, PeerView{
			ID:             id,
			HostName:       displayHost,
			OSHostName:     osHost,
			DNSName:        dnsName,
			IP:             ip,
			OS:             strings.TrimSpace(p.OS),
			Online:         p.Online,
			Active:         p.Active,
			ConnectionType: connType,
			Via:            via,
			Relay:          strings.TrimSpace(p.Relay),
			CurAddr:        strings.TrimSpace(p.CurAddr),
			PeerRelay:      strings.TrimSpace(p.PeerRelay),
			AllowedIPs:     sanitizeAllowedIPs(p.AllowedIPs),
			RxBytes:        p.RxBytes,
			TxBytes:        p.TxBytes,
			LatencyMs:      latencyMs,
			PingStatus:     pingStatus,
			PingCheckedAt:  checkedAt,
			LastSeen:       lastSeen,
			ExitNodeOption: p.ExitNodeOption,
		})
	}
	a.pingMu.Unlock()

	sortPeers(peers)

	a.recordTransitions(status.Health, peers)

	var rxBps, txBps float64
	if a.caps.LiveTraffic {
		rxBps, txBps = a.computeRates(now, totalRx, totalTx)
	}

	totalNodes := len(peers) + 1
	onlineNodes := onlinePeers
	if status.BackendState == "Running" || status.Self.Online || selfIP != "" {
		onlineNodes++
	}

	selfDNS := strings.TrimSuffix(strings.TrimSpace(status.Self.DNSName), ".")
	selfRawOS := strings.TrimSpace(status.Self.HostName)
	selfDisplay := machineName(selfDNS, selfRawOS)
	selfOSHost := ""
	if selfRawOS != "" && !strings.EqualFold(selfRawOS, selfDisplay) {
		selfOSHost = selfRawOS
	}

	a.pingMu.Lock()
	curPrefs := a.pingPrefs
	curConfigured := a.prefsConfigured
	a.pingMu.Unlock()

	view := &DashboardView{
		Mode:            a.mode,
		UpdatedAt:       now,
		Pinging:         pinging,
		PingPrefs:       curPrefs,
		PrefsConfigured: curConfigured,
		Capabilities:    a.caps,
		Health:       append([]string(nil), status.Health...),
		Summary: SummaryView{
			Online:      onlineNodes,
			Total:       totalNodes,
			DirectCount: directCount,
			RelayCount:  relayCount,
		},
		Traffic: TrafficView{
			RxBps:   rxBps,
			TxBps:   txBps,
			TotalRx: totalRx,
			TotalTx: totalTx,
		},
		Self: SelfView{
			HostName:        selfDisplay,
			OSHostName:      selfOSHost,
			DNSName:         selfDNS,
			IP:              selfIP,
			IPs:             append([]string(nil), status.Self.TailscaleIPs...),
			OS:              strings.TrimSpace(status.Self.OS),
			Relay:           strings.TrimSpace(status.Self.Relay),
			Version:         strings.TrimSpace(status.Version),
			BackendState:    strings.TrimSpace(status.BackendState),
			MagicDNSEnabled: magicEnabled,
			SubnetRouter:    subnetRouter,
			ExitNodeOption:  status.Self.ExitNodeOption,
			AllowedIPs:      sanitizeAllowedIPs(status.Self.AllowedIPs),
		},
		Peers: peers,
	}
	return view, staleIPs
}

func (a *Aggregator) computeRates(now time.Time, totalRx, totalTx int64) (float64, float64) {
	a.mu.Lock()
	defer a.mu.Unlock()

	if !a.hasPrevSample {
		a.hasPrevSample = true
		a.prevSampleAt = now
		a.prevTotalRx = totalRx
		a.prevTotalTx = totalTx
		return 0, 0
	}

	elapsed := now.Sub(a.prevSampleAt).Seconds()
	if elapsed < 0.2 {
		return a.lastRxBps, a.lastTxBps
	}

	rxDelta := totalRx - a.prevTotalRx
	txDelta := totalTx - a.prevTotalTx
	if rxDelta < 0 {
		rxDelta = 0
	}
	if txDelta < 0 {
		txDelta = 0
	}

	a.prevSampleAt = now
	a.prevTotalRx = totalRx
	a.prevTotalTx = totalTx
	a.lastRxBps = math.Round(float64(rxDelta) / elapsed)
	a.lastTxBps = math.Round(float64(txDelta) / elapsed)
	return a.lastRxBps, a.lastTxBps
}

func (a *Aggregator) schedulePings(ips []string, force bool) <-chan struct{} {
	done := make(chan struct{})

	var targets []string
	a.pingMu.Lock()
	seen := make(map[string]struct{}, len(ips))
	for _, ip := range ips {
		if ip == "" {
			continue
		}
		if _, dup := seen[ip]; dup {
			continue
		}
		seen[ip] = struct{}{}
		if a.inFlight[ip] {
			continue
		}
		if !force {
			if e, ok := a.pingCache[ip]; ok && time.Since(e.checkedAt) < pingCacheTTL {
				continue
			}
		}
		a.inFlight[ip] = true
		targets = append(targets, ip)
	}
	if len(targets) == 0 {
		a.pingMu.Unlock()
		close(done)
		return done
	}
	a.activePingCount += len(targets)
	a.pingMu.Unlock()

	go func() {
		defer close(done)
		sem := make(chan struct{}, pingMaxConcurrency)
		var wg sync.WaitGroup

		for _, ip := range targets {
			wg.Add(1)
			go func(peerIP string) {
				defer wg.Done()
				sem <- struct{}{}
				defer func() { <-sem }()

				ctx, cancel := context.WithTimeout(context.Background(), 3200*time.Millisecond)
				res, err := a.client.Ping(ctx, peerIP)
				cancel()

				entry := pingEntry{checkedAt: time.Now().UTC()}
				if err == nil && res != nil && res.Err == "" && res.LatencySeconds > 0 {
					entry.ok = true
					entry.latencyMs = res.LatencySeconds * 1000.0
					switch {
					case res.PeerRelay != "":
						entry.connType = "peer-relay"
						entry.via = "对等中继"
					case res.Endpoint != "":
						entry.connType = "direct"
						entry.via = "直连"
					case res.DERPRegionCode != "":
						entry.connType = "relay"
						entry.via = "DERP · " + strings.ToLower(res.DERPRegionCode)
					default:
						entry.connType = "relay"
						entry.via = "DERP"
					}
				} else {
					// Record explicit timeout so the UI stops showing "测速中".
					entry.ok = false
				}

				a.pingMu.Lock()
				a.pingCache[peerIP] = entry
				delete(a.inFlight, peerIP)
				if a.activePingCount > 0 {
					a.activePingCount--
				}
				a.pingMu.Unlock()
			}(ip)
		}
		wg.Wait()
		if a.events != nil {
			a.events.Add("info", "ping", fmt.Sprintf("完成 %d 台在线节点测速", len(targets)))
		}
	}()

	return done
}

func (a *Aggregator) recordTransitions(health []string, peers []PeerView) {
	if a.events == nil {
		return
	}

	a.mu.Lock()
	defer a.mu.Unlock()

	curHealth := make(map[string]struct{}, len(health))
	for _, h := range health {
		msg := strings.TrimSpace(h)
		if msg == "" {
			continue
		}
		curHealth[msg] = struct{}{}
		if _, seen := a.prevHealth[msg]; !seen {
			a.events.Add("warn", "health", msg)
		}
	}
	a.prevHealth = curHealth

	firstSnapshot := len(a.prevPeers) == 0
	nextPeers := make(map[string]peerSnapshot, len(peers))
	for _, p := range peers {
		snap := peerSnapshot{
			name:     p.HostName,
			online:   p.Online,
			connType: p.ConnectionType,
			via:      p.Via,
		}
		nextPeers[p.ID] = snap
		if firstSnapshot {
			continue
		}
		prev, existed := a.prevPeers[p.ID]
		if !existed {
			a.events.Add("info", "network", fmt.Sprintf("发现新节点 %s（%s）", p.HostName, p.IP))
			continue
		}
		if prev.online != p.Online {
			if p.Online {
				a.events.Add("info", "network", fmt.Sprintf("%s 已上线（%s）", p.HostName, p.Via))
			} else {
				a.events.Add("warn", "network", fmt.Sprintf("%s 已离线", p.HostName))
			}
			continue
		}
		if p.Online && prev.connType != p.ConnectionType && prev.connType != "offline" {
			a.events.Add("info", "network", fmt.Sprintf("%s 链路切换为 %s", p.HostName, p.Via))
		}
	}
	a.prevPeers = nextPeers
}

func machineName(dnsName, osHostName string) string {
	trimmedDNS := strings.TrimSuffix(strings.TrimSpace(dnsName), ".")
	if trimmedDNS != "" {
		if idx := strings.IndexByte(trimmedDNS, '.'); idx > 0 {
			return trimmedDNS[:idx]
		}
		return trimmedDNS
	}
	return strings.TrimSpace(osHostName)
}

func inferConnection(p tailscale.PeerStatus, hasPingCap bool) (connType, via string) {
	if !p.Online {
		return "offline", "离线"
	}
	if !hasPingCap {
		return "online", "在线"
	}
	if p.PeerRelay != "" {
		return "peer-relay", "对等中继"
	}
	if p.CurAddr != "" {
		return "direct", "直连"
	}
	if p.Relay != "" {
		return "relay", "DERP · " + strings.ToLower(p.Relay)
	}
	return "relay", "DERP"
}

func extractOnlineIPs(status *tailscale.StatusResponse) []string {
	var ips []string
	for _, p := range status.Peer {
		if !p.Online {
			continue
		}
		if ip := firstIPv4(p.TailscaleIPs); ip != "" {
			ips = append(ips, ip)
		}
	}
	return ips
}

func firstIPv4(ips []string) string {
	for _, raw := range ips {
		addr, err := netip.ParseAddr(strings.TrimSpace(raw))
		if err == nil && addr.Is4() {
			return addr.String()
		}
	}
	if len(ips) > 0 {
		return strings.TrimSpace(ips[0])
	}
	return ""
}

func hasSubnetRoute(allowed []string) bool {
	for _, raw := range allowed {
		p, err := netip.ParsePrefix(strings.TrimSpace(raw))
		if err != nil {
			continue
		}
		if p.Addr().Is4() && p.Bits() < 32 {
			return true
		}
		if p.Addr().Is6() && p.Bits() < 128 {
			return true
		}
	}
	return false
}

func sanitizeAllowedIPs(in []string) []string {
	out := make([]string, 0, len(in))
	for _, raw := range in {
		trimmed := strings.TrimSpace(raw)
		if trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return out
}

func sortPeers(peers []PeerView) {
	sort.Slice(peers, func(i, j int) bool {
		a, b := peers[i], peers[j]
		if a.Online != b.Online {
			return a.Online
		}
		if a.Online {
			if a.LatencyMs != nil && b.LatencyMs != nil && *a.LatencyMs != *b.LatencyMs {
				return *a.LatencyMs < *b.LatencyMs
			}
			if (a.LatencyMs != nil) != (b.LatencyMs != nil) {
				return a.LatencyMs != nil
			}
		} else {
			if a.LastSeen != nil && b.LastSeen != nil && !a.LastSeen.Equal(*b.LastSeen) {
				return a.LastSeen.After(*b.LastSeen)
			}
		}
		return strings.ToLower(a.HostName) < strings.ToLower(b.HostName)
	})
}
