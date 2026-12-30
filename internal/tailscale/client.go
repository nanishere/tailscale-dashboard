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
	"strings"
	"time"
)

const (
	localAPIHost    = "local-tailscaled.sock"
	maxResponseSize = 4 << 20 // 4 MiB safety cap
)

// LocalAPIClient queries a local tailscaled daemon via its Unix domain socket.
// Only status, ping, and Taildrop file transfer endpoints are exposed.
type LocalAPIClient struct {
	httpClient     *http.Client
	transferClient *http.Client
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
		transferClient: &http.Client{
			Transport: transport,
			Timeout:   0, // Allow large Taildrop streams without artificial cutoffs.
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

type rawFileTarget struct {
	Node struct {
		ID           int64    `json:"ID"`
		StableID     string   `json:"StableID"`
		Name         string   `json:"Name"`
		ComputedName string   `json:"ComputedName"`
		Addresses    []string `json:"Addresses"`
		Online       *bool    `json:"Online"`
		Hostinfo     struct {
			Hostname string `json:"Hostname"`
			OS       string `json:"OS"`
		} `json:"Hostinfo"`
	} `json:"Node"`
	PeerAPIURL string `json:"PeerAPIURL"`
}

// FileTargets calls GET /localapi/v0/file-targets and returns only online peers supporting Taildrop.
func (c *LocalAPIClient) FileTargets(ctx context.Context) ([]FileTarget, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+localAPIHost+"/localapi/v0/file-targets", nil)
	if err != nil {
		return nil, err
	}
	req.Host = localAPIHost

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, errors.New("tailscaled file targets unavailable")
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("tailscaled file targets returned HTTP %d", resp.StatusCode)
	}

	var raw []rawFileTarget
	dec := json.NewDecoder(io.LimitReader(resp.Body, maxResponseSize))
	if err := dec.Decode(&raw); err != nil {
		return nil, errors.New("failed to decode file targets")
	}

	targets := make([]FileTarget, 0, len(raw))
	for _, rt := range raw {
		online := rt.Node.Online != nil && *rt.Node.Online
		if !online || strings.TrimSpace(rt.PeerAPIURL) == "" {
			continue
		}
		id := strings.TrimSpace(rt.Node.StableID)
		if id == "" && rt.Node.ID > 0 {
			id = fmt.Sprintf("%d", rt.Node.ID)
		}
		if id == "" {
			continue
		}
		dnsName := strings.TrimSuffix(strings.TrimSpace(rt.Node.Name), ".")
		// Prefer Tailscale Machine Name (ComputedName / DNS first label) over raw OS Hostinfo.Hostname.
		host := strings.TrimSpace(rt.Node.ComputedName)
		if host == "" && dnsName != "" {
			if idx := strings.IndexByte(dnsName, '.'); idx > 0 {
				host = dnsName[:idx]
			} else {
				host = dnsName
			}
		}
		if host == "" {
			host = strings.TrimSpace(rt.Node.Hostinfo.Hostname)
		}
		targets = append(targets, FileTarget{
			ID:       id,
			HostName: host,
			DNSName:  dnsName,
			IP:       firstPrefixIPv4(rt.Node.Addresses),
			OS:       strings.TrimSpace(rt.Node.Hostinfo.OS),
			Online:   true,
		})
	}
	return targets, nil
}

// PutFile streams a file to a tailnet peer via PUT /localapi/v0/file-put/<targetID>/<filename>.
func (c *LocalAPIClient) PutFile(ctx context.Context, targetID, filename string, body io.Reader, size int64) error {
	escapedTarget := url.PathEscape(targetID)
	escapedName := url.PathEscape(filename)
	reqURL := "http://" + localAPIHost + "/localapi/v0/file-put/" + escapedTarget + "/" + escapedName

	req, err := http.NewRequestWithContext(ctx, http.MethodPut, reqURL, body)
	if err != nil {
		return err
	}
	req.Host = localAPIHost
	if size >= 0 {
		req.ContentLength = size
	}

	resp, err := c.transferClient.Do(req)
	if err != nil {
		return errors.New("taildrop send failed")
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("taildrop send returned HTTP %d", resp.StatusCode)
	}
	return nil
}

// WaitingFiles lists files currently waiting in the local Taildrop inbox.
func (c *LocalAPIClient) WaitingFiles(ctx context.Context) ([]WaitingFile, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+localAPIHost+"/localapi/v0/files/", nil)
	if err != nil {
		return nil, err
	}
	req.Host = localAPIHost

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, errors.New("taildrop inbox unavailable")
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("taildrop inbox returned HTTP %d", resp.StatusCode)
	}

	var raw []struct {
		Name string `json:"Name"`
		Size int64  `json:"Size"`
	}
	dec := json.NewDecoder(io.LimitReader(resp.Body, maxResponseSize))
	if err := dec.Decode(&raw); err != nil {
		return nil, errors.New("failed to decode waiting files")
	}

	files := make([]WaitingFile, 0, len(raw))
	for _, f := range raw {
		if strings.TrimSpace(f.Name) == "" {
			continue
		}
		files = append(files, WaitingFile{
			Name: f.Name,
			Size: f.Size,
		})
	}
	return files, nil
}

// GetWaitingFile streams a waiting file from GET /localapi/v0/files/<name>.
func (c *LocalAPIClient) GetWaitingFile(ctx context.Context, name string) (io.ReadCloser, int64, error) {
	reqURL := "http://" + localAPIHost + "/localapi/v0/files/" + url.PathEscape(name)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, reqURL, nil)
	if err != nil {
		return nil, 0, err
	}
	req.Host = localAPIHost

	resp, err := c.transferClient.Do(req)
	if err != nil {
		return nil, 0, errors.New("taildrop download failed")
	}
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		return nil, 0, fmt.Errorf("taildrop download returned HTTP %d", resp.StatusCode)
	}
	return resp.Body, resp.ContentLength, nil
}

// DeleteWaitingFile removes a waiting file via DELETE /localapi/v0/files/<name>.
func (c *LocalAPIClient) DeleteWaitingFile(ctx context.Context, name string) error {
	reqURL := "http://" + localAPIHost + "/localapi/v0/files/" + url.PathEscape(name)
	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, reqURL, nil)
	if err != nil {
		return err
	}
	req.Host = localAPIHost

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return errors.New("taildrop delete failed")
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("taildrop delete returned HTTP %d", resp.StatusCode)
	}
	return nil
}

// DERPMap calls read-only GET /localapi/v0/derpmap to discover custom ACL STUN/DERP regions.
func (c *LocalAPIClient) DERPMap(ctx context.Context) (*DERPMapResponse, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+localAPIHost+"/localapi/v0/derpmap", nil)
	if err != nil {
		return nil, err
	}
	req.Host = localAPIHost

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, errors.New("tailscaled derpmap unavailable")
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("tailscaled derpmap returned HTTP %d", resp.StatusCode)
	}

	var dm DERPMapResponse
	dec := json.NewDecoder(io.LimitReader(resp.Body, maxResponseSize))
	if err := dec.Decode(&dm); err != nil {
		return nil, errors.New("failed to decode derpmap")
	}
	return &dm, nil
}

func firstPrefixIPv4(addrs []string) string {
	for _, raw := range addrs {
		s := strings.TrimSpace(raw)
		if p, err := netip.ParsePrefix(s); err == nil && p.Addr().Is4() {
			return p.Addr().String()
		}
		if a, err := netip.ParseAddr(s); err == nil && a.Is4() {
			return a.String()
		}
	}
	return ""
}
