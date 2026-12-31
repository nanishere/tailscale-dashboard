package service

import (
	"context"
	"encoding/binary"
	"errors"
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
	if probed.Nodes[0].ProbeVia != "stun-v4" {
		t.Fatalf("expected ProbeVia stun-v4, got %q", probed.Nodes[0].ProbeVia)
	}
}

func TestSTUNExplicitIPv4AndTCPFallback(t *testing.T) {
	// STUN responder bound to 127.0.0.1 for explicit IPv4 preference test.
	pc, err := net.ListenPacket("udp4", "127.0.0.1:0")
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
	udpPort := pc.LocalAddr().(*net.UDPAddr).Port

	// TCP listener bound to 127.0.0.1 for STUNPort=-1 DERP TCP fallback test.
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			_ = c.Close()
		}
	}()
	tcpPort := ln.Addr().(*net.TCPAddr).Port

	client := &fakeDERPClient{
		dm: &tailscale.DERPMapResponse{
			Regions: map[string]tailscale.DERPRegion{
				"901": {
					RegionID:   901,
					RegionCode: "gz",
					RegionName: "Guangzhou STUN",
					Nodes: []tailscale.DERPNode{{
						Name:     "901a",
						RegionID: 901,
						HostName: "invalid.nonexistent.local",
						IPv4:     "127.0.0.1",
						STUNPort: udpPort,
						STUNOnly: true,
					}},
				},
				"902": {
					RegionID:   902,
					RegionCode: "kr2",
					RegionName: "Korea Relay 2",
					Nodes: []tailscale.DERPNode{{
						Name:     "902a",
						RegionID: 902,
						HostName: "invalid.nonexistent.local",
						IPv4:     "127.0.0.1",
						STUNPort: -1,
						DERPPort: tcpPort,
						STUNOnly: false,
					}},
				},
			},
		},
	}

	svc := NewSTUNService(client, false, nil)
	res, err := svc.ProbeAll(context.Background())
	if err != nil {
		t.Fatalf("ProbeAll error: %v", err)
	}
	if len(res.Nodes) != 2 {
		t.Fatalf("expected 2 nodes, got %d", len(res.Nodes))
	}
	if res.Nodes[0].Status != "ok" || res.Nodes[0].ProbeVia != "stun-v4" {
		t.Fatalf("expected node 901 ok via stun-v4, got %+v", res.Nodes[0])
	}
	if res.Nodes[1].Status != "ok" || res.Nodes[1].ProbeVia != "derp-tcp" {
		t.Fatalf("expected node 902 ok via derp-tcp, got %+v", res.Nodes[1])
	}
}

func TestSTUNProbeOneAndNotFound(t *testing.T) {
	pc, err := net.ListenPacket("udp4", "127.0.0.1:0")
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
	udpPort := pc.LocalAddr().(*net.UDPAddr).Port

	client := &fakeDERPClient{
		dm: &tailscale.DERPMapResponse{
			Regions: map[string]tailscale.DERPRegion{
				"900": {
					RegionID:   900,
					RegionCode: "gz",
					RegionName: "Guangzhou STUN",
					Nodes:      []tailscale.DERPNode{{Name: "900a", RegionID: 900, HostName: "127.0.0.1", STUNPort: udpPort, STUNOnly: true}},
				},
				"904": {
					RegionID:   904,
					RegionCode: "hk",
					RegionName: "Hong Kong STUN",
					Nodes:      []tailscale.DERPNode{{Name: "904a", RegionID: 904, HostName: "127.0.0.1", STUNPort: udpPort, STUNOnly: true}},
				},
			},
		},
	}

	svc := NewSTUNService(client, false, nil)
	list, err := svc.GetNodes(context.Background())
	if err != nil || len(list.Nodes) != 2 {
		t.Fatalf("expected 2 nodes, got %+v err=%v", list, err)
	}

	if _, err := svc.ProbeOne(context.Background(), "nonexistent"); !errors.Is(err, ErrSTUNNotFound) {
		t.Fatalf("expected ErrSTUNNotFound, got %v", err)
	}

	res, err := svc.ProbeOne(context.Background(), list.Nodes[0].Key)
	if err != nil {
		t.Fatalf("ProbeOne error: %v", err)
	}
	if res.Nodes[0].Status != "ok" || res.Nodes[1].Status != "idle" {
		t.Fatalf("expected only first node probed, got %+v", res.Nodes)
	}
}
