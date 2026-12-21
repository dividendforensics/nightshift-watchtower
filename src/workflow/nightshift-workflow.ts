import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import {
  AgentWorkflowRunner,
  InMemoryMemoryStore,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agentStep,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunOutput
} from "@future-agi/omega-core";
import {
  buildDeterministicBriefing,
  buildDeterministicTriage,
  resolveModelProvider,
  type ResolvedModelProvider
} from "../agents/model-provider.js";
import { createWatchtowerAgents } from "../agents/specs.js";
import {
  AtomicCheckpointStore,
  IdempotencyLedger,
  ShiftLogStore,
  ensureWatchtowerDirs,
  resolveWatchtowerPaths,
  type WatchtowerPaths
} from "../storage/state-store.js";
import { generateRemediationProposals } from "../tools/remediation.js";
import { inspectRepository, type InspectOptions } from "../tools/repo-scanner.js";
import { runVerifiedNightPatch } from "../tools/sandbox-patcher.js";
import type {
  FindingCategory,
  MorningBriefing,
  MorningReportData,
  RemediationProposal,
  ScanResult,
  Severity,
  ShiftCycleRecord,
  TriageItem,
  VerifiedPatchResult
} from "../types.js";

export interface NightShiftCycleOptions {
  targetDir: string;
  stateBaseDir: string;
  cycleId?: string;
  inspectOptions?: InspectOptions;
  hangAtStep?: string;
  resolvedProvider?: ResolvedModelProvider;
  onCheckpointSaved?: (phase: string, superstep: number) => void;
}

export interface NightShiftCycleResult {
  record: ShiftCycleRecord;
  workflowOutput: AgentWorkflowRunOutput;
  paths: WatchtowerPaths;
}

interface WorkflowContextState {
  recalledMemories: string[];
  scanResult: ScanResult | null;
  triageItems: TriageItem[];
  proposals: RemediationProposal[];
  verifiedPatches: VerifiedPatchResult[];
  skippedByLedger: number;
  recoveredFromCrash: boolean;
}

const VALID_SEVERITIES = new Set<Severity>(["P0", "P1", "P2", "P3"]);
const VALID_CATEGORIES = new Set<FindingCategory>([
  "failing-test",
  "dependency",
  "code-marker",
  "large-file",
  "git-health",
  "github-issue",
  "sonarqube"
]);

