import fs from "node:fs";

interface CpuUsageSample {
  usageUsec: number;
  timestampMs: number;
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function readCgroupMemory(): { used: number | null; limit: number | null } {
  const current = readText("/sys/fs/cgroup/memory.current");
  const maximum = readText("/sys/fs/cgroup/memory.max");
  if (current) {
    const used = Number(current.trim());
    let limit: number | null = null;
    if (maximum) {
      const value = maximum.trim();
      if (value !== "max" && Number.isFinite(Number(value))) limit = Number(value);
    }
    return {
      used: Number.isFinite(used) ? used : null,
      limit,
    };
  }
  const meminfo = readText("/proc/self/status");
  if (meminfo) {
    const match = /^VmRSS:\s+(\d+)\s+kB/m.exec(meminfo);
    if (match?.[1]) return { used: Number(match[1]) * 1024, limit: null };
  }
  return { used: null, limit: null };
}

function readCpuUsageUsec(): number | null {
  const stat = readText("/sys/fs/cgroup/cpu.stat");
  if (!stat) return null;
  const match = /^usage_usec\s+(\d+)$/m.exec(stat);
  if (!match?.[1]) return null;
  return Number(match[1]);
}

export class ResourceSampler {
  private lastCpu: CpuUsageSample | null = null;
  private lastCpuPercent: number | null = null;

  sample(): {
    memoryBytes: number | null;
    memoryLimitBytes: number | null;
    cpuPercent: number | null;
  } {
    const memory = readCgroupMemory();
    const now = Date.now();
    const usage = readCpuUsageUsec();
    let cpuPercent = this.lastCpuPercent;
    if (usage !== null) {
      if (this.lastCpu) {
        const elapsedMs = now - this.lastCpu.timestampMs;
        const deltaUsec = usage - this.lastCpu.usageUsec;
        if (elapsedMs > 0 && deltaUsec >= 0) {
          cpuPercent = (deltaUsec / (elapsedMs * 1000)) * 100;
        }
      }
      this.lastCpu = { usageUsec: usage, timestampMs: now };
      this.lastCpuPercent = cpuPercent;
    }
    return {
      memoryBytes: memory.used,
      memoryLimitBytes: memory.limit,
      cpuPercent,
    };
  }
}

export function findBrowserPid(profileDir: string): number | null {
  let entries: string[];
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const cmdline = readText(`/proc/${entry}/cmdline`);
    if (!cmdline) continue;
    const args = cmdline.split("\u0000").filter(Boolean);
    if (!args.some((arg) => arg === `--user-data-dir=${profileDir}`)) continue;
    if (args.some((arg) => arg.startsWith("--type="))) continue;
    if (!args.some((arg) => /chrom(e|ium)/i.test(arg))) continue;
    return Number(entry);
  }
  return null;
}
