import { createProviderFromModel, type ModelProvider, type ModelRequest, type ModelResponse } from "@future-agi/omega-core";
import type {
  MorningBriefing,
  ProviderMode,
  ScanResult,
  TriageItem,
  VerifiedPatchResult
} from "../types.js";

export interface ResolvedModelProvider {
  provider: ModelProvider;
  modelId: string;
  mode: ProviderMode;
}

const OFFLINE_MODEL_ID = "offline-watchtower";

function hasKeyForModel(modelId: string, env: NodeJS.ProcessEnv): boolean {
  const lower = modelId.toLowerCase();
  if (lower.startsWith("openai:") || lower.startsWith("gpt-")) {
    return Boolean(env.OPENAI_API_KEY);
  }
  if (lower.startsWith("anthropic:") || lower.startsWith("claude-")) {
    return Boolean(env.ANTHROPIC_API_KEY);
  }
  if (lower.startsWith("google:") || lower.startsWith("gemini")) {
    return Boolean(env.GEMINI_API_KEY || env.GOOGLE_API_KEY);
  }
  if (lower.startsWith("ollama:")) {
    return true;
  }
  return Boolean(env.OPENAI_API_KEY || env.ANTHROPIC_API_KEY || env.GEMINI_API_KEY);
}

export function buildDeterministicTriage(
  scan: ScanResult,
  recalledMemories: string[]
): TriageItem[] {
  const recalledText = recalledMemories.join("\n").toLowerCase();
  const items: TriageItem[] = [];

  if (scan.testSummary.executed && scan.testSummary.failed > 0) {
    const id = "TEST-FAIL-1";
    items.push({
      id,
      category: "failing-test",
      severity: "P0",
      title: `${scan.testSummary.failed} failing test(s) detected`,
      source: scan.testSummary.command,
      evidence: scan.testSummary.failureExcerpt || `Exit code ${scan.testSummary.exitCode}`,
      recommendedAction: "Investigate failing assertion, apply minimal patch, and add regression coverage.",
      needsHumanDecision: false,
      isRecurring: recalledText.includes(id.toLowerCase())
    });
  }

  for (const dep of scan.dependencies) {
    const id = `DEP-${dep.packageName.replace(/[^a-z0-9]/gi, "-").toUpperCase()}`;
    items.push({
      id,
      category: "dependency",
      severity: dep.severity,
      title: `Dependency risk: ${dep.packageName} (${dep.specifier})`,
      source: "package.json",
      evidence: dep.reason,
      recommendedAction: `Pin ${dep.packageName} to a deterministic version range and run tests.`,
      needsHumanDecision: dep.section === "audit" || dep.severity === "P0",
      isRecurring: recalledText.includes(id.toLowerCase())
    });
  }

  for (const marker of scan.codeMarkers.slice(0, 8)) {
    const id = `MARK-${marker.tag}-${marker.line}`;
    items.push({
      id,
      category: "code-marker",
      severity: marker.tag === "FIXME" ? "P1" : marker.tag === "HACK" ? "P2" : "P3",
      title: `${marker.tag}: ${marker.text}`,
      source: `${marker.file}:${marker.line}`,
      evidence: `Found ${marker.tag} comment at ${marker.file}:${marker.line}`,
      recommendedAction: `Review and either resolve or convert into a tracked issue.`,
      needsHumanDecision: marker.tag === "HACK",
      reasonIfBlocked:
        marker.tag === "HACK"
          ? "Intentional workaround detected; human owner must confirm when safe to remove."
          : undefined,
      isRecurring: recalledText.includes(id.toLowerCase())
    });
  }

  for (const large of scan.largeFiles.slice(0, 4)) {
    const id = `SIZE-${large.file.replace(/[^a-z0-9]/gi, "-").toUpperCase()}`;
    items.push({
      id,
      category: "large-file",
      severity: "P2",
      title: `Oversized file: ${large.file} (${large.lines} lines)`,
      source: large.file,
      evidence: `File exceeds 300-line maintainability threshold (${large.lines} lines).`,
      recommendedAction: "Split cohesive responsibilities into smaller modules to keep complexity low.",
      needsHumanDecision: true,
      isRecurring: recalledText.includes(id.toLowerCase())
    });
  }

  if (scan.gitHealth.staleBranches.length > 0) {
    items.push({
      id: "GIT-STALE-BRANCHES",
      category: "git-health",
      severity: "P3",
      title: `${scan.gitHealth.staleBranches.length} stale local branch(es)`,
      source: ".git/refs/heads",
      evidence: `Branches older than 30 days: ${scan.gitHealth.staleBranches.join(", ")}`,
      recommendedAction: "Confirm merged status before pruning stale branches.",
      needsHumanDecision: true,
      isRecurring: recalledText.includes("git-stale-branches")
    });
  }

  for (const issue of scan.githubIssues.items) {
    items.push({
      id: issue.id,
      category: "github-issue",
      severity: "P2",
      title: `Stale GitHub issue: ${issue.title}`,
      source: issue.url ?? issue.id,
      evidence: issue.detail,
      recommendedAction: "Confirm whether issue still reproduces on main branch.",
      needsHumanDecision: false,
      isRecurring: recalledText.includes(issue.id.toLowerCase())
    });
  }

  for (const cond of scan.sonarStatus.items) {
    items.push({
      id: cond.id,
      category: "sonarqube",
      severity: "P1",
      title: cond.title,
      source: "SonarQube Cloud",
      evidence: cond.detail,
      recommendedAction: "Remediate the failing SonarQube metric without weakening the quality gate.",
      needsHumanDecision: false,
      isRecurring: recalledText.includes(cond.id.toLowerCase())
    });
  }

  return items;
}

