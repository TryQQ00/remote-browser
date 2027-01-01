"""Join same-host media-load events to sample-cgroups.py samples by UTC time.

python3 scripts/testing/media-resources.py sample.jsonl test-results/rtc{1,2,3}
The host log can include a viewer group. Otherwise use --viewer receiver.jsonl
to separate a receiver on the same host.
Pass /dev/null as samples if host measurements are unavailable or would
require joining unsynchronised clocks. Per-slot statistics still work.
Only intervals wholly within a measurement phase are counted. The "all"
block also includes navigation between phases but excludes login/reconnect.
"""
import argparse
import json
import statistics
from collections import Counter
from bisect import bisect_left, bisect_right
from datetime import datetime
from pathlib import Path


def timestamp(stamp):
    return datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp()


def read_lines(path):
    with path.open() as stream:
        for line in stream:
            if line.endswith("\n"):
                yield json.loads(line)


def average(values):
    values = [x for x in values if x is not None]
    return round(statistics.mean(values), 3) if values else None


def stats(values):
    values = sorted(x for x in values if x is not None)
    if not values:
        return None

    def percentile(p):
        i = (len(values)-1)*p
        low = int(i)
        return round(values[low]+(values[min(low+1, len(values)-1)]-values[low])*(i-low), 3)

    return dict(n=len(values), mean=average(values), min=round(values[0], 3), p50=percentile(.5),
                p95=percentile(.95), p99=percentile(.99), max=round(max(values), 3))


def series(path):
    samples = list(read_lines(path)) if path else []
    stamps = [timestamp(t["at"]) for t in samples]

    def select(ranges):
        return [s for left, right in ranges for s in
                samples[bisect_left(stamps, left)+1:bisect_right(stamps, right)]]
    return select


