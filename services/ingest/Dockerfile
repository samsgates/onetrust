# syntax=docker/dockerfile:1.7
FROM golang:1.26-bookworm AS build
WORKDIR /src
COPY services/ingest/go.mod services/ingest/go.sum ./
RUN go mod download
COPY services/ingest/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/ingest ./cmd/ingest

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/ingest /ingest
EXPOSE 4317 4318
USER 65532:65532
ENTRYPOINT ["/ingest"]
