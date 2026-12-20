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
      latestPatches: [
        {
          id: "TEST-FAIL-1",
          targetFile: "src/orders.mjs",
          status: "verified-pass",
          summary: "Rejected negative discounts in isolated sandbox.",
          testsBefore: { passed: 2, failed: 1 },
          testsAfter: { passed: 3, failed: 0 },
          unifiedDiff: "--- a/src/orders.mjs\n+++ b/src/orders.mjs\n-old\n+if (discountPercent < 0) throw new RangeError('neg');",
          patchFilePath: "proposals/TEST-FAIL-1.patch"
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
    expect(md).toContain("VERIFIED PASS");
    expect(md).toContain("```diff");
    expect(html).toContain("Discount &lt;negative&gt; test fails");
    expect(html).toContain("VERIFIED: 3/3 TESTS PASS");
    expect(html).toContain("Copy Patch");
    expect(html).toContain("Pull-the-Plug Resilience Log");

    const dir = mkdtempSync(join(tmpdir(), "ns-rep-"));
    tempDirs.push(dir);
    const out = writeMorningReports(data, join(dir, "morning.md"), join(dir, "morning.html"));
    expect(existsSync(out.mdPath)).toBe(true);
    expect(readFileSync(out.htmlPath, "utf8")).toContain("NightShift Watchtower");
  });
});
