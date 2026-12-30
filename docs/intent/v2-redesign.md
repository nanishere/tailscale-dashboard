# TailMesh v2 Redesign Intent

- **Outcome**: Deliver three cohesive upgrades in one release:
  1. Original visual redesign: top glass navigation bar (custom mesh emblem + labeled pill tabs + right utility bar), dual-zone Bento overview with a live 60s Rx/Tx SVG sparkline and custom STUN latency strip, precision radar telemetry topology (concentric hairline rings, compass ticks, crosshairs, 45° latency marks, pill capsule nodes), and a Teal (`#14B8A6`) + Nordic Slate (`#090C10` dark / `#F4F5F7` light) color system.
  2. Dual data-source backend: support either local `tailscaled.sock` (full capabilities) or Tailscale Cloud API v2 (`TS_API_KEY` + optional `TS_TAILNET`) with graceful degradation for local-only features (live throughput, disco ping, Taildrop, STUN UDP probing).
  3. Read-only Logs page: in-memory 200-entry ring buffer capturing `tailscaled` health warnings, peer online/offline & direct/relay transitions, ping passes, STUN probes, and Taildrop transfers — without mounting `docker.sock`.
- **User**: Personal Synology NAS deployment plus open-source GitHub / Docker Hub users (including environments without a mountable Unix socket).
- **Why now**: Public open-source release requires a distinct, original visual identity, lower deployment barrier, and basic runtime observability.
- **Success**: Desktop and mobile screenshots in both dark and light modes look unmistakably original with zero layout defects; local socket mode preserves all existing features plus event logs; Cloud API mode works cleanly with `TS_API_KEY` without ever leaking credentials.
- **Constraint**: Single-container Go standard library backend with embedded zero-build SPA, backward-compatible with existing Synology `compose.yaml`, respecting `emil-design-eng` motion rules.
- **Out of scope**: Tailnet config/ACL mutation, Headscale support, database persistence, built-in user authentication, arbitrary filesystem browsing, or `docker.sock` mounting.