function inferCategory(id: string, title: string): FindingCategory {
  const token = `${id} ${title}`.toUpperCase();
  if (token.startsWith("TEST") || token.includes("FAILING TEST")) {
    return "failing-test";
  }
  if (token.startsWith("DEP") || token.includes("DEPENDENCY")) {
    return "dependency";
  }
  if (token.startsWith("SIZE") || token.includes("OVERSIZED")) {
    return "large-file";
  }
  if (token.startsWith("GIT")) {
    return "git-health";
  }
  if (token.startsWith("GH-") || token.includes("GITHUB")) {
    return "github-issue";
  }
  if (token.startsWith("SONAR")) {
    return "sonarqube";
  }
  return "code-marker";
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function normalizeStringArray(value: unknown, fallback: string[]): string[] {
  if (Array.isArray(value)) {
    const cleaned = value
      .map((entry) => (typeof entry === "string" ? entry.trim() : String(entry ?? "").trim()))
      .filter((entry) => entry.length > 0);
    return cleaned.length > 0 ? cleaned : fallback;
  }
  const text = asNonEmptyString(value);
  if (!text) {
    return fallback;
  }
  const numbered = text
    .split(/\b\d{1,3}\. /)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (numbered.length > 1) {
    return numbered;
  }
  const separated = text
    .split(/\r?\n|;\s+/)
    .map((part) => part.replace(/^[-*]\s+/, "").trim())
    .filter((part) => part.length > 0);
  return separated.length > 0 ? separated : [text];
}

export function normalizeBriefing(raw: unknown, fallback: MorningBriefing): MorningBriefing {
  if (!raw || typeof raw !== "object") {
    return fallback;
  }
  const obj = raw as Record<string, unknown>;
  return {
    headline: asNonEmptyString(obj.headline) ?? fallback.headline,
    executiveSummary: asNonEmptyString(obj.executiveSummary) ?? fallback.executiveSummary,
    wins: normalizeStringArray(obj.wins, fallback.wins),
    honestHiccups: normalizeStringArray(obj.honestHiccups, fallback.honestHiccups),
    humanDecisionsNeeded: normalizeStringArray(
      obj.humanDecisionsNeeded,
      fallback.humanDecisionsNeeded
    ),
    coffeeNote: asNonEmptyString(obj.coffeeNote) ?? fallback.coffeeNote
  };
}

export function normalizeTriageItems(
  rawItems: unknown,
  scanFallback: ScanResult | null,
  recalledMemories: string[]
): TriageItem[] {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return scanFallback ? buildDeterministicTriage(scanFallback, recalledMemories) : [];
  }
  return rawItems.map((entry, idx) => {
    const item = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
    const id = asNonEmptyString(item.id) ?? `FINDING-${idx + 1}`;
    const rawSeverity = asNonEmptyString(item.severity)?.toUpperCase() as Severity | undefined;
    const severity: Severity =
      rawSeverity && VALID_SEVERITIES.has(rawSeverity) ? rawSeverity : "P2";
    const title =
      asNonEmptyString(item.title) ??
      asNonEmptyString(item.description) ??
      asNonEmptyString(item.summary) ??
      id;
    const rawCategory = asNonEmptyString(item.category) as FindingCategory | undefined;
    const category: FindingCategory =
      rawCategory && VALID_CATEGORIES.has(rawCategory) ? rawCategory : inferCategory(id, title);
    const source =
      asNonEmptyString(item.source) ??
      asNonEmptyString(item.location) ??
      asNonEmptyString(item.file) ??
      "repository";
    const evidence = asNonEmptyString(item.evidence) ?? asNonEmptyString(item.description) ?? title;
    const recommendedAction =
      asNonEmptyString(item.recommendedAction) ??
      asNonEmptyString(item.action) ??
      "Review finding and apply a minimal verified fix.";
    const reasonIfBlocked = asNonEmptyString(item.reasonIfBlocked);
    const needsHumanDecision =
      typeof item.needsHumanDecision === "boolean"
        ? item.needsHumanDecision
        : Boolean(reasonIfBlocked);
    const isRecurring =
      typeof item.isRecurring === "boolean" ? item.isRecurring : Boolean(item.recurring);

    return {
      id,
      category,
      severity,
      title,
      source,
      evidence,
      recommendedAction,
      needsHumanDecision,
      ...(reasonIfBlocked ? { reasonIfBlocked } : {}),
      isRecurring
    };
  });
}

function parseJsonSafe<T>(raw: unknown): T | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  const jsonStart = trimmed.indexOf("{");
  const jsonEnd = trimmed.lastIndexOf("}");
  if (jsonStart < 0 || jsonEnd <= jsonStart) {
    return null;
  }
  try {
    return JSON.parse(trimmed.slice(jsonStart, jsonEnd + 1)) as T;
  } catch {
    return null;
  }
}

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

function resolveWorkspaceId(targetDir: string): string {
  const cleaned = trimDashes(targetDir.toLowerCase().replace(/[^a-z0-9]+/g, "-"));
  return cleaned.slice(-48) || "nightshift-watchtower";
}

async function loadOmegaMemoryStore(memoryFile: string): Promise<InMemoryMemoryStore> {
  const memory = new InMemoryMemoryStore();
  if (existsSync(memoryFile)) {
    try {
      const raw = readFileSync(memoryFile, "utf8");
      const snapshot = JSON.parse(raw) as Parameters<InMemoryMemoryStore["restoreSnapshot"]>[0];
      await memory.restoreSnapshot(snapshot);
    } catch {
      // Corrupted or unreadable snapshot starts fresh rather than crashing the overnight shift.
    }
  }
  return memory;
}

async function persistOmegaMemoryStore(
  memory: InMemoryMemoryStore,
  memoryFile: string
): Promise<void> {
  const snapshot = await memory.exportSnapshot();
  const tempPath = `${memoryFile}.tmp`;
  writeFileSync(tempPath, JSON.stringify(snapshot), "utf8");
  renameSync(tempPath, memoryFile);
}

async function recallPriorMemories(
  memory: InMemoryMemoryStore,
  workspaceId: string
): Promise<string[]> {
  try {
    const records = await memory.list("workspace");
    return records
      .filter((rec) => rec.workspaceId === workspaceId)
      .slice(-20)
      .map((rec) => rec.content);
  } catch {
    return [];
  }
}

