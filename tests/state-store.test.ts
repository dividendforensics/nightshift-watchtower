import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AtomicCheckpointStore,
  IdempotencyLedger,
  ShiftLogStore,
  ensureWatchtowerDirs,
  resolveWatchtowerPaths
} from "../src/storage/state-store.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ns-state-"));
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

describe("state-store", () => {
  it("saves, loads, and clears atomic checkpoints while preserving history", () => {
    const base = createTempDir();
    const paths = resolveWatchtowerPaths(base);
    ensureWatchtowerDirs(paths);
    const store = new AtomicCheckpointStore(paths.checkpointFile, paths.checkpointsLogFile);

    expect(store.hasPendingCheckpoint()).toBe(false);
    expect(store.load()).toBeNull();

    store.save({
      cycleId: "cycle-1",
      workflowRunId: "run-1",
      savedAt: "2026-12-20T10:00:00.000Z",
      checkpoint: {
        phase: "after_superstep",
        superstep: 2,
        completedNodeIds: ["input", "scan_repo"],
        nextNodeIds: ["triage_findings"]
      }
    });

    expect(store.hasPendingCheckpoint()).toBe(true);
    expect(store.load()?.cycleId).toBe("cycle-1");
    store.clear();
    expect(store.hasPendingCheckpoint()).toBe(false);
  });

  it("deduplicates entries in the idempotency ledger", () => {
    const base = createTempDir();
    const paths = resolveWatchtowerPaths(base);
    const ledger = new IdempotencyLedger(paths.ledgerFile);

    expect(ledger.has("c1", "generate_proposals", "proposal:P0")).toBe(false);
    const first = ledger.record("c1", "generate_proposals", "proposal:P0", { status: "ready" });
    const second = ledger.record("c1", "generate_proposals", "proposal:P0", { status: "ignored" });

    expect(second.recordedAt).toBe(first.recordedAt);
    expect(ledger.has("c1", "generate_proposals", "proposal:P0")).toBe(true);
    expect(ledger.readAll()).toHaveLength(1);
  });

  it("records shift events, cycles, and recoveries as JSONL", () => {
    const base = createTempDir();
    const paths = resolveWatchtowerPaths(base);
    const logStore = new ShiftLogStore(paths.shiftLogFile, paths.cyclesFile, paths.recoveriesFile);

    expect(logStore.readEvents()).toEqual([]);
    logStore.log("shift.started", "Started shift", { cycleId: "c1", data: { ok: true } });
    logStore.recordRecovery({
      cycleId: "c1",
      detectedAt: "2026-12-20T10:00:00.000Z",
      resumedAt: "2026-12-20T10:00:01.000Z",
      savedPhase: "after_superstep",
      savedSuperstep: 2,
      skippedNodes: ["scan_repo"],
      resumedNodes: ["generate_proposals"],
      resumeDurationMs: 42,
      note: "Recovered cleanly."
    });

    expect(logStore.readEvents()).toHaveLength(1);
    expect(logStore.readRecoveries()).toHaveLength(1);
  });
});
