export interface StreamDiagnosticsData {
  transport: string;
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
  const rows: Array<[string, string]> = [
    ["Транспорт", data.transport],
    ["Соединение", data.connection],
    ["RTT", formatValue(data.rttMs, " ms")],
    ["FPS", data.fps.toFixed(1)],
    ["Битрейт", `${Math.round(data.bitrateKbps)} кбит/с`],
    ["Разрешение", data.resolution],
    ["Последний кадр", formatValue(data.lastFrameAgeMs, " ms")],
    ["Кадров получено", String(data.framesReceived)],
  ];
  return (
    <aside
      aria-label="Техническая диагностика потока"
      style={{
        position: "absolute",
        top: 10,
        right: 10,
        zIndex: 8,
        width: 210,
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
          <span style={{ fontVariantNumeric: "tabular-nums" }}>{value}</span>
        </div>
      ))}
    </aside>
  );
}
