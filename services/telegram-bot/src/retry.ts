export function retryDelayMs(attempt: number, baseMs = 5_000, maxMs = 60_000): number {
  const exponent = Math.max(0, Math.min(attempt - 1, 8));
  return Math.min(maxMs, baseMs * 2 ** exponent);
}