def report(folder, host, viewer):
    summary = json.loads((folder/"summary.json").read_text())
    events = list(read_lines(folder/"events.jsonl"))
    rows = [r for r in events if r["event"] == "sample"]
    # Page errors are cumulative for the receiver. Difference across successive
    # observations before splitting by mode, including interleaved phases.
    previous_errors = {}
    for row in sorted(rows, key=lambda r: r["seq"]):
        if row.get("exceptions") is not None:
            slot, current = row["slot"], row["exceptions"]
            previous = previous_errors.get(slot, 0)
            row["newExceptions"] = current - previous if current >= previous else current
            previous_errors[slot] = current
    windows = list(read_lines(folder/"windows.jsonl")) if (folder/"windows.jsonl").exists() else []
    senders = list(read_lines(folder/"senders.jsonl")) if (folder/"senders.jsonl").exists() else []
    settings = summary.get("settings", {})
    result = dict(status=summary["status"], failed=summary.get("failed"), wallMs=summary["workloadWallMs"],
                  setup={k: settings[k] for k in ("users", "phaseMs", "device", "quality",
                         "chatFps", "soak", "ice", "loopbackTurn", "relayProtocol", "forceFallback") if k in settings},
                  continuity=summary.get("continuity"),
                  reconnectMs=summary["reconnectMs"],
                  refinement=[e for e in events if e["event"] == "refinement"],
                  recoveries=[e for e in events if e["event"] == "outage_recovered"])
    if not rows:
        return {**result, "samples": 0}

    def start(r):
        return timestamp(r["started"])

    def end(r):
        return start(r) + r["elapsedMs"] / 1000

    def describe(selected, whole=False):
        slots = {"browser-"+r["slot"].split("-")[-1] for r in selected}
        first = min(map(start, selected))
        last = max(map(end, selected))
        intervals = [(first, last)] if whole else []
        if not whole:
            for seq in sorted({r["seq"] for r in selected}):
                group = [r for r in selected if r["seq"] == seq]
                intervals.append((max(map(start, group)), min(map(end, group))))
        raw = [s for s in host(intervals) if slots <= s["groups"].keys()]
        groups = [s["groups"] for s in raw]
        agents = [g[k] for g in groups for k in slots]
        receiver = [s["groups"]["viewer"] for s in viewer(intervals) if "viewer" in s["groups"]]
        if not receiver:
            receiver = [g["viewer"] for g in groups if "viewer" in g]
        periods = sum(a["periods"] for a in agents)

        def metric(name):
            return stats(r.get(name) for r in selected)

        def browser_total(name):
            return [sum(g[k][name] for k in slots) for g in groups]

        def total(name):
            return sum(r.get(name) or 0 for r in selected)

        def peak(name):
            return max((g[name] for g in agents), default=None)

        return dict(
            samples=len(selected), durationSeconds=round(sum(b-a for a,b in intervals), 1),
            frames=total("drawn"), fps=metric("fps"), mbit=metric("mbit"),
            sizes=sorted({str(r["width"])+"x"+str(r["height"]) for r in selected}),
            inputs=stats(v for r in selected for v in r["probes"]),
            probeFailures=total("probeFailures"), lostPackets=total("lostPackets"),
            jpegFrames=total("jpegFrames"), dropped=total("dropped"), freezes=total("freezes"),
            maxDrawGapMs=max(r["maxDrawGapMs"] for r in selected),
            maxBufferedBytes=max(r["bufferedMaxBytes"] for r in selected),
            rttMs=metric("rttMs"), jitterMs=metric("jitterMs"),
            jitterBufferMs=metric("jitterBufferMs"), decodeMs=metric("decodeMs"),
            typingActions=sum(r["actions"] for r in selected if r["mode"] == "typing"),
            typingMismatches=sum(r["progress"] != r["actions"] for r in selected if r["mode"] == "typing"),
            hostSamples=len(raw), hostPct=stats(s["cpu"] for s in raw),
            stealPct=stats(s["steal"] for s in raw),
            browserCPU=stats(browser_total("cpu")), browserAnonMiB=stats(browser_total("rssMiB")),
            appCPU=average(g.get("app",{}).get("cpu") for g in groups),
            viewerCPU=average(s["cpu"] for s in receiver),
            viewerAnonMiB=average(s["rssMiB"] for s in receiver),
            throttledPct=round(sum(a["throttled"] for a in agents)*100/periods, 2) if periods else None,
            encodersPerSlotMax=peak("encoders"), zombieMax=peak("zombies"), oomMax=peak("oom"),
        )

    def per_slot(selected):
        keys = {(r["slot"], r["seq"]) for r in selected}
        seconds = [s for s in windows if (s["slot"], s["seq"]) in keys]
        snapshots = [s for s in senders if (s["slot"], s["seq"]) in keys]
        encoders = [s["encoder"] for s in snapshots if "encoder" in s]

        def intervals(key):
            return stats(s.get(key) for s in seconds)

        def total(key):
            values = [r[key] for r in selected if r.get(key) is not None]
            return round(sum(values), 3) if values else None

        def shares(counter):
            count = sum(counter.values())
            return {k: round(v*100/count, 2) for k, v in counter.items()} if count else None

        size_ms = Counter()
        for r in selected:
            size_ms.update(r.get("sizeMs", {}))
        if not size_ms:  # Older logs support only point samples, once per second.
            size_ms.update(f'{s["width"]}x{s["height"]}' for s in seconds if s.get("width"))
        sizes = shares(size_ms)
        levels = shares(Counter(str(s["level"]) for s in snapshots if s.get("level") is not None))
        encoder_stats = {name: stats(v.get(name) for v in encoders)
                         for name in sorted({k for v in encoders for k in v} - {"transition", "level"})}
        return dict(
            **describe(selected), seconds=len(seconds), sizePct=sizes, sampledLevelPct=levels,
            uniqueFps=intervals("unique"), sourceFps=intervals("sourceFps"),
            worstWindows=[dict(seq=s["seq"], second=s["second"], unique=s["unique"])
                          for s in sorted((s for s in seconds if s.get("unique") is not None),
                                          key=lambda s: s["unique"])[:3]],
            encoder=encoder_stats or None, transitions=dict(Counter(v["transition"] for v in encoders
                                                                     if v.get("transition"))),
            jpegPending=stats(s.get("pendingFrames") for s in snapshots),
            jpegPendingMs=stats(s.get("pendingMs") for s in snapshots),
            serverBufferedBytes=stats(s.get("bufferedBytes") for s in snapshots),
            handlingMs=stats(v for s in seconds for v in s.get("handlingMs", [])),
            sendToDisplayMs=stats(v for s in seconds for v in s.get("sendMs", [])),
            controlRttMs=intervals("controlRttMs"), iceRttMs=intervals("iceRttMs"),
            pausesOver500Ms=total("pausesOver500Ms"), unreadableMarkers=total("unreadableMarkers"),
            maxMotionGapMs=max((r["maxMotionGapMs"] for r in selected
                                if r.get("maxMotionGapMs") is not None), default=None),
            jpegMs=total("jpegMs"), nack=total("nack"), pli=total("pli"), packets=total("packets"),
            deliveredFps=stats(r.get("deliveredFps") for r in selected), decoded=total("decoded"),
            actions=total("actions"), phasesWithPeerChange=total("peerChanged"),
            exceptions=total("newExceptions"), instrumentationErrors=total("instrumentationErrors"),
            codec=sorted({r["codec"] for r in selected if r.get("codec")}),
            # Keep short repetitions visible even if the phase aggregate looks good.
            runs=[dict(seq=r["seq"], unique=r.get("uniqueFps"), inputMs=r.get("inputToDisplayMs"),
                       pauses=r.get("pausesOver500Ms"), sizeMs=r.get("sizeMs"),
                       failures=r.get("probeFailures")) for r in selected],
            retries=total("retries"), restarts=total("restarts"),
            clicks=total("clicks"), duplicateClicks=total("duplicateClicks"), duplicateKeys=total("duplicateKeys"),
            missingKeys=total("missingKeys"), unexpectedKeys=total("unexpectedKeys"),
            unsealed=sum(r.get("sealed") is False for r in selected),
            fallbackReasons=dict(Counter(reason for r in selected for reason in r.get("fallbackReasons", []))),
            ice=sorted({"/".join(str(r.get(k) or "-") for k in
                                 ("localIce", "remoteIce", "protocol", "relayProtocol")) for r in selected}),
        )

    result["all"] = describe(rows, True)
    for phase in sorted({r["phase"] for r in rows}):
        result[phase] = describe([r for r in rows if r["phase"] == phase])
    result["bySlot"] = {}
    for slot in sorted({r["slot"] for r in rows}):
        slot_rows = [r for r in rows if r["slot"] == slot]
        result["bySlot"][slot] = {
            mode: per_slot([r for r in slot_rows if r["mode"] == mode])
            for mode in sorted({r["mode"] for r in slot_rows})
        }
    if result["wallMs"] >= 3600000:
        for label, origin in [("first10m", min(map(start, rows))),
                              ("last10m", max(map(end, rows))-600)]:
            part = [r for r in rows if origin <= start(r) <= origin+600]
            if part:
                result[label] = describe(part)
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("samples", type=Path)
    parser.add_argument("runs", type=Path, nargs="+")
    parser.add_argument("--viewer", type=Path)
    args = parser.parse_args()
    host, viewer = series(args.samples), series(args.viewer)
    print(json.dumps({run.name: report(run, host, viewer) for run in args.runs}, indent=2))
