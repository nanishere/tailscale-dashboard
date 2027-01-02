package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"tailscale-dashboard/internal/httpapi"
	"tailscale-dashboard/internal/service"
	"tailscale-dashboard/internal/tailscale"
	"tailscale-dashboard/mock"
	"tailscale-dashboard/web"
)

func main() {
	listenAddr := envOrDefault("LISTEN_ADDR", ":5253")
	socketPath := envOrDefault("TS_SOCKET", "/var/run/tailscale/tailscaled.sock")
	mockEnabled := isTruthy(os.Getenv("TS_MOCK"))
	mockFile := strings.TrimSpace(os.Getenv("TS_MOCK_FILE"))
	apiKey := strings.TrimSpace(os.Getenv("TS_API_KEY"))
	tailnet := envOrDefault("TS_TAILNET", "-")
	selfHint := strings.TrimSpace(os.Getenv("TS_SELF_HOSTNAME"))

	events := service.NewEventLog(200)

	var (
		client  tailscale.Client
		mode    string
		caps    service.Capabilities
		fileSvc *service.FileService
		stunSvc *service.STUNService
	)

	switch {
	case mockEnabled || mockFile != "":
		mc, err := tailscale.NewMockClient(mockFile, mock.SampleStatusJSON)
		if err != nil {
			log.Fatalf("failed to load mock status: %v", err)
		}
		client = mc
		mode = "mock"
		caps = service.Capabilities{LiveTraffic: true, Ping: true, Taildrop: true, STUN: true}
		events.Add("info", "system", "演示模式已启动（内置脱敏数据）")
		events.Add("info", "network", "macbook-pro 已连接（直连 192.168.31.104:41641）")
		events.Add("info", "network", "hk-vps-relay 通过 DERP · hkg 建立中继链路")
		events.Add("warn", "health", "示例告警：pixel-phone 已超过 3 小时未上报心跳")
		events.Add("info", "stun", "已从 ACL derpMap 发现 2 个自定义 STUN 节点")
		log.Printf("tailmesh starting in mock mode on %s", listenAddr)
	case apiKey != "":
		client = tailscale.NewCloudAPIClient(apiKey, tailnet, selfHint, "")
		mode = "cloud"
		caps = service.Capabilities{LiveTraffic: false, Ping: false, Taildrop: false, STUN: false}
		events.Add("info", "system", "云端 API 模式已启动（只读设备视图，已禁用本地 Socket 专属能力）")
		log.Printf("tailmesh starting in cloud API mode on %s", listenAddr)
	default:
		client = tailscale.NewLocalAPIClient(socketPath)
		mode = "live"
		caps = service.Capabilities{LiveTraffic: true, Ping: true, Taildrop: true, STUN: true}
		events.Add("info", "system", "本机 Socket 模式已启动")
		log.Printf("tailmesh starting in local socket mode on %s", listenAddr)
	}

	agg := service.NewAggregator(client, mode, caps, events)
	initialPrefs := service.DefaultPingPrefs()
	prefsConfigured := false
	switch strings.ToLower(strings.TrimSpace(os.Getenv("PING_MODE"))) {
	case "manual":
		initialPrefs.Mode = "manual"
		prefsConfigured = true
	case "auto":
		initialPrefs.Mode = "auto"
		prefsConfigured = true
	}
	if val, unit, ok := service.ParsePingInterval(os.Getenv("PING_INTERVAL")); ok {
		initialPrefs.Value = val
		initialPrefs.Unit = unit
		prefsConfigured = true
	}
	configDir := "/config"
	if v, ok := os.LookupEnv("CONFIG_DIR"); ok {
		configDir = strings.TrimSpace(v)
	}
	prefsPath := ""
	if configDir != "" {
		prefsPath = filepath.Join(configDir, "prefs.json")
	}
	agg.ConfigurePingPrefs(initialPrefs, prefsConfigured, prefsPath)
	if caps.Taildrop {
		maxUploadBytes := envInt64OrDefault("MAX_UPLOAD_BYTES", service.DefaultMaxUploadBytes)
		saveDir := strings.TrimSpace(os.Getenv("TAILDROP_SAVE_DIR"))
		fileSvc = service.NewFileService(client, maxUploadBytes, saveDir, events)
	}
	if caps.STUN {
		stunSvc = service.NewSTUNService(client, mode == "mock", events)
	}
	handler := httpapi.NewServer(agg, fileSvc, stunSvc, events, mode, web.FS())

	srv := &http.Server{
		Addr:              listenAddr,
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	// Keep event logs recording online/offline/health/route transitions even with no open browser tab.
	if mode != "mock" {
		bgInterval := 10 * time.Second
		if mode == "cloud" {
			bgInterval = 60 * time.Second
		}
		go func() {
			ticker := time.NewTicker(bgInterval)
			defer ticker.Stop()
			_, _ = agg.GetDashboard(ctx)
			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					_, _ = agg.GetDashboard(ctx)
				}
			}
		}()
	}

	go func() {
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("http server error: %v", err)
		}
	}()

	<-ctx.Done()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = srv.Shutdown(shutdownCtx)
}

func envOrDefault(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func isTruthy(v string) bool {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

func envInt64OrDefault(key string, fallback int64) int64 {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return fallback
	}
	v, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || v <= 0 {
		return fallback
	}
	return v
}
