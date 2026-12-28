interface Size {
  width: number;
  height: number;
}

interface Position {
  x: number;
  y: number;
}

/**
 * Both renderers contain the whole logical viewport. The agent crops Chrome UI
 * before encoding, so X11 offsets and screen DPR must never enter CDP input.
 * A drag can leave the rendered area and still needs an up/cancel at its edge.
 */
export function streamPoint(
  client: Position,
  rect: Size & { left: number; top: number },
  frame: Size,
  viewport: Size,
  captured = false,
): Position | null {
  if (
    ![rect.width, rect.height, frame.width, frame.height, viewport.width, viewport.height].every(
      (n) => Number.isFinite(n) && n > 0,
    )
  ) return null;

  const scale = Math.min(rect.width / frame.width, rect.height / frame.height);
  const width = frame.width * scale;
  const height = frame.height * scale;
  const u = (client.x - rect.left - (rect.width - width) / 2) / width;
  const v = (client.y - rect.top - (rect.height - height) / 2) / height;
  if (!Number.isFinite(u) || !Number.isFinite(v)) return null;
  if (!captured && (u < 0 || u > 1 || v < 0 || v > 1)) return null;
  return {
    x: Math.min(Math.max(0, u * viewport.width), viewport.width - 1),
    y: Math.min(Math.max(0, v * viewport.height), viewport.height - 1),
  };
}
