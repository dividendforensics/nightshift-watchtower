import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, join, relative } from "node:path";
import type {
  CodeMarkerFinding,
  DependencyFinding,
  ExternalIntegrationStatus,
  GitHealthSummary,
  LargeFileFinding,
  ScanResult,
  TestRunSummary
} from "../types.js";

const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", "coverage", ".nightshift", ".omega"]);
const SCANNABLE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".md"]);
const MARKER_PATTERN = /\b(TODO|FIXME|HACK)\b/;
const LARGE_FILE_LINE_THRESHOLD = 300;
const MAX_MARKERS = 40;

export interface InspectOptions {
  runTests?: boolean;
  runAudit?: boolean;
  testCommand?: string[];
  githubRepo?: string;
  githubToken?: string;
  sonarProjectKey?: string;
  sonarToken?: string;
  commandTimeoutMs?: number;
}

function collectFiles(rootDir: string, currentDir: string, out: string[]): void {
  const entries = readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) {
      continue;
    }
    const fullPath = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(rootDir, fullPath, out);
    } else if (entry.isFile() && SCANNABLE_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
      out.push(fullPath);
    }
  }
}

export function scanCodeMarkers(targetDir: string): {
  codeMarkers: CodeMarkerFinding[];
  largeFiles: LargeFileFinding[];
} {
  const files: string[] = [];
  if (existsSync(targetDir)) {
    collectFiles(targetDir, targetDir, files);
  }
  const codeMarkers: CodeMarkerFinding[] = [];
  const largeFiles: LargeFileFinding[] = [];

  for (const filePath of files) {
    const content = readFileSync(filePath, "utf8");
    const lines = content.split(/\r?\n/);
    const relPath = relative(targetDir, filePath).replaceAll("\\", "/");
    if (lines.length > LARGE_FILE_LINE_THRESHOLD) {
      largeFiles.push({ file: relPath, lines: lines.length });
    }
    inspectFileLines(relPath, lines, codeMarkers);
  }

  return { codeMarkers, largeFiles };
}

function trimMarkerPrefix(value: string): string {
  let start = 0;
  while (start < value.length) {
    const ch = value[start];
    if (ch === ":" || ch === "-" || ch === " " || ch === "\t") {
      start += 1;
    } else {
      break;
    }
  }
  return value.slice(start).trim();
}

function inspectFileLines(relPath: string, lines: string[], out: CodeMarkerFinding[]): void {
  for (let idx = 0; idx < lines.length && out.length < MAX_MARKERS; idx += 1) {
    const line = lines[idx] ?? "";
    const match = MARKER_PATTERN.exec(line);
    if (!match) {
      continue;
    }
    const tag = match[1] as "TODO" | "FIXME" | "HACK";
    const rawTail = line.slice(match.index + match[0].length);
    const text = trimMarkerPrefix(rawTail).slice(0, 160);
    out.push({ tag, file: relPath, line: idx + 1, text: text || `${tag} marker detected` });
  }
}

function checkDepRecord(
  record: unknown,
  section: "dependencies" | "devDependencies",
  out: DependencyFinding[]
): void {
  if (!record || typeof record !== "object") {
    return;
  }
  for (const [pkg, rawSpec] of Object.entries(record as Record<string, unknown>)) {
    if (typeof rawSpec !== "string") {
      continue;
    }
    const spec = rawSpec.trim();
    if (spec === "*" || spec.toLowerCase() === "latest") {
      out.push({
        packageName: pkg,
        specifier: spec,
        reason: "Unpinned version range risks unexpected breaking upgrades overnight.",
        severity: section === "dependencies" ? "P1" : "P2",
        section
      });
    } else if (/^https?:\/\//i.test(spec) || /^git\+/i.test(spec)) {
      out.push({
        packageName: pkg,
        specifier: spec,
        reason: "Direct URL/git dependency reduces reproducibility and audit visibility.",
        severity: "P2",
        section
      });
    }
  }
}

