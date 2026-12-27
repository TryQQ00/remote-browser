# TURN notes: local validation (27.12.2026) + production sketch

**Status: local relay-only TURN validated; production TURN not deployed.**
The follow-up run (27.12.2026) exercised coturn 4.7.0 locally with short-lived
HMAC credentials, relay-only ICE on both sides, H.264 and VP8, in two
topologies (shared bridge and separate viewer network). Nothing here was
deployed to the VPS; no production files, compose, UFW or profiles were
changed. Measurements are in
[`../results/turn-followup-summary.md`](../results/turn-followup-summary.md);
the integration plan is
[`../../docs/webrtc-integration-plan.md`](../../docs/webrtc-integration-plan.md).

## Why TURN is mandatory in production

- `browser-N` connects only to `ctl-N` and `egress-N` (both `internal: true`)
  and publishes no ports. WebRTC host/srflx candidates from the container are
  not reachable by phones or remote browsers.
- The user's browser is typically behind NAT/CGNAT; direct connectivity is not
  reliable even if the server had a public UDP port.
- A relay is therefore needed. WebRTC still performs ICE, DTLS and SRTP
  end-to-end; TURN only relays encrypted packets and sees traffic metadata.

## What was validated locally

- **coturn 4.7.0** (`coturn/coturn:4.7.0`) on isolated Docker bridges;
  `turnserver.local-hmac.conf` with `use-auth-secret` (HMAC short-lived
  credentials, same formula as production).
- **uclient checks** (`turnutils_uclient`, `scripts/turn_creds.py`): valid
  short-lived credentials allocate and relay (client-to-client, 0 lost);
  expired credentials and a wrong base64 credential both fail with
  `ERROR: Cannot complete Allocation` and coturn logs `401 Unauthorized`
  (`results/turn-auth-negative-tests.log`).
- **Relay-only E2E** (GStreamer `webrtcbin` + headless Chrome 159):
  - shared bridge: both peers on `rb-webrtc-poc-turn`, ICE relay-only;
  - isolated: sender on `rb-webrtc-poc-turn`, receiver on
    `rb-webrtc-poc-viewer`; coturn is the only container on both; signalling
    goes through a host-published port (`host.docker.internal:18080`), media
    only through coturn (`results/topology-*-turn-isolated.txt`).
  - H.264 and VP8 rendered 174–177 frames, 0 dropped, ~15 fps, ~1.3–1.5 Mbit/s.
  - `selectedCandidatePair` was `relay → relay` (udp/relayProtocol udp) in all
    four runs; only relay candidates were gathered/exchanged;
    `policyViolations` was empty. coturn logged 2 successful allocations
    (GStreamer + browser), 2 normal `401` nonce challenges, and
    `CREATE_PERMISSION` / `CHANNEL_BIND` success for both sessions.
- **Cost** (local i5-12400F, not the VPS): coturn ~0.068–0.076 cores and
  ~14–19 MiB RSS while relaying one 1.5 Mbit/s stream; interface RX and TX each
  ~0.95–1.18 Mbit/s averaged over the 16 s sampler window that includes
  startup/idle (during active media this is ~2 × media bitrate, i.e. ~3
  Mbit/s combined for a 1.5 Mbit/s stream). Relay-only both sides therefore
  costs ~2× media bandwidth on the TURN host; 5 slots ≈ 15 Mbit/s combined.
- **Not validated:** production host `external-ip`/UFW/NAT, TURN/TLS (5349 or
  443), CGNAT/mobile networks, `denied-peer-ip` on the real relay path, 5
  concurrent streams, `turnserver.production.example.conf` as-is.

## Local reproduction

The harness builds/starts sender, receiver and (if needed) coturn, generates
HMAC credentials, clicks at known page coordinates and collects reports,
snapshots and metrics:

