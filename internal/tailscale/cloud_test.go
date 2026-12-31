package tailscale

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestCloudAPIClientStatusAndSecurity(t *testing.T) {
	const fakeKey = "tskey-api-supersecret-123"
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.Header.Get("Authorization") != "Bearer "+fakeKey {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if !strings.HasPrefix(r.URL.Path, "/api/v2/tailnet/my-tailnet/devices") {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"devices": [
				{
					"id": "1",
					"nodeId": "n1",
					"name": "nas.example.ts.net",
					"hostname": "synology",
					"os": "linux",
					"addresses": ["100.64.0.1"],
					"clientVersion": "1.82.0",
					"connectedToControl": true,
					"enabledRoutes": ["192.168.31.0/24"]
				},
				{
					"id": "2",
					"nodeId": "n2",
					"name": "laptop.example.ts.net",
					"hostname": "macbook",
					"os": "macOS",
					"addresses": ["100.64.0.2"],
					"connectedToControl": false,
					"lastSeen": "2026-12-30T10:00:00Z"
				}
			]
		}`))
	}))
	defer srv.Close()

	client := NewCloudAPIClient(fakeKey, "my-tailnet", "nas", srv.URL)
	status, err := client.Status(context.Background())
	if err != nil {
		t.Fatalf("Status error: %v", err)
	}
	if status.Self.DNSName != "nas.example.ts.net" {
		t.Fatalf("expected self nas, got %+v", status.Self)
	}
	if len(status.Peer) != 1 || status.Peer["n2"].Online {
		t.Fatalf("unexpected peers: %+v", status.Peer)
	}
	if _, err := client.Ping(context.Background(), "100.64.0.2"); !errors.Is(err, ErrLocalOnly) {
		t.Fatalf("expected ErrLocalOnly for Ping, got %v", err)
	}

	// Second immediate call must hit TTL cache instead of hitting upstream again.
	if _, err := client.Status(context.Background()); err != nil {
		t.Fatalf("cached Status error: %v", err)
	}
	if got := hits.Load(); got != 1 {
		t.Fatalf("expected 1 upstream call due to TTL cache, got %d", got)
	}

	// Ensure invalid key error never leaks the secret key.
	bad := NewCloudAPIClient("wrong-secret-xyz", "my-tailnet", "", srv.URL)
	_, err = bad.Status(context.Background())
	if err == nil || strings.Contains(err.Error(), "wrong-secret-xyz") {
		t.Fatalf("expected sanitized auth error, got %v", err)
	}
	if !errors.Is(err, ErrCloudAuth) {
		t.Fatalf("expected ErrCloudAuth, got %v", err)
	}
}
