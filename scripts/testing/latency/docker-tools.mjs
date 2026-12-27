/**
 * Docker / compose helpers for the latency harness.
 *
 * Only the test-only docker-compose.e2e.yml stack is ever addressed here.
 * Nothing in this file talks to a production deployment.
 */
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

export function repoRootFrom(metaUrl) {
  return path.resolve(path.dirname(fileURLToPath(metaUrl)), "..", "..", "..");
}

export function composeFileFor(repoDir) {
  return path.join(repoDir, "docker-compose.e2e.yml");
}

export function runSync(command, args, options = {}) {
  const { input, inherit = false, cwd, timeoutMs = 0 } = options;
  const result = spawnSync(command, args, {
    cwd,
    input,
    encoding: "utf8",
    stdio: inherit ? "inherit" : "pipe",
    timeout: timeoutMs > 0 ? timeoutMs : undefined,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  return {
    status: result.status,
    stdout: inherit ? "" : result.stdout ?? "",
    stderr: inherit ? "" : result.stderr ?? "",
    signal: result.signal,
  };
}

export function runAsync(command, args, options = {}) {
  const { input, cwd, timeoutMs = 0 } = options;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { cwd, windowsHide: true });
    } catch (error) {
      resolve({ status: null, stdout: "", stderr: "", error, timedOut: false });
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill();
        } catch {
          // ignore
        }
      }, timeoutMs);
    }
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => finish({ status: null, stdout, stderr, error, timedOut }));
    child.on("close", (code) => finish({ status: code, stdout, stderr, error: null, timedOut }));
    if (input !== undefined) {
      try {
        child.stdin.write(input);
        child.stdin.end();
      } catch {
        // The close/error handler reports the failure.
      }
    }
  });
}

export function dockerSync(args, options = {}) {
  return runSync("docker", args, options);
}

export function dockerAsync(args, options = {}) {
  return runAsync("docker", args, options);
}

export function composeSync(repoDir, args, options = {}) {
  return runSync("docker", ["compose", "-f", composeFileFor(repoDir), ...args], options);
}

export function composeAsync(repoDir, args, options = {}) {
  return runAsync("docker", ["compose", "-f", composeFileFor(repoDir), ...args], options);
}

export function assertOk(result, label) {
  if (result.status !== 0) {
    const detail = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
    throw new Error(`${label} failed (exit ${result.status})${detail ? `:\n${detail.slice(0, 4000)}` : ""}`);
  }
  return result;
}

export async function waitForHealth(baseUrl, timeoutMs = 240_000, intervalMs = 1000) {
  const url = `${baseUrl.replace(/\/+$/, "")}/healthz`;
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(5000), cache: "no-store" });
      if (response.ok) {
        await response.text().catch(() => "");
        return { ok: true, url, elapsedMs: timeoutMs - (deadline - Date.now()) };
      }
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error && error.message ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`app health check did not become ready at ${url}: ${lastError}`);
}

