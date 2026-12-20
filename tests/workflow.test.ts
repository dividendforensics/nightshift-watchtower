import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runShiftDaemon } from "../src/daemon/shift-daemon.js";
import { buildMorningReportData, runNightShiftCycle } from "../src/workflow/nightshift-workflow.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ns-wf-"));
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

describe("nightshift workflow & daemon", () => {
  it("runs two consecutive cycles and recalls prior findings from Omega Memory snapshot", async () => {
    const stateDir = createTempDir();
    const targetDir = join(process.cwd(), "examples", "sample-target-repo");

    const first = await runNightShiftCycle({
      targetDir,
      stateBaseDir: stateDir,
      cycleId: "cycle-one",
      inspectOptions: { runTests: true }
    });
    expect(first.record.status).toBe("succeeded");
    expect(first.record.triageItems.some((i) => i.id === "TEST-FAIL-1")).toBe(true);
    expect(first.record.recalledMemories).toHaveLength(0);

    const second = await runNightShiftCycle({
      targetDir,
      stateBaseDir: stateDir,
      cycleId: "cycle-two",
      inspectOptions: { runTests: true }
    });
    expect(second.record.status).toBe("succeeded");
    expect(second.record.recalledMemories.length).toBeGreaterThanOrEqual(1);
    expect(second.record.triageItems.some((i) => i.isRecurring)).toBe(true);

    const reportData = buildMorningReportData(stateDir, targetDir);
    expect(reportData.cycles).toHaveLength(2);
    expect(reportData.memoryDelta.recurringItemIds.length).toBeGreaterThanOrEqual(1);
  });

  it("runs bounded unattended daemon cycles and writes Morning Reports", async () => {
    const stateDir = createTempDir();
    const targetDir = join(process.cwd(), "examples", "sample-target-repo");
    const summary = await runShiftDaemon({
      targetDir,
      stateBaseDir: stateDir,
      durationHours: 1,
      intervalMinutes: 1,
      maxCycles: 2,
      inspectOptions: { runTests: false },
      sleepFn: async () => undefined
    });

    expect(summary.cyclesRun).toBe(2);
    expect(summary.succeeded).toBe(2);
    expect(summary.failed).toBe(0);
  });
});