export function scanDependencies(targetDir: string, options?: { runAudit?: boolean; timeoutMs?: number }): DependencyFinding[] {
  const pkgPath = join(targetDir, "package.json");
  if (!existsSync(pkgPath)) {
    return [];
  }
  const findings: DependencyFinding[] = [];
  const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as Record<string, unknown>;

  if (!parsed.engines) {
    findings.push({
      packageName: "package.json",
      specifier: "engines",
      reason: "Missing engines.node constraint may cause runtime mismatch in CI or unattended runs.",
      severity: "P3",
      section: "metadata"
    });
  }
  checkDepRecord(parsed.dependencies, "dependencies", findings);
  checkDepRecord(parsed.devDependencies, "devDependencies", findings);

  if (options?.runAudit && existsSync(join(targetDir, "package-lock.json"))) {
    findings.push(...runNpmAudit(targetDir, options.timeoutMs ?? 20_000));
  }
  return findings;
}

function runNpmAudit(targetDir: string, timeoutMs: number): DependencyFinding[] {
  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
  try {
    const output = execFileSync(npmBin, ["audit", "--json"], {
      cwd: targetDir,
      encoding: "utf8",
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "pipe"]
    });
    return parseAuditVulnerabilities(output);
  } catch (error) {
    const stdout = (error as { stdout?: unknown }).stdout;
    if (typeof stdout === "string" && stdout.trim().startsWith("{")) {
      return parseAuditVulnerabilities(stdout);
    }
    return [];
  }
}

function parseAuditVulnerabilities(rawJson: string): DependencyFinding[] {
  try {
    const data = JSON.parse(rawJson) as { metadata?: { vulnerabilities?: Record<string, number> } };
    const counts = data.metadata?.vulnerabilities;
    if (!counts) {
      return [];
    }
    const findings: DependencyFinding[] = [];
    const levels: Array<{ key: string; severity: DependencyFinding["severity"] }> = [
      { key: "critical", severity: "P0" },
      { key: "high", severity: "P1" },
      { key: "moderate", severity: "P2" }
    ];
    for (const { key, severity } of levels) {
      const count = counts[key] ?? 0;
      if (count > 0) {
        findings.push({
          packageName: "npm-audit",
          specifier: `${count} ${key}`,
          reason: `npm audit reported ${count} ${key} vulnerability finding(s).`,
          severity,
          section: "audit"
        });
      }
    }
    return findings;
  } catch {
    return [];
  }
}

const FIXED_GIT_PATHS = [
  "C:\\Program Files\\Git\\cmd\\git.exe",
  "C:\\Program Files (x86)\\Git\\cmd\\git.exe",
  "/usr/bin/git",
  "/usr/local/bin/git",
  "/opt/homebrew/bin/git"
];

function resolveGitBinary(): string | null {
  for (const candidate of FIXED_GIT_PATHS) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function execGit(targetDir: string, args: string[], timeoutMs = 10_000): string | null {
  const gitBin = resolveGitBinary();
  if (!gitBin) {
    return null;
  }
  try {
    return execFileSync(gitBin, args, {
      cwd: targetDir,
      encoding: "utf8",
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "pipe"]
    }).trim();
  } catch {
    return null;
  }
}

export function scanGitHealth(targetDir: string): GitHealthSummary {
  if (!existsSync(join(targetDir, ".git"))) {
    return { isGitRepo: false, branch: "none", recentCommitCount: 0, dirtyFiles: 0, staleBranches: [] };
  }
  const branch = execGit(targetDir, ["rev-parse", "--abbrev-ref", "HEAD"]) ?? "unknown";
  const commitCountRaw = execGit(targetDir, ["rev-list", "--count", "--since=14.days", "HEAD"]);
  const recentCommitCount = commitCountRaw ? Number.parseInt(commitCountRaw, 10) || 0 : 0;
  const statusRaw = execGit(targetDir, ["status", "--porcelain"]) ?? "";
  const dirtyFiles = statusRaw.length === 0 ? 0 : statusRaw.split(/\r?\n/).filter(Boolean).length;
  const staleBranches = detectStaleBranches(targetDir);

  return { isGitRepo: true, branch, recentCommitCount, dirtyFiles, staleBranches };
}

