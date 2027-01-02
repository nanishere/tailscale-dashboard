package service

import (
	"context"
	"io"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"tailscale-dashboard/internal/tailscale"
)

type fakeClient struct {
	status    *tailscale.StatusResponse
	pingCalls atomic.Int32
}

func (f *fakeClient) Status(_ context.Context) (*tailscale.StatusResponse, error) {
	cp := *f.status
	cp.Peer = make(map[string]tailscale.PeerStatus, len(f.status.Peer))
	for k, v := range f.status.Peer {
		cp.Peer[k] = v
	}
	return &cp, nil
}

func (f *fakeClient) Ping(_ context.Context, ip string) (*tailscale.PingResult, error) {
	f.pingCalls.Add(1)
	if ip == "100.68.222.10" {
		return &tailscale.PingResult{
			IP:             ip,
			LatencySeconds: 0.0042,
			Endpoint:       "192.168.31.10:41641",
		}, nil
	}
	return &tailscale.PingResult{
		IP:             ip,
		LatencySeconds: 0.0725,
		DERPRegionCode: "hkg",
	}, nil
}

func (f *fakeClient) FileTargets(_ context.Context) ([]tailscale.FileTarget, error) {
	return nil, nil
}
func (f *fakeClient) PutFile(_ context.Context, _, _ string, _ io.Reader, _ int64) error {
	return nil
}
func (f *fakeClient) WaitingFiles(_ context.Context) ([]tailscale.WaitingFile, error) {
	return nil, nil
}
func (f *fakeClient) GetWaitingFile(_ context.Context, _ string) (io.ReadCloser, int64, error) {
	return nil, 0, nil
}
func (f *fakeClient) DeleteWaitingFile(_ context.Context, _ string) error {
	return nil
}
func (f *fakeClient) DERPMap(_ context.Context) (*tailscale.DERPMapResponse, error) {
	return &tailscale.DERPMapResponse{}, nil
}

func TestAggregatorRatesAndPingCaching(t *testing.T) {
	fc := &fakeClient{
		status: &tailscale.StatusResponse{
			BackendState: "Running",
			CurrentTailnet: &tailscale.TailnetInfo{
				MagicDNSEnabled: true,
			},
			Self: tailscale.PeerStatus{
				HostName:     "nannas",
				DNSName:      "nas-main.example.ts.net.",
				TailscaleIPs: []string{"100.68.222.73"},
				AllowedIPs:   []string{"100.68.222.73/32", "192.168.31.0/24"},
				Online:       true,
			},
			Peer: map[string]tailscale.PeerStatus{
				"p-offline": {
					HostName:     "offline-phone",
					TailscaleIPs: []string{"100.68.222.99"},
					Online:       false,
					LastSeen:     time.Now().Add(-2 * time.Hour),
				},
				"p-direct": {
					HostName:     "macbook",
					TailscaleIPs: []string{"100.68.222.10"},
					CurAddr:      "192.168.31.10:41641",
					RxBytes:      1000,
					TxBytes:      500,
					Online:       true,
				},
				"p-relay": {
					HostName:     "vps-hk",
					TailscaleIPs: []string{"100.68.222.20"},
					Relay:        "hkg",
					RxBytes:      2000,
					TxBytes:      1000,
					Online:       true,
				},
			},
		},
	}

	events := NewEventLog(20)
	agg := NewAggregator(fc, "test", Capabilities{LiveTraffic: true, Ping: true, Taildrop: true, STUN: true}, events)

	// First fetch must NOT trigger automatic background pings anymore.
	v1, err := agg.GetDashboard(context.Background())
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if v1.Summary.Online != 3 || v1.Summary.Total != 4 {
		t.Fatalf("unexpected summary: %+v", v1.Summary)
	}
	if !v1.Self.SubnetRouter || !v1.Self.MagicDNSEnabled {
		t.Fatalf("expected subnet router and MagicDNS enabled: %+v", v1.Self)
	}
	if v1.Self.HostName != "nas-main" || v1.Self.OSHostName != "nannas" {
		t.Fatalf("expected machine name nas-main with osHostName nannas, got %+v", v1.Self)
	}
	if got := fc.pingCalls.Load(); got != 0 {
		t.Fatalf("expected GetDashboard not to trigger pings, got %d", got)
	}

	// Explicit TriggerPingAll pings online peers only (skips offline).
	vPing, err := agg.TriggerPingAll(context.Background())
	if err != nil {
		t.Fatalf("TriggerPingAll error: %v", err)
	}
	if got := fc.pingCalls.Load(); got != 2 {
		t.Fatalf("expected 2 ping calls (skipping offline), got %d", got)
	}
	if vPing.Peers[0].PingStatus != "ok" {
		t.Fatalf("expected ok pingStatus, got %q", vPing.Peers[0].PingStatus)
	}

	// Simulate byte growth over >= 200ms.
	time.Sleep(250 * time.Millisecond)
	p := fc.status.Peer["p-direct"]
	p.RxBytes += 5000
	p.TxBytes += 2000
	fc.status.Peer["p-direct"] = p

	v2, err := agg.GetDashboard(context.Background())
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if v2.Traffic.RxBps <= 0 || v2.Traffic.TxBps <= 0 {
		t.Fatalf("expected positive live throughput, got %+v", v2.Traffic)
	}

	// Cache must prevent re-pinging on immediate refresh.
	if got := fc.pingCalls.Load(); got != 2 {
		t.Fatalf("expected cached pings (2 calls), got %d", got)
	}

	// Verify sorting: online ascending latency first, offline last.
	if v2.Peers[0].HostName != "macbook" || v2.Peers[1].HostName != "vps-hk" || v2.Peers[2].HostName != "offline-phone" {
		t.Fatalf("unexpected sort order: %+v", v2.Peers)
	}
	if v2.Peers[0].LatencyMs == nil || *v2.Peers[0].LatencyMs != 4.2 {
		t.Fatalf("unexpected direct latency: %+v", v2.Peers[0].LatencyMs)
	}
	if got := v2.Peers[1].Via; got != "DERP · hkg" {
		t.Fatalf("unexpected relay via: %q", got)
	}

	// Cloud mode (Ping=false) must label online peers as "online"/"在线", never "relay"/"DERP".
	cloudAgg := NewAggregator(fc, "cloud", Capabilities{LiveTraffic: false, Ping: false, Taildrop: false, STUN: false}, nil)
	cv, err := cloudAgg.GetDashboard(context.Background())
	if err != nil {
		t.Fatalf("cloud GetDashboard error: %v", err)
	}
	if cv.Summary.RelayCount != 0 {
		t.Fatalf("expected RelayCount=0 in cloud mode, got %d", cv.Summary.RelayCount)
	}
	for _, peer := range cv.Peers {
		if peer.Online && (peer.ConnectionType != "online" || peer.Via != "在线") {
			t.Fatalf("expected online/在线 in cloud mode, got %+v", peer)
		}
	}
}

