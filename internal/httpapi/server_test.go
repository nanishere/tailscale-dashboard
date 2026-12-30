package httpapi

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"

	"tailscale-dashboard/internal/service"
	"tailscale-dashboard/internal/tailscale"
	"tailscale-dashboard/mock"
)

func TestDashboardAndSecurityHeaders(t *testing.T) {
	mc, err := tailscale.NewMockClient("", mock.SampleStatusJSON)
	if err != nil {
		t.Fatalf("mock init failed: %v", err)
	}
	agg := service.NewAggregator(mc, "mock")
	files := service.NewFileService(mc, service.DefaultMaxUploadBytes, "")
	stun := service.NewSTUNService(mc, true)
	staticFS := fstest.MapFS{
		"index.html": &fstest.MapFile{Data: []byte("<!doctype html><title>test</title>")},
	}
	srv := NewServer(agg, files, stun, staticFS)

	req := httptest.NewRequest(http.MethodGet, "/api/dashboard", nil)
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
	if rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("missing nosniff header")
	}
	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("missing no-store header")
	}

	body := rec.Body.String()
	for _, forbidden := range []string{"tailscaled.sock", "AuthURL", "MachineKey", "NodeKey"} {
		if strings.Contains(body, forbidden) {
			t.Fatalf("response leaked sensitive token %q", forbidden)
		}
	}

	var parsed service.DashboardView
	if err := json.Unmarshal(rec.Body.Bytes(), &parsed); err != nil {
		t.Fatalf("invalid json: %v", err)
	}
	if parsed.Self.IP != "100.68.222.73" {
		t.Fatalf("unexpected self IP: %q", parsed.Self.IP)
	}

	// SPA fallback serves index.html
	spaReq := httptest.NewRequest(http.MethodGet, "/topology", nil)
	spaRec := httptest.NewRecorder()
	srv.ServeHTTP(spaRec, spaReq)
	if spaRec.Code != http.StatusOK || !strings.Contains(spaRec.Body.String(), "<title>test</title>") {
		t.Fatalf("SPA fallback failed: %d %s", spaRec.Code, spaRec.Body.String())
	}
}
