package tailscale

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"io"
	"math/rand/v2"
	"os"
	"sort"
	"strings"
	"sync"
	"time"
)

// MockClient simulates a live tailscaled LocalAPI using a desensitized JSON snapshot.
type MockClient struct {
	mu           sync.Mutex
	base         StatusResponse
	started      time.Time
	calls        int
	latMap       map[string]float64
	waitingFiles []WaitingFile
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

	now := time.Now().UTC()
	t1 := now.Add(-12 * time.Minute)
	t2 := now.Add(-48 * time.Minute)

	return &MockClient{
		base:    status,
		started: time.Now(),
		latMap:  latMap,
		waitingFiles: []WaitingFile{
			{
				Name:       "NAS-Backup-Report.pdf",
				Size:       2_481_920,
				Sender:     "macbook-pro",
				ReceivedAt: &t1,
			},
			{
				Name:       "desk-setup.png",
				Size:       862_410,
				Sender:     "iphone-16",
				ReceivedAt: &t2,
			},
		},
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

// FileTargets returns online peers from the mock status snapshot.
func (m *MockClient) FileTargets(_ context.Context) ([]FileTarget, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	targets := make([]FileTarget, 0, len(m.base.Peer))
	for id, p := range m.base.Peer {
		if !p.Online {
			continue
		}
		ip := ""
		if len(p.TailscaleIPs) > 0 {
			ip = p.TailscaleIPs[0]
		}
		targets = append(targets, FileTarget{
			ID:       id,
			HostName: p.HostName,
			DNSName:  strings.TrimSuffix(p.DNSName, "."),
			IP:       ip,
			OS:       p.OS,
			Online:   true,
		})
	}
	sort.Slice(targets, func(i, j int) bool {
		return strings.ToLower(targets[i].HostName) < strings.ToLower(targets[j].HostName)
	})
	return targets, nil
}

// PutFile simulates streaming a file to a tailnet peer.
func (m *MockClient) PutFile(ctx context.Context, targetID, _ string, body io.Reader, _ int64) error {
	m.mu.Lock()
	peer, ok := m.base.Peer[targetID]
	m.mu.Unlock()
	if !ok || !peer.Online {
		return errors.New("target unavailable")
	}

	if _, err := io.Copy(io.Discard, body); err != nil {
		return err
	}
	select {
	case <-time.After(260 * time.Millisecond):
	case <-ctx.Done():
		return ctx.Err()
	}
	return nil
}

// WaitingFiles returns the current mock Taildrop inbox.
func (m *MockClient) WaitingFiles(_ context.Context) ([]WaitingFile, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	out := make([]WaitingFile, len(m.waitingFiles))
	copy(out, m.waitingFiles)
	return out, nil
}

// GetWaitingFile returns a mock file stream for download testing.
func (m *MockClient) GetWaitingFile(_ context.Context, name string) (io.ReadCloser, int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	for _, f := range m.waitingFiles {
		if f.Name == name {
			payload := []byte("Mock Taildrop payload for " + f.Name + "\nSent from: " + f.Sender + "\n")
			return io.NopCloser(bytes.NewReader(payload)), int64(len(payload)), nil
		}
	}
	return nil, 0, errors.New("file not found")
}

// DeleteWaitingFile removes a mock waiting file after retrieval.
func (m *MockClient) DeleteWaitingFile(_ context.Context, name string) error {
	m.mu.Lock()
	defer m.mu.Unlock()

	for i, f := range m.waitingFiles {
		if f.Name == name {
			m.waitingFiles = append(m.waitingFiles[:i], m.waitingFiles[i+1:]...)
			return nil
		}
	}
	return errors.New("file not found")
}

// DERPMap returns a mock DERP map with 2 custom ACL STUN-only regions.
func (m *MockClient) DERPMap(_ context.Context) (*DERPMapResponse, error) {
	return &DERPMapResponse{
		Regions: map[string]DERPRegion{
			"1": {
				RegionID:   1,
				RegionCode: "nyc",
				RegionName: "New York City",
				Nodes: []DERPNode{
					{Name: "1a", RegionID: 1, HostName: "derp1.tailscale.com", STUNPort: 3478, DERPPort: 443},
				},
			},
			"900": {
				RegionID:   900,
				RegionCode: "stun-hk",
				RegionName: "HK Custom STUN",
				Nodes: []DERPNode{
					{Name: "900a", RegionID: 900, HostName: "stun-hk.example.ts", STUNPort: 3478, STUNOnly: true},
				},
			},
			"901": {
				RegionID:   901,
				RegionCode: "stun-jp",
				RegionName: "Tokyo Custom STUN",
				Nodes: []DERPNode{
					{Name: "901a", RegionID: 901, HostName: "stun-jp.example.ts", STUNPort: 3478, STUNOnly: true},
				},
			},
		},
	}, nil
}
