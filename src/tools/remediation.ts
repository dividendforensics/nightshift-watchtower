import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { IdempotencyLedger } from "../storage/state-store.js";
import type { ProposalStatus, RemediationProposal, TriageItem } from "../types.js";

function trimDashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === "-") {
    start += 1;
  }
  while (end > start && value[end - 1] === "-") {
    end -= 1;
  }
  return value.slice(start, end);
}

function slugifyId(rawId: string): string {
  const cleaned = trimDashes(rawId.toLowerCase().replace(/[^a-z0-9-_]+/g, "-"));
  return cleaned || "finding";
}

function buildSteps(item: TriageItem): string[] {
  switch (item.category) {
    case "failing-test":
      return [
        `Reproduce failure from \`${item.source}\` using the repository test command.`,
        `Inspect the failing assertion: ${item.evidence}`,
        "Apply the minimal fix, add a regression test, and verify SonarQube stays green."
      ];
    case "dependency":
      return [
        `Check current locked/published version for \`${item.source}\`.`,
        "Pin to an explicit semver range compatible with the declared Node.js engine.",
        "Run full test suite and verify no new audit vulnerabilities appear."
      ];
    case "code-marker":
      return [
        `Open \`${item.source}\` and review the flagged comment.`,
        "Decide whether to resolve now, convert into a tracked issue, or remove stale debt.",
        "Confirm behavior with unit tests before merging."
      ];
    case "large-file":
      return [
        `Audit responsibilities inside \`${item.source}\`.`,
        "Extract cohesive modules with clear interfaces to reduce cognitive complexity.",
        "Preserve existing exports and keep coverage above 80%."
      ];
    case "sonarqube":
      return [
        `Review SonarQube condition \`${item.source}\`.`,
        "Fix root cause without weakening the quality gate.",
        "Re-run coverage and CI scan to confirm green status."
      ];
    case "github-issue":
      return [
        `Review stale issue context at \`${item.source}\`.`,
        "Confirm whether it still reproduces on the current main branch.",
        "Post a triage update or close with linked commit evidence."
      ];
    default:
      return [
        `Inspect repository health item at \`${item.source}\`.`,
        item.recommendedAction,
        "Verify with CI before closing."
      ];
  }
}

function resolveStatus(item: TriageItem): ProposalStatus {
  if (item.reasonIfBlocked) {
    return "blocked";
  }
  if (item.needsHumanDecision) {
    return "needs-human-decision";
  }
  return "ready-for-review";
}

function renderProposalMarkdown(proposal: RemediationProposal, item: TriageItem): string {
  const stepLines = proposal.proposedSteps.map((step, idx) => `${idx + 1}. ${step}`).join("\n");
  const blockedNote = proposal.reasonIfBlocked ? `\n> **Blocked / Note:** ${proposal.reasonIfBlocked}\n` : "";
  const recurringNote = item.isRecurring ? " (recurring across cycles)" : " (new this shift)";
  return [
    `# [${proposal.severity}] ${proposal.title}`,
    "",
    `- **Item ID:** \`${proposal.itemId}\``,
    `- **Category:** \`${item.category}\`${recurringNote}`,
    `- **Source:** \`${item.source}\``,
    `- **Status:** \`${proposal.status}\``,
    `- **Needs Human Decision:** ${proposal.needsHumanDecision ? "Yes" : "No"}`,
    blockedNote,
    "## Evidence",
    "",
    item.evidence,
    "",
    "## Proposed Action Plan",
    "",
    stepLines,
    "",
    "## Verification Note",
    "",
    proposal.verificationNote,
    ""
  ].join("\n");
}

export function generateRemediationProposals(
  triageItems: TriageItem[],
  proposalsDir: string,
  ledger: IdempotencyLedger,
  cycleId: string
): { proposals: RemediationProposal[]; skippedByLedger: number } {
  mkdirSync(proposalsDir, { recursive: true });
  const proposals: RemediationProposal[] = [];
  let skippedByLedger = 0;

  for (const item of triageItems) {
    const fileName = `${slugifyId(item.id)}.md`;
    const proposalFilePath = join(proposalsDir, fileName);
    const idempotencyKey = `proposal:${item.id}`;
    const status = resolveStatus(item);
    const proposedSteps = buildSteps(item);
    const proposal: RemediationProposal = {
      itemId: item.id,
      title: item.title,
      severity: item.severity,
      status,
      summary: item.recommendedAction,
      proposedSteps,
      proposalFilePath,
      verificationNote:
        "Drafted safely overnight without mutating the target repository's source files.",
      needsHumanDecision: item.needsHumanDecision,
      ...(item.reasonIfBlocked ? { reasonIfBlocked: item.reasonIfBlocked } : {})
    };

    if (ledger.has(cycleId, "generate_proposals", idempotencyKey)) {
      skippedByLedger += 1;
      proposals.push(proposal);
      continue;
    }

    writeFileSync(proposalFilePath, renderProposalMarkdown(proposal, item), "utf8");
    ledger.record(cycleId, "generate_proposals", idempotencyKey, {
      fileName,
      status,
      severity: item.severity
    });
    proposals.push(proposal);
  }

  return { proposals, skippedByLedger };
}
