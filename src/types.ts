export type Severity = "P0" | "P1" | "P2" | "P3";

export type FindingCategory =
  | "failing-test"
  | "dependency"
  | "code-marker"
  | "large-file"
  | "git-health"
  | "github-issue"
  | "sonarqube";

export type ProposalStatus = "ready-for-review" | "needs-human-decision" | "blocked";

export type ProviderMode = "live" | "offline-deterministic";

export type VerifiedPatchStatus = "verified-pass" | "rejected-tests-failed" | "skipped";

export interface VerifiedPatchResult {
  id: string;
  targetFile: string;
  status: VerifiedPatchStatus;
  summary: string;
  testsBefore: { passed: number; failed: number };
  testsAfter: { passed: number; failed: number };
  unifiedDiff: string;
  patchFilePath?: string;
  reasonIfRejected?: string;
}

export interface CodeMarkerFinding {
  tag: "TODO" | "FIXME" | "HACK";
  file: string;
  line: number;
  text: string;
}

export interface LargeFileFinding {
  file: string;
  lines: number;
}

export interface DependencyFinding {
  packageName: string;
  specifier: string;
  reason: string;
  severity: Severity;
  section: "dependencies" | "devDependencies" | "metadata" | "audit";
}

export interface GitHealthSummary {
  isGitRepo: boolean;
  branch: string;
  recentCommitCount: number;
  dirtyFiles: number;
  staleBranches: string[];
}

export interface TestRunSummary {
  executed: boolean;
  command: string;
  exitCode: number;
  passed: number;
  failed: number;
  durationMs: number;
  failureExcerpt: string;
}

export interface ExternalIntegrationStatus {
  enabled: boolean;
  source: "github" | "sonarqube";
  status: "skipped" | "ok" | "error";
  summary: string;
  items: Array<{
    id: string;
    title: string;
    url?: string;
    detail: string;
  }>;
}

export interface ScanResult {
  targetDir: string;
  scannedAt: string;
  codeMarkers: CodeMarkerFinding[];
  largeFiles: LargeFileFinding[];
  dependencies: DependencyFinding[];
  gitHealth: GitHealthSummary;
  testSummary: TestRunSummary;
  githubIssues: ExternalIntegrationStatus;
  sonarStatus: ExternalIntegrationStatus;
}

export interface TriageItem {
  id: string;
  category: FindingCategory;
  severity: Severity;
  title: string;
  source: string;
  evidence: string;
  recommendedAction: string;
  needsHumanDecision: boolean;
  reasonIfBlocked?: string;
  isRecurring?: boolean;
}

export interface RemediationProposal {
  itemId: string;
  title: string;
  severity: Severity;
  status: ProposalStatus;
  summary: string;
  proposedSteps: string[];
  proposalFilePath: string;
  verificationNote: string;
  needsHumanDecision: boolean;
  reasonIfBlocked?: string;
}

export interface MorningBriefing {
  headline: string;
  executiveSummary: string;
  wins: string[];
  honestHiccups: string[];
  humanDecisionsNeeded: string[];
  coffeeNote: string;
}

export interface CheckpointEnvelope {
  cycleId: string;
  workflowRunId: string;
  savedAt: string;
  checkpoint: Record<string, unknown>;
}

export interface LedgerEntry {
  cycleId: string;
  stepId: string;
  idempotencyKey: string;
  status: "completed";
  recordedAt: string;
  metadata?: Record<string, unknown>;
}

export interface RecoveryEvent {
  cycleId: string;
  detectedAt: string;
  resumedAt: string;
  savedPhase: string;
  savedSuperstep: number;
  skippedNodes: string[];
  resumedNodes: string[];
  resumeDurationMs: number;
  note: string;
}

export type ShiftEventKind =
  | "shift.started"
  | "cycle.started"
  | "checkpoint.saved"
  | "process.crash_detected"
  | "cycle.resumed"
  | "cycle.completed"
  | "cycle.failed"
  | "memory.recalled"
  | "memory.saved"
  | "report.generated"
  | "shift.completed";

export interface ShiftLogEvent {
  timestamp: string;
  kind: ShiftEventKind;
  cycleId?: string;
  message: string;
  data?: Record<string, unknown>;
}

export interface ShiftCycleRecord {
  cycleId: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  providerMode: ProviderMode;
  modelId: string;
  targetDir: string;
  status: "succeeded" | "failed";
  resumedFromCrash: boolean;
  recalledMemories: string[];
  scanResult: ScanResult;
  triageItems: TriageItem[];
  proposals: RemediationProposal[];
  verifiedPatches?: VerifiedPatchResult[];
  briefing: MorningBriefing;
  error?: string;
}

export interface MorningReportData {
  generatedAt: string;
  shiftStartedAt: string;
  shiftEndedAt: string;
  totalDurationMs: number;
  targetDir: string;
  providerMode: ProviderMode;
  modelId: string;
  cycles: ShiftCycleRecord[];
  recoveries: RecoveryEvent[];
  latestTriage: TriageItem[];
  latestProposals: RemediationProposal[];
  latestPatches?: VerifiedPatchResult[];
  latestBriefing: MorningBriefing;
  memoryDelta: {
    recalledCount: number;
    recurringItemIds: string[];
    newItemIds: string[];
  };
  timeline: ShiftLogEvent[];
}
