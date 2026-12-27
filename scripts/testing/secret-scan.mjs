#!/usr/bin/env node
/**
 * Lightweight tracked-file secret scan.
 *
 * This is deliberately conservative: it looks for high-confidence credential
 * formats and dangerous file names, not for generic "password" words that
 * appear throughout documentation and configuration templates. It never
 * prints matched values, only file paths, line numbers and rule names.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const output = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" });
const files = output.split("\0").filter(Boolean);

const RULES = [
  {
    name: "private-key-block",
    pattern: /-----BEGIN (?:RSA |DSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/g,
  },
  { name: "aws-access-key", pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "github-token", pattern: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g },
  { name: "github-fine-grained-token", pattern: /\bgithub_pat_[A-Za-z0-9_]{60,}\b/g },
  { name: "slack-token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { name: "telegram-bot-token", pattern: /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g },
  { name: "openai-like-key", pattern: /\bsk-[A-Za-z0-9]{32,}\b/g },
];

const RISKY_FILE_PATTERNS = [
  /(^|\/)\.env$/,
  /(^|\/)\.env\.(?!example$)[^/]+$/,
  /(^|\/)id_rsa(\.pub)?$/,
  /\.(?:pem|key|p12|pfx)$/,
  /(^|\/)\.secrets\//,
  /(^|\/)backups\//,
];

const findings = [];
for (const relative of files) {
  const normalized = relative.replaceAll("\\", "/");
  if (RISKY_FILE_PATTERNS.some((pattern) => pattern.test(normalized))) {
    findings.push({ file: normalized, line: 0, rule: "risky-file" });
    continue;
  }
  if (/\.(?:png|jpe?g|webp|gif|xwd|ico|woff2?|ttf|eot|so|dll|exe|zip|gz|pdf)$/i.test(normalized)) {
    continue;
  }
  const absolute = path.join(root, relative);
  let info;
  try {
    info = statSync(absolute);
  } catch {
    continue;
  }
  if (!info.isFile() || info.size > 2 * 1024 * 1024) continue;
  let content;
  try {
    content = readFileSync(absolute, "utf8");
  } catch {
    continue;
  }
  if (content.includes("\u0000")) continue;
  for (const rule of RULES) {
    rule.pattern.lastIndex = 0;
    let match;
    while ((match = rule.pattern.exec(content)) !== null) {
      const line = content.slice(0, match.index).split("\n").length;
      findings.push({ file: normalized, line, rule: rule.name });
    }
  }
}

if (findings.length > 0) {
  console.error("Potential secrets detected in tracked files:");
  for (const finding of findings) {
    console.error(`${finding.file}:${finding.line} [${finding.rule}]`);
  }
  process.exit(1);
}
console.log(`Secret scan clean: ${files.length} tracked files checked.`);
