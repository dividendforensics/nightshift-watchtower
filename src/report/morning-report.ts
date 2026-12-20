import { writeFileSync } from "node:fs";
import type {
  MorningReportData,
  RemediationProposal,
  TriageItem,
  VerifiedPatchResult
} from "../types.js";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}h ${minutes}m ${seconds}s`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}

function severityBadgeClass(severity: TriageItem["severity"]): string {
  const map: Record<TriageItem["severity"], string> = {
    P0: "sev-p0",
    P1: "sev-p1",
    P2: "sev-p2",
    P3: "sev-p3"
  };
  return map[severity];
}

function proposalRowMarkdown(proposal: RemediationProposal): string {
  const flag = proposal.needsHumanDecision ? "Needs decision" : proposal.status;
  return `| \`${proposal.severity}\` | \`${proposal.itemId}\` | ${proposal.title} | ${flag} |`;
}

function renderPatchesMarkdown(patches: VerifiedPatchResult[]): string[] {
  if (patches.length === 0) {
    return ["No sandbox patch verification was needed this shift."];
  }
  const lines: string[] = [];
  for (const patch of patches) {
    const label =
      patch.status === "verified-pass"
        ? `VERIFIED PASS (${patch.testsBefore.failed} failed -> ${patch.testsAfter.failed} failed, ${patch.testsAfter.passed} passed)`
        : `REJECTED (${patch.reasonIfRejected ?? "tests failed"})`;
    lines.push(`### ${patch.id} — \`${patch.targetFile}\` (${label})`);
    lines.push("", patch.summary);
    if (patch.patchFilePath) {
      lines.push("", `Apply with: \`git apply "${patch.patchFilePath}"\``);
    }
    if (patch.unifiedDiff) {
      lines.push("", "```diff", patch.unifiedDiff, "```");
    }
    lines.push("");
  }
  return lines;
}

export function renderMorningReportMarkdown(data: MorningReportData): string {
  const succeededCycles = data.cycles.filter((c) => c.status === "succeeded").length;
  const readyCount = data.latestProposals.filter((p) => p.status === "ready-for-review").length;
  const decisionCount = data.latestProposals.filter((p) => p.needsHumanDecision).length;
  const patches = data.latestPatches ?? [];
  const verifiedPassCount = patches.filter((p) => p.status === "verified-pass").length;
  const latestScan = data.cycles.at(-1)?.scanResult;
  const sonarLine = latestScan ? latestScan.sonarStatus.summary : "n/a";
  const githubLine = latestScan ? latestScan.githubIssues.summary : "n/a";
  const modeLabel =
    data.providerMode === "live"
      ? `Live LLM (${data.modelId})`
      : `Offline deterministic (${data.modelId})`;

  const lines: string[] = [
    `# NightShift Watchtower — Morning Report`,
    "",
    `> **${data.latestBriefing.headline}**`,
    "",
    data.latestBriefing.executiveSummary,
    "",
    "## Shift Snapshot",
    "",
    "| Metric | Value |",
    "| --- | --- |",
    `| Generated | \`${data.generatedAt}\` |`,
    `| Shift window | \`${data.shiftStartedAt}\` → \`${data.shiftEndedAt}\` |`,
    `| Total duration | ${formatDuration(data.totalDurationMs)} |`,
    `| Cycles completed | ${succeededCycles} / ${data.cycles.length} |`,
    `| Findings triaged | ${data.latestTriage.length} (${data.memoryDelta.recurringItemIds.length} recurring, ${data.memoryDelta.newItemIds.length} new) |`,
    `| Proposals ready | ${readyCount} review-ready, ${decisionCount} need human decision |`,
    `| Verified night patches | ${verifiedPassCount} / ${patches.length} sandbox-verified |`,
    `| Pull-the-plug recoveries | ${data.recoveries.length} |`,
    `| SonarQube Cloud | ${sonarLine} |`,
    `| GitHub Issues | ${githubLine} |`,
    `| Provider mode | ${modeLabel} |`,
    "",
    "## Verified Night Patches (Sandbox-Tested)",
    "",
    ...renderPatchesMarkdown(patches),
    "",
    "## Overnight Wins",
    "",
    ...data.latestBriefing.wins.map((w) => `- ${w}`),
    "",
    "## Honest Hiccups & Decisions Needed Over Coffee",
    "",
    "### Hiccups / Gaps",
    ...data.latestBriefing.honestHiccups.map((h) => `- ${h}`),
    "",
    "### Needs Your Decision",
    ...data.latestBriefing.humanDecisionsNeeded.map((d) => `- [ ] ${d}`),
    "",
    "## Proposals Queue",
    "",
    "| Sev | ID | Title | Status |",
    "| --- | --- | --- | --- |",
    ...data.latestProposals.map(proposalRowMarkdown),
    "",
    "## Pull-the-Plug Resilience Log",
    ""
  ];

  if (data.recoveries.length === 0) {
    lines.push("No unexpected crashes occurred during this shift.");
  } else {
    for (const rec of data.recoveries) {
      lines.push(
        `- **${rec.cycleId}** resumed at \`${rec.resumedAt}\` from \`${rec.savedPhase}\` (superstep ${rec.savedSuperstep}, ${rec.resumeDurationMs}ms). Skipped completed nodes: \`${rec.skippedNodes.join(", ") || "none"}\`. Resumed: \`${rec.resumedNodes.join(", ") || "none"}\`. ${rec.note}`
      );
    }
  }

  lines.push(
    "",
    "## Coffee Note",
    "",
    data.latestBriefing.coffeeNote,
    "",
    `_Generated by NightShift Watchtower (Future AGI Omega + Tirion + SonarQube) · Mode: ${modeLabel}_`
  );

  return `${lines.join("\n")}\n`;
}