async function canLogin(baseUrl, username, password) {
  try {
    const response = await fetch(`${baseUrl.replace(/\/+$/, "")}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: baseUrl.replace(/\/+$/, "") },
      body: JSON.stringify({ username, password }),
      signal: AbortSignal.timeout(10000),
    });
    const text = await response.text().catch(() => "");
    if (!response.ok) return { ok: false, status: response.status, body: text.slice(0, 300) };
    return { ok: true, status: response.status };
  } catch (error) {
    return { ok: false, error: error && error.message ? error.message : String(error) };
  }
}

/**
 * Creates the E2E admin if it does not exist yet. A fresh E2E stack always
 * needs it; a reused stack (or a second measurement against a kept stack) may
 * already have it, in which case we only verify that one of the known
 * passwords works.
 */
export async function ensureAdmin(repoDir, options) {
  const { baseUrl, username, tempPassword, finalPassword } = options;
  const exec = await composeAsync(
    repoDir,
    [
      "exec",
      "-T",
      "app",
      "node",
      "apps/server/dist/cli.js",
      "create-admin",
      "--username",
      username,
      "--display-name",
      "Latency Admin",
      "--password-stdin",
    ],
    { input: tempPassword, timeoutMs: 60_000 },
  );
  if (exec.status === 0) {
    return { created: true, output: (exec.stdout || "").trim() };
  }
  const tempLogin = await canLogin(baseUrl, username, tempPassword);
  if (tempLogin.ok) return { created: false, existing: true, password: tempPassword };
  const finalLogin = await canLogin(baseUrl, username, finalPassword);
  if (finalLogin.ok) return { created: false, existing: true, password: finalPassword };
  const detail = [exec.stdout, exec.stderr].filter(Boolean).join("\n").trim();
  throw new Error(
    `could not create or log in as admin "${username}": create-admin exit ${exec.status}; ${detail.slice(0, 2000)}`,
  );
}

/** Resolve one container id per compose service. */
export async function resolveContainers(repoDir, services) {
  const entries = await Promise.all(
    services.map(async (service) => {
      const result = await composeAsync(repoDir, ["ps", "-q", service], { timeoutMs: 30_000 });
      if (result.status !== 0) {
        throw new Error(
          `compose ps failed for ${service}: ${(result.stderr || result.stdout || "").trim().slice(0, 500)}`,
        );
      }
      const ids = (result.stdout || "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      return [service, ids[0] ?? null];
    }),
  );
  const containers = {};
  for (const [service, id] of entries) {
    if (!id) throw new Error(`container for compose service "${service}" was not found`);
    containers[service] = id;
  }
  return containers;
}

const CGROUP_SCRIPT = [
  "cat /sys/fs/cgroup/cpu.stat",
  "echo __RB_MEM__",
  "cat /sys/fs/cgroup/memory.current",
  "echo __RB_MAX__",
  "cat /sys/fs/cgroup/memory.max",
].join("; ");

function parseCgroupOutput(stdout) {
  const [cpuPart = "", rest = ""] = String(stdout).split("__RB_MEM__");
  const [memPart = "", maxPart = ""] = rest.split("__RB_MAX__");
  const usageMatch = /^usage_usec\s+(\d+)$/m.exec(cpuPart);
  const periodsMatch = /^nr_periods\s+(\d+)$/m.exec(cpuPart);
  const throttledMatch = /^nr_throttled\s+(\d+)$/m.exec(cpuPart);
  const throttledUsecMatch = /^throttled_usec\s+(\d+)$/m.exec(cpuPart);
  const memoryCurrent = Number.parseInt(memPart.trim(), 10);
  const maxText = maxPart.trim();
  const memoryMax = maxText === "max" || maxText === "" ? null : Number.parseInt(maxText, 10);
  return {
    cpuUsageUsec: usageMatch ? Number(usageMatch[1]) : null,
    cpuNrPeriods: periodsMatch ? Number(periodsMatch[1]) : null,
    cpuNrThrottled: throttledMatch ? Number(throttledMatch[1]) : null,
    cpuThrottledUsec: throttledUsecMatch ? Number(throttledUsecMatch[1]) : null,
    memoryCurrentBytes: Number.isFinite(memoryCurrent) ? memoryCurrent : null,
    memoryMaxBytes: Number.isFinite(memoryMax) ? memoryMax : null,
  };
}

/**
 * Reads cgroup v2 CPU counters and memory.current / memory.max from each
 * container. The timestamps let us compute the average CPU over a phase from
 * the usage_usec delta (100% = one full CPU core, matching docker stats).
 */
export async function readCgroupSnapshots(containers) {
  const entries = await Promise.all(
    Object.entries(containers).map(async ([service, id]) => {
      const startedAt = Date.now();
      // `-T` is a `docker compose exec` flag; plain `docker exec` takes no TTY
      // flag and rejects it. This path deliberately uses `docker exec <id>`.
      const result = await dockerAsync(["exec", id, "sh", "-c", CGROUP_SCRIPT], {
        timeoutMs: 20_000,
      });
      const finishedAt = Date.now();
      if (result.status !== 0) {
        return [
          service,
          {
            service,
            containerId: id,
            sampledAtMs: (startedAt + finishedAt) / 2,
            error: (result.stderr || result.stdout || `exit ${result.status}`).trim().slice(0, 500),
            cpuUsageUsec: null,
            memoryCurrentBytes: null,
            memoryMaxBytes: null,
          },
        ];
      }
      return [
        service,
        {
          service,
          containerId: id,
          sampledAtMs: (startedAt + finishedAt) / 2,
          ...parseCgroupOutput(result.stdout),
        },
      ];
    }),
  );
  return Object.fromEntries(entries);
}

export function parseDockerSize(value) {
  if (value === null || value === undefined) return null;
  const match = /^([\d.]+)\s*([A-Za-z]+)$/.exec(String(value).trim());
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount)) return null;
  const unit = match[2].toLowerCase();
  const binary = {
    b: 1,
    kib: 1024,
    mib: 1024 ** 2,
    gib: 1024 ** 3,
    tib: 1024 ** 4,
    kb: 1000,
    mb: 1000 ** 2,
    gb: 1000 ** 3,
    tb: 1000 ** 4,
  };
  const multiplier = binary[unit];
  return multiplier ? Math.round(amount * multiplier) : null;
}

/**
 * One `docker stats --no-stream` sample (about one second). This is the
 * human-friendly memory/CPU view; phase CPU averages come from cgroup deltas.
 */
export async function readDockerStats(containers) {
  const ids = Object.values(containers);
  const sampledAtMs = Date.now();
  const result = await dockerAsync(
    [
      "stats",
      "--no-stream",
      "--format",
      "{{.ID}}|{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}|{{.MemPerc}}",
      ...ids,
    ],
    { timeoutMs: 30_000 },
  );
  const services = {};
  if (result.status !== 0) {
    return { sampledAtMs, services, error: (result.stderr || result.stdout || `exit ${result.status}`).trim().slice(0, 800) };
  }
  const lines = (result.stdout || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (const line of lines) {
    const [idShort, name, cpuPerc, memUsage, memPerc] = line.split("|");
    let service = null;
    for (const [candidate, fullId] of Object.entries(containers)) {
      if (fullId.startsWith(idShort) || idShort.startsWith(fullId.slice(0, 12))) {
        service = candidate;
        break;
      }
    }
    if (!service && name) {
      for (const candidate of Object.keys(containers)) {
        if (name.includes(`-${candidate}-`)) {
          service = candidate;
          break;
        }
      }
    }
    if (!service) continue;
    const [usedText, limitText] = String(memUsage || "").split(" / ");
    services[service] = {
      containerId: containers[service],
      name: name || null,
      cpuPercent: Number.parseFloat(cpuPerc) || 0,
      memoryUsedBytes: parseDockerSize(usedText),
      memoryLimitBytes: parseDockerSize(limitText),
      memoryPercent: Number.parseFloat(memPerc) || 0,
      raw: { cpuPerc: cpuPerc || null, memUsage: memUsage || null, memPerc: memPerc || null },
    };
  }
  return { sampledAtMs, services };
}

export function getGitInfo(repoDir) {
  try {
    const head = runSync("git", ["-C", repoDir, "rev-parse", "HEAD"]);
    const log = runSync("git", ["-C", repoDir, "log", "-1", "--format=%cI%n%s"]);
    const status = runSync("git", ["-C", repoDir, "status", "--porcelain", "--untracked-files=no"]);
    const [committedAt, subject] = (log.stdout || "").trim().split(/\r?\n/);
    return {
      commit: (head.stdout || "").trim(),
      committedAt: committedAt || null,
      subject: subject || null,
      trackedChanges: (status.stdout || "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
      clean: (status.stdout || "").trim() === "",
    };
  } catch (error) {
    return { error: error && error.message ? error.message : String(error) };
  }
}

export function getImageInfo(images) {
  const result = {};
  for (const image of images) {
    const inspect = runSync("docker", ["image", "inspect", image, "--format", "{{.Id}}|{{.Created}}"]);
    if (inspect.status === 0) {
      const [id, created] = (inspect.stdout || "").trim().split("|");
      result[image] = { id: id || null, created: created || null };
    } else {
      result[image] = { error: (inspect.stderr || "").trim().slice(0, 300) };
    }
  }
  return result;
}

export function getDockerVersions() {
  const server = dockerSync(["version", "--format", "{{.Server.Version}}"]);
  const compose = dockerSync(["compose", "version", "--short"]);
  const composeFull = dockerSync(["compose", "version"]);
  return {
    serverVersion: server.status === 0 ? (server.stdout || "").trim() : null,
    composeVersion:
      compose.status === 0 && (compose.stdout || "").trim()
        ? (compose.stdout || "").trim()
        : composeFull.status === 0
          ? (composeFull.stdout || "").trim()
          : null,
  };
}
