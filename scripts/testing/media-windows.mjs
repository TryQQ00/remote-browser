// Fixed 1 s windows for presentations, irrespective of how late getStats ran.
// RTP deltas include the actual interval between reports and never span peers.
const round = x => Number.isFinite(x) ? +x.toFixed(3) : null;

// A rotating alphabet never has identical adjacent keys. Count repeated
// commits independently from length, which can hide a lost key plus a repeat.
export function auditCounts(actions, progress, audit, sealed) {
  if (!sealed || !audit) return { sealed: false, inputMismatch: true };
  return {
    sealed: true, clicks: audit.clicks, duplicateClicks: Math.max(0, audit.clicks - 1),
    duplicateKeys: audit.duplicates, unexpectedKeys: audit.wrong, committedLength: audit.length,
    missingKeys: Math.max(0, actions - progress),
    inputMismatch: audit.clicks !== 1 || audit.duplicates > 0 || audit.wrong > 0 ||
      progress !== actions || audit.length !== actions,
  };
}

export function mediaWindows({ before, after, samples, draws, mode, phaseMs, probes, pings }) {
  const count = Math.floor(Math.min(phaseMs, after.t - before.t) / 1000);
  const windows = Array.from({ length: count }, (_, i) => ({
    second: i + 1, drawn: 0, unique: mode === "chat" ? 0 : null, unreadable: 0, pauses: 0,
    jpegDraws: 0, inputMs: [], handlingMs: [], sendMs: [],
  }));
  function bucket(t) { return windows[Math.floor((t - before.t) / 1000)]; }
  const moving = ["chat", "scroll", "animated"].includes(mode);
  let frame, last = before.t, unique = 0, unreadable = 0, pauses = 0, maxGap = 0;
  function gap(t) {
    maxGap = Math.max(maxGap, t - last);
    if (moving && t - last > 500) {
      pauses++;
      const win = bucket(t) || windows.at(-1);
      if (win) win.pauses++;
    }
    last = t;
  }
  for (const draw of draws) {
    const win = bucket(draw.t);
    if (win) {
      win.drawn++;
      win.width = draw.width;
      win.height = draw.height;
      if (draw.transport === "websocket") win.jpegDraws++;
    }
    if (mode === "chat") {
      if (!Number.isInteger(draw.frame)) {
        unreadable++;
        if (win) win.unreadable++;
        continue;
      }
      if (draw.frame === frame) continue;
      frame = draw.frame;
      unique++;
      if (win) {
        win.unique++;
        win.sourceFps = draw.sourceFps;
      }
    }
    gap(draw.t);
  }
  gap(after.t);
  for (const probe of probes) {
    const win = bucket(probe.domKeydownAt);
    if (!win || !probe.done || probe.domKeydownAt === null) continue;
    win.inputMs.push(round(probe.drawAt - probe.domKeydownAt));
    win.handlingMs.push(round(probe.sendAt - probe.domKeydownAt));
    win.sendMs.push(round(probe.drawAt - probe.sendAt));
  }
  for (const ping of pings) {
    const win = bucket(ping.sentAt);
    if (win) win.controlRttMs = round(ping.rttMs);
  }
  let prev = before;
  for (let i = 0; i < windows.length; i++) {
    const current = samples[i] ?? after;
    const win = windows[i];
    const dt = current.t - prev.t;
    const delta = k => prev.peerId === current.peerId && Number.isFinite(prev[k]) &&
      Number.isFinite(current[k]) ? current[k] - prev[k] : null;
    const perFrame = (duration, count) => delta(count) > 0 && delta(duration) !== null
      ? round(1000 * delta(duration) / delta(count)) : null;
    Object.assign(win, {
      transport: current.transport, rtpIntervalMs: round(dt), peerChanged: prev.peerId !== current.peerId,
      localIce: current.localType, remoteIce: current.remoteType, relayProtocol: current.relayProtocol,
      width: win.width ?? current.width, height: win.height ?? current.height,
      iceRttMs: round(current.roundTripTime * 1000), jitterMs: round(current.jitter * 1000),
      packets: delta("packetsReceived"), lost: delta("packetsLost"), nack: delta("nackCount"), pli: delta("pliCount"),
      decoded: delta("framesDecoded"), received: delta("framesReceived"), dropped: delta("framesDropped"),
      jitterBufferMs: perFrame("jitterBufferDelay", "jitterBufferEmittedCount"),
      decodeMs: perFrame("totalDecodeTime", "framesDecoded"),
    });
    prev = current;
  }
  return { windows, pauses: moving ? pauses : null, maxGap: moving ? round(maxGap) : null,
    unique: mode === "chat" ? unique : null, unreadable };
}