export function buildDeterministicBriefing(input: {
  cycleId: string;
  scan: ScanResult;
  triageItems: TriageItem[];
  recalledMemories: string[];
  recoveredFromCrash: boolean;
  skippedByLedger: number;
  verifiedPatches?: VerifiedPatchResult[];
}): MorningBriefing {
  const p0 = input.triageItems.filter((i) => i.severity === "P0").length;
  const p1 = input.triageItems.filter((i) => i.severity === "P1").length;
  const recurring = input.triageItems.filter((i) => i.isRecurring).length;
  const decisionItems = input.triageItems.filter((i) => i.needsHumanDecision);
  const blockedItems = input.triageItems.filter((i) => Boolean(i.reasonIfBlocked));
  const patches = input.verifiedPatches ?? [];
  const verifiedPass = patches.filter((p) => p.status === "verified-pass");
  const rejectedPatches = patches.filter((p) => p.status === "rejected-tests-failed");

  const wins: string[] = [
    `Completed cycle ${input.cycleId} with ${input.triageItems.length} triaged finding(s) (${p0} P0, ${p1} P1).`,
    `Drafted ${input.triageItems.length} safe Markdown remediation proposal(s) without mutating target source files.`,
    `Omega Memory recalled ${input.recalledMemories.length} prior record(s) and flagged ${recurring} recurring issue(s).`
  ];
  for (const patch of verifiedPass) {
    wins.push(
      `Verified Night Patch ${patch.id} in isolated sandbox: ${patch.targetFile} (${patch.testsAfter.passed}/${patch.testsAfter.passed + patch.testsAfter.failed} tests pass).`
    );
  }
  if (input.scan.sonarStatus.status === "ok") {
    wins.push(`Live SonarQube check: ${input.scan.sonarStatus.summary}`);
  }
  if (input.scan.githubIssues.status === "ok") {
    wins.push(`Live GitHub check: ${input.scan.githubIssues.summary}`);
  }
  if (input.recoveredFromCrash) {
    wins.push(
      `Recovered cleanly from an interrupted checkpoint and skipped ${input.skippedByLedger} already-recorded proposal(s).`
    );
  }

  const honestHiccups: string[] = [];
  if (input.scan.testSummary.executed && input.scan.testSummary.failed > 0) {
    honestHiccups.push(
      `Target test suite failed (${input.scan.testSummary.failed} failed, ${input.scan.testSummary.passed} passed). Patch was verified in an isolated sandbox only; target repo untouched.`
    );
  }
  for (const rejected of rejectedPatches) {
    honestHiccups.push(
      `Patch attempt ${rejected.id} discarded: ${rejected.reasonIfRejected ?? "tests failed"}.`
    );
  }
  if (!input.scan.githubIssues.enabled) {
    honestHiccups.push("GitHub stale-issue fetch skipped (GITHUB_REPO not set).");
  } else if (input.scan.githubIssues.status === "error") {
    honestHiccups.push(input.scan.githubIssues.summary);
  }
  if (!input.scan.sonarStatus.enabled) {
    honestHiccups.push("SonarQube Cloud live API check skipped (SONAR_PROJECT_KEY not set).");
  } else if (input.scan.sonarStatus.status === "error") {
    honestHiccups.push(input.scan.sonarStatus.summary);
  }
  for (const blocked of blockedItems) {
    honestHiccups.push(`${blocked.id} held back: ${blocked.reasonIfBlocked}`);
  }
  if (honestHiccups.length === 0) {
    honestHiccups.push("No unexpected tool errors occurred this cycle.");
  }

  const humanDecisionsNeeded =
    decisionItems.length > 0
      ? decisionItems.map((item) => `[${item.severity}] ${item.id}: ${item.title} (${item.source})`)
      : ["No blocking decisions required this morning — grab a coffee and review proposals at your pace."];

  const headline =
    p0 > 0
      ? `${p0} P0 fire(s) spotted overnight — triage and patch briefs ready before your first sip.`
      : `Quiet shift completed: ${input.triageItems.length} maintenance item(s) organized for morning review.`;

  const executiveSummary =
    `NightShift Watchtower scanned ${input.scan.targetDir}, ran checks across code markers, dependencies, ` +
    `git health, and tests, and produced ${input.triageItems.length} prioritized finding(s). ` +
    `${recurring} item(s) persisted from prior cycles via Omega Memory.`;

  const coffeeNote =
    input.recoveredFromCrash
      ? "The lights went out mid-shift, the watchdog saved its place, and nothing got double-written. Good morning!"
      : "No target files were silently overwritten overnight — review the proposals queue and approve what you want shipped.";

  return { headline, executiveSummary, wins, honestHiccups, humanDecisionsNeeded, coffeeNote };
}

