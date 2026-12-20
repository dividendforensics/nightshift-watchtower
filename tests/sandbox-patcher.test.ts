import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createOfflineWatchtowerProvider } from "../src/agents/model-provider.js";
import { IdempotencyLedger } from "../src/storage/state-store.js";
import { inspectRepository } from "../src/tools/repo-scanner.js";
import { buildUnifiedDiff, resolveInsideSandbox, runVerifiedNightPatch } from "../src/tools/sandbox-patcher.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ns-patch-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("sandbox-patcher", () => {
  it("builds a clean unified diff with context, deletions, and additions", () => {
    const diff = buildUnifiedDiff("src/math.js", "a\nb\nc\nd", "a\nb\nC\nd");
    expect(diff).toContain("--- a/src/math.js");
    expect(diff).toContain("+++ b/src/math.js");
    expect(diff).toContain("-c");
    expect(diff).toContain("+C");
  });

  it("verifies a deterministic patch in an isolated sandbox without modifying target files", async () => {
    const stateDir = createTempDir();
    const proposalsDir = join(stateDir, "proposals");
    const ledger = new IdempotencyLedger(join(stateDir, "ledger.jsonl"));
    const targetDir = resolve("examples", "sample-target-repo");
    const ordersPath = join(targetDir, "src", "orders.mjs");
    const beforeTargetContent = readFileSync(ordersPath, "utf8");

    const scan = await inspectRepository(targetDir, { runTests: true });
    expect(scan.testSummary.failed).toBeGreaterThanOrEqual(1);

    const patches = await runVerifiedNightPatch({
      targetDir,
      scan,
      proposalsDir,
      ledger,
      cycleId: "cycle-patch-1",
      provider: createOfflineWatchtowerProvider(),
      providerMode: "offline-deterministic"
    });

    expect(patches).toHaveLength(1);
    const patch = patches[0]!;
    expect(patch.status).toBe("verified-pass");
    expect(patch.testsBefore.failed).toBeGreaterThanOrEqual(1);
    expect(patch.testsAfter.failed).toBe(0);
    expect(patch.testsAfter.passed).toBeGreaterThanOrEqual(3);
    expect(patch.patchFilePath).toBeTruthy();
    expect(existsSync(patch.patchFilePath!)).toBe(true);
    expect(patch.unifiedDiff).toContain("RangeError");
    expect(readFileSync(ordersPath, "utf8")).toBe(beforeTargetContent);

    const cached = await runVerifiedNightPatch({
      targetDir,
      scan,
      proposalsDir,
      ledger,
      cycleId: "cycle-patch-1",
      provider: createOfflineWatchtowerProvider(),
      providerMode: "offline-deterministic"
    });
    expect(cached[0]?.status).toBe("verified-pass");
    expect(cached[0]?.unifiedDiff).toBe(patch.unifiedDiff);
  });

  it("rejects path traversal attempts in candidate target files", () => {
    const sandboxDir = createTempDir();
    const resolved = resolveInsideSandbox(sandboxDir, "../outside.txt");
    expect(resolved).toBeNull();
  });

  it("discards patches honestly when sandbox tests still fail", async () => {
    const stateDir = createTempDir();
    const proposalsDir = join(stateDir, "proposals");
    const ledger = new IdempotencyLedger(join(stateDir, "ledger.jsonl"));
    const targetDir = resolve("examples", "sample-target-repo");
    const scan = await inspectRepository(targetDir, { runTests: true });

    const patches = await runVerifiedNightPatch({
      targetDir,
      scan,
      proposalsDir,
      ledger,
      cycleId: "cycle-patch-fail",
      provider: createOfflineWatchtowerProvider(),
      providerMode: "offline-deterministic",
      runTestsInSandbox: () => ({
        executed: true,
        command: "npm test",
        exitCode: 1,
        passed: 2,
        failed: 1,
        durationMs: 10,
        failureExcerpt: "Still failing"
      })
    });

    expect(patches).toHaveLength(1);
    expect(patches[0]?.status).toBe("rejected-tests-failed");
    expect(patches[0]?.patchFilePath).toBeUndefined();
    expect(patches[0]?.reasonIfRejected).toContain("safely discarded");
  });

  it("returns empty array when no tests failed", async () => {
    const stateDir = createTempDir();
    const ledger = new IdempotencyLedger(join(stateDir, "ledger.jsonl"));
    const scan = await inspectRepository(resolve("examples", "sample-target-repo"), {
      runTests: false
    });
    const patches = await runVerifiedNightPatch({
      targetDir: resolve("examples", "sample-target-repo"),
      scan,
      proposalsDir: join(stateDir, "proposals"),
      ledger,
      cycleId: "cycle-clean",
      provider: createOfflineWatchtowerProvider(),
      providerMode: "offline-deterministic"
    });
    expect(patches).toEqual([]);
  });
});
