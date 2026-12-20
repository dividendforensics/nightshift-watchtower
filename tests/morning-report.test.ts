import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  renderMorningReportHtml,
  renderMorningReportMarkdown,
  writeMorningReports
} from "../src/report/morning-report.js";
import type { MorningReportData } from "../src/types.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("morning-report", () => {
  it("renders markdown and self-contained HTML including recovery log and hiccups", () => {
    const data: MorningReportData = {
      generatedAt: "2026-12-20T12:00:00.000Z",
      shiftStartedAt: "2026-12-20T06:00:00.000Z",
      shiftEndedAt: "2026-12-20T12:00:00.000Z",
      totalDurationMs: 6 * 3600 * 1000,
      targetDir: "examples/sample-target-repo",
      providerMode: "offline-deterministic",
      modelId: "offline-watchtower",
      cycles: [],
      recoveries: [
        {
          cycleId: "cycle-crash",
          detectedAt: "2026-12-20T08:00:00.000Z",
          resumedAt: "2026-12-20T08:00:02.000Z",
          savedPhase: "after_superstep",
          savedSuperstep: 2,
          skippedNodes: ["input", "scan_repo", "triage_findings"],
          resumedNodes: ["generate_proposals"],
          resumeDurationMs: 120,
          note: "Zero duplicate work."
        }
      ],
      latestTriage: [
        {
          id: "TEST-FAIL-1",
          category: "failing-test",
          severity: "P0",
          title: "Discount <negative> test fails",
          source: "npm test",
          evidence: "AssertionError",
          recommendedAction: "Guard input.",
          needsHumanDecision: false
        }
      ],
      latestProposals: [
        {
          itemId: "TEST-FAIL-1",
          title: "Discount <negative> test fails",
          severity: "P0",
          status: "ready-for-review",
          summary: "Guard input.",
          proposedSteps: ["Fix it"],
          proposalFilePath: "proposals/test-fail-1.md",
          verificationNote: "Safe.",
          needsHumanDecision: false
        }
      ],
      latestBriefing: {
        headline: "1 P0 caught overnight",
        executiveSummary: "Everything survived a pull-the-plug test.",
        wins: ["Drafted safe patch brief."],
        honestHiccups: ["GitHub API skipped."],
        humanDecisionsNeeded: ["Approve dependency pin."],
        coffeeNote: "Enjoy your espresso."
      },
      memoryDelta: {
        recalledCount: 1,
        recurringItemIds: ["TEST-FAIL-1"],
        newItemIds: []
      },
      timeline: [
        {
          timestamp: "2026-12-20T08:00:00.000Z",
          kind: "cycle.resumed",
          message: "Resumed from superstep 2."
        }
      ]
    };

    const md = renderMorningReportMarkdown(data);
    const html = renderMorningReportHtml(data);

    expect(md).toContain("6h 0m 0s");
    expect(md).toContain("cycle-crash");
    expect(md).toContain("Honest Hiccups");
    expect(html).toContain("Discount &lt;negative&gt; test fails");
    expect(html).toContain("Pull-the-Plug Resilience Log");

    const dir = mkdtempSync(join(tmpdir(), "ns-rep-"));
    tempDirs.push(dir);
    const out = writeMorningReports(data, join(dir, "morning.md"), join(dir, "morning.html"));
    expect(existsSync(out.mdPath)).toBe(true);
    expect(readFileSync(out.htmlPath, "utf8")).toContain("NightShift Watchtower");
  });
});