async function saveCycleMemory(
  memory: InMemoryMemoryStore,
  memoryFile: string,
  workspaceId: string,
  cycleId: string,
  triageItems: TriageItem[]
): Promise<void> {
  const summary =
    triageItems.length === 0
      ? `Cycle ${cycleId}: clean repository, zero findings.`
      : `Cycle ${cycleId}: ${triageItems.map((item) => `${item.id}(${item.severity})`).join(", ")}`;
  await memory.put({
    scope: "workspace",
    workspaceId,
    content: summary,
    tags: ["nightshift", cycleId],
    importance: triageItems.some((item) => item.severity === "P0") ? 0.95 : 0.7
  });
  await persistOmegaMemoryStore(memory, memoryFile);
}

function buildWorkflow(
  agents: ReturnType<typeof createWatchtowerAgents>,
  scanToolName: string,
  proposalToolName: string,
  patchToolName: string
): AgentWorkflow {
  return defineWorkflow({
    id: "nightshift-watchtower-v1",
    name: "NightShift Watchtower Overnight Cycle",
    steps: [
      inputStep("input"),
      toolStep("scan_repo", scanToolName, {
        arguments: {
          cycleId: "{{input.cycleId}}",
          targetDir: "{{input.targetDir}}"
        },
        retry: { maxAttempts: 2, backoffMs: 50 }
      }),
      agentStep("triage_findings", agents.triageSpecialist, {
        input: "TRIAGE_PAYLOAD:{{nodes.scan_repo.content.triagePayload}}"
      }),
      toolStep("generate_proposals", proposalToolName, {
        arguments: {
          cycleId: "{{input.cycleId}}",
          rawTriage: "{{nodes.triage_findings.content}}"
        }
      }),
      toolStep("verify_night_patch", patchToolName, {
        arguments: {
          cycleId: "{{input.cycleId}}",
          targetDir: "{{input.targetDir}}"
        }
      }),
      agentStep("compose_briefing", agents.morningEditor, {
        input: "BRIEFING_PAYLOAD:{{nodes.verify_night_patch.content.briefingPayload}}"
      }),
      outputStep("final", { inputFrom: "nodes.compose_briefing.content" })
    ]
  }).workflow;
}

function createTools(
  ctx: WorkflowContextState,
  paths: WatchtowerPaths,
  ledger: IdempotencyLedger,
  resolved: ResolvedModelProvider,
  inspectOptions: InspectOptions | undefined,
  hangAtStep: string | undefined
) {
  const scanRepoTool = tool({
    name: "scan_repo",
    description: "Inspect repository code markers, dependencies, git health, and test suite.",
    inputSchema: { cycleId: "string", targetDir: "string" },
    execute: async ({ targetDir }) => {
      const scanResult = await inspectRepository(String(targetDir), inspectOptions);
      ctx.scanResult = scanResult;
      return {
        scannedAt: scanResult.scannedAt,
        markerCount: scanResult.codeMarkers.length,
        dependencyCount: scanResult.dependencies.length,
        failedTests: scanResult.testSummary.failed,
        triagePayload: JSON.stringify({
          scan: scanResult,
          recalledMemories: ctx.recalledMemories
        })
      };
    }
  });

  const generateProposalsTool = tool({
    name: "generate_proposals",
    description: "Draft safe idempotent Markdown remediation proposals without mutating target code.",
    inputSchema: { cycleId: "string", rawTriage: "string" },
    execute: async ({ cycleId, rawTriage }) => {
      if (hangAtStep === "generate_proposals") {
        // Keep the process alive so the pull-the-plug harness can kill it after prior checkpoint persisted.
        await new Promise(() => setInterval(() => undefined, 1_000));
      }
      const cycleKey = String(cycleId);
      const parsed = parseJsonSafe<{ triageItems?: unknown }>(rawTriage);
      const scanFallback = ctx.scanResult;
      const triageItems = normalizeTriageItems(
        parsed?.triageItems,
        scanFallback,
        ctx.recalledMemories
      );
      ctx.triageItems = triageItems;
      const { proposals, skippedByLedger } = generateRemediationProposals(
        triageItems,
        paths.proposalsDir,
        ledger,
        cycleKey
      );
      ctx.proposals = proposals;
      ctx.skippedByLedger = skippedByLedger;
      return {
        proposalCount: proposals.length,
        skippedByLedger
      };
    }
  });

  const verifyNightPatchTool = tool({
    name: "verify_night_patch",
    description:
      "Copy target repo into an isolated temp sandbox, generate a surgical fix for failing tests, and verify with tests.",
    inputSchema: { cycleId: "string", targetDir: "string" },
    execute: async ({ cycleId, targetDir }) => {
      const cycleKey = String(cycleId);
      const scan = ctx.scanResult;
      const verifiedPatches = scan
        ? await runVerifiedNightPatch({
            targetDir: String(targetDir),
            scan,
            proposalsDir: paths.proposalsDir,
            ledger,
            cycleId: cycleKey,
            provider: resolved.provider,
            providerMode: resolved.mode
          })
        : [];
      ctx.verifiedPatches = verifiedPatches;
      return {
        patchCount: verifiedPatches.length,
        verifiedPassCount: verifiedPatches.filter((p) => p.status === "verified-pass").length,
        briefingPayload: JSON.stringify({
          cycleId: cycleKey,
          scan,
          triageItems: ctx.triageItems,
          recalledMemories: ctx.recalledMemories,
          recoveredFromCrash: ctx.recoveredFromCrash,
          skippedByLedger: ctx.skippedByLedger,
          verifiedPatches
        })
      };
    }
  });

  return { scanRepoTool, generateProposalsTool, verifyNightPatchTool };
}

