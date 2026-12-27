#!/usr/bin/env node
/**
 * Summarize the tuning-sweep latency reports into summary.json + summary.md.
 *
 * Reads every report JSON in this directory (except summary and readability files),
 * extracts the fields used in docs/latency-tuning.md, and computes the
 * inter-frame gap distribution from the raw animation-phase recording.
 *
 * Usage (from the repo root):
 *   node scripts/testing/latency/results/tuning/summarize-tuning.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKIP = new Set(["summary.json", "readability-metrics.json", "images.json"]);

function distribution(values) {
  const finite = values.filter((value) => typeof value === "number" && Number.isFinite(value)).sort((a, b) => a - b);
  if (finite.length === 0) return { n: 0, min: null, p50: null, p95: null, max: null };
  const at = (p) => {
    const index = (finite.length - 1) * p;
    const lower = Math.floor(index);
    const upper = Math.ceil(index);
    return Math.round((finite[lower] + (finite[upper] - finite[lower]) * (index - lower)) * 10) / 10;
  };
  return { n: finite.length, min: at(0), p50: at(0.5), p95: at(0.95), max: at(1) };
}

function extract(file) {
  const report = JSON.parse(fs.readFileSync(path.join(HERE, file), "utf8").replace(/^\uFEFF/, ""));
  const summary = report.summary;
  if (!summary) return { file, label: report.harness?.label ?? file, error: report.error?.message ?? "no summary" };
  const animated = summary.scenarios?.animated;
  const isStatic = summary.scenarios?.static;
  const animation = animated?.animationPhase;
  const animatedPhase = report.scenarios?.animated?.phases?.animation;
  const staticPhase = report.scenarios?.static?.phases?.probes;
  const recording = report.scenarios?.animated?.recording;

  let gaps = { n: 0, min: null, p50: null, p95: null, max: null };
  if (recording && animatedPhase && typeof animatedPhase.t0Ms === "number") {
    const times = recording.frames
      .filter((frame) => frame.t >= animatedPhase.t0Ms && frame.t <= animatedPhase.t1Ms)
      .map((frame) => frame.t)
      .sort((a, b) => a - b);
    gaps = distribution(times.slice(1).map((time, index) => time - times[index]));
  }

  const browser = animation?.containers?.services?.["browser-1"];
  const app = animation?.containers?.services?.app;
  const egress = animation?.containers?.services?.["egress-proxy"];
  const staticBrowser = staticPhase?.containers?.services?.["browser-1"];

  return {
    file,
    label: report.harness?.label ?? file,
    ok: summary.ok === true,
    startedAt: report.harness?.startedAt ?? null,
    durationS: report.harness?.durationMs != null ? Math.round(report.harness.durationMs / 100) / 10 : null,
    quality: summary.quality ?? null,
    streamPresetOverride: report.settings?.tuning?.streamPresetOverride ?? null,
    browserCpus: report.settings?.tuning?.browserCpus ?? null,
    variant: report.settings?.tuning?.variant ?? null,
    gitCommit: summary.gitCommit ? summary.gitCommit.slice(0, 7) : null,
    gitClean: report.environment?.git?.clean ?? null,
    trackedChanges: report.environment?.git?.trackedChanges ?? [],
    animated: animated
      ? {
          p50: animated.probes?.inputToDrawMs?.p50 ?? null,
          p95: animated.probes?.inputToDrawMs?.p95 ?? null,
          p99: animated.probes?.inputToDrawMs?.p99 ?? null,
          max: animated.probes?.inputToDrawMs?.max ?? null,
          probesDone: animated.probes?.done ?? null,
          probesFailed: animated.probes?.failed ?? null,
          fps: animation?.deliveredFps ?? null,
          drawnFps: animation?.drawnFps ?? null,
          frames: animation?.deliveredFrames ?? null,
          frameAvgKiB: animation?.frameBytes?.meanKiB ?? null,
          frameMaxKiB: animation?.frameBytes?.maxKiB ?? null,
          mbitPerSec: animation?.throughput?.mbitPerSec ?? null,
          coalesced: animation?.serverFrameStats?.delta?.coalesced ?? null,
          dropped: animation?.serverFrameStats?.delta?.dropped ?? null,
          gapMs: gaps,
          browserCpuPct: browser?.cpuPercentAvg ?? null,
          browserThrottledPct: browser?.throttledPeriodsPercent ?? null,
          browserMemMiB: browser?.memoryUsedMiB ?? null,
          appCpuPct: app?.cpuPercentAvg ?? null,
          appMemMiB: app?.memoryUsedMiB ?? null,
          egressCpuPct: egress?.cpuPercentAvg ?? null,
          wsPingP50: animated.controlRttMs?.p50 ?? null,
          wsPingP95: animated.controlRttMs?.p95 ?? null,
          httpP50: report.transport?.httpRtt?.summary?.p50 ?? null,
          httpP95: report.transport?.httpRtt?.summary?.p95 ?? null,
        }
      : null,
    static: isStatic
      ? {
          p50: isStatic.probes?.inputToDrawMs?.p50 ?? null,
          p95: isStatic.probes?.inputToDrawMs?.p95 ?? null,
          p99: isStatic.probes?.inputToDrawMs?.p99 ?? null,
          max: isStatic.probes?.inputToDrawMs?.max ?? null,
          probesDone: isStatic.probes?.done ?? null,
          probesFailed: isStatic.probes?.failed ?? null,
          frames: staticPhase?.metrics?.frames?.delivered ?? null,
          frameAvgKiB: staticPhase?.metrics?.frameBytes?.meanKiB ?? null,
          coalesced: staticPhase?.serverFrameStats?.delta?.coalesced ?? null,
          dropped: staticPhase?.serverFrameStats?.delta?.dropped ?? null,
          browserCpuPct: staticBrowser?.cpuPercentAvg ?? null,
          browserThrottledPct: staticBrowser?.throttledPeriodsPercent ?? null,
          browserMemMiB: staticBrowser?.memoryUsedMiB ?? null,
        }
      : null,
    screenshot: report.scenarios?.animated?.canvasScreenshot?.file ?? null,
    staticScreenshot: report.scenarios?.static?.canvasScreenshot?.file ?? null,
  };
}

function fmt(value, digits = 2) {
  return typeof value === "number" && Number.isFinite(value) ? value.toFixed(digits) : "—";
}

function table(rows, columns) {
  const header = `| ${columns.map((column) => column.label).join(" | ")} |`;
  const divider = `|${columns.map(() => "---").join("|")}|`;
  const body = rows.map((row) => `| ${columns.map((column) => column.value(row)).join(" | ")} |`);
  return [header, divider, ...body].join("\n");
}

const results = fs
  .readdirSync(HERE)
  .filter((file) => file.endsWith(".json") && !SKIP.has(file) && !file.startsWith("summary") && !file.startsWith("readability"))
  .sort()
  .map(extract);

const order = ["low-075", "balanced-075", "high-075", "balanced-100", "balanced-100-r2", "balanced-150", "q52-70-075", "q60-55-075", "q68-50-075"];
results.sort((a, b) => {
  const ia = order.indexOf(a.file.replace(/\.json$/, ""));
  const ib = order.indexOf(b.file.replace(/\.json$/, ""));
  return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
});

const presetQuality = (row) => {
  if (row.streamPresetOverride) {
    const [quality, interval] = row.streamPresetOverride.split(",");
    return `JPEG ${quality}, ${interval} мс`;
  }
  return { low: "JPEG 45, 160 мс", balanced: "JPEG 68, 70 мс", high: "JPEG 84, 40 мс" }[row.quality] ?? row.quality;
};

const presetTable = table(
  results.filter((row) => ["low-075.json", "balanced-075.json", "high-075.json"].includes(row.file)),
  [
    { label: "Пресет", value: (row) => presetQuality(row) },
    { label: "Animated p50/p95/p99, мс", value: (row) => `${fmt(row.animated?.p50)} / ${fmt(row.animated?.p95)} / ${fmt(row.animated?.p99)}` },
    { label: "Static p50/p95/p99, мс", value: (row) => `${fmt(row.static?.p50)} / ${fmt(row.static?.p95)} / ${fmt(row.static?.p99)}` },
    { label: "FPS", value: (row) => fmt(row.animated?.fps) },
    { label: "Кадр avg/max, KiB", value: (row) => `${fmt(row.animated?.frameAvgKiB)} / ${fmt(row.animated?.frameMaxKiB)}` },
    { label: "Mbit/s", value: (row) => fmt(row.animated?.mbitPerSec) },
    { label: "browser CPU / throttled", value: (row) => `${fmt(row.animated?.browserCpuPct)}% / ${fmt(row.animated?.browserThrottledPct, 0)}%` },
    { label: "browser / app RAM, MiB", value: (row) => `${fmt(row.animated?.browserMemMiB, 1)} / ${fmt(row.animated?.appMemMiB, 1)}` },
    { label: "coalesced/dropped", value: (row) => `${row.animated?.coalesced ?? "—"} / ${row.animated?.dropped ?? "—"}` },
  ],
);

const quotaTable = table(
  results.filter((row) => ["balanced-075.json", "balanced-100.json", "balanced-100-r2.json", "balanced-150.json"].includes(row.file)),
  [
    { label: "Квота browser-1", value: (row) => `${row.browserCpus} CPU` },
    { label: "Прогон", value: (row) => row.label },
    { label: "Animated p50/p95/p99, мс", value: (row) => `${fmt(row.animated?.p50)} / ${fmt(row.animated?.p95)} / ${fmt(row.animated?.p99)}` },
    { label: "Static p50, мс", value: (row) => fmt(row.static?.p50) },
    { label: "FPS", value: (row) => fmt(row.animated?.fps) },
    { label: "Кадр avg, KiB", value: (row) => fmt(row.animated?.frameAvgKiB) },
    { label: "Mbit/s", value: (row) => fmt(row.animated?.mbitPerSec) },
    { label: "browser CPU / throttled", value: (row) => `${fmt(row.animated?.browserCpuPct)}% / ${fmt(row.animated?.browserThrottledPct, 0)}%` },
    { label: "gap p50/min, мс", value: (row) => `${fmt(row.animated?.gapMs?.p50, 1)} / ${fmt(row.animated?.gapMs?.min, 1)}` },
  ],
);

const tradeoffTable = table(
  results.filter((row) => ["balanced-075.json", "q52-70-075.json", "q60-55-075.json", "q68-50-075.json"].includes(row.file)),
  [
    { label: "Вариант", value: (row) => (row.streamPresetOverride ? `JPEG ${row.streamPresetOverride.replace(",", " / ")}` : "balanced (68 / 70)") },
    { label: "Animated p50/p95/p99, мс", value: (row) => `${fmt(row.animated?.p50)} / ${fmt(row.animated?.p95)} / ${fmt(row.animated?.p99)}` },
    { label: "Static p50/p95, мс", value: (row) => `${fmt(row.static?.p50)} / ${fmt(row.static?.p95)}` },
    { label: "FPS", value: (row) => fmt(row.animated?.fps) },
    { label: "Кадр avg, KiB", value: (row) => fmt(row.animated?.frameAvgKiB) },
    { label: "Mbit/s", value: (row) => fmt(row.animated?.mbitPerSec) },
    { label: "browser CPU / throttled", value: (row) => `${fmt(row.animated?.browserCpuPct)}% / ${fmt(row.animated?.browserThrottledPct, 0)}%` },
    { label: "gap p50/min, мс", value: (row) => `${fmt(row.animated?.gapMs?.p50, 1)} / ${fmt(row.animated?.gapMs?.min, 1)}` },
  ],
);

const summary = {
  generatedAt: new Date().toISOString(),
  source: "scripts/testing/latency/results/tuning/*.json",
  note: "Tuning reports were produced by a temp harness copy that adds canvas screenshots, settings.tuning metadata and an experiment-only STREAM_PRESET_OVERRIDE env hook; the shared harness and STREAM_PRESETS are unchanged.",
  runs: results,
};

fs.writeFileSync(path.join(HERE, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8");
fs.writeFileSync(
  path.join(HERE, "summary.md"),
  [
    "# Tuning sweep summary",
    "",
    "Generated by `summarize-tuning.mjs` from the JSON reports in this directory.",
    "",
    "## 1. Quality presets at browser-1 = 0.75 CPU (current code 5c37233)",
    "",
    presetTable,
    "",
    "## 2. Browser CPU quota at balanced (per-browser cgroup quota override)",
    "",
    quotaTable,
    "",
    "## 3. Controlled quality/interval tradeoffs at 0.75 CPU",
    "",
    tradeoffTable,
    "",
    "`gap` = inter-arrival gap between delivered frames during the 10 s animation phase.",
    "",
    "## Run metadata",
    "",
    table(results, [
      { label: "label", value: (row) => row.label },
      { label: "file", value: (row) => row.file },
      { label: "effective preset", value: (row) => presetQuality(row) },
      { label: "CPU", value: (row) => row.browserCpus ?? "—" },
      { label: "startedAt", value: (row) => row.startedAt ?? "—" },
      { label: "duration, s", value: (row) => fmt(row.durationS, 1) },
      { label: "git", value: (row) => `${row.gitCommit ?? "—"}${row.gitClean ? " clean" : " dirty"}` },
    ]),
    "",
  ].join("\n"),
  "utf8",
);
console.log(`summarized ${results.length} reports -> summary.json, summary.md`);
