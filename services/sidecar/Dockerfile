# syntax=docker/dockerfile:1.7
FROM golang:1.26-bookworm AS build
WORKDIR /src
COPY services/sidecar/go.mod ./
COPY services/sidecar/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/sidecar ./cmd/sidecar

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/sidecar /sidecar
# Run as UID 1337 so an iptables "--uid-owner 1337" exclusion lets the sidecar's own traffic out.
USER 1337:1337
ENTRYPOINT ["/sidecar"]
