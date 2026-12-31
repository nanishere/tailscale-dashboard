package httpapi

import (
	"bytes"
	"encoding/json"
	"mime/multipart"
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
	events := service.NewEventLog(20)
	events.Add("info", "system", "booted")
	caps := service.Capabilities{LiveTraffic: true, Ping: true, Taildrop: true, STUN: true}
	agg := service.NewAggregator(mc, "mock", caps, events)
	files := service.NewFileService(mc, service.DefaultMaxUploadBytes, "", events)
	stun := service.NewSTUNService(mc, true, events)
	staticFS := fstest.MapFS{
		"index.html": &fstest.MapFile{Data: []byte("<!doctype html><title>test</title>")},
	}
	srv := NewServer(agg, files, stun, events, "mock", staticFS)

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

	// Verify multipart file part BEFORE targetId succeeds.
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	fw, err := mw.CreateFormFile("file", "reverse-order.txt")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = fw.Write([]byte("hello"))
	_ = mw.WriteField("targetId", "peer-macbook")
	_ = mw.Close()

	upReq := httptest.NewRequest(http.MethodPost, "/api/files/send", &buf)
	upReq.Header.Set("Content-Type", mw.FormDataContentType())
	upRec := httptest.NewRecorder()
	srv.ServeHTTP(upRec, upReq)
	if upRec.Code != http.StatusOK {
		t.Fatalf("reversed multipart upload failed: %d %s", upRec.Code, upRec.Body.String())
	}
}
