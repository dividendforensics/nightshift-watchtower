import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { IdempotencyLedger } from "../src/storage/state-store.js";
import { generateRemediationProposals } from "../src/tools/remediation.js";
import type { TriageItem } from "../src/types.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ns-rem-"));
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

describe("remediation proposals", () => {
  it("writes concrete proposals once and skips duplicates via idempotency ledger", () => {
    const base = createTempDir();
    const ledger = new IdempotencyLedger(join(base, "ledger.jsonl"));
    const proposalsDir = join(base, "proposals");

    const items: TriageItem[] = [
      {
        id: "TEST-FAIL-1",
        category: "failing-test",
        severity: "P0",
        title: "Negative discount test failing",
        source: "npm test",
        evidence: "AssertionError: expected throw",
        recommendedAction: "Validate discountPercent >= 0.",
        needsHumanDecision: false
      },
      {
        id: "MARK-HACK-18",
        category: "code-marker",
        severity: "P2",
        title: "HACK workaround",
        source: "src/orders.mjs:18",
        evidence: "Temporary cap",
        recommendedAction: "Confirm migration readiness.",
        needsHumanDecision: true,
        reasonIfBlocked: "Needs owner confirmation."
      }
    ];

    const first = generateRemediationProposals(items, proposalsDir, ledger, "cycle-a");
    expect(first.skippedByLedger).toBe(0);
    expect(first.proposals[0]?.status).toBe("ready-for-review");
    expect(first.proposals[1]?.status).toBe("blocked");
    expect(existsSync(first.proposals[0]!.proposalFilePath)).toBe(true);
    expect(readFileSync(first.proposals[1]!.proposalFilePath, "utf8")).toContain("Blocked / Note");

    const second = generateRemediationProposals(items, proposalsDir, ledger, "cycle-a");
    expect(second.skippedByLedger).toBe(2);
  });
});
