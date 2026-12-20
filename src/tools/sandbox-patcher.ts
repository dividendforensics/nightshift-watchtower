import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, relative, resolve, sep } from "node:path";
import type { ModelProvider } from "@future-agi/omega-core";
import type { IdempotencyLedger } from "../storage/state-store.js";
import type {
  ProviderMode,
  ScanResult,
  TestRunSummary,
  VerifiedPatchResult
} from "../types.js";
import { runTargetTests } from "./repo-scanner.js";

const SANDBOX_IGNORE = new Set([
  "node_modules",
  ".git",
  "dist",
  "coverage",
  ".nightshift",
  ".omega"
]);
const SOURCE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);
const MAX_PROMPT_FILES = 6;
const MAX_FILE_BYTES = 6000;
const PATCH_ID = "TEST-FAIL-1";

export interface PatchCandidate {
  targetFile: string;
  find: string;
  replace: string;
  rationale: string;
}

export interface VerifiedNightPatchOptions {
  targetDir: string;
  scan: ScanResult;
  proposalsDir: string;
  ledger: IdempotencyLedger;
  cycleId: string;
  provider: ModelProvider;
  providerMode: ProviderMode;
  runTestsInSandbox?: (sandboxDir: string) => TestRunSummary;
}

export function buildUnifiedDiff(relPath: string, before: string, after: string): string {
  const oldLines = before.split(/\r?\n/);
  const newLines = after.split(/\r?\n/);
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (
    oldEnd > prefix &&
    newEnd > prefix &&
    oldLines[oldEnd - 1] === newLines[newEnd - 1]
  ) {
    oldEnd -= 1;
    newEnd -= 1;
  }

  const contextStart = Math.max(0, prefix - 2);
  const oldContextEnd = Math.min(oldLines.length, oldEnd + 2);
  const newContextEnd = Math.min(newLines.length, newEnd + 2);
  const oldCount = oldContextEnd - contextStart;
  const newCount = newContextEnd - contextStart;
  const normalized = relPath.replaceAll("\\", "/");

  const lines: string[] = [
    `--- a/${normalized}`,
    `+++ b/${normalized}`,
    `@@ -${contextStart + 1},${oldCount} +${contextStart + 1},${newCount} @@`
  ];
  for (let i = contextStart; i < prefix; i += 1) {
    lines.push(` ${oldLines[i] ?? ""}`);
  }
  for (let i = prefix; i < oldEnd; i += 1) {
    lines.push(`-${oldLines[i] ?? ""}`);
  }
  for (let i = prefix; i < newEnd; i += 1) {
    lines.push(`+${newLines[i] ?? ""}`);
  }
  for (let i = oldEnd; i < oldContextEnd; i += 1) {
    lines.push(` ${oldLines[i] ?? ""}`);
  }
  return lines.join("\n");
}

function copyDirFiltered(src: string, dest: string): void {
  mkdirSync(dest, { recursive: true });
  const entries = readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    if (SANDBOX_IGNORE.has(entry.name)) {
      continue;
    }
    const srcPath = join(src, entry.name);
    const destPath = join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirFiltered(srcPath, destPath);
    } else if (entry.isFile()) {
      cpSync(srcPath, destPath);
    }
  }
}

export function copyTargetToSandbox(targetDir: string): string {
  const sandboxDir = mkdtempSync(join(tmpdir(), "ns-sandbox-"));
  copyDirFiltered(targetDir, sandboxDir);
  return sandboxDir;
}

