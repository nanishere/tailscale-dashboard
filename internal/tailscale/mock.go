package tailscale

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"math/rand/v2"
	"os"
	"sync"
	"time"
)

// MockClient simulates a live tailscaled LocalAPI using a desensitized JSON snapshot.
type MockClient struct {
	mu      sync.Mutex
	base    StatusResponse
	started time.Time
	calls   int
	latMap  map[string]float64
}

// NewMockClient loads a mock status JSON from disk (or falls back to rawJSON if path is empty).
func NewMockClient(path string, rawJSON []byte) (*MockClient, error) {
	data := rawJSON
	if path != "" {
		b, err := os.ReadFile(path)
		if err != nil {
			return nil, err
		}
		data = b
	}

	var status StatusResponse
	if err := json.Unmarshal(data, &status); err != nil {
		return nil, err
	}

	latMap := map[string]float64{
		"100.68.222.12": 3.4,   // macbook-pro (direct)
		"100.68.222.24": 11.8,  // win-workstation (direct)
		"100.68.222.37": 29.5,  // iphone-16 (direct)
		"100.68.222.49": 72.4,  // hk-vps-relay (DERP hkg)
		"100.68.222.61": 122.0, // ipad-air (peer relay)
	}

	return &MockClient{
		base:    status,
		started: time.Now(),
		latMap:  latMap,
	}, nil
}

// Status returns a cloned status snapshot with simulated Rx/Tx traffic increments.
func (m *MockClient) Status(_ context.Context) (*StatusResponse, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	m.calls++
	now := time.Now()

	cloned := m.base
	cloned.Peer = make(map[string]PeerStatus, len(m.base.Peer))

	// Increment mock traffic counters smoothly to simulate live NAS throughput.
	for k, p := range m.base.Peer {
		pc := p
		if pc.Online {
			// Produce noticeable live download/upload fluctuations per poll.
			rxDelta := int64(42_000 + rand.IntN(185_000))
			txDelta := int64(18_000 + rand.IntN(92_000))
			if pc.HostName == "win-workstation" {
				rxDelta *= 3
				txDelta *= 2
			}
			pc.RxBytes += rxDelta
			pc.TxBytes += txDelta
			pc.LastHandshake = now.Add(-time.Duration(4+rand.IntN(20)) * time.Second)
			pc.LastSeen = now
		} else if pc.LastSeen.IsZero() {
			pc.LastSeen = m.started.Add(-3 * time.Hour)
		}
		m.base.Peer[k] = pc
		cloned.Peer[k] = pc
	}

	return &cloned, nil
}

// Ping simulates a local disco ping with subtle jitter.
func (m *MockClient) Ping(ctx context.Context, ip string) (*PingResult, error) {
	select {
	case <-time.After(time.Duration(35+rand.IntN(90)) * time.Millisecond):
	case <-ctx.Done():
		return nil, ctx.Err()
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	for _, p := range m.base.Peer {
		hasIP := false
		for _, tip := range p.TailscaleIPs {
			if tip == ip {
				hasIP = true
				break
			}
		}
		if !hasIP {
			continue
		}
		if !p.Online {
			return nil, errors.New("peer is offline")
		}

		baseMs, ok := m.latMap[ip]
		if !ok {
			baseMs = 45.0
		}
		jitter := (rand.Float64() - 0.5) * 2.8
		ms := baseMs + jitter
		if ms < 1.1 {
			ms = 1.1
		}

		res := &PingResult{
			IP:             ip,
			NodeIP:         ip,
			NodeName:       p.HostName,
			LatencySeconds: ms / 1000.0,
		}
		switch {
		case p.PeerRelay != "":
			res.PeerRelay = p.PeerRelay
			res.DERPRegionCode = p.Relay
		case p.CurAddr != "":
			res.Endpoint = p.CurAddr
		default:
			res.DERPRegionCode = p.Relay
			if res.DERPRegionCode == "" {
				res.DERPRegionCode = "hkg"
			}
		}
		return res, nil
	}
	return nil, errors.New("peer not found")
}
