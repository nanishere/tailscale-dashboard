package httpapi

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"strings"

	"tailscale-dashboard/internal/service"
	"tailscale-dashboard/internal/tailscale"
)

// Server exposes the dashboard read-only API, optional Taildrop file endpoints, STUN endpoints, logs, and embedded SPA assets.
type Server struct {
	agg     *service.Aggregator
	files   *service.FileService
	stun    *service.STUNService
	events  *service.EventLog
	mode    string
	static  http.Handler
	mux     *http.ServeMux
	webRoot fs.FS
}

// NewServer constructs an HTTP server handler with security headers and static asset fallback.
func NewServer(agg *service.Aggregator, files *service.FileService, stun *service.STUNService, events *service.EventLog, mode string, webRoot fs.FS) *Server {
	s := &Server{
		agg:     agg,
		files:   files,
		stun:    stun,
		events:  events,
		mode:    mode,
		static:  http.FileServer(http.FS(webRoot)),
		mux:     http.NewServeMux(),
		webRoot: webRoot,
	}

	s.mux.HandleFunc("GET /healthz", s.handleHealth)
	s.mux.HandleFunc("GET /api/dashboard", s.handleDashboard)
	s.mux.HandleFunc("POST /api/ping", s.handlePingAll)
	s.mux.HandleFunc("GET /api/prefs", s.handleGetPrefs)
	s.mux.HandleFunc("PUT /api/prefs", s.handleSetPrefs)
	s.mux.HandleFunc("GET /api/logs", s.handleLogs)

	if stun != nil {
		s.mux.HandleFunc("GET /api/stun", s.handleSTUNList)
		s.mux.HandleFunc("POST /api/stun/probe", s.handleSTUNProbe)
	}

	if files != nil {
		s.mux.HandleFunc("GET /api/files/targets", s.handleFileTargets)
		s.mux.HandleFunc("GET /api/files/inbox", s.handleFileInbox)
		s.mux.HandleFunc("POST /api/files/send", s.handleFileSend)
		s.mux.HandleFunc("GET /api/files/download/{name}", s.handleFileDownload)
		s.mux.HandleFunc("POST /api/files/save/{name}", s.handleFileSave)
	}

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
		if s.mode == "cloud" {
			switch {
			case errors.Is(err, tailscale.ErrCloudAuth):
				writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "Tailscale 云端 API Key 无效或已过期，请检查 TS_API_KEY。"})
			case errors.Is(err, tailscale.ErrCloudRateLimited):
				writeJSON(w, http.StatusTooManyRequests, map[string]any{"error": "Tailscale 云端 API 请求过于频繁，请稍后再试。"})
			default:
				writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "无法连接 Tailscale 云端 API，请检查网络或 TS_TAILNET 配置。"})
			}
			return
		}
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{
			"error": "无法读取本机 Tailscale 状态，请检查 tailscaled 是否运行及 socket 目录权限。",
		})
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, view)
}

func (s *Server) handlePingAll(w http.ResponseWriter, r *http.Request) {
	var (
		view *service.DashboardView
		err  error
	)
	if id := strings.TrimSpace(r.URL.Query().Get("id")); id != "" {
		view, err = s.agg.TriggerPingOne(r.Context(), id)
		if errors.Is(err, service.ErrPeerNotFound) {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "未找到该设备。"})
			return
		}
	} else {
		view, err = s.agg.TriggerPingAll(r.Context())
	}
	if err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{
			"error": "测速暂不可用，请确认 tailscaled 正在运行。",
		})
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, view)
}

func (s *Server) handleGetPrefs(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]any{"pingPrefs": s.agg.GetPingPrefs()})
}

func (s *Server) handleSetPrefs(w http.ResponseWriter, r *http.Request) {
	var req service.PingPrefs
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "测速策略参数无效。"})
		return
	}
	updated := s.agg.SetPingPrefs(req)
	if s.events != nil {
		if updated.Mode == "manual" {
			s.events.Add("info", "system", "测速策略已更新为手动测速")
		} else {
			s.events.Add("info", "system", fmt.Sprintf("测速策略已更新为每 %d %s 自动测速", updated.Value, updated.Unit))
		}
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]any{"pingPrefs": updated})
}

func (s *Server) handleLogs(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	entries := s.events.List(q.Get("category"), q.Get("q"))
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]any{"events": entries})
}

func (s *Server) handleSTUNList(w http.ResponseWriter, r *http.Request) {
	view, err := s.stun.GetNodes(r.Context())
	if err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{
			"error": "无法读取 ACL 自定义 STUN/DERP 列表。",
		})
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, view)
}

func (s *Server) handleSTUNProbe(w http.ResponseWriter, r *http.Request) {
	var (
		view *service.STUNListView
		err  error
	)
	if key := strings.TrimSpace(r.URL.Query().Get("key")); key != "" {
		view, err = s.stun.ProbeOne(r.Context(), key)
		if errors.Is(err, service.ErrSTUNNotFound) {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "未找到该 STUN/DERP 节点。"})
			return
		}
	} else {
		view, err = s.stun.ProbeAll(r.Context())
	}
	if err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{
			"error": "STUN 探测失败，请确认 tailscaled 正在运行。",
		})
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, view)
}