func TestPingPrefsPersistenceAndReload(t *testing.T) {
	if v, u, ok := ParsePingInterval("60s"); !ok || v != 60 || u != "s" {
		t.Fatalf("unexpected parse 60s: %d %q %v", v, u, ok)
	}
	if v, u, ok := ParsePingInterval("5m"); !ok || v != 5 || u != "m" {
		t.Fatalf("unexpected parse 5m: %d %q %v", v, u, ok)
	}
	if v, u, ok := ParsePingInterval("2h"); !ok || v != 2 || u != "h" {
		t.Fatalf("unexpected parse 2h: %d %q %v", v, u, ok)
	}
	if v, u, ok := ParsePingInterval("45"); !ok || v != 45 || u != "s" {
		t.Fatalf("unexpected parse 45: %d %q %v", v, u, ok)
	}
	if _, _, ok := ParsePingInterval("abc"); ok {
		t.Fatalf("expected invalid interval to return false")
	}

	fc := &fakeClient{
		status: &tailscale.StatusResponse{
			BackendState: "Running",
			Self:         tailscale.PeerStatus{HostName: "nas", TailscaleIPs: []string{"100.68.222.73"}, Online: true},
		},
	}
	prefsPath := filepath.Join(t.TempDir(), "nested", "prefs.json")

	agg1 := NewAggregator(fc, "test", Capabilities{Ping: true}, nil)
	agg1.ConfigurePingPrefs(DefaultPingPrefs(), false, prefsPath)
	if agg1.GetPingPrefs().Mode != "auto" {
		t.Fatalf("expected initial auto mode")
	}
	v1, err := agg1.GetDashboard(context.Background())
	if err != nil || v1.PrefsConfigured {
		t.Fatalf("expected PrefsConfigured=false initially, got %+v err=%v", v1, err)
	}

	agg1.SetPingPrefs(PingPrefs{Mode: "manual", Value: 15, Unit: "m"})

	// Simulate container restart with a brand new Aggregator pointing to the same file.
	agg2 := NewAggregator(fc, "test", Capabilities{Ping: true}, nil)
	agg2.ConfigurePingPrefs(DefaultPingPrefs(), false, prefsPath)
	got := agg2.GetPingPrefs()
	if got.Mode != "manual" || got.Value != 15 || got.Unit != "m" {
		t.Fatalf("expected persisted manual/15/m, got %+v", got)
	}
	v2, err := agg2.GetDashboard(context.Background())
	if err != nil || !v2.PrefsConfigured || v2.PingPrefs.Mode != "manual" {
		t.Fatalf("expected PrefsConfigured=true and manual mode after reload, got %+v err=%v", v2, err)
	}
}
