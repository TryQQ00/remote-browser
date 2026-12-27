# syntax=docker/dockerfile:1
#
# Isolated proof-of-concept image for WebRTC streaming of the headed Google
# Chrome session. It is intentionally NOT used by production: the production
# browser image is built from deploy/docker/browser-agent.Dockerfile.
#
# It installs the same Google Chrome version pinned in production and the
# extra packages needed for the PoC:
#   * Xvfb + fluxbox + x11-utils/xdotool (window discovery / capture)
#   * GStreamer 1.24 with ximagesrc, x264enc, vp8enc, rtph264pay, rtpvp8pay,
#     webrtcbin and libnice (ICE/DTLS/SRTP handled by GStreamer, not by us)
#   * PyGObject + aiohttp (sidecar and local signalling harness)
#   * x11-apps (xlogo) to prove that non-Chrome windows are not captured
FROM ubuntu:24.04

ARG GOOGLE_CHROME_VERSION=159.0.8154.112-1
ENV DEBIAN_FRONTEND=noninteractive

ENV DISPLAY=:99 \
    XDG_RUNTIME_DIR=/tmp/runtime \
    PYTHONUNBUFFERED=1 \
    POC_DIR=/opt/webrtc-poc \
    POC_RESULTS_DIR=/results

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        xvfb \
        fluxbox \
        x11-utils \
        x11-xserver-utils \
        x11-apps \
        xdotool \
        procps \
        iproute2 \
        fonts-liberation \
        fonts-dejavu-core \
        dbus-x11 \
        python3 \
        python3-gi \
        gir1.2-glib-2.0 \
        gir1.2-gstreamer-1.0 \
        gir1.2-gst-plugins-base-1.0 \
        gir1.2-gst-plugins-bad-1.0 \
        python3-aiohttp \
        gstreamer1.0-tools \
        gstreamer1.0-plugins-base \
        gstreamer1.0-plugins-good \
        gstreamer1.0-plugins-bad \
        gstreamer1.0-plugins-ugly \
        gstreamer1.0-nice \
    && curl -fsSL -o /tmp/google-chrome.deb \
         "https://dl.google.com/linux/chrome/deb/pool/main/g/google-chrome-stable/google-chrome-stable_${GOOGLE_CHROME_VERSION}_amd64.deb" \
    && apt-get install -y /tmp/google-chrome.deb \
    && rm -f /tmp/google-chrome.deb \
    && rm -rf /var/lib/apt/lists/*

COPY . /opt/webrtc-poc

RUN chmod +x /opt/webrtc-poc/scripts/*.sh \
    && mkdir -p /results /tmp/.X11-unix /tmp/runtime \
    && chmod 1777 /tmp/.X11-unix \
    && chmod 700 /tmp/runtime

WORKDIR /opt/webrtc-poc

EXPOSE 8080

ENTRYPOINT ["/opt/webrtc-poc/scripts/entrypoint.sh"]