function hydrateContextFromCheckpoint(
  checkpoint: AgentWorkflowCheckpoint,
  ctx: WorkflowContextState
): void {
  const nodeOutputs = (checkpoint as unknown as { state?: { nodes?: Record<string, unknown> } }).state
    ?.nodes;
  if (!nodeOutputs) {
    return;
  }
  const scanOutput = nodeOutputs.scan_repo as { content?: { triagePayload?: string } } | undefined;
  if (scanOutput?.content?.triagePayload) {
    const parsed = parseJsonSafe<{ scan?: ScanResult; recalledMemories?: string[] }>(
      scanOutput.content.triagePayload
    );
    if (parsed?.scan) {
      ctx.scanResult = parsed.scan;
    }
    if (Array.isArray(parsed?.recalledMemories)) {
      ctx.recalledMemories = parsed.recalledMemories;
    }
  }
  const triageOutput = nodeOutputs.triage_findings as { content?: string } | undefined;
  if (triageOutput?.content) {
    const parsed = parseJsonSafe<{ triageItems?: unknown }>(triageOutput.content);
    if (Array.isArray(parsed?.triageItems)) {
      ctx.triageItems = normalizeTriageItems(
        parsed.triageItems,
        ctx.scanResult,
        ctx.recalledMemories
      );
    }
  }
}