```powershell
# shared bridge, H.264 / VP8
powershell -NoProfile -ExecutionPolicy Bypass -File .\webrtc-poc\scripts\run-turn-e2e.ps1 -Codec h264
powershell -NoProfile -ExecutionPolicy Bypass -File .\webrtc-poc\scripts\run-turn-e2e.ps1 -Codec vp8

# isolated viewer network (sender and receiver share only coturn; signalling
# through the host-published port; per-network TURN IPs are a local emulation
# of the single public TURN IP used in production)
powershell -NoProfile -ExecutionPolicy Bypass -File .\webrtc-poc\scripts\run-turn-e2e.ps1 -Codec h264 `
  -Label 'h264-15fps-1280x800-turn-isolated' `
  -ViewerNetwork 'rb-webrtc-poc-viewer' -SignalHost 'host.docker.internal:18080' `
  -SenderPublish '18080:8080' `
  -TurnUrls 'turn:172.19.0.2:3478?transport=udp' `
  -SidecarTurnUrls 'turn:172.18.0.2:3478?transport=udp'

# cleanup (add -RemoveImages after the last run)
powershell -NoProfile -ExecutionPolicy Bypass -File .\webrtc-poc\scripts\cleanup-followup.ps1
```

Manual equivalents are in `webrtc-poc/README.md`. The local config
(`turnserver.local-hmac.conf`) deliberately allows private peers because the
relay candidates are Docker bridge addresses (172.x). That is unsafe on a
public host; production must deny RFC1918/link-local/metadata peers (see the
production example). `turnserver.local.conf` (static `poc:pocpass`) is kept
only as the original untested baseline.

## Findings / pitfalls

1. **GStreamer TURN URI format differs from the browser URL.** Browsers use
   `turn:host:port?transport=udp` (RFC 7065, no `//`), while `webrtcbin`
   (`gst_webrtc_nice`) expects `turn(s)://user:pass@host:port?transport=udp`.
   A time-limited username `expiry:user` and the base64 credential contain
   `:` / `=` / `+` / `/` and must be percent-escaped in the URI — GStreamer
   unescapes them in `_parse_userinfo`. `signal_server.py` now converts both
   forms (`sidecar_turn_urls`); building the URI naively from a browser URL
   yields `Turn server has no host` in the sidecar log and no relay candidate.
2. **coturn binds listeners and relay sockets at startup.** Attaching a second
   Docker network to a running coturn with `docker network connect` does not
   make it listen on the new interface (the first isolated attempt got no
   browser allocation and `recv: Connection refused` on the new IP). Attach all
   networks before start (`docker create` + `network connect` + `docker start`,
   or compose's `networks:`), or restart coturn after connecting. The harness
   now does this.
3. **coturn 4.7.0 option names.** `no-loopback-peers` is not a valid option in
   4.7.0 (loopback peers are denied by default; only `allow-loopback-peers`
   exists), and `no-tlsv1` / `no-tlsv1_1` are also unknown (only `no-tlsv1_2`
   exists, setting TLS 1.3 / DTLS 1.2 as minimum). Unknown keys only produce
   `WARNING: Bad configuration format` and are ignored. Both configs were
   corrected; decide on `no-tlsv1_2` only after checking the mobile matrix.
4. **Private peers in local relay-to-relay.** With both sides relayed, each
   client only talks to its TURN control address; the relay candidates
   exchanged in SDP are the TURN server's own relay addresses (here coturn's
   bridge IPs). The TURN server can reach both because it is attached to both
   networks. Production advertises one public `external-ip`, so peers are
   public relay addresses and RFC1918/link-local/metadata points can stay
   denied — but this must be verified on the VPS before enabling the service.
5. **TURN URL per side in the isolated test.** The sidecar and viewer reach
   coturn on different interfaces, so the PoC passes a separate
   `POC_SIDECAR_TURN_URLS`; production should use one public TURN hostname for
   both. The browser still receives `iceServers` from `authOk` and uses
   `iceTransportPolicy: "relay"`; the sidecar uses `webrtcbin
   ice-transport-policy=relay`.
6. **Shutdown/refresh.** libnice logs `We still have alive TURN refreshes` when
   the sidecar stops; allocations are released by coturn at expiry. Production
   must stop the sidecar on disconnect and monitor allocations/quotas.
7. **Credentials in logs.** The original PoC receiver logged the full
   `RTCPeerConnection` config (including the TURN credential) into the report;
   it now redacts username/credential. Production must never log SDP, TURN
   credentials or usernames; coturn server logs still contain the username.
