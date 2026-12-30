package httpapi

import (
	"encoding/json"
	"io/fs"
	"net/http"
	"strings"

	"tailscale-dashboard/internal/service"
)

// Server exposes the strictly read-only HTTP API and embedded SPA assets.
type Server struct {
	agg     *service.Aggregator
	static  http.Handler
	mux     *http.ServeMux
	webRoot fs.FS
}

// NewServer constructs an HTTP server handler with security headers and static asset fallback.
func NewServer(agg *service.Aggregator, webRoot fs.FS) *Server {
	s := &Server{
		agg:     agg,
		static:  http.FileServer(http.FS(webRoot)),
		mux:     http.NewServeMux(),
		webRoot: webRoot,
	}

	s.mux.HandleFunc("GET /healthz", s.handleHealth)
	s.mux.HandleFunc("GET /api/dashboard", s.handleDashboard)
	s.mux.HandleFunc("POST /api/ping", s.handlePingAll)
	s.mux.HandleFunc("GET /", s.handleStatic)

	return s
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Frame-Options", "SAMEORIGIN")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Permissions-Policy", "geolocation=(), camera=(), microphone=()")
	s.mux.ServeHTTP(w, r)
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleDashboard(w http.ResponseWriter, r *http.Request) {
	view, err := s.agg.GetDashboard(r.Context())
	if err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{
			"error": "无法读取本机 Tailscale 状态，请检查 tailscaled 是否运行及 socket 权限。",
		})
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, view)
}

func (s *Server) handlePingAll(w http.ResponseWriter, r *http.Request) {
	view, err := s.agg.TriggerPingAll(r.Context())
	if err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{
			"error": "测速暂不可用，请确认 tailscaled 正在运行。",
		})
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, view)
}

func (s *Server) handleStatic(w http.ResponseWriter, r *http.Request) {
	reqPath := strings.TrimPrefix(r.URL.Path, "/")
	if reqPath == "" {
		w.Header().Set("Cache-Control", "no-cache")
		s.static.ServeHTTP(w, r)
		return
	}

	if _, err := fs.Stat(s.webRoot, reqPath); err != nil {
		if strings.HasPrefix(r.URL.Path, "/api/") {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "not found"})
			return
		}
		// SPA fallback to index.html
		r.URL.Path = "/"
		w.Header().Set("Cache-Control", "no-cache")
		s.static.ServeHTTP(w, r)
		return
	}

	if strings.HasSuffix(reqPath, ".html") {
		w.Header().Set("Cache-Control", "no-cache")
	} else {
		w.Header().Set("Cache-Control", "public, max-age=300")
	}
	s.static.ServeHTTP(w, r)
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
