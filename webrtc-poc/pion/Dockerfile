# syntax=docker/dockerfile:1
#
# Builds the Pion comparison sidecar and adds it to the PoC runtime image.
# The runtime image is `remote-browser-webrtc-poc:local` (Ubuntu 24.04 +
# Chrome 159 + Xvfb + GStreamer), so the same sender entrypoint/signalling
# harness can run either the GStreamer sidecar or this Pion binary.
#
# Build: docker build -t remote-browser-webrtc-poc-pion:local -f webrtc-poc/pion/Dockerfile webrtc-poc/pion
FROM golang:1.25-bookworm AS build

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        gcc g++ pkg-config libx11-dev libxext-dev libvpx-dev \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=1 go build -trimpath -ldflags="-s -w" -o /out/pion-sender .

FROM remote-browser-webrtc-poc:local
COPY --from=build /out/pion-sender /opt/webrtc-poc/bin/pion-sender
RUN chmod 0755 /opt/webrtc-poc/bin/pion-sender
