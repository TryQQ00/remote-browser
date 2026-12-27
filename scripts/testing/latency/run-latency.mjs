#!/usr/bin/env node
/**
 * One-command latency measurement against the test-only E2E stack.
 *
 *   node scripts/testing/latency/run-latency.mjs \
 *     --label baseline-d7f2f88 \
 *     --out scripts/testing/latency/results/baseline-d7f2f88.json
 *
 * What it does:
 *   - takes over the test-only compose project `remote-browser-e2e`
 *     (docker-compose.e2e.yml): down -v, up -d --build;
 *   - waits for /healthz and creates the E2E admin if needed;
 *   - runs measure-latency.mjs (Playwright) with the given options;
 *   - tears the stack down with `down -v --remove-orphans` unless --keep-stack.
 *
 * It never uses docker-compose.yml and never contacts a production host.
 *
 * Useful options:
 *   --repo-dir <dir>      checkout/worktree to build the stack from (default: this repo)
 *   --base-url <url>      default http://localhost:3100
 *   --test-page-url <url> default http://page.test/
 *   --label <name>        report label (default: latency)
 *   --out <file>          report path (default: scripts/testing/latency/results/<label>-<timestamp>.json)
 *   --keep-stack          leave containers/volumes running after the measurement
 *   --no-build            reuse existing :e2e images instead of rebuilding
 *   --quality <level>     low | balanced | high (default: balanced)
 *   --scenarios <list>    animated,static (default: both)
 *   --probes <n>          measured key presses per scenario (default: 50)
 *   --probe-interval-ms <n>  spacing between measured keys (default: 750)
 *   --animation-window-ms <n> FPS/throughput window (default: 10000)
 *   --no-container-stats  skip docker exec/stats sampling
 *
 * Credentials come from the same environment variables as the E2E runner
 * (E2E_ADMIN_USERNAME, E2E_ADMIN_TEMP_PASSWORD, E2E_ADMIN_PASSWORD,
 * E2E_EMPLOYEE_TEMP_PASSWORD, E2E_EMPLOYEE_PASSWORD) or their defaults;
 * they are passed to the measurement process via the environment, not argv.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULTS } from "./constants.mjs";
import {
  composeAsync,
  composeFileFor,
  composeSync,
  ensureAdmin,
  repoRootFrom,
  waitForHealth,
} from "./docker-tools.mjs";

const SCRIPT_REPO_ROOT = repoRootFrom(import.meta.url);
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const MEASURE_PATH = path.join(path.dirname(SCRIPT_PATH), "measure-latency.mjs");

const RUNNER_FLAGS = new Set([
  "keep-stack",
  "no-build",
  "help",
  "h",
  "base-url",
  "out",
  "label",
  "repo-dir",
  "admin-username",
  "admin-temp-password",
  "admin-password",
  "employee-temp-password",
  "employee-password",
]);

function parseArguments(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) continue;
    const equals = token.indexOf("=");
    if (equals !== -1) {
      values[token.slice(2, equals)] = token.slice(equals + 1);
      continue;
    }
    const key = token.slice(2);
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      values[key] = next;
      index += 1;
    } else {
      values[key] = true;
    }
  }
  return values;
}

function stringOption(value, fallback) {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

function usage() {
  console.log(
    [
      "Remote Browser latency harness",
      "",
      "Usage: node scripts/testing/latency/run-latency.mjs [options]",
      "",
      "Runs measure-latency.mjs against a fresh docker-compose.e2e.yml stack and tears it down.",
      "See docs/latency-measurement.md for the methodology and results.",
      "",
      "Common options:",
      "  --label <name>            report label (default: latency)",
      "  --out <file>              report path (default: scripts/testing/latency/results/<label>-<timestamp>.json)",
      "  --repo-dir <dir>          checkout/worktree to build from (default: this checkout)",
      "  --base-url <url>          E2E app URL (default: http://localhost:3100)",
      "  --test-page-url <url>     synthetic site base (default: http://page.test/)",
      "  --quality <level>         low | balanced | high (default: balanced)",
      "  --scenarios <list>        animated,static (default: both)",
      "  --probes <n>              key presses per scenario (default: 50)",
      "  --probe-interval-ms <n>   spacing between key presses (default: 750)",
      "  --animation-window-ms <n> FPS/throughput window (default: 10000)",
      "  --warmup-probes <n>       discarded warm-up presses (default: 3)",
      "  --keep-stack              keep the E2E stack up after the run",
      "  --no-build                reuse existing :e2e images",
      "  --no-container-stats      skip container CPU/RAM sampling",
      "  --help                    show this help",
      "",
      "Credentials are read from E2E_ADMIN_USERNAME / E2E_ADMIN_TEMP_PASSWORD / E2E_ADMIN_PASSWORD",
      "and E2E_EMPLOYEE_TEMP_PASSWORD / E2E_EMPLOYEE_PASSWORD (E2E defaults apply).",
    ].join("\n"),
  );
}

/**
 * Remove runner-only options (and credential options, which travel via env)
 * before forwarding the rest to measure-latency.mjs.
 */