function collectSourceFiles(rootDir: string, currentDir: string, out: string[]): void {
  if (out.length >= MAX_PROMPT_FILES) {
    return;
  }
  const entries = readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (out.length >= MAX_PROMPT_FILES || SANDBOX_IGNORE.has(entry.name)) {
      continue;
    }
    const full = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(rootDir, full, out);
    } else if (entry.isFile() && SOURCE_EXTS.has(extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
}

export function proposeDeterministicPatch(
  sandboxDir: string,
  scan: ScanResult
): PatchCandidate | null {
  if (!scan.testSummary.executed || scan.testSummary.failed === 0) {
    return null;
  }
  const files: string[] = [];
  collectSourceFiles(sandboxDir, sandboxDir, files);
  const needle = "const reduction = Math.round((subtotalCents * discountPercent) / 100);";
  for (const fullPath of files) {
    const content = readFileSync(fullPath, "utf8");
    if (content.includes("applyDiscount") && content.includes(needle)) {
      return {
        targetFile: relative(sandboxDir, fullPath).replaceAll("\\", "/"),
        find: needle,
        replace: [
          "if (discountPercent < 0) {",
          '    throw new RangeError("Discount percentage cannot be negative");',
          "  }",
          `  ${needle}`
        ].join("\n"),
        rationale: "Guard applyDiscount against negative discount percentages to satisfy failing test."
      };
    }
  }
  return null;
}

function parseCandidateJson(raw: string): PatchCandidate | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
    const targetFile = typeof parsed.targetFile === "string" ? parsed.targetFile.trim() : "";
    const find = typeof parsed.find === "string" ? parsed.find : "";
    const replace = typeof parsed.replace === "string" ? parsed.replace : "";
    const rationale =
      typeof parsed.rationale === "string" && parsed.rationale.trim().length > 0
        ? parsed.rationale.trim()
        : "Proposed minimal fix for failing test suite.";
    if (!targetFile || !find || find === replace) {
      return null;
    }
    return { targetFile, find, replace, rationale };
  } catch {
    return null;
  }
}

export async function proposeLivePatch(
  sandboxDir: string,
  scan: ScanResult,
  provider: ModelProvider
): Promise<PatchCandidate | null> {
  const files: string[] = [];
  collectSourceFiles(sandboxDir, sandboxDir, files);
  const fileSnippets = files
    .map((filePath) => {
      const rel = relative(sandboxDir, filePath).replaceAll("\\", "/");
      const content = readFileSync(filePath, "utf8").slice(0, MAX_FILE_BYTES);
      return `=== FILE: ${rel} ===\n${content}`;
    })
    .join("\n\n");

  const prompt = [
    "You are an autonomous overnight patch verifier.",
    "Given the failing test summary and source files, return ONE minimal surgical code fix.",
    'Respond strictly with valid JSON: {"targetFile":"relative/path","find":"exact substring from file","replace":"replacement substring","rationale":"one concise sentence"}.',
    `Failing test command: ${scan.testSummary.command}`,
    `Failure excerpt: ${scan.testSummary.failureExcerpt}`,
    "",
    fileSnippets
  ].join("\n");

  try {
    const response = await provider.generate({
      agent: {
        id: "patch-verifier",
        name: "Patch Verifier",
        instructions:
          "Return one minimal JSON code fix matching targetFile, find, replace, rationale.",
        model: provider.id,
        tools: []
      },
      messages: [{ role: "user", content: prompt }],
      tools: [],
      modalities: ["text"]
    });
    const content = typeof response.content === "string" ? response.content : "";
    const candidate = parseCandidateJson(content);
    if (candidate) {
      return candidate;
    }
  } catch {
    // Fall back to deterministic patcher if live generation errors.
  }
  return proposeDeterministicPatch(sandboxDir, scan);
}

export function resolveInsideSandbox(sandboxDir: string, relPath: string): string | null {
  const base = resolve(sandboxDir);
  const resolvedTarget = resolve(base, relPath);
  if (!resolvedTarget.startsWith(`${base}${sep}`)) {
    return null;
  }
  return resolvedTarget;
}

function restoreFromLedger(
  ledger: IdempotencyLedger,
  cycleId: string,
  fallbackBefore: { passed: number; failed: number }
): VerifiedPatchResult | null {
  const existing = ledger.find(cycleId, "verify_night_patch", `patch:${PATCH_ID}`);
  if (!existing) {
    return null;
  }
  const meta = existing.metadata ?? {};
  const patchFilePath = typeof meta.patchFilePath === "string" ? meta.patchFilePath : undefined;
  const unifiedDiff =
    patchFilePath && existsSync(patchFilePath)
      ? readFileSync(patchFilePath, "utf8").trimEnd()
      : "";
  return {
    id: PATCH_ID,
    targetFile: typeof meta.targetFile === "string" ? meta.targetFile : "unknown",
    status: (meta.status as VerifiedPatchResult["status"]) ?? "skipped",
    summary:
      typeof meta.summary === "string" ? meta.summary : "Loaded verified patch from ledger.",
    testsBefore: (meta.testsBefore as { passed: number; failed: number }) ?? fallbackBefore,
    testsAfter: (meta.testsAfter as { passed: number; failed: number }) ?? fallbackBefore,
    unifiedDiff,
    ...(patchFilePath ? { patchFilePath } : {}),
    ...(typeof meta.reasonIfRejected === "string"
      ? { reasonIfRejected: meta.reasonIfRejected }
      : {})
  };
}