function detectStaleBranches(targetDir: string): string[] {
  const format = "%(refname:short)|%(committerdate:unix)";
  const raw = execGit(targetDir, ["for-each-ref", `--format=${format}`, "refs/heads"]);
  if (!raw) {
    return [];
  }
  const cutoffUnix = Math.floor(Date.now() / 1000) - 30 * 24 * 3600;
  const stale: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const [name, tsStr] = line.split("|");
    const ts = Number.parseInt(tsStr ?? "", 10);
    if (name && name !== "main" && name !== "master" && Number.isFinite(ts) && ts < cutoffUnix) {
      stale.push(name);
    }
  }
  return stale;
}

function parseNodeTestCounts(output: string): { passed: number; failed: number } {
  const passMatch = /(?:#\s*pass|tests\s+\d+\s+pass)\s+(\d+)/i.exec(output) ?? /\bpass\s+(\d+)/i.exec(output);
  const failMatch = /(?:#\s*fail)\s+(\d+)/i.exec(output) ?? /\bfail\s+(\d+)/i.exec(output);
  const passed = passMatch ? Number.parseInt(passMatch[1] ?? "0", 10) : 0;
  const failed = failMatch ? Number.parseInt(failMatch[1] ?? "0", 10) : 0;
  return { passed, failed };
}

function extractFailureExcerpt(output: string): string {
  const lines = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const interesting = lines.filter(
    (line) => /not ok|fail|error|assert|✖/i.test(line)
  );
  return (interesting.length > 0 ? interesting : lines).slice(0, 6).join(" | ").slice(0, 420);
}

export function runTargetTests(
  targetDir: string,
  command?: string[],
  timeoutMs = 30_000
): TestRunSummary {
  const pkgPath = join(targetDir, "package.json");
  if (!command && !existsSync(pkgPath)) {
    return { executed: false, command: "none", exitCode: 0, passed: 0, failed: 0, durationMs: 0, failureExcerpt: "" };
  }
  if (!command) {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, string> };
    if (!pkg.scripts?.test) {
      return { executed: false, command: "none", exitCode: 0, passed: 0, failed: 0, durationMs: 0, failureExcerpt: "" };
    }
  }
  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
  const resolved = command && command.length > 0 ? command : [npmBin, "test"];
  const [bin, ...args] = resolved;
  const useCmdShim = process.platform === "win32" && bin.toLowerCase().endsWith(".cmd");
  const execBin = useCmdShim ? "cmd.exe" : bin;
  const execArgs = useCmdShim ? ["/d", "/s", "/c", bin, ...args] : args;
  const start = Date.now();
  try {
    const stdout = execFileSync(execBin, execArgs, {
      cwd: targetDir,
      encoding: "utf8",
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "pipe"]
    });
    const counts = parseNodeTestCounts(stdout);
    return {
      executed: true,
      command: resolved.join(" "),
      exitCode: 0,
      passed: counts.passed,
      failed: counts.failed,
      durationMs: Date.now() - start,
      failureExcerpt: ""
    };
  } catch (error) {
    const execErr = error as { status?: number; stdout?: string; stderr?: string; message?: string };
    const combined = `${execErr.stdout ?? ""}\n${execErr.stderr ?? ""}\n${execErr.message ?? ""}`;
    const counts = parseNodeTestCounts(combined);
    return {
      executed: true,
      command: resolved.join(" "),
      exitCode: typeof execErr.status === "number" ? execErr.status : 1,
      passed: counts.passed,
      failed: counts.failed > 0 ? counts.failed : 1,
      durationMs: Date.now() - start,
      failureExcerpt: extractFailureExcerpt(combined)
    };
  }
}