function renderListItems(items: string[], fallback: string): string {
  if (items.length === 0) {
    return `<li>${escapeHtml(fallback)}</li>`;
  }
  return items.map((item) => `<li>${escapeHtml(item)}</li>`).join("\n");
}

function renderRecoveryRows(data: MorningReportData): string {
  if (data.recoveries.length === 0) {
    return `<p class="muted">No crashes detected during this shift. Run <code>npm run test:pull-the-plug</code> to verify checkpoint recovery live.</p>`;
  }
  const rows = data.recoveries
    .map(
      (rec) => `<tr>
        <td><code>${escapeHtml(rec.cycleId)}</code></td>
        <td>${escapeHtml(rec.savedPhase)} (#${rec.savedSuperstep})</td>
        <td><code>${escapeHtml(rec.skippedNodes.join(", ") || "none")}</code></td>
        <td><code>${escapeHtml(rec.resumedNodes.join(", ") || "none")}</code></td>
        <td>${rec.resumeDurationMs}ms</td>
      </tr>`
    )
    .join("\n");
  return `<table><thead><tr><th>Cycle</th><th>Checkpoint</th><th>Skipped (Already Done)</th><th>Resumed</th><th>Resume Time</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function renderProposalRowsHtml(proposals: RemediationProposal[]): string {
  if (proposals.length === 0) {
    return `<p class="muted">No proposals generated yet.</p>`;
  }
  const rows = proposals
    .map((p) => {
      const statusLabel = p.needsHumanDecision ? "Needs decision" : p.status;
      return `<tr>
        <td><span class="badge ${severityBadgeClass(p.severity)}">${escapeHtml(p.severity)}</span></td>
        <td><code>${escapeHtml(p.itemId)}</code></td>
        <td><strong>${escapeHtml(p.title)}</strong><div class="sub">${escapeHtml(p.summary)}</div></td>
        <td><span class="pill">${escapeHtml(statusLabel)}</span></td>
      </tr>`;
    })
    .join("\n");
  return `<table><thead><tr><th>Sev</th><th>ID</th><th>Finding & Plan</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function renderTimelineHtml(data: MorningReportData): string {
  const recent = data.timeline.slice(-16);
  if (recent.length === 0) {
    return `<p class="muted">No timeline events recorded.</p>`;
  }
  const items = recent
    .map(
      (ev) => `<div class="event">
        <span class="ts">${escapeHtml(ev.timestamp.slice(11, 19))}Z</span>
        <span class="kind">${escapeHtml(ev.kind)}</span>
        <span class="msg">${escapeHtml(ev.message)}</span>
      </div>`
    )
    .join("\n");
  return `<div class="timeline">${items}</div>`;
}

function renderDiffHtml(diff: string): string {
  if (!diff) {
    return "";
  }
  const linesHtml = diff
    .split(/\r?\n/)
    .map((line) => {
      const escaped = escapeHtml(line);
      if (line.startsWith("+") && !line.startsWith("+++")) {
        return `<div class="diff-line diff-add">${escaped}</div>`;
      }
      if (line.startsWith("-") && !line.startsWith("---")) {
        return `<div class="diff-line diff-del">${escaped}</div>`;
      }
      if (line.startsWith("@@") || line.startsWith("---") || line.startsWith("+++")) {
        return `<div class="diff-line diff-meta">${escaped}</div>`;
      }
      return `<div class="diff-line">${escaped}</div>`;
    })
    .join("\n");
  return `<div class="diff-box">${linesHtml}</div>`;
}

function renderPatchesHtml(patches: VerifiedPatchResult[]): string {
  if (patches.length === 0) {
    return `<p class="muted">No failing tests required sandbox patching during this shift.</p>`;
  }
  return patches
    .map((patch, idx) => {
      const isPass = patch.status === "verified-pass";
      const badgeClass = isPass ? "patch-pass" : "patch-reject";
      const totalAfter = patch.testsAfter.passed + patch.testsAfter.failed;
      const badgeText = isPass
        ? `VERIFIED: ${patch.testsAfter.passed}/${totalAfter} TESTS PASS`
        : "REJECTED — SAFELY DISCARDED";
      const applyHint = patch.patchFilePath
        ? `<div class="sub" style="margin-top:8px;">Apply safely: <code>git apply "${escapeHtml(patch.patchFilePath)}"</code> <button type="button" class="copy-btn" data-patch-idx="${idx}">Copy Patch</button></div>`
        : "";
      const rejectedHint = patch.reasonIfRejected
        ? `<p class="muted" style="margin-top:6px;">${escapeHtml(patch.reasonIfRejected)}</p>`
        : "";
      return `<div class="patch-card">
        <div class="patch-head">
          <div><strong>${escapeHtml(patch.id)}</strong> · <code>${escapeHtml(patch.targetFile)}</code></div>
          <span class="badge ${badgeClass}">${escapeHtml(badgeText)}</span>
        </div>
        <div class="sub" style="margin:6px 0 8px;">${escapeHtml(patch.summary)}</div>
        ${rejectedHint}
        ${renderDiffHtml(patch.unifiedDiff)}
        ${applyHint}
      </div>`;
    })
    .join("\n");
}

function renderIntegrationBadges(data: MorningReportData): string {
  const latestScan = data.cycles.at(-1)?.scanResult;
  if (!latestScan) {
    return "";
  }
  const badges: string[] = [];
  if (latestScan.sonarStatus.status === "ok") {
    badges.push(`<span class="pill ok-pill">SonarQube: ${escapeHtml(latestScan.sonarStatus.summary)}</span>`);
  }
  if (latestScan.githubIssues.status === "ok") {
    badges.push(`<span class="pill mode">GitHub: ${escapeHtml(latestScan.githubIssues.summary)}</span>`);
  }
  return badges.join(" ");
}

export function renderMorningReportHtml(data: MorningReportData): string {
  const succeeded = data.cycles.filter((c) => c.status === "succeeded").length;
  const ready = data.latestProposals.filter((p) => p.status === "ready-for-review").length;
  const decisions = data.latestProposals.filter((p) => p.needsHumanDecision).length;
  const patches = data.latestPatches ?? [];
  const verifiedPass = patches.filter((p) => p.status === "verified-pass").length;
  const modePill = data.providerMode === "live" ? "Live LLM" : "Offline Deterministic";
  const patchJsonSafe = JSON.stringify(patches.map((p) => p.unifiedDiff)).replaceAll("<", "\\u003c");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>NightShift Watchtower — Morning Report</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0b1020;
      --panel: #131b31;
      --border: #253256;
      --text: #e6ecf8;
      --muted: #94a3c4;
      --accent: #38bdf8;
      --ok: #34d399;
      --warn: #fbbf24;
      --bad: #f87171;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0; padding: 32px 20px;
      font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif;
      background: radial-gradient(circle at top right, #17254a 0%, var(--bg) 52%);
      color: var(--text);
      line-height: 1.5;
    }
    .wrap { max-width: 1040px; margin: 0 auto; }
    header { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 16px; border-bottom: 1px solid var(--border); padding-bottom: 20px; margin-bottom: 24px; }
    h1 { margin: 0 0 6px; font-size: 28px; letter-spacing: -0.02em; }
    h2 { margin: 0 0 12px; font-size: 17px; color: var(--accent); letter-spacing: 0.01em; }
    .sub { color: var(--muted); font-size: 13px; margin-top: 2px; }
    .pill { display: inline-block; padding: 3px 10px; border-radius: 999px; font-size: 12px; border: 1px solid var(--border); background: #0f1629; color: var(--text); }
    .pill.mode { border-color: rgba(56,189,248,0.45); color: var(--accent); }
    .pill.ok-pill { border-color: rgba(52,211,153,0.45); color: var(--ok); }
    .patch-card { background: #0e1526; border: 1px solid var(--border); border-radius: 10px; padding: 14px; margin-bottom: 12px; }
    .patch-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; }
    .patch-pass { background: rgba(52,211,153,0.18); color: var(--ok); border: 1px solid rgba(52,211,153,0.4); }
    .patch-reject { background: rgba(251,191,36,0.18); color: var(--warn); border: 1px solid rgba(251,191,36,0.4); }
    .diff-box { background: #070b15; border: 1px solid var(--border); border-radius: 8px; padding: 10px 0; overflow-x: auto; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px; }
    .diff-line { padding: 1px 12px; white-space: pre; }
    .diff-add { background: rgba(52,211,153,0.14); color: #86efac; }
    .diff-del { background: rgba(248,113,113,0.14); color: #fca5a5; }
    .diff-meta { color: var(--accent); background: rgba(56,189,248,0.08); }
    .copy-btn { margin-left: 8px; padding: 2px 9px; border-radius: 6px; border: 1px solid var(--border); background: #131b31; color: var(--text); cursor: pointer; font-size: 11px; }
    .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(175px, 1fr)); gap: 14px; margin-bottom: 22px; }
    .kpi { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; }
    .kpi .label { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.05em; }
    .kpi .value { font-size: 24px; font-weight: 700; margin-top: 4px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(310px, 1fr)); gap: 16px; margin-bottom: 18px; }
    section.card { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 18px; margin-bottom: 18px; }
    ul { margin: 0; padding-left: 18px; }
    li { margin-bottom: 6px; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { color: var(--muted); font-weight: 600; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 6px; font-weight: 700; font-size: 11px; }
    .sev-p0 { background: rgba(248,113,113,0.18); color: var(--bad); }
    .sev-p1 { background: rgba(251,191,36,0.18); color: var(--warn); }
    .sev-p2 { background: rgba(56,189,248,0.18); color: var(--accent); }
    .sev-p3 { background: rgba(52,211,153,0.18); color: var(--ok); }
    .timeline { display: flex; flex-direction: column; gap: 6px; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px; }
    .event { display: grid; grid-template-columns: 78px 175px 1fr; gap: 10px; padding: 6px 8px; background: #0e1526; border-radius: 6px; }
    .event .ts { color: var(--muted); }
    .event .kind { color: var(--accent); }
    .muted { color: var(--muted); font-size: 13px; }
    footer { margin-top: 24px; text-align: center; color: var(--muted); font-size: 12px; }
    code { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 0.92em; color: #c7d9ff; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>NightShift Watchtower · Morning Report</h1>
        <div class="sub">${escapeHtml(data.latestBriefing.headline)}</div>
      </div>
      <div>
        <span class="pill mode">${escapeHtml(modePill)}</span>
        <span class="pill">${escapeHtml(data.modelId)}</span>
        ${renderIntegrationBadges(data)}
      </div>
    </header>

    <div class="kpis">
      <div class="kpi"><div class="label">Unattended Runtime</div><div class="value">${escapeHtml(formatDuration(data.totalDurationMs))}</div></div>
      <div class="kpi"><div class="label">Cycles Completed</div><div class="value">${succeeded}/${data.cycles.length}</div></div>
      <div class="kpi"><div class="label">Findings Triaged</div><div class="value">${data.latestTriage.length}</div></div>
      <div class="kpi"><div class="label">Verified Patches</div><div class="value" style="color:var(--ok);">${verifiedPass}/${patches.length}</div></div>
      <div class="kpi"><div class="label">Proposals Ready</div><div class="value">${ready} <span class="sub">(${decisions} decide)</span></div></div>
      <div class="kpi"><div class="label">Crashes Survived</div><div class="value">${data.recoveries.length}</div></div>
    </div>

    <section class="card">
      <h2>Verified Night Patches (Sandbox-Tested)</h2>
      ${renderPatchesHtml(patches)}
    </section>

    <section class="card">
      <h2>Executive Summary</h2>
      <p>${escapeHtml(data.latestBriefing.executiveSummary)}</p>
      <p class="muted"><strong>Memory Delta:</strong> Recalled ${data.memoryDelta.recalledCount} record(s) from Omega Memory — ${data.memoryDelta.recurringItemIds.length} recurring item(s), ${data.memoryDelta.newItemIds.length} new.</p>
    </section>

    <div class="grid">
      <section class="card">
        <h2>Overnight Wins</h2>
        <ul>${renderListItems(data.latestBriefing.wins, "Completed inspection cleanly.")}</ul>
      </section>
      <section class="card">
        <h2>Honest Hiccups &amp; Decisions Needed</h2>
        <ul>${renderListItems(data.latestBriefing.honestHiccups, "No hiccups encountered.")}</ul>
        <h2 style="margin-top:14px;">Over-Coffee Checklist</h2>
        <ul>${renderListItems(data.latestBriefing.humanDecisionsNeeded, "No blocking human decisions.")}</ul>
      </section>
    </div>

    <section class="card">
      <h2>Remediation Proposals Queue</h2>
      ${renderProposalRowsHtml(data.latestProposals)}
    </section>

    <section class="card">
      <h2>Pull-the-Plug Resilience Log</h2>
      ${renderRecoveryRows(data)}
    </section>

    <section class="card">
      <h2>Overnight Shift Timeline</h2>
      ${renderTimelineHtml(data)}
    </section>

    <section class="card">
      <h2>Morning Coffee Note</h2>
      <p>${escapeHtml(data.latestBriefing.coffeeNote)}</p>
    </section>

    <footer>Generated ${escapeHtml(data.generatedAt)} · Target: <code>${escapeHtml(data.targetDir)}</code> · Future AGI Omega + Tirion + SonarQube</footer>
  </div>
  <script>
    const PATCH_DIFFS = ${patchJsonSafe};
    for (const btn of document.querySelectorAll('.copy-btn')) {
      btn.addEventListener('click', async () => {
        const idx = Number(btn.getAttribute('data-patch-idx'));
        if (navigator.clipboard && PATCH_DIFFS[idx]) {
          await navigator.clipboard.writeText(PATCH_DIFFS[idx]);
          btn.textContent = 'Copied!';
          setTimeout(() => { btn.textContent = 'Copy Patch'; }, 1500);
        }
      });
    }
  </script>
</body>
</html>
`;
}

export function writeMorningReports(
  data: MorningReportData,
  mdPath: string,
  htmlPath: string
): { mdPath: string; htmlPath: string } {
  writeFileSync(mdPath, renderMorningReportMarkdown(data), "utf8");
  writeFileSync(htmlPath, renderMorningReportHtml(data), "utf8");
  return { mdPath, htmlPath };
}
