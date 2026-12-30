package tailscale

import (
	"context"
	"time"
)

// Client is a strictly read-only interface for querying a local tailscaled daemon.
type Client interface {
	Status(ctx context.Context) (*StatusResponse, error)
	Ping(ctx context.Context, ip string) (*PingResult, error)
}

// StatusResponse mirrors the subset of /localapi/v0/status needed for read-only display.
// Sensitive fields (AuthURL, MachineKey, NodeKey, PublicKey, User tokens, etc.) are intentionally omitted.
type StatusResponse struct {
	Version        string                `json:"Version"`
	BackendState   string                `json:"BackendState"`
	Self           PeerStatus            `json:"Self"`
	Peer           map[string]PeerStatus `json:"Peer"`
	CurrentTailnet *TailnetInfo          `json:"CurrentTailnet,omitempty"`
}

// TailnetInfo contains non-sensitive tailnet display metadata.
type TailnetInfo struct {
	Name            string `json:"Name"`
	MagicDNSSuffix  string `json:"MagicDNSSuffix"`
	MagicDNSEnabled bool   `json:"MagicDNSEnabled"`
}

// PeerStatus mirrors the read-only display fields of a Tailscale node.
type PeerStatus struct {
	ID             string    `json:"ID"`
	HostName       string    `json:"HostName"`
	DNSName        string    `json:"DNSName"`
	OS             string    `json:"OS"`
	TailscaleIPs   []string  `json:"TailscaleIPs"`
	AllowedIPs     []string  `json:"AllowedIPs"`
	CurAddr        string    `json:"CurAddr"`
	Relay          string    `json:"Relay"`
	PeerRelay      string    `json:"PeerRelay,omitempty"`
	RxBytes        int64     `json:"RxBytes"`
	TxBytes        int64     `json:"TxBytes"`
	LastSeen       time.Time `json:"LastSeen"`
	LastHandshake  time.Time `json:"LastHandshake"`
	Online         bool      `json:"Online"`
	Active         bool      `json:"Active"`
	ExitNode       bool      `json:"ExitNode"`
	ExitNodeOption bool      `json:"ExitNodeOption"`
	Tags           []string  `json:"Tags,omitempty"`
}

// PingResult mirrors /localapi/v0/ping response fields.
type PingResult struct {
	IP             string  `json:"IP"`
	NodeIP         string  `json:"NodeIP"`
	NodeName       string  `json:"NodeName"`
	Err            string  `json:"Err"`
	LatencySeconds float64 `json:"LatencySeconds"`
	Endpoint       string  `json:"Endpoint"`
	DERPRegionID   int     `json:"DERPRegionID"`
	DERPRegionCode string  `json:"DERPRegionCode"`
	PeerRelay      string  `json:"PeerRelay"`
}
