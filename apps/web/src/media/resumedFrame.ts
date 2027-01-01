/**
 * One observer per track, ICE restart or foreground transition. The cancellation
 * fence belongs to this observer, even if a browser reuses a callback ID.
 * Independent implementation using HTMLVideoElement and RTCInboundRtpStreamStats.
 * Design reference: Selkies 9c4761d, web/selkies-web-core/lib/resumed-frame.ts.
 */
export function watchFrames(video: HTMLVideoElement, displayed: () => void) {
  const stream = video.srcObject;
  const since = performance.now();
  let active = true;
  let callback: number | null = null;
  let previous: VideoFrameCallbackMetadata | undefined;
  const visible = () => active && stream === video.srcObject && !document.hidden &&
    !video.paused && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0;

  const frame: VideoFrameRequestCallback = (now, meta) => {
    if (!active || stream !== video.srcObject) return;
    if (visible()) {
      // Some engines report epoch milliseconds instead of time since navigation.
      const raw = meta.receiveTime;
      const received = raw && raw >= 1e12 ? raw - performance.timeOrigin : raw;
      if (received !== undefined && received > 0 && received <= now + 5) {
        if (received >= since) displayed();
      } else if (previous && (meta.mediaTime > previous.mediaTime ||
                              meta.presentedFrames > previous.presentedFrames)) {
        // With no comparable clock the first callback may be the retained frame.
        displayed();
      }
      previous = meta;
    }
    if (active) callback = video.requestVideoFrameCallback(frame);
  };
  if (typeof video.requestVideoFrameCallback === "function") {
    callback = video.requestVideoFrameCallback(frame);
  }

  let baseline: { source: string; decoded: number; shown: number } | null = null;
  return {
    needsSamples: callback === null,
    sample(source: string, decoded: number) {
      if (callback !== null || !visible()) return;
      const quality = video.getVideoPlaybackQuality?.();
      const shown = quality ? quality.totalVideoFrames - quality.droppedVideoFrames : video.currentTime;
      // 'playing', a running clock or an increase of framesDecoded alone cannot
      // distinguish a live picture from an old image in the element.
      if (baseline && baseline.source === source && decoded >= baseline.decoded && shown >= baseline.shown) {
        if (decoded === baseline.decoded || shown === baseline.shown) return;
        displayed();
      }
      baseline = { source, decoded, shown };
    },
    stop() {
      active = false;
      if (callback !== null) video.cancelVideoFrameCallback?.(callback);
    },
  };
}
