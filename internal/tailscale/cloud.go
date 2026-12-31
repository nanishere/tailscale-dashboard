package tailscale

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	defaultCloudBaseURL = "https://api.tailscale.com"
	cloudCacheTTL       = 15 * time.Second
)

var (
	// ErrCloudAuth indicates invalid or rejected Cloud API credentials.
	ErrCloudAuth = errors.New("tailscale cloud API rejected credentials")
	// ErrCloudRateLimited indicates the Cloud API returned HTTP 429.
	ErrCloudRateLimited = errors.New("tailscale cloud API rate limited")
)

// CloudAPIClient queries the Tailscale Cloud API v2 using an API key (read-only).
// Local-only capabilities (live throughput, disco ping, Taildrop, DERPMap STUN probe) return ErrLocalOnly.
type CloudAPIClient struct {
	apiKey     string
	tailnet    string
	baseURL    string
	selfHint   string
	cacheTTL   time.Duration
	httpClient *http.Client

	mu           sync.Mutex
	cached       *StatusResponse
	cachedAt     time.Time
	backoffUntil time.Time
}

// NewCloudAPIClient constructs a read-only Cloud API v2 client with TTL caching.
func NewCloudAPIClient(apiKey, tailnet, selfHint, baseURL string) *CloudAPIClient {
	if strings.TrimSpace(tailnet) == "" {
		tailnet = "-"
	}
	if strings.TrimSpace(baseURL) == "" {
		baseURL = defaultCloudBaseURL
	}
	return &CloudAPIClient{
		apiKey:   strings.TrimSpace(apiKey),
		tailnet:  strings.TrimSpace(tailnet),
		baseURL:  strings.TrimRight(strings.TrimSpace(baseURL), "/"),
		selfHint: strings.TrimSpace(selfHint),
		cacheTTL: cloudCacheTTL,
		httpClient: &http.Client{
			Timeout: 10 * time.Second,
		},
	}
}

type cloudDevicesResponse struct {
	Devices []cloudDevice `json:"devices"`
}

type cloudDevice struct {
	ID                 string   `json:"id"`
	NodeID             string   `json:"nodeId"`
	Name               string   `json:"name"`
	Hostname           string   `json:"hostname"`
	OS                 string   `json:"os"`
	Addresses          []string `json:"addresses"`
	ClientVersion      string   `json:"clientVersion"`
	ConnectedToControl bool     `json:"connectedToControl"`
	LastSeen           string   `json:"lastSeen"`
	EnabledRoutes      []string `json:"enabledRoutes"`
	AdvertisedRoutes   []string `json:"advertisedRoutes"`
	Tags               []string `json:"tags"`
}