export async function fetchOptionalGitHubIssues(
  repoSlug?: string,
  token?: string
): Promise<ExternalIntegrationStatus> {
  if (!repoSlug) {
    return {
      enabled: false,
      source: "github",
      status: "skipped",
      summary: "Skipped (GITHUB_REPO not configured).",
      items: []
    };
  }
  try {
    const headers: Record<string, string> = { Accept: "application/vnd.github+json" };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const response = await fetch(
      `https://api.github.com/repos/${repoSlug}/issues?state=open&sort=updated&direction=asc&per_page=10`,
      { headers }
    );
    if (!response.ok) {
      return {
        enabled: true,
        source: "github",
        status: "error",
        summary: `GitHub API returned HTTP ${response.status}.`,
        items: []
      };
    }
    const issues = (await response.json()) as Array<{
      number: number;
      title: string;
      html_url: string;
      updated_at: string;
      pull_request?: unknown;
    }>;
    const pureIssues = issues.filter((item) => !item.pull_request);
    return {
      enabled: true,
      source: "github",
      status: "ok",
      summary: `Fetched ${pureIssues.length} open issue(s) from ${repoSlug}.`,
      items: pureIssues.slice(0, 5).map((issue) => ({
        id: `GH-${issue.number}`,
        title: issue.title,
        url: issue.html_url,
        detail: `Last updated ${issue.updated_at.slice(0, 10)}`
      }))
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      enabled: true,
      source: "github",
      status: "error",
      summary: `GitHub fetch failed: ${msg}`,
      items: []
    };
  }
}

export async function fetchOptionalSonarStatus(
  projectKey?: string,
  token?: string
): Promise<ExternalIntegrationStatus> {
  if (!projectKey) {
    return {
      enabled: false,
      source: "sonarqube",
      status: "skipped",
      summary: "Skipped (SONAR_PROJECT_KEY not configured).",
      items: []
    };
  }
  try {
    const headers: Record<string, string> = {};
    if (token) {
      headers.Authorization = `Basic ${Buffer.from(`${token}:`).toString("base64")}`;
    }
    const url = `https://sonarcloud.io/api/qualitygates/project_status?projectKey=${encodeURIComponent(projectKey)}`;
    const response = await fetch(url, { headers });
    if (!response.ok) {
      return {
        enabled: true,
        source: "sonarqube",
        status: "error",
        summary: `SonarQube Cloud returned HTTP ${response.status}.`,
        items: []
      };
    }
    const payload = (await response.json()) as {
      projectStatus?: {
        status?: string;
        conditions?: Array<{ metricKey: string; status: string; actualValue?: string }>;
      };
    };
    const gateStatus = payload.projectStatus?.status ?? "UNKNOWN";
    const failing = (payload.projectStatus?.conditions ?? []).filter((c) => c.status !== "OK");
    return {
      enabled: true,
      source: "sonarqube",
      status: "ok",
      summary: `Quality Gate: ${gateStatus} (${failing.length} non-OK condition(s)).`,
      items: failing.map((cond) => ({
        id: `SONAR-${cond.metricKey}`,
        title: `Metric ${cond.metricKey} is ${cond.status}`,
        detail: `Actual value: ${cond.actualValue ?? "n/a"}`
      }))
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      enabled: true,
      source: "sonarqube",
      status: "error",
      summary: `SonarQube Cloud fetch failed: ${msg}`,
      items: []
    };
  }
}

export async function inspectRepository(
  targetDir: string,
  options: InspectOptions = {}
): Promise<ScanResult> {
  const { codeMarkers, largeFiles } = scanCodeMarkers(targetDir);
  const dependencies = scanDependencies(targetDir, {
    runAudit: options.runAudit ?? false,
    timeoutMs: options.commandTimeoutMs
  });
  const gitHealth = scanGitHealth(targetDir);
  const testSummary =
    options.runTests === false
      ? { executed: false, command: "skipped", exitCode: 0, passed: 0, failed: 0, durationMs: 0, failureExcerpt: "" }
      : runTargetTests(targetDir, options.testCommand, options.commandTimeoutMs);
  const githubIssues = await fetchOptionalGitHubIssues(options.githubRepo, options.githubToken);
  const sonarStatus = await fetchOptionalSonarStatus(options.sonarProjectKey, options.sonarToken);

  return {
    targetDir,
    scannedAt: new Date().toISOString(),
    codeMarkers,
    largeFiles,
    dependencies,
    gitHealth,
    testSummary,
    githubIssues,
    sonarStatus
  };
}
