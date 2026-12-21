import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runShiftDaemon } from "../src/daemon/shift-daemon.js";
import { ShiftLogStore, resolveWatchtowerPaths } from "../src/storage/state-store.js";
import {
  buildMorningReportData,
  normalizeBriefing,
  normalizeTriageItems,
  runNightShiftCycle
} from "../src/workflow/nightshift-workflow.js";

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

  it("normalizes live LLM briefing strings and alias triage item fields", () => {
    const fallbackBriefing = {
      headline: "Fallback",
      executiveSummary: "Fallback summary",
      wins: ["fallback win"],
      honestHiccups: ["fallback hiccup"],
      humanDecisionsNeeded: ["fallback decision"],
      coffeeNote: "fallback coffee"
    };
    const normalized = normalizeBriefing(
      {
        headline: "P0 Critical Logic Failure",
        executiveSummary: "Negative discount inflates total.",
        wins: "Mapped FIXME to failing test; completed dependency triage.",
        honestHiccups: "GitHub skipped.\nSonarQube skipped.",
        humanDecisionsNeeded:
          "1. Fix negative discount check. 2. Pin left-pad. 3. Initialize git repo.",
        coffeeNote: "Pin left-pad before your first sip."
      },
      fallbackBriefing
    );

    expect(normalized.wins).toEqual([
      "Mapped FIXME to failing test",
      "completed dependency triage."
    ]);
    expect(normalized.honestHiccups).toEqual(["GitHub skipped.", "SonarQube skipped."]);
    expect(normalized.humanDecisionsNeeded).toEqual([
      "Fix negative discount check.",
      "Pin left-pad.",
      "Initialize git repo."
    ]);

    const items = normalizeTriageItems(
      [
        {
          id: "TEST-FAIL-1",
          severity: "P0",
          recurring: true,
          description: "applyDiscount fails negative test.",
          location: "testSummary"
        },
        {
          id: "DEP-LEFT-PAD",
          severity: "p1",
          description: "Unpinned left-pad.",
          location: "package.json"
        }
      ],
      null,
      []
    );
    expect(items[0]?.category).toBe("failing-test");
    expect(items[0]?.isRecurring).toBe(true);
    expect(items[0]?.source).toBe("testSummary");
    expect(items[1]?.category).toBe("dependency");
    expect(items[1]?.severity).toBe("P1");
  });

  it("preserves latest succeeded cycle findings when later cycles fail from rate limits", async () => {
    const stateDir = createTempDir();
    const targetDir = join(process.cwd(), "examples", "sample-target-repo");

    const ok = await runNightShiftCycle({
      targetDir,
      stateBaseDir: stateDir,
      cycleId: "cycle-good",
      inspectOptions: { runTests: true }
    });
    expect(ok.record.status).toBe("succeeded");

    const paths = resolveWatchtowerPaths(stateDir);
    const logStore = new ShiftLogStore(paths.shiftLogFile, paths.cyclesFile, paths.recoveriesFile);
    logStore.recordCycle({
      ...ok.record,
      cycleId: "cycle-rate-limited",
      startedAt: "2026-12-20T18:00:00.000Z",
      completedAt: "2026-12-20T18:00:02.000Z",
      status: "failed",
      triageItems: [],
      proposals: [],
      verifiedPatches: []
    });

    const data = buildMorningReportData(stateDir, targetDir);
    expect(data.cycles).toHaveLength(2);
    expect(data.latestTriage.length).toBeGreaterThanOrEqual(1);
    expect(data.latestPatches?.length).toBeGreaterThanOrEqual(1);
    expect(
      data.latestBriefing.honestHiccups.some((h) => h.includes("1 of 2 overnight cycle(s)"))
    ).toBe(true);
  });
});
