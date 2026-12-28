import type { PlaybackState, StreamPlayer } from "../media/streamPlayer";

export interface StreamDiagnosticsData {
  playback: PlaybackState;
  receiver: StreamPlayer["stats"]["receiver"];
  encoder: StreamPlayer["stats"]["encoder"];
  connection: string;
  rttMs: number | null;
  fps: number;
  bitrateKbps: number;
  resolution: string;
  lastFrameAgeMs: number | null;
  framesReceived: number;
}

function formatValue(value: number | null, suffix: string): string {
  return value === null || !Number.isFinite(value) ? "—" : `${Math.round(value)}${suffix}`;
}

export function StreamDiagnostics({
  visible,
  data,
  onClose,
}: {
  visible: boolean;
  data: StreamDiagnosticsData;
  onClose: () => void;
}) {
  if (!visible) return null;
  const { playback, receiver, encoder } = data;
  const rtc = playback.transport === "webrtc";
  const ice = receiver?.localType && receiver.remoteType
    ? `${receiver.localType} → ${receiver.remoteType}`
    : null;
  const rows: Array<[string, string]> = [
    ["Транспорт", rtc ? "WebRTC" : "WebSocket"],
    ["Кодек", rtc ? receiver?.codec ?? "—" : "JPEG"],
    ["Соединение", data.connection],
    ["Состояние потока", playback.phase],
    ["RTT", formatValue(data.rttMs, " ms")],
    ["FPS", data.fps.toFixed(1)],
    ["Битрейт", `${Math.round(data.bitrateKbps)} кбит/с`],
    ["Разрешение", data.resolution],
    ["Последний кадр", formatValue(data.lastFrameAgeMs, " ms")],
    ["Кадров получено", String(data.framesReceived)],
  ];
  if (rtc) {
    rows.push(
      ["Jitter", formatValue(receiver?.jitterMs ?? null, " ms")],
      ["Потери пакетов", receiver?.lossPct != null ? `${receiver.lossPct.toFixed(2)} %` : "—"],
      ["Пропущено кадров", formatValue(receiver?.framesDropped ?? null, "")],
      ["Зависаний", formatValue(receiver?.freezeCount ?? null, "")],
      ["Пара ICE", ice ?? "—"],
      ["Маршрут", ice ? (receiver?.relayProtocol ? `TURN (${receiver.relayProtocol})` : ice.includes("relay") ? "TURN" : "Direct") : "—"],
      ["CPU энкодера", formatValue(encoder?.cpuPct ?? null, " %")],
    );
    if (encoder) {
      rows.push(
        ["Захват / кодирование", `${encoder.captureMs.toFixed(1)} / ${encoder.encodeMs.toFixed(1)} ms`],
        ["Пропущено у отправителя", String(encoder.drops)],
        ["CPU хоста", formatValue(encoder.hostCpuPct, " %")],
        ["CPU steal", `${encoder.stealPct.toFixed(1)} %`],
        ["Throttling", formatValue(encoder.throttlePct, " %")],
      );
    }
  }
  if (playback.fallbackReason) rows.push(["Причина сбоя", playback.fallbackReason]);
  return (
    <aside
      aria-label="Техническая диагностика потока"
      style={{
        position: "absolute",
        top: 10,
        right: 10,
        zIndex: 8,
        width: "min(285px, calc(100% - 20px))",
        maxHeight: "calc(100% - 20px)",
        overflowY: "auto",
        padding: "10px 12px",
        borderRadius: 10,
        border: "1px solid rgba(255,255,255,0.18)",
        background: "rgba(11,11,12,0.86)",
        color: "#f5f5f7",
        fontSize: 11,
        lineHeight: 1.55,
        backdropFilter: "blur(8px)",
        pointerEvents: "auto",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          marginBottom: 6,
          fontWeight: 600,
        }}
      >
        <span>Диагностика</span>
        <button
          type="button"
          aria-label="Скрыть диагностику"
          onClick={onClose}
          style={{
            border: "none",
            background: "transparent",
            color: "#b8bec8",
            cursor: "pointer",
            fontSize: 14,
            lineHeight: 1,
            padding: 0,
          }}
        >
          ×
        </button>
      </div>
      {rows.map(([label, value]) => (
        <div
          key={label}
          style={{ display: "flex", justifyContent: "space-between", gap: 8 }}
        >
          <span style={{ color: "#9aa2ae" }}>{label}</span>
          <span style={{ fontVariantNumeric: "tabular-nums", overflowWrap: "anywhere" }}>{value}</span>
        </div>
      ))}
    </aside>
  );
}
