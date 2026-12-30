package tailscale

import (
	"context"
	"errors"
	"io"
	"time"
)

// ErrLocalOnly is returned when an operation requires a local tailscaled Unix socket.
var ErrLocalOnly = errors.New("operation requires local tailscaled socket")

// Client is a local tailscaled client supporting read-only status/ping plus Taildrop file transfer.
type Client interface {
	Status(ctx context.Context) (*StatusResponse, error)
	Ping(ctx context.Context, ip string) (*PingResult, error)
	FileTargets(ctx context.Context) ([]FileTarget, error)
	PutFile(ctx context.Context, targetID, filename string, body io.Reader, size int64) error
	WaitingFiles(ctx context.Context) ([]WaitingFile, error)
	GetWaitingFile(ctx context.Context, name string) (io.ReadCloser, int64, error)
	DeleteWaitingFile(ctx context.Context, name string) error
	DERPMap(ctx context.Context) (*DERPMapResponse, error)
}

// DERPMapResponse mirrors /localapi/v0/derpmap returned by tailscaled.
type DERPMapResponse struct {
	Regions map[string]DERPRegion `json:"Regions"`
}

// DERPRegion represents a DERP/STUN region from the tailnet DERP map.
type DERPRegion struct {
	RegionID   int        `json:"RegionID"`
	RegionCode string     `json:"RegionCode"`
	RegionName string     `json:"RegionName"`
	Nodes      []DERPNode `json:"Nodes"`
}

// DERPNode represents a single node inside a DERPRegion.
type DERPNode struct {
	Name     string `json:"Name"`
	RegionID int    `json:"RegionID"`
	HostName string `json:"HostName"`
	IPv4     string `json:"IPv4,omitempty"`
	IPv6     string `json:"IPv6,omitempty"`
	STUNPort int    `json:"STUNPort,omitempty"`
	DERPPort int    `json:"DERPPort,omitempty"`
	STUNOnly bool   `json:"STUNOnly,omitempty"`
}

// FileTarget describes an online tailnet peer eligible to receive Taildrop files.
type FileTarget struct {
	ID       string `json:"id"`
	HostName string `json:"hostName"`
	DNSName  string `json:"dnsName"`
	IP       string `json:"ip"`
	OS       string `json:"os"`
	Online   bool   `json:"online"`
}

// WaitingFile describes a Taildrop file currently waiting to be retrieved.
type WaitingFile struct {
	Name       string     `json:"name"`
	Size       int64      `json:"size"`
	Sender     string     `json:"sender,omitempty"`
	ReceivedAt *time.Time `json:"receivedAt,omitempty"`
}

// StatusResponse mirrors the subset of /localapi/v0/status needed for read-only display.
// Sensitive fields (AuthURL, MachineKey, NodeKey, PublicKey, User tokens, etc.) are intentionally omitted.
type StatusResponse struct {
	Version        string                `json:"Version"`
	BackendState   string                `json:"BackendState"`
	Health         []string              `json:"Health,omitempty"`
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