function forwardMeasurementArgs(argv) {
  const forwarded = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) continue;
    const equals = token.indexOf("=");
    const name = equals === -1 ? token.slice(2) : token.slice(2, equals);
    const isFlagWithValue = equals === -1;
    const hasValue = isFlagWithValue && argv[index + 1] !== undefined && !argv[index + 1].startsWith("--");
    if (RUNNER_FLAGS.has(name)) {
      if (hasValue) index += 1;
      continue;
    }
    forwarded.push(token);
    if (hasValue) {
      forwarded.push(argv[index + 1]);
      index += 1;
    }
  }
  return forwarded;
}

async function main() {
  const rawArgs = process.argv.slice(2);
  const args = parseArguments(rawArgs);
  if (args.help === true || args.h === true) {
    usage();
    return;
  }

  const repoDir = path.resolve(stringOption(args["repo-dir"] ?? process.env.LATENCY_REPO_DIR, SCRIPT_REPO_ROOT));
  const baseUrl = stringOption(
    args["base-url"] ?? process.env.LATENCY_BASE_URL ?? process.env.E2E_BASE_URL,
    DEFAULTS.baseUrl,
  ).replace(/\/+$/, "");
  const testPageUrl = stringOption(
    args["test-page-url"] ?? process.env.E2E_TEST_PAGE_URL,
    DEFAULTS.testPageUrl,
  );
  const label = stringOption(args.label ?? process.env.LATENCY_LABEL, "latency");
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const output = path.resolve(
    stringOption(
      args.out ?? process.env.LATENCY_OUT,
      path.join(SCRIPT_REPO_ROOT, "scripts", "testing", "latency", "results", `${label}-${timestamp}.json`),
    ),
  );
  const keepStack = args["keep-stack"] === true;
  const build = args["no-build"] !== true;

  // Credentials: CLI options override env for both ensureAdmin and the child.
  // They are never placed on the child's command line.
  const adminUsername = stringOption(
    args["admin-username"] ?? process.env.E2E_ADMIN_USERNAME,
    DEFAULTS.adminUsername,
  );
  const adminTempPassword = stringOption(
    args["admin-temp-password"] ?? process.env.E2E_ADMIN_TEMP_PASSWORD,
    DEFAULTS.adminTempPassword,
  );
  const adminPassword = stringOption(
    args["admin-password"] ?? process.env.E2E_ADMIN_PASSWORD,
    DEFAULTS.adminPassword,
  );
  const employeeTempPassword = stringOption(
    args["employee-temp-password"] ?? process.env.E2E_EMPLOYEE_TEMP_PASSWORD,
    DEFAULTS.employeeTempPassword,
  );
  const employeePassword = stringOption(
    args["employee-password"] ?? process.env.E2E_EMPLOYEE_PASSWORD,
    DEFAULTS.employeePassword,
  );

  const composeFile = composeFileFor(repoDir);
  const testPage = path.join(repoDir, "scripts", "testing", "test-site", "latency.html");
  if (!existsSync(composeFile)) {
    throw new Error(`docker-compose.e2e.yml not found in ${repoDir}`);
  }
  if (!existsSync(testPage)) {
    throw new Error(
      `latency test page not found at ${testPage}; copy scripts/testing/test-site/latency.html (and the scripts/testing/latency directory for a standalone worktree) into ${repoDir} first`,
    );
  }
  if (!existsSync(MEASURE_PATH)) {
    throw new Error(`measurement script not found at ${MEASURE_PATH}`);
  }

  console.log(`[latency] repo=${repoDir}`);
  console.log(`[latency] compose=${composeFile} base=${baseUrl} label=${label}`);
  console.log(`[latency] report=${output}`);

  let measurementStatus = 1;
  let measurementRan = false;
  let stackTouched = false;
  try {
    // Own the test-only project for this run, exactly like run-e2e.sh does.
    const existing = await composeAsync(repoDir, ["ps", "-q"], { timeoutMs: 30_000 });
    if ((existing.stdout || "").trim()) {
      console.log("[latency] taking over the existing remote-browser-e2e test stack");
      composeSync(repoDir, ["down", "-v", "--remove-orphans"], { inherit: true, timeoutMs: 180_000 });
    }
    stackTouched = true;
    const upArgs = ["up", "-d", ...(build ? ["--build"] : [])];
    console.log(`[latency] docker compose ${upArgs.join(" ")}`);
    const up = composeSync(repoDir, upArgs, { inherit: true, timeoutMs: 30 * 60 * 1000 });
    if (up.status !== 0) {
      throw new Error(`docker compose ${upArgs.join(" ")} failed with exit ${up.status}`);
    }
    const health = await waitForHealth(baseUrl, 240_000);
    console.log(`[latency] app healthy at ${health.url}`);

    const admin = await ensureAdmin(repoDir, {
      baseUrl,
      username: adminUsername,
      tempPassword: adminTempPassword,
      finalPassword: adminPassword,
    });
    console.log(
      admin.created
        ? `[latency] created admin ${adminUsername}`
        : `[latency] admin ${adminUsername} already existed; password verified`,
    );

    const forwarded = forwardMeasurementArgs(rawArgs);
    const measureArgs = [
      MEASURE_PATH,
      ...forwarded,
      "--repo-dir",
      repoDir,
      "--base-url",
      baseUrl,
      "--test-page-url",
      testPageUrl,
      "--label",
      label,
      "--out",
      output,
    ];
    console.log(`[latency] starting measurement: node ${measureArgs.slice(1).join(" ")}`);
    const child = spawnSync(process.execPath, measureArgs, {
      cwd: SCRIPT_REPO_ROOT,
      stdio: "inherit",
      timeout: 15 * 60 * 1000,
      env: {
        ...process.env,
        LATENCY_REPO_DIR: repoDir,
        LATENCY_BASE_URL: baseUrl,
        LATENCY_LABEL: label,
        LATENCY_OUT: output,
        E2E_TEST_PAGE_URL: testPageUrl,
        E2E_ADMIN_USERNAME: adminUsername,
        E2E_ADMIN_TEMP_PASSWORD: adminTempPassword,
        E2E_ADMIN_PASSWORD: adminPassword,
        E2E_EMPLOYEE_TEMP_PASSWORD: employeeTempPassword,
        E2E_EMPLOYEE_PASSWORD: employeePassword,
      },
    });
    measurementRan = true;
    measurementStatus = child.status === null ? 1 : child.status;
    if (child.error) console.error(`[latency] measurement process error: ${child.error.message}`);
    if (child.status !== 0) {
      console.error(`[latency] measurement failed with exit ${child.status}`);
      if (!keepStack) {
        const logs = await composeAsync(repoDir, ["logs", "--tail=120", "app", "browser-1"], {
          timeoutMs: 60_000,
        });
        const text = `${logs.stdout || ""}${logs.stderr || ""}`.trim();
        if (text) console.error(`[latency] last app/browser-1 logs:\n${text.slice(-8000)}`);
      }
    }
  } catch (error) {
    measurementStatus = 1;
    console.error(`[latency] run failed: ${error && error.message ? error.message : error}`);
  } finally {
    if (stackTouched && !keepStack) {
      try {
        await composeAsync(repoDir, ["down", "-v", "--remove-orphans"], { timeoutMs: 180_000 });
        const remaining = await composeAsync(repoDir, ["ps", "-q"], { timeoutMs: 30_000 });
        if ((remaining.stdout || "").trim()) {
          console.error("[latency] warning: containers are still present after compose down");
        } else {
          console.log("[latency] E2E stack down; app/browser containers and volumes removed");
        }
      } catch (error) {
        console.error(`[latency] cleanup failed: ${error && error.message ? error.message : error}`);
        measurementStatus = 1;
      }
    } else if (stackTouched && keepStack) {
      console.log("[latency] --keep-stack: E2E stack left running");
      console.log(`[latency] clean up later with: docker compose -f "${composeFile}" down -v --remove-orphans`);
    }
  }

  if (measurementStatus === 0) {
    console.log(`[latency] done; report: ${output}`);
  } else if (!measurementRan) {
    console.log("[latency] no measurement was produced");
  }
  process.exitCode = measurementStatus;
}

void main().catch((error) => {
  console.error(`[latency] fatal: ${error && error.stack ? error.stack : error}`);
  process.exitCode = 1;
});
