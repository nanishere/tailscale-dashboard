package tailscale

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"time"
)

const (
	localAPIHost    = "local-tailscaled.sock"
	maxResponseSize = 4 << 20 // 4 MiB safety cap
)

// LocalAPIClient queries a local tailscaled daemon via its Unix domain socket.
// Only read-only status and ping endpoints are exposed.
type LocalAPIClient struct {
	httpClient *http.Client
}

// NewLocalAPIClient creates a LocalAPI client bound to the given Unix socket path.
func NewLocalAPIClient(socketPath string) *LocalAPIClient {
	dialer := &net.Dialer{Timeout: 3 * time.Second}
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dialer.DialContext(ctx, "unix", socketPath)
		},
		MaxIdleConns:       8,
		IdleConnTimeout:    30 * time.Second,
		DisableCompression: true,
	}
	return &LocalAPIClient{
		httpClient: &http.Client{
			Transport: transport,
			Timeout:   6 * time.Second,
		},
	}
}

// Status calls GET /localapi/v0/status on the local tailscaled socket.
func (c *LocalAPIClient) Status(ctx context.Context) (*StatusResponse, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+localAPIHost+"/localapi/v0/status", nil)
	if err != nil {
		return nil, err
	}
	req.Host = localAPIHost

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, errors.New("tailscaled status unavailable")
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("tailscaled status returned HTTP %d", resp.StatusCode)
	}

	var status StatusResponse
	dec := json.NewDecoder(io.LimitReader(resp.Body, maxResponseSize))
	if err := dec.Decode(&status); err != nil {
		return nil, errors.New("failed to decode tailscaled status")
	}
	return &status, nil
}

// Ping calls POST /localapi/v0/ping?ip=<ip>&type=disco with a strict timeout.
func (c *LocalAPIClient) Ping(ctx context.Context, ip string) (*PingResult, error) {
	addr, err := netip.ParseAddr(ip)
	if err != nil {
		return nil, errors.New("invalid peer IP")
	}

	pingCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()

	q := url.Values{}
	q.Set("ip", addr.String())
	q.Set("type", "disco")

	reqURL := "http://" + localAPIHost + "/localapi/v0/ping?" + q.Encode()
	req, err := http.NewRequestWithContext(pingCtx, http.MethodPost, reqURL, nil)
	if err != nil {
		return nil, err
	}
	req.Host = localAPIHost

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, errors.New("ping timeout or unreachable")
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("tailscaled ping returned HTTP %d", resp.StatusCode)
	}

	var res PingResult
	dec := json.NewDecoder(io.LimitReader(resp.Body, 1<<20))
	if err := dec.Decode(&res); err != nil {
		return nil, errors.New("failed to decode ping response")
	}
	return &res, nil
}