function evaluateCandidateInSandbox(
  sandboxDir: string,
  candidate: PatchCandidate,
  options: VerifiedNightPatchOptions,
  testsBefore: { passed: number; failed: number }
): VerifiedPatchResult {
  const targetPath = resolveInsideSandbox(sandboxDir, candidate.targetFile);
  if (!targetPath || !existsSync(targetPath)) {
    return {
      id: PATCH_ID,
      targetFile: candidate.targetFile,
      status: "rejected-tests-failed",
      summary: candidate.rationale,
      testsBefore,
      testsAfter: testsBefore,
      unifiedDiff: "",
      reasonIfRejected: "Candidate target file was missing or outside sandbox boundary."
    };
  }

  const original = readFileSync(targetPath, "utf8");
  if (!original.includes(candidate.find)) {
    return {
      id: PATCH_ID,
      targetFile: candidate.targetFile,
      status: "rejected-tests-failed",
      summary: candidate.rationale,
      testsBefore,
      testsAfter: testsBefore,
      unifiedDiff: "",
      reasonIfRejected: "Candidate patch snippet did not match the target file contents."
    };
  }

  const patched = original.replace(candidate.find, candidate.replace);
  writeFileSync(targetPath, patched, "utf8");
  const unifiedDiff = buildUnifiedDiff(candidate.targetFile, original, patched);
  const runTests = options.runTestsInSandbox ?? ((dir: string) => runTargetTests(dir));
  const afterSummary = runTests(sandboxDir);
  const testsAfter = { passed: afterSummary.passed, failed: afterSummary.failed };

  if (afterSummary.exitCode === 0 && afterSummary.failed === 0) {
    mkdirSync(options.proposalsDir, { recursive: true });
    const patchFilePath = join(options.proposalsDir, `${PATCH_ID}.patch`);
    writeFileSync(patchFilePath, `${unifiedDiff}\n`, "utf8");
    return {
      id: PATCH_ID,
      targetFile: candidate.targetFile,
      status: "verified-pass",
      summary: candidate.rationale,
      testsBefore,
      testsAfter,
      unifiedDiff,
      patchFilePath
    };
  }

  return {
    id: PATCH_ID,
    targetFile: candidate.targetFile,
    status: "rejected-tests-failed",
    summary: candidate.rationale,
    testsBefore,
    testsAfter,
    unifiedDiff,
    reasonIfRejected: `Sandbox tests still failed (${afterSummary.failed} failed, exit ${afterSummary.exitCode}); patch safely discarded.`
  };
}

export async function runVerifiedNightPatch(
  options: VerifiedNightPatchOptions
): Promise<VerifiedPatchResult[]> {
  if (!options.scan.testSummary.executed || options.scan.testSummary.failed === 0) {
    return [];
  }
  const testsBefore = {
    passed: options.scan.testSummary.passed,
    failed: options.scan.testSummary.failed
  };
  const restored = restoreFromLedger(options.ledger, options.cycleId, testsBefore);
  if (restored) {
    return [restored];
  }

  const sandboxDir = copyTargetToSandbox(options.targetDir);
  try {
    const candidate =
      options.providerMode === "live"
        ? await proposeLivePatch(sandboxDir, options.scan, options.provider)
        : proposeDeterministicPatch(sandboxDir, options.scan);
    if (!candidate) {
      return [];
    }
    const result = evaluateCandidateInSandbox(sandboxDir, candidate, options, testsBefore);
    options.ledger.record(options.cycleId, "verify_night_patch", `patch:${PATCH_ID}`, {
      targetFile: result.targetFile,
      status: result.status,
      summary: result.summary,
      testsBefore: result.testsBefore,
      testsAfter: result.testsAfter,
      ...(result.patchFilePath ? { patchFilePath: result.patchFilePath } : {}),
      ...(result.reasonIfRejected ? { reasonIfRejected: result.reasonIfRejected } : {})
    });
    return [result];
  } finally {
    rmSync(sandboxDir, { recursive: true, force: true });
  }
}
