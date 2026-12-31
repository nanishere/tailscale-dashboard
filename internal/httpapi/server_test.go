package httpapi

import (
	"bytes"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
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

	// Verify single-peer ping endpoint (ok + 404).
	pReq := httptest.NewRequest(http.MethodPost, "/api/ping?id="+url.QueryEscape(parsed.Peers[0].ID), nil)
	pRec := httptest.NewRecorder()
	srv.ServeHTTP(pRec, pReq)
	if pRec.Code != http.StatusOK {
		t.Fatalf("single peer ping failed: %d %s", pRec.Code, pRec.Body.String())
	}
	pMissing := httptest.NewRequest(http.MethodPost, "/api/ping?id=does-not-exist", nil)
	pMissingRec := httptest.NewRecorder()
	srv.ServeHTTP(pMissingRec, pMissing)
	if pMissingRec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown peer, got %d", pMissingRec.Code)
	}

	// Verify single-STUN probe endpoint (ok + 404).
	sListReq := httptest.NewRequest(http.MethodGet, "/api/stun", nil)
	sListRec := httptest.NewRecorder()
	srv.ServeHTTP(sListRec, sListReq)
	var stunList service.STUNListView
	if err := json.Unmarshal(sListRec.Body.Bytes(), &stunList); err != nil || len(stunList.Nodes) == 0 {
		t.Fatalf("expected mock stun nodes, got %+v err=%v", stunList, err)
	}
	sReq := httptest.NewRequest(http.MethodPost, "/api/stun/probe?key="+url.QueryEscape(stunList.Nodes[0].Key), nil)
	sRec := httptest.NewRecorder()
	srv.ServeHTTP(sRec, sReq)
	if sRec.Code != http.StatusOK {
		t.Fatalf("single stun probe failed: %d %s", sRec.Code, sRec.Body.String())
	}
	sMissing := httptest.NewRequest(http.MethodPost, "/api/stun/probe?key=missing", nil)
	sMissingRec := httptest.NewRecorder()
	srv.ServeHTTP(sMissingRec, sMissing)
	if sMissingRec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown stun node, got %d", sMissingRec.Code)
	}

	// Verify shared pingPrefs PUT/GET sync via /api/prefs and /api/dashboard.
	putBody := strings.NewReader(`{"mode":"manual","value":60,"unit":"s"}`)
	putReq := httptest.NewRequest(http.MethodPut, "/api/prefs", putBody)
	putRec := httptest.NewRecorder()
	srv.ServeHTTP(putRec, putReq)
	if putRec.Code != http.StatusOK {
		t.Fatalf("PUT /api/prefs failed: %d %s", putRec.Code, putRec.Body.String())
	}

	getPrefsReq := httptest.NewRequest(http.MethodGet, "/api/prefs", nil)
	getPrefsRec := httptest.NewRecorder()
	srv.ServeHTTP(getPrefsRec, getPrefsReq)
	var prefsResp struct {
		PingPrefs service.PingPrefs `json:"pingPrefs"`
	}
	if err := json.Unmarshal(getPrefsRec.Body.Bytes(), &prefsResp); err != nil {
		t.Fatalf("invalid prefs json: %v", err)
	}
	if prefsResp.PingPrefs.Mode != "manual" {
		t.Fatalf("expected manual mode from GET /api/prefs, got %+v", prefsResp.PingPrefs)
	}

	dashReq2 := httptest.NewRequest(http.MethodGet, "/api/dashboard", nil)
	dashRec2 := httptest.NewRecorder()
	srv.ServeHTTP(dashRec2, dashReq2)
	var parsed2 service.DashboardView
	if err := json.Unmarshal(dashRec2.Body.Bytes(), &parsed2); err != nil {
		t.Fatalf("invalid dashboard json: %v", err)
	}
	if parsed2.PingPrefs.Mode != "manual" {
		t.Fatalf("expected manual mode from /api/dashboard, got %+v", parsed2.PingPrefs)
	}
}