// Status calls GET /api/v2/tailnet/{tailnet}/devices?fields=all with TTL caching,
// single-flight mutex serialization, and HTTP 429 backoff.
// Credentials are never included in returned errors.
func (c *CloudAPIClient) Status(ctx context.Context) (*StatusResponse, error) {
	if c.apiKey == "" {
		return nil, ErrCloudAuth
	}

	c.mu.Lock()
	defer c.mu.Unlock()

	now := time.Now()
	if c.cached != nil && now.Sub(c.cachedAt) < c.cacheTTL {
		return cloneStatus(c.cached), nil
	}
	if now.Before(c.backoffUntil) {
		if c.cached != nil {
			return cloneStatus(c.cached), nil
		}
		return nil, ErrCloudRateLimited
	}

	reqURL := fmt.Sprintf("%s/api/v2/tailnet/%s/devices?fields=all", c.baseURL, url.PathEscape(c.tailnet))
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, reqURL, nil)
	if err != nil {
		return nil, errors.New("failed to construct cloud API request")
	}
	req.Header.Set("Authorization", "Bearer "+c.apiKey)
	req.Header.Set("Accept", "application/json")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		if c.cached != nil {
			return cloneStatus(c.cached), nil
		}
		return nil, errors.New("tailscale cloud API unreachable")
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return nil, ErrCloudAuth
	}
	if resp.StatusCode == http.StatusTooManyRequests {
		wait := 30 * time.Second
		if ra := strings.TrimSpace(resp.Header.Get("Retry-After")); ra != "" {
			if sec, err := strconv.Atoi(ra); err == nil && sec > 0 && sec <= 300 {
				wait = time.Duration(sec) * time.Second
			}
		}
		c.backoffUntil = time.Now().Add(wait)
		if c.cached != nil {
			return cloneStatus(c.cached), nil
		}
		return nil, ErrCloudRateLimited
	}
	if resp.StatusCode != http.StatusOK {
		if c.cached != nil {
			return cloneStatus(c.cached), nil
		}
		return nil, fmt.Errorf("tailscale cloud API returned HTTP %d", resp.StatusCode)
	}

	var raw cloudDevicesResponse
	dec := json.NewDecoder(io.LimitReader(resp.Body, maxResponseSize))
	if err := dec.Decode(&raw); err != nil {
		return nil, errors.New("failed to decode tailscale cloud API response")
	}

	status := &StatusResponse{
		BackendState: "Running",
		Peer:         make(map[string]PeerStatus, len(raw.Devices)),
	}

	if len(raw.Devices) == 0 {
		return status, nil
	}

	selfIdx := 0
	if c.selfHint != "" {
		hint := strings.ToLower(c.selfHint)
		for i, d := range raw.Devices {
			if strings.EqualFold(d.Hostname, hint) || strings.HasPrefix(strings.ToLower(d.Name), hint+".") || strings.EqualFold(d.Name, hint) {
				selfIdx = i
				break
			}
		}
	}

	for i, d := range raw.Devices {
		id := strings.TrimSpace(d.NodeID)
		if id == "" {
			id = strings.TrimSpace(d.ID)
		}
		if id == "" {
			id = fmt.Sprintf("cloud-%d", i)
		}

		var lastSeen time.Time
		if d.LastSeen != "" {
			if t, err := time.Parse(time.RFC3339, d.LastSeen); err == nil {
				lastSeen = t.UTC()
			}
		}

		routes := d.EnabledRoutes
		if len(routes) == 0 {
			routes = d.AdvertisedRoutes
		}

		exitOption := false
		for _, r := range routes {
			if r == "0.0.0.0/0" || r == "::/0" {
				exitOption = true
				break
			}
		}

		ps := PeerStatus{
			ID:             id,
			HostName:       strings.TrimSpace(d.Hostname),
			DNSName:        strings.TrimSpace(d.Name),
			OS:             strings.TrimSpace(d.OS),
			TailscaleIPs:   append([]string(nil), d.Addresses...),
			AllowedIPs:     append([]string(nil), routes...),
			LastSeen:       lastSeen,
			Online:         d.ConnectedToControl,
			Active:         d.ConnectedToControl,
			ExitNodeOption: exitOption,
			Tags:           append([]string(nil), d.Tags...),
		}

		if i == selfIdx {
			status.Self = ps
			status.Version = strings.TrimSpace(d.ClientVersion)
		} else {
			status.Peer[id] = ps
		}
	}

	if status.Self.DNSName != "" {
		if dot := strings.IndexByte(status.Self.DNSName, '.'); dot > 0 {
			suffix := strings.TrimSuffix(status.Self.DNSName[dot+1:], ".")
			if suffix != "" {
				status.CurrentTailnet = &TailnetInfo{
					Name:            suffix,
					MagicDNSSuffix:  suffix,
					MagicDNSEnabled: true,
				}
			}
		}
	}

	c.cached = status
	c.cachedAt = time.Now()
	c.backoffUntil = time.Time{}
	return cloneStatus(status), nil
}

func cloneStatus(src *StatusResponse) *StatusResponse {
	if src == nil {
		return nil
	}
	cp := *src
	if src.Health != nil {
		cp.Health = append([]string(nil), src.Health...)
	}
	if src.CurrentTailnet != nil {
		t := *src.CurrentTailnet
		cp.CurrentTailnet = &t
	}
	cp.Peer = make(map[string]PeerStatus, len(src.Peer))
	for k, v := range src.Peer {
		cp.Peer[k] = v
	}
	return &cp
}

func (c *CloudAPIClient) Ping(_ context.Context, _ string) (*PingResult, error) {
	return nil, ErrLocalOnly
}

func (c *CloudAPIClient) FileTargets(_ context.Context) ([]FileTarget, error) {
	return nil, ErrLocalOnly
}

func (c *CloudAPIClient) PutFile(_ context.Context, _, _ string, _ io.Reader, _ int64) error {
	return ErrLocalOnly
}

func (c *CloudAPIClient) WaitingFiles(_ context.Context) ([]WaitingFile, error) {
	return nil, ErrLocalOnly
}

func (c *CloudAPIClient) GetWaitingFile(_ context.Context, _ string) (io.ReadCloser, int64, error) {
	return nil, 0, ErrLocalOnly
}

func (c *CloudAPIClient) DeleteWaitingFile(_ context.Context, _ string) error {
	return ErrLocalOnly
}

func (c *CloudAPIClient) DERPMap(_ context.Context) (*DERPMapResponse, error) {
	return nil, ErrLocalOnly
}