8. **Receiver container bandwidth is not media bandwidth.** Headless Chrome in
   the test receiver fetches Google endpoints during a run (≈20–25 Mbit/s RX
   over the 16 s window, verified with `ss`). Use the report bitrate and
   coturn counters for media/TURN bandwidth.

## Proposed production shape (not applied)

```text
viewer (phone/laptop)
   |  UDP 3478, or TCP 5349 (TLS)
   v
coturn  (networks: public + media-1..media-5; all attached before start)
   ^
   |  UDP, shared media-N network
browser-N (adds media-N; keeps ctl-N + egress-N)
```

- `browser-N` joins a dedicated `media-N` network shared only with the TURN
  container. The TURN server is attached to `public` and every `media-N`.
  Compose must declare all these networks on the `turn` service; do not attach
  them dynamically after start.
- TURN control ports and the relay UDP range are published on the host and
  opened in UFW (for example 3478/udp, 3478/tcp, 5349/tcp, 49160–49200/udp).
  The app publishes only `127.0.0.1:3000`; Nginx owns 443/tcp.
- `external-ip=<public IP>` advertises the public relay address. The app
  computes short-lived TURN credentials:
  `username = "<unix-expiry>:<userId>"`, `credential = base64(HMAC-SHA1(static-auth-secret, username))`
  (coturn `use-auth-secret`). TTL should be short (e.g. 10–15 min) and bound to
  a workspace/session. Never ship the static secret to the browser container
  or the client.
- Sidecar: `ice-transport-policy=relay`, `turn-server` set from the per-session
  credentials (GStreamer URI form with escaped username/credential). Viewer:
  `iceTransportPolicy: "relay"` and the same TURN credentials; no STUN-only
  candidate leak. Filter/reject non-relay remote candidates defensively (mDNS
  `.local` host candidates cannot be resolved by libnice).
- Both sides relayed is the simplest and most private mode; local tests
  confirm relay-to-relay works when the TURN server can route between its
  allocations. Production must verify `denied-peer-ip` against the public
  relay-to-relay path.
- Bandwidth: relay-only both sides carries each media stream through TURN
  twice (RX from sender + TX to receiver): ~3 Mbit/s combined per 1.5 Mbit/s
  stream; 5 slots ≈ 15 Mbit/s combined. Size `max-bps` / `user-quota` /
  `total-quota` and VPS bandwidth accordingly.

## Production security/ops checklist

- [ ] UFW/cloud firewall: allow the TURN ports and relay range; keep them
      closed until TURN is actually enabled.
- [ ] `use-auth-secret` with a long random secret shared only by app and
      coturn; short TTL credentials generated by the app; bind credentials to
      the authenticated user/session; expire/revoke at session end.
- [ ] Deny private/metadata peers (`denied-peer-ip`), no multicast, no CLI,
      loopback denied by default; **verify the relay-to-relay path with
      `denied-peer-ip` enabled on the VPS** (e.g. `turnutils_uclient -y` and
      the one-slot canary). Do not add broad private-network exceptions.
- [ ] Quotas (`max-bps`, `user-quota`, `total-quota`) sized for 5 slots and
      ~2× TURN bandwidth; monitor allocations/traffic/failures; alert on
      allocation exhaustion.
- [ ] TLS on 5349 (or a deliberate 443 multiplexing design) for restrictive
      networks; certificate renewal (certbot hook) and `turnutils_uclient`
      checks. TURN/TLS is **not** validated yet; decide whether the canary
      requires it or starts UDP-only with fallback to JPEG.
- [ ] `external-ip` set to the VPS public IP; relay range published and
      verified from the internet (not just from inside Docker).
- [ ] Keep TURN off the app public origin; only the TURN ports are exposed.
- [ ] Security review: a TURN server with weak credentials/open peer policy is
      an SSRF/DoS pivot into Docker networks and cloud metadata.
- [ ] Compose: `turn` attached to `public` + all `media-N` at creation; no
      dynamic attach; readiness/healthcheck and log rotation.