func (s *Server) handleFileTargets(w http.ResponseWriter, r *http.Request) {
	targets, err := s.files.Targets(r.Context())
	if err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{
			"error": "无法获取可接收 Taildrop 的设备列表。",
		})
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]any{"targets": targets})
}

func (s *Server) handleFileInbox(w http.ResponseWriter, r *http.Request) {
	view, err := s.files.Inbox(r.Context())
	if err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{
			"error": "无法读取 Taildrop 收件箱。",
		})
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, view)
}

func (s *Server) handleFileSend(w http.ResponseWriter, r *http.Request) {
	// Allow multipart overhead (1 MiB) beyond the single-file limit.
	maxBody := s.files.MaxUploadBytes() + (1 << 20)
	r.Body = http.MaxBytesReader(w, r.Body, maxBody)

	mr, err := r.MultipartReader()
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求格式无效，需要 multipart/form-data。"})
		return
	}

	var (
		targetID  string
		sentName  string
		sentSize  int64
		stagedTmp *os.File
		cleanup   func()
	)
	defer func() {
		if cleanup != nil {
			cleanup()
		}
	}()

	for {
		part, err := mr.NextPart()
		if err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			var maxErr *http.MaxBytesError
			if errors.As(err, &maxErr) {
				writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"error": "文件超过大小上限。"})
				return
			}
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "读取上传内容失败。"})
			return
		}

		name := part.FormName()
		if name == "targetId" {
			b, err := io.ReadAll(io.LimitReader(part, 256))
			_ = part.Close()
			if err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]any{"error": "读取目标设备字段失败。"})
				return
			}
			targetID = strings.TrimSpace(string(b))
			continue
		}

		if name == "file" {
			if stagedTmp != nil {
				_ = part.Close()
				writeJSON(w, http.StatusBadRequest, map[string]any{"error": "单次请求仅支持发送一个文件。"})
				return
			}
			sentName, stagedTmp, sentSize, cleanup, err = s.files.StageUpload(part.FileName(), part)
			_ = part.Close()
			if err != nil {
				switch {
				case errors.Is(err, service.ErrInvalidFilename):
					writeJSON(w, http.StatusBadRequest, map[string]any{"error": "文件名不合法。"})
				case errors.Is(err, service.ErrFileTooLarge):
					writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"error": "文件超过大小上限。"})
				case errors.Is(err, service.ErrUploadBusy):
					writeJSON(w, http.StatusTooManyRequests, map[string]any{"error": "当前同时上传任务过多，请稍后再试。"})
				default:
					writeJSON(w, http.StatusInsufficientStorage, map[string]any{"error": "临时目录空间不足或无法写入，请检查 /tmp 挂载。"})
				}
				return
			}
			continue
		}
		_ = part.Close()
	}

	if stagedTmp == nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请先选择要发送的文件。"})
		return
	}

	if err := s.files.SendStaged(r.Context(), targetID, sentName, stagedTmp, sentSize); err != nil {
		switch {
		case errors.Is(err, service.ErrInvalidTarget):
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "目标设备离线或不在当前 tailnet 内。"})
		default:
			writeJSON(w, http.StatusBadGateway, map[string]any{"error": "Taildrop 发送失败，请确认目标设备已开启文件接收。"})
		}
		return
	}

	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"filename": sentName,
		"size":     sentSize,
	})
}

func (s *Server) handleFileDownload(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	err := s.files.DownloadWaitingFile(r.Context(), name, w)
	if err != nil {
		// If headers were already written during streaming, we can't send JSON.
		if w.Header().Get("Content-Disposition") != "" {
			return
		}
		switch {
		case errors.Is(err, service.ErrInvalidFilename):
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "文件名不合法。"})
		case errors.Is(err, service.ErrFileNotFound):
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "待接收文件不存在或已被取走。"})
		default:
			writeJSON(w, http.StatusBadGateway, map[string]any{"error": "下载待接收文件失败。"})
		}
	}
}

func (s *Server) handleFileSave(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	savedAs, err := s.files.SaveWaitingFile(r.Context(), name)
	if err != nil {
		switch {
		case errors.Is(err, service.ErrSaveDisabled):
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "未配置 NAS 共享保存目录，该功能默认关闭。"})
		case errors.Is(err, service.ErrInvalidFilename):
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "文件名不合法。"})
		case errors.Is(err, service.ErrFileNotFound):
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "待接收文件不存在或已被取走。"})
		default:
			writeJSON(w, http.StatusBadGateway, map[string]any{"error": "保存到 NAS 目录失败，请检查挂载权限。"})
		}
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"savedAs": savedAs,
	})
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

	w.Header().Set("Cache-Control", "no-cache")
	s.static.ServeHTTP(w, r)
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
