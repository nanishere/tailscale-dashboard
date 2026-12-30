package mock

import _ "embed"

// SampleStatusJSON holds the desensitized sample tailscaled status payload.
//go:embed status.sample.json
var SampleStatusJSON []byte
