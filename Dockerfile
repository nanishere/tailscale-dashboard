FROM golang:1.24-alpine AS builder

WORKDIR /src
COPY go.mod ./
COPY cmd ./cmd
COPY internal ./internal
COPY mock ./mock
COPY web ./web

RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/tailscale-dashboard ./cmd/server

FROM alpine:3.21

RUN addgroup -g 1000 -S appgroup && adduser -u 1000 -S appuser -G appgroup

COPY --from=builder /out/tailscale-dashboard /usr/local/bin/tailscale-dashboard

ENV LISTEN_ADDR=":5253" \
    TS_SOCKET="/var/run/tailscale/tailscaled.sock"

EXPOSE 5253

USER 1000:1000

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD sh -c 'PORT=${LISTEN_ADDR##*:}; wget -q -O /dev/null "http://127.0.0.1:${PORT:-5253}/healthz" || exit 1'

ENTRYPOINT ["/usr/local/bin/tailscale-dashboard"]