function lastUserMessage(request: ModelRequest): string {
  const messages = request.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role === "user") {
      return typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
    }
  }
  return "";
}

function extractEmbeddedJson<T>(text: string, marker: string): T | null {
  const idx = text.indexOf(marker);
  if (idx < 0) {
    return null;
  }
  const raw = text.slice(idx + marker.length).trim();
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function createOfflineWatchtowerProvider(): ModelProvider {
  return {
    id: OFFLINE_MODEL_ID,
    supports: ["text"],
    billing: "free",
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const prompt = lastUserMessage(request);

      if (prompt.includes("TRIAGE_PAYLOAD:")) {
        const payload = extractEmbeddedJson<{
          scan: ScanResult;
          recalledMemories: string[];
        }>(prompt, "TRIAGE_PAYLOAD:");
        const triageItems = payload
          ? buildDeterministicTriage(payload.scan, payload.recalledMemories)
          : [];
        return {
          content: JSON.stringify({ triageItems }),
          usage: { inputTokens: prompt.length, outputTokens: 256, totalTokens: prompt.length + 256 }
        };
      }

      if (prompt.includes("BRIEFING_PAYLOAD:")) {
        const payload = extractEmbeddedJson<{
          cycleId: string;
          scan: ScanResult;
          triageItems: TriageItem[];
          recalledMemories: string[];
          recoveredFromCrash: boolean;
          skippedByLedger: number;
        }>(prompt, "BRIEFING_PAYLOAD:");
        const briefing = payload
          ? buildDeterministicBriefing(payload)
          : {
              headline: "Night shift completed.",
              executiveSummary: "Completed watchtower scan.",
              wins: ["Scan completed."],
              honestHiccups: [],
              humanDecisionsNeeded: [],
              coffeeNote: "Ready for review."
            };
        return {
          content: JSON.stringify(briefing),
          usage: { inputTokens: prompt.length, outputTokens: 256, totalTokens: prompt.length + 256 }
        };
      }

      return {
        content: "NightShift Watchtower offline deterministic provider ready.",
        usage: { inputTokens: prompt.length, outputTokens: 16, totalTokens: prompt.length + 16 }
      };
    }
  };
}

function inferDefaultModel(env: NodeJS.ProcessEnv): string | null {
  if (env.GEMINI_API_KEY || env.GOOGLE_API_KEY) {
    return "google:gemini-3-flash-preview";
  }
  if (env.OPENAI_API_KEY) {
    return "openai:gpt-4.1-mini";
  }
  if (env.ANTHROPIC_API_KEY) {
    return "anthropic:claude-sonnet-4-5";
  }
  return null;
}

export function resolveModelProvider(env: NodeJS.ProcessEnv = process.env): ResolvedModelProvider {
  const forceOffline = env.NIGHTSHIFT_OFFLINE === "1" || env.NIGHTSHIFT_OFFLINE === "true";
  if (forceOffline) {
    const offline = createOfflineWatchtowerProvider();
    return { provider: offline, modelId: offline.id, mode: "offline-deterministic" };
  }

  const configuredModel = env.OMEGA_MODEL?.trim();
  const modelToUse =
    configuredModel && hasKeyForModel(configuredModel, env)
      ? configuredModel
      : inferDefaultModel(env);

  if (modelToUse) {
    const provider = createProviderFromModel(modelToUse, { env });
    return { provider, modelId: provider.id, mode: "live" };
  }

  const offline = createOfflineWatchtowerProvider();
  return { provider: offline, modelId: offline.id, mode: "offline-deterministic" };
}
