import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppConfig } from "./config.js";

interface CpuSample {
  idle: number;
  total: number;
}

let previousCpu: CpuSample | null = null;

function readCpuSample(): CpuSample | null {
  try {
    const stat = fs.readFileSync("/proc/stat", "utf8");
    const line = stat.split("\n").find((entry) => entry.startsWith("cpu "));
    if (!line) return null;
    const fields = line.trim().split(/\s+/).slice(1).map(Number);
    if (fields.length < 4 || fields.some((value) => !Number.isFinite(value))) return null;
    const idle = (fields[3] ?? 0) + (fields[4] ?? 0);
    const total = fields.reduce((sum, value) => sum + value, 0);
    return { idle, total };
  } catch {
    return null;
  }
}

function readMemInfo(): { total: number; available: number } | null {
  try {
    const content = fs.readFileSync("/proc/meminfo", "utf8");
    const values = new Map<string, number>();
    for (const line of content.split("\n")) {
      const match = /^(\w+):\s+(\d+)\s+kB/.exec(line);
      if (match?.[1] && match[2]) values.set(match[1], Number(match[2]) * 1024);
    }
    const total = values.get("MemTotal");
    const available = values.get("MemAvailable");
    if (total && available !== undefined) return { total, available };
  } catch {
    // Fall through to os.freemem.
  }
  return null;
}

function readDiskUsage(target: string): { totalBytes: number; freeBytes: number; usedBytes: number } | null {
  try {
    const stats = fs.statfsSync(target);
    const totalBytes = Number(stats.blocks) * Number(stats.bsize);
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    return { totalBytes, freeBytes, usedBytes: Math.max(0, totalBytes - freeBytes) };
  } catch {
    return null;
  }
}

export interface HostMetrics {
  cpuCount: number;
  cpuPercent: number | null;
  loadAverage: number[];
  memoryTotalBytes: number;
  memoryAvailableBytes: number;
  memoryUsedBytes: number;
  memoryPercent: number;
  diskTotalBytes: number | null;
  diskUsedBytes: number | null;
  diskFreeBytes: number | null;
  diskPercent: number | null;
  uptimeSeconds: number;
  appRssBytes: number;
  appHeapUsedBytes: number;
  collectedAt: string;
}

export function collectHostMetrics(config: AppConfig): HostMetrics {
  const sample = readCpuSample();
  let cpuPercent: number | null = null;
  if (sample && previousCpu) {
    const totalDelta = sample.total - previousCpu.total;
    const idleDelta = sample.idle - previousCpu.idle;
    if (totalDelta > 0) {
      cpuPercent = Math.max(0, Math.min(100, (1 - idleDelta / totalDelta) * 100));
    }
  }
  if (sample) previousCpu = sample;

  const memory = readMemInfo() ?? {
    total: os.totalmem(),
    available: os.freemem(),
  };
  const disk = readDiskUsage(path.resolve(config.dataDir));
  const memoryUsed = Math.max(0, memory.total - memory.available);
  const processMemory = process.memoryUsage();

  return {
    cpuCount: os.cpus().length,
    cpuPercent,
    loadAverage: os.loadavg(),
    memoryTotalBytes: memory.total,
    memoryAvailableBytes: memory.available,
    memoryUsedBytes: memoryUsed,
    memoryPercent: memory.total > 0 ? (memoryUsed / memory.total) * 100 : 0,
    diskTotalBytes: disk?.totalBytes ?? null,
    diskUsedBytes: disk?.usedBytes ?? null,
    diskFreeBytes: disk?.freeBytes ?? null,
    diskPercent:
      disk && disk.totalBytes > 0 ? Math.max(0, Math.min(100, ((disk.totalBytes - disk.freeBytes) / disk.totalBytes) * 100)) : null,
    uptimeSeconds: os.uptime(),
    appRssBytes: processMemory.rss,
    appHeapUsedBytes: processMemory.heapUsed,
    collectedAt: new Date().toISOString(),
  };
}
