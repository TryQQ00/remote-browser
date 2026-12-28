"""Join same-host media-load events to sample-cgroups.py samples by UTC time.

python3 scripts/testing/media-resources.py sample.jsonl test-results/rtc{1,2,3}
Use --viewer receiver.jsonl to separate a receiver on the same host.
Only intervals wholly within a measurement phase are counted. The "all"
block also includes navigation between phases but excludes login/reconnect.
"""
import argparse
import json
import statistics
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

    return dict(n=len(values), mean=average(values), p50=percentile(.5),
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
    rows = [r for r in read_lines(folder/"events.jsonl") if r["event"] == "sample"]
    if not rows:
        return {"status": summary["status"], "samples": 0}
    slots = {"browser-"+str(r["slot"].split("-")[-1]) for r in rows}

    def start(r):
        return timestamp(r["started"])

    def end(r):
        return start(r) + r["elapsedMs"] / 1000

    def describe(selected, whole=False):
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
        receiver = [g for s in viewer(intervals) for g in s["groups"].values()]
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

    result = dict(status=summary["status"], wallMs=summary["workloadWallMs"],
                  reconnectMs=summary["reconnectMs"], all=describe(rows, True))
    for phase in sorted({r["phase"] for r in rows}):
        result[phase] = describe([r for r in rows if r["phase"] == phase])
    if result["wallMs"] >= 3600000:
        for label, origin in [("first10m", min(map(start, rows))),
                              ("last10m", max(map(end, rows))-600)]:
            part = [r for r in rows if origin <= start(r) <= origin+600]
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
