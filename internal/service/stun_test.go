package service

import (
	"context"
	"encoding/binary"
	"io"
	"net"
	"testing"

	"tailscale-dashboard/internal/tailscale"
)

type fakeDERPClient struct {
	dm *tailscale.DERPMapResponse
}

func (f *fakeDERPClient) Status(_ context.Context) (*tailscale.StatusResponse, error) {
	return &tailscale.StatusResponse{}, nil
}
func (f *fakeDERPClient) Ping(_ context.Context, _ string) (*tailscale.PingResult, error) {
	return nil, nil
}
func (f *fakeDERPClient) FileTargets(_ context.Context) ([]tailscale.FileTarget, error) {
	return nil, nil
}
func (f *fakeDERPClient) PutFile(_ context.Context, _, _ string, _ io.Reader, _ int64) error {
	return nil
}
func (f *fakeDERPClient) WaitingFiles(_ context.Context) ([]tailscale.WaitingFile, error) {
	return nil, nil
}
func (f *fakeDERPClient) GetWaitingFile(_ context.Context, _ string) (io.ReadCloser, int64, error) {
	return nil, 0, nil
}
func (f *fakeDERPClient) DeleteWaitingFile(_ context.Context, _ string) error {
	return nil
}
func (f *fakeDERPClient) DERPMap(_ context.Context) (*tailscale.DERPMapResponse, error) {
	return f.dm, nil
}

func TestSTUNFilterAndRealUDPProbe(t *testing.T) {
	// Start a minimal local RFC 5389 STUN responder.
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer pc.Close()

	go func() {
		buf := make([]byte, 512)
		for {
			n, addr, err := pc.ReadFrom(buf)
			if err != nil {
				return
			}
			if n < 20 {
				continue
			}
			resp := make([]byte, 20)
			binary.BigEndian.PutUint16(resp[0:2], stunBindingSuccess)
			binary.BigEndian.PutUint16(resp[2:4], 0)
			binary.BigEndian.PutUint32(resp[4:8], stunMagicCookie)
			copy(resp[8:20], buf[8:20])
			_, _ = pc.WriteTo(resp, addr)
		}
	}()

	udpAddr := pc.LocalAddr().(*net.UDPAddr)
	client := &fakeDERPClient{
		dm: &tailscale.DERPMapResponse{
			Regions: map[string]tailscale.DERPRegion{
				"1": {
					RegionID:   1,
					RegionCode: "nyc",
					RegionName: "Official NYC",
					Nodes:      []tailscale.DERPNode{{Name: "1a", RegionID: 1, HostName: "derp1.tailscale.com", STUNPort: 3478}},
				},
				"900": {
					RegionID:   900,
					RegionCode: "stun-local",
					RegionName: "Local Test STUN",
					Nodes:      []tailscale.DERPNode{{Name: "900a", RegionID: 900, HostName: "127.0.0.1", STUNPort: udpAddr.Port, STUNOnly: true}},
				},
			},
		},
	}

	svc := NewSTUNService(client, false, nil)

	initial, err := svc.GetNodes(context.Background())
	if err != nil {
		t.Fatalf("GetNodes error: %v", err)
	}
	if len(initial.Nodes) != 1 || initial.Nodes[0].RegionID != 900 {
		t.Fatalf("expected only custom region 900, got %+v", initial.Nodes)
	}
	if initial.Nodes[0].Status != "idle" {
		t.Fatalf("expected initial status idle, got %q", initial.Nodes[0].Status)
	}

	probed, err := svc.ProbeAll(context.Background())
	if err != nil {
		t.Fatalf("ProbeAll error: %v", err)
	}
	if probed.Nodes[0].Status != "ok" || probed.Nodes[0].LatencyMs == nil {
		t.Fatalf("expected ok probe result with latency, got %+v", probed.Nodes[0])
	}
}
