export interface ReceiverStats {
  at: number;
  source: string;
  codec: string | null;
  localType: string | null;
  remoteType: string | null;
  relayProtocol: string | null;
  rttMs: number | null;
  jitterMs: number | null;
  lossPct: number | null;
  fps: number;
  bitrateKbps: number;
  framesReceived: number;
  framesDecoded: number;
  framesDropped: number | null;
  freezeCount: number | null;
  bytesReceived: number;
  packetsLost: number;
  packetsReceived: number;
}

function counter(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(value, 0) : 0;
}

function milliseconds(seconds: unknown): number | null {
  return typeof seconds === "number" && Number.isFinite(seconds) ? counter(seconds) * 1000 : null;
}

/** Keep only media counters and pair types. Raw ICE addresses never leave getStats(). */
export function receiverStats(report: RTCStatsReport, previous: ReceiverStats | null): ReceiverStats | null {
  const values = Array.from(report.values());
  const video = values.find(
    (row) => row.type === "inbound-rtp" && (row.kind ?? row.mediaType) === "video",
  );
  if (!video) return null;
  const transport = report.get(video.transportId) ?? values.find((row) => row.type === "transport");
  const pair = report.get(transport?.selectedCandidatePairId) ??
    values.find((row) => row.type === "candidate-pair" && row.nominated && row.state === "succeeded");
  const codec = report.get(video.codecId)?.mimeType;
  const framesDecoded = counter(video.framesDecoded);
  const bytesReceived = counter(video.bytesReceived);
  const packetsLost = counter(video.packetsLost);
  const packetsReceived = counter(video.packetsReceived);
  const at = video.timestamp;
  const prev = previous && previous.source === video.id && at > previous.at &&
    bytesReceived >= previous.bytesReceived && packetsReceived >= previous.packetsReceived ? previous : null;
  const received = packetsReceived - (prev?.packetsReceived ?? 0);
  // Repair/reordering can reduce cumulative loss between successive samples.
  const lost = Math.max(0, packetsLost - (prev?.packetsLost ?? 0));
  return {
    at,
    source: video.id,
    codec: typeof codec === "string" ? codec.replace(/^video\//i, "") : null,
    localType: report.get(pair?.localCandidateId)?.candidateType ?? null,
    // A mapped TURN endpoint may be reported as peer-reflexive by Chromium.
    relayProtocol: report.get(pair?.localCandidateId)?.relayProtocol ?? null,
    remoteType: report.get(pair?.remoteCandidateId)?.candidateType ?? null,
    rttMs: milliseconds(pair?.currentRoundTripTime),
    jitterMs: milliseconds(video.jitter),
    lossPct: received + lost > 0 ? (lost * 100) / (received + lost) : null,
    fps: prev ? (Math.max(0, framesDecoded - prev.framesDecoded) * 1000) / (at - prev.at)
      : counter(video.framesPerSecond),
    bitrateKbps: prev ? ((bytesReceived - prev.bytesReceived) * 8) / (at - prev.at) : 0,
    framesReceived: video.framesReceived ?? framesDecoded,
    framesDecoded,
    framesDropped: video.framesDropped ?? null,
    freezeCount: video.freezeCount ?? null,
    bytesReceived,
    packetsLost,
    packetsReceived,
  };
}