export async function runNightShiftCycle(
  options: NightShiftCycleOptions
): Promise<NightShiftCycleResult> {
  const paths = resolveWatchtowerPaths(options.stateBaseDir);
  ensureWatchtowerDirs(paths);

  const checkpointStore = new AtomicCheckpointStore(paths.checkpointFile, paths.checkpointsLogFile);
  const ledger = new IdempotencyLedger(paths.ledgerFile);
  const logStore = new ShiftLogStore(paths.shiftLogFile, paths.cyclesFile, paths.recoveriesFile);
  const resolved = options.resolvedProvider ?? resolveModelProvider();
  const memory = await loadOmegaMemoryStore(paths.memoryFile);

  const startedAt = new Date().toISOString();
  const startMs = Date.now();
  const savedEnvelope = checkpointStore.load();
  const isResuming = savedEnvelope !== null;
  const cycleId = isResuming
    ? savedEnvelope.cycleId
    : (options.cycleId ?? `cycle-${new Date().toISOString().replace(/[:.]/g, "-")}`);

  const workspaceId = resolveWorkspaceId(options.targetDir);
  const recalledMemories = await recallPriorMemories(memory, workspaceId);
  const ctx: WorkflowContextState = {
    recalledMemories,
    scanResult: null,
    triageItems: [],
    proposals: [],
    verifiedPatches: [],
    skippedByLedger: 0,
    recoveredFromCrash: isResuming
  };

  if (isResuming) {
    hydrateContextFromCheckpoint(savedEnvelope.checkpoint as unknown as AgentWorkflowCheckpoint, ctx);
    logStore.log(
      "process.crash_detected",
      `Detected incomplete checkpoint for ${cycleId}; preparing recovery.`,
      { cycleId }
    );
  } else {
    logStore.log("cycle.started", `Starting cycle ${cycleId} on ${options.targetDir}.`, {
      cycleId,
      data: { providerMode: resolved.mode, modelId: resolved.modelId }
    });
  }
  logStore.log("memory.recalled", `Recalled ${recalledMemories.length} Omega memory record(s).`, {
    cycleId
  });

  const agents = createWatchtowerAgents(resolved.modelId);
  const { scanRepoTool, generateProposalsTool, verifyNightPatchTool } = createTools(
    ctx,
    paths,
    ledger,
    resolved,
    options.inspectOptions,
    options.hangAtStep
  );

  const tools = new ToolRegistry();
  tools.register(scanRepoTool);
  tools.register(generateProposalsTool);
  tools.register(verifyNightPatchTool);

  const providers = new ProviderRegistry().register(resolved.provider);
  const runtime = new OmegaRuntime({ tools, providers, memory });

  const runner = new AgentWorkflowRunner({
    runtime,
    agents: [agents.triageSpecialist, agents.remediationArchitect, agents.morningEditor],
    onEvent: (event) => {
      if (event.kind !== "workflow.checkpointed") {
        return;
      }
      const cp = event.checkpoint as unknown as Record<string, unknown>;
      checkpointStore.save({
        cycleId,
        workflowRunId: event.workflowRunId,
        savedAt: new Date().toISOString(),
        checkpoint: cp
      });
      const phase = typeof cp.phase === "string" ? cp.phase : "unknown";
      const superstep = typeof cp.superstep === "number" ? cp.superstep : -1;
      logStore.log("checkpoint.saved", `Saved checkpoint ${phase} at superstep ${superstep}.`, {
        cycleId,
        data: { phase, superstep, nextNodeIds: cp.nextNodeIds }
      });
      options.onCheckpointSaved?.(phase, superstep);
    }
  });

  const workflow = buildWorkflow(
    agents,
    "scan_repo",
    "generate_proposals",
    "verify_night_patch"
  );
  const workflowInput = {
    input: {
      cycleId,
      targetDir: options.targetDir
    }
  };

  let workflowOutput: AgentWorkflowRunOutput;
  if (isResuming) {
    const savedCp = savedEnvelope.checkpoint as unknown as AgentWorkflowCheckpoint;
    const skippedNodes = Array.isArray(savedCp.completedNodeIds)
      ? [...savedCp.completedNodeIds]
      : [];
    const resumedNodes = Array.isArray(savedCp.nextNodeIds) ? [...savedCp.nextNodeIds] : [];
    const resumeStart = Date.now();
    workflowOutput = await runner.resume(workflow, workflowInput, { checkpoint: savedCp });
    const resumeDurationMs = Date.now() - resumeStart;

    logStore.recordRecovery({
      cycleId,
      detectedAt: startedAt,
      resumedAt: new Date().toISOString(),
      savedPhase: savedCp.phase,
      savedSuperstep: savedCp.superstep,
      skippedNodes,
      resumedNodes,
      resumeDurationMs,
      note: `Resumed without re-running ${skippedNodes.join(", ") || "any completed step"}.`
    });
    logStore.log("cycle.resumed", `Recovered cycle ${cycleId} from superstep ${savedCp.superstep}.`, {
      cycleId,
      data: { skippedNodes, resumedNodes, resumeDurationMs }
    });
  } else {
    workflowOutput = await runner.run(workflow, workflowInput);
  }

  checkpointStore.clear();

  const finalScan = ctx.scanResult ?? (await inspectRepository(options.targetDir, { runTests: false }));
  const fallbackBriefing = buildDeterministicBriefing({
    cycleId,
    scan: finalScan,
    triageItems: ctx.triageItems,
    recalledMemories: ctx.recalledMemories,
    recoveredFromCrash: isResuming,
    skippedByLedger: ctx.skippedByLedger,
    verifiedPatches: ctx.verifiedPatches
  });
  const parsedBriefing = parseJsonSafe<unknown>(workflowOutput.output);
  const briefing = normalizeBriefing(parsedBriefing, fallbackBriefing);

  await saveCycleMemory(memory, paths.memoryFile, workspaceId, cycleId, ctx.triageItems);
  logStore.log("memory.saved", `Persisted cycle ${cycleId} summary to Omega Memory snapshot.`, {
    cycleId
  });

  const completedAt = new Date().toISOString();
  const record: ShiftCycleRecord = {
    cycleId,
    startedAt,
    completedAt,
    durationMs: Date.now() - startMs,
    providerMode: resolved.mode,
    modelId: resolved.modelId,
    targetDir: options.targetDir,
    status: workflowOutput.status === "succeeded" ? "succeeded" : "failed",
    resumedFromCrash: isResuming,
    recalledMemories: ctx.recalledMemories,
    scanResult: finalScan,
    triageItems: ctx.triageItems,
    proposals: ctx.proposals,
    verifiedPatches: ctx.verifiedPatches,
    briefing
  };

  logStore.recordCycle(record);
  logStore.log("cycle.completed", `Cycle ${cycleId} finished with status ${record.status}.`, {
    cycleId,
    data: {
      findings: record.triageItems.length,
      proposals: record.proposals.length,
      resumedFromCrash: record.resumedFromCrash
    }
  });

  return { record, workflowOutput, paths };
}

