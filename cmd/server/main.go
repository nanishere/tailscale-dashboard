package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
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

	var (
		client tailscale.Client
		mode   string
	)

	if mockEnabled || mockFile != "" {
		mc, err := tailscale.NewMockClient(mockFile, mock.SampleStatusJSON)
		if err != nil {
			log.Fatalf("failed to load mock status: %v", err)
		}
		client = mc
		mode = "mock"
		log.Printf("tailscale-dashboard starting in mock mode on %s", listenAddr)
	} else {
		client = tailscale.NewLocalAPIClient(socketPath)
		mode = "live"
		log.Printf("tailscale-dashboard starting in read-only live mode on %s", listenAddr)
	}

	agg := service.NewAggregator(client, mode)
	handler := httpapi.NewServer(agg, web.FS())

	srv := &http.Server{
		Addr:              listenAddr,
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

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
