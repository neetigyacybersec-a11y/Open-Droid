#!/usr/bin/env node
// ISSUE-158: scheduled/manual dependency vulnerability audit. Reuses the
// dependency-review audit signal for npm and reports Gradle/container surfaces
// honestly: unavailable is never pass.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const SCHEMA_VERSION = 1;
export const DEFAULT_WAIVERS = ".github/dependency-audit-waivers.json";
const GRADLE_FIXTURES = [
  "examples/hello-compose",
  "examples/packs-reference",
  "examples/vuln-app",
  "templates/compose-starter",
];

function nowIso() {
  return new Date().toISOString();
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeMaybe(file, text) {
  if (!file) return;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function run(cmd, args, opts = {}) {
  return spawnSync(cmd, args, {
    cwd: opts.cwd ?? process.cwd(),
    encoding: "utf8",
    timeout: opts.timeout ?? 120_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    maxBuffer: 10 * 1024 * 1024,
    shell: opts.shell ?? process.platform === "win32",
  });
}

function severityRank(s) {
  return { critical: 4, high: 3, moderate: 2, medium: 2, low: 1, info: 0, unknown: -1 }[String(s).toLowerCase()] ?? -1;
}

function normalizeSeverity(s) {
  const v = String(s ?? "unknown").toLowerCase();
  if (v === "moderate") return "medium";
  if (["critical", "high", "medium", "low", "info"].includes(v)) return v;
  return "unknown";
}

function loadWaivers(file) {
  if (!file || !existsSync(file)) return { waivers: [], errors: [] };
  const data = readJson(file);
  if (!data || !Array.isArray(data.waivers)) {
    return { waivers: [], errors: [`${file}: expected {"waivers":[...]}`] };
  }
  const errors = [];
  const waivers = [];
  for (const [i, w] of data.waivers.entries()) {
    const missing = ["id", "package", "owner", "rationale", "expires"].filter((k) => !w?.[k]);
    if (missing.length) {
      errors.push(`${file} waivers[${i}]: missing ${missing.join(", ")}`);
      continue;
    }
    const expires = Date.parse(w.expires);
    if (Number.isNaN(expires)) {
      errors.push(`${file} waivers[${i}] (${w.id}): invalid expires`);
      continue;
    }
    waivers.push({ ...w, expiresMs: expires });
  }
  return { waivers, errors };
}

function waiverFor(waivers, finding, nowMs) {
  return waivers.find(
    (w) =>
      w.expiresMs >= nowMs &&
      String(w.package) === String(finding.package) &&
      (!w.advisory || String(w.advisory) === String(finding.advisory)) &&
      (!w.ecosystem || String(w.ecosystem) === String(finding.ecosystem)),
  );
}

function summarizeNpm(cwd, opts = {}) {
  const injected = opts.npmAuditJson ?? process.env.DEPENDENCY_AUDIT_NPM_AUDIT_JSON;
  let raw = injected;
  let err = "";
  if (!raw) {
    const r = run("npm", ["audit", "--json", "--package-lock-only", "--ignore-scripts"], { cwd, timeout: 180_000 });
    raw = r.stdout ?? "";
    err = (r.stderr || r.stdout || "no output").slice(0, 300);
  }
  const parsed = readJsonFromText(raw);
  if (!parsed) {
    return {
      surface: "npm",
      status: "unavailable",
      reason: `npm audit returned no usable JSON: ${err || "injected JSON was not parseable"}`,
      findings: [],
      metadata: null,
    };
  }
  const vulns = parsed.vulnerabilities ?? {};
  const findings = [];
  for (const [name, v] of Object.entries(vulns)) {
    const via = Array.isArray(v.via) ? v.via : [];
    const advisoryVia = via.find((x) => x && typeof x === "object");
    const advisory = advisoryVia?.url ?? advisoryVia?.source ?? `npm:${name}`;
    const title = advisoryVia?.title ?? (typeof via[0] === "string" ? via[0] : "npm advisory");
    findings.push({
      ecosystem: "npm",
      surface: "npm",
      package: name,
      version: v.range ?? v.version ?? "unknown",
      fixedVersion: v.fixAvailable === true ? "available" : v.fixAvailable?.version ?? null,
      severity: normalizeSeverity(v.severity),
      advisory: String(advisory),
      title,
      path: "package-lock.json",
      direct: Boolean(v.isDirect),
      transitive: !v.isDirect,
      remediation: v.fixAvailable ? "npm audit fix (review diff) or upgrade the affected dependency" : "Upgrade or replace the affected dependency; no automatic fix reported",
    });
  }
  return {
    surface: "npm",
    status: findings.length ? "vulnerable" : "pass",
    reason: `npm audit completed (${findings.length} advisories reported)`,
    findings,
    metadata: parsed.metadata?.vulnerabilities ?? null,
  };
}

function readJsonFromText(text) {
  try {
    return JSON.parse(text);
  } catch {
    // npm may emit warnings before JSON; try from first { or [
    const i = text.search(/[{[]/);
    if (i < 0) return null;
    try {
      return JSON.parse(text.slice(i));
    } catch {
      return null;
    }
  }
}

function summarizeGradle(cwd) {
  const gradle = process.platform === "win32"
    ? run("where", ["gradle"], { cwd, timeout: 10_000 })
    : run("bash", ["-lc", "command -v gradle"], { cwd, timeout: 10_000 });
  const hasGradle = gradle.status === 0 && String(gradle.stdout).trim();
  const findings = [];
  const fixtures = [];
  for (const rel of GRADLE_FIXTURES) {
    const dir = path.join(cwd, rel);
    if (!existsSync(path.join(dir, "build.gradle.kts")) && !existsSync(path.join(dir, "build.gradle"))) {
      fixtures.push({ path: rel, status: "unavailable", reason: "fixture missing" });
      continue;
    }
    if (!hasGradle) {
      fixtures.push({ path: rel, status: "unavailable", reason: "gradle not available on PATH; resolution not attempted" });
      continue;
    }
    const r = run("gradle", [":app:dependencies", "--configuration", "releaseRuntimeClasspath", "--console=plain", "--no-daemon"], {
      cwd: dir,
      timeout: 300_000,
    });
    const out = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
    if (r.status !== 0 || /FAILED|Could not resolve/i.test(out)) {
      fixtures.push({ path: rel, status: "unavailable", reason: "Gradle dependency resolution failed or was incomplete; advisory scan not trusted" });
      continue;
    }
    fixtures.push({ path: rel, status: "unknown", reason: "Dependencies resolved; no pinned Gradle advisory scanner configured in this environment" });
  }
  const statuses = fixtures.map((f) => f.status);
  const status = statuses.includes("vulnerable") ? "vulnerable" : statuses.includes("unavailable") ? "unavailable" : statuses.includes("unknown") ? "unknown" : "pass";
  return {
    surface: "gradle",
    status,
    reason: "Gradle fixtures: " + fixtures.map((f) => `${f.path}=${f.status}`).join(", "),
    findings,
    fixtures,
  };
}

function summarizeContainer(cwd) {
  const dockerfile = path.join(cwd, "Dockerfile");
  if (!existsSync(dockerfile)) {
    return { surface: "container", status: "unavailable", reason: "Dockerfile missing", findings: [], images: [] };
  }
  const lines = readFileSync(dockerfile, "utf8").split(/\r?\n/);
  const images = lines
    .map((l) => l.match(/^\s*FROM\s+([^\s]+)(?:\s+AS\s+\S+)?\s*$/i))
    .filter(Boolean)
    .map((m) => m[1]);
  return {
    surface: "container",
    status: "unknown",
    reason: "Base image inventory checked from Dockerfile; deep image/layer vulnerability scan explicitly out of scope in this workflow (no pinned trivy/grype/osv image scanner configured) — reported as unknown, not pass.",
    findings: [],
    images,
  };
}

function overallStatus(surfaces, findings, waiverErrors) {
  if (waiverErrors.length) return "unavailable";
  const hasUnwaivedHigh = findings.some((f) => !f.waived && severityRank(f.severity) >= severityRank("high"));
  if (hasUnwaivedHigh) return "vulnerable";
  if (surfaces.some((s) => s.status === "unavailable")) return "unavailable";
  if (surfaces.some((s) => s.status === "unknown")) return "unknown";
  if (findings.some((f) => !f.waived && severityRank(f.severity) > 0)) return "vulnerable";
  return "pass";
}

export function buildReport(opts = {}) {
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const nowMs = opts.nowMs ?? Date.now();
  const waiversPath = opts.waivers ?? path.join(cwd, DEFAULT_WAIVERS);
  const { waivers, errors: waiverErrors } = loadWaivers(waiversPath);
  const surfaces = [summarizeNpm(cwd, opts), summarizeGradle(cwd), summarizeContainer(cwd)];
  const findings = surfaces.flatMap((s) => s.findings).map((f) => {
    const w = waiverFor(waivers, f, nowMs);
    return w
      ? { ...f, waived: true, waiver: { id: w.id, owner: w.owner, rationale: w.rationale, expires: w.expires } }
      : { ...f, waived: false, waiver: null };
  });
  const status = overallStatus(surfaces, findings, waiverErrors);
  const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0, unknown: 0 };
  for (const f of findings) if (!f.waived) counts[normalizeSeverity(f.severity)] = (counts[normalizeSeverity(f.severity)] ?? 0) + 1;
  return {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: new Date(nowMs).toISOString(),
    status,
    waiverErrors,
    surfaces: surfaces.map(({ findings: _f, ...rest }) => rest),
    findings,
    summary: {
      status,
      unwaived: findings.filter((f) => !f.waived).length,
      waived: findings.filter((f) => f.waived).length,
      counts,
      highestSeverity: findings.filter((f) => !f.waived).reduce((a, f) => (severityRank(f.severity) > severityRank(a) ? normalizeSeverity(f.severity) : a), "info"),
    },
  };
}

export function renderMarkdown(report) {
  const lines = [];
  lines.push(`# Dependency audit`);
  lines.push("");
  lines.push(`- Generated: ${report.generatedAt}`);
  lines.push(`- Status: **${report.status}**`);
  lines.push(`- Unwaived findings: ${report.summary.unwaived} (critical=${report.summary.counts.critical}, high=${report.summary.counts.high}, medium=${report.summary.counts.medium}, low=${report.summary.counts.low})`);
  if (report.waiverErrors.length) {
    lines.push(`- Waiver errors: ${report.waiverErrors.join("; ")}`);
  }
  lines.push("");
  lines.push(`## Surfaces`);
  for (const s of report.surfaces) {
    lines.push(`- **${s.surface}**: ${s.status} — ${s.reason}`);
    if (s.images?.length) lines.push(`  - images: ${s.images.join(", ")}`);
    if (s.fixtures?.length) for (const f of s.fixtures) lines.push(`  - ${f.path}: ${f.status} — ${f.reason}`);
  }
  lines.push("");
  lines.push(`## Findings`);
  if (!report.findings.length) {
    lines.push("- none");
  } else {
    for (const f of report.findings) {
      const w = f.waived ? ` (waived: ${f.waiver.id}, owner=${f.waiver.owner}, expires=${f.waiver.expires})` : "";
      lines.push(`- [${f.severity}] ${f.ecosystem} ${f.package}@${f.version} — ${f.title} (${f.advisory}) path=${f.path} direct=${f.direct} fixed=${f.fixedVersion ?? "n/a"}${w}`);
      lines.push(`  - remediation: ${f.remediation}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

function parseArgs(argv) {
  const opts = { format: "markdown", output: "", summary: "", waivers: DEFAULT_WAIVERS, strict: false, npmAuditJson: "" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--format") opts.format = argv[++i] ?? opts.format;
    else if (a === "--output") opts.output = argv[++i] ?? "";
    else if (a === "--summary") opts.summary = argv[++i] ?? "";
    else if (a === "--waivers") opts.waivers = argv[++i] ?? opts.waivers;
    else if (a === "--npm-audit-json") opts.npmAuditJson = argv[++i] ?? "";
    else if (a === "--strict") opts.strict = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else throw new Error(`unknown arg: ${a}`);
  }
  return opts;
}

export function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write("Usage: node scripts/dependency-audit.mjs [--format json|markdown] [--output file] [--summary file] [--waivers file] [--strict]\n");
    return 0;
  }
  const npmAuditJson = opts.npmAuditJson ? readFileSync(path.resolve(opts.npmAuditJson), "utf8") : "";
  const report = buildReport({ cwd: process.cwd(), waivers: path.resolve(opts.waivers), npmAuditJson });
  const md = renderMarkdown(report);
  const json = JSON.stringify(report, null, 2) + "\n";
  writeMaybe(opts.output, opts.format === "json" ? json : md);
  writeMaybe(opts.summary, md);
  process.stdout.write(opts.format === "json" ? json : md);
  if (opts.strict) {
    const hasUnwaivedHigh = report.findings.some((f) => !f.waived && severityRank(f.severity) >= severityRank("high"));
    const waiverErrors = report.waiverErrors.length > 0;
    if (hasUnwaivedHigh || waiverErrors) return 1;
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = main();
}