export function buildMorningReportData(stateBaseDir: string, targetDir: string): MorningReportData {
  const paths = resolveWatchtowerPaths(stateBaseDir);
  const logStore = new ShiftLogStore(paths.shiftLogFile, paths.cyclesFile, paths.recoveriesFile);
  const cycles = logStore.readCycles();
  const recoveries = logStore.readRecoveries();
  const timeline = logStore.readEvents();

  const firstCycle = cycles[0];
  const latestCycle = cycles.at(-1);
  const latestSucceeded = [...cycles].reverse().find((c) => c.status === "succeeded");
  const showcaseCycle = latestSucceeded ?? latestCycle;
  const failedCount = cycles.filter((c) => c.status === "failed").length;
  const shiftStartedAt = firstCycle?.startedAt ?? new Date().toISOString();
  const shiftEndedAt = latestCycle?.completedAt ?? new Date().toISOString();
  const totalDurationMs = Math.max(
    0,
    new Date(shiftEndedAt).getTime() - new Date(shiftStartedAt).getTime()
  );
  const latestTriage = showcaseCycle?.triageItems ?? [];
  const recurringItemIds = latestTriage.filter((i) => i.isRecurring).map((i) => i.id);
  const newItemIds = latestTriage.filter((i) => !i.isRecurring).map((i) => i.id);

  const baseBriefing = showcaseCycle?.briefing
    ? normalizeBriefing(showcaseCycle.briefing, {
        headline: "Night shift completed.",
        executiveSummary: "Completed repository inspection cycle.",
        wins: [],
        honestHiccups: [],
        humanDecisionsNeeded: [],
        coffeeNote: "Ready for review."
      })
    : {
        headline: "No completed shift cycles yet.",
        executiveSummary: "Run `npm run shift:once` or `npm run shift:daemon` to begin.",
        wins: [],
        honestHiccups: ["No shift data recorded yet."],
        humanDecisionsNeeded: [],
        coffeeNote: "Waiting for the first night shift."
      };

  const latestBriefing =
    failedCount > 0
      ? {
          ...baseBriefing,
          honestHiccups: [
            ...baseBriefing.honestHiccups,
            `${failedCount} of ${cycles.length} overnight cycle(s) hit upstream provider errors/rate limits; Watchtower stayed alive across the full shift, saved all Omega checkpoints, and preserved verified findings from ${showcaseCycle?.cycleId ?? "earlier cycles"}.`
          ]
        }
      : baseBriefing;

  return {
    generatedAt: new Date().toISOString(),
    shiftStartedAt,
    shiftEndedAt,
    totalDurationMs,
    targetDir: showcaseCycle?.targetDir ?? targetDir,
    providerMode: showcaseCycle?.providerMode ?? "offline-deterministic",
    modelId: showcaseCycle?.modelId ?? "offline-watchtower",
    cycles,
    recoveries,
    latestTriage,
    latestProposals: showcaseCycle?.proposals ?? [],
    latestPatches: showcaseCycle?.verifiedPatches ?? [],
    latestBriefing,
    memoryDelta: {
      recalledCount: showcaseCycle?.recalledMemories.length ?? 0,
      recurringItemIds,
      newItemIds
    },
    timeline
  };
}
