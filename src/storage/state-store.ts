import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { join } from "node:path";
import type {
  CheckpointEnvelope,
  LedgerEntry,
  RecoveryEvent,
  ShiftCycleRecord,
  ShiftEventKind,
  ShiftLogEvent
} from "../types.js";

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
}

function appendJsonLine(filePath: string, payload: unknown): void {
  appendFileSync(filePath, `${JSON.stringify(payload)}\n`, "utf8");
}

function readJsonLines<T>(filePath: string): T[] {
  if (!existsSync(filePath)) {
    return [];
  }
  const content = readFileSync(filePath, "utf8").trim();
  if (!content) {
    return [];
  }
  return content
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as T);
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  const tempPath = `${filePath}.tmp`;
  writeFileSync(tempPath, JSON.stringify(payload, null, 2), "utf8");
  renameSync(tempPath, filePath);
}

export interface WatchtowerPaths {
  rootDir: string;
  stateDir: string;
  logsDir: string;
  reportsDir: string;
  proposalsDir: string;
  checkpointFile: string;
  checkpointsLogFile: string;
  ledgerFile: string;
  shiftLogFile: string;
  cyclesFile: string;
  recoveriesFile: string;
  memoryFile: string;
  morningReportMd: string;
  morningReportHtml: string;
}

export function resolveWatchtowerPaths(baseDir: string): WatchtowerPaths {
  const stateDir = join(baseDir, "state");
  const logsDir = join(baseDir, "logs");
  const reportsDir = join(baseDir, "reports");
  const proposalsDir = join(baseDir, "proposals");
  return {
    rootDir: baseDir,
    stateDir,
    logsDir,
    reportsDir,
    proposalsDir,
    checkpointFile: join(stateDir, "checkpoint.json"),
    checkpointsLogFile: join(logsDir, "checkpoints.jsonl"),
    ledgerFile: join(stateDir, "ledger.jsonl"),
    shiftLogFile: join(logsDir, "shift-run.jsonl"),
    cyclesFile: join(stateDir, "cycles.jsonl"),
    recoveriesFile: join(stateDir, "recoveries.jsonl"),
    memoryFile: join(stateDir, "omega-memory.json"),
    morningReportMd: join(reportsDir, "morning-report.md"),
    morningReportHtml: join(reportsDir, "morning-report.html")
  };
}

export function ensureWatchtowerDirs(paths: WatchtowerPaths): void {
  ensureDir(paths.rootDir);
  ensureDir(paths.stateDir);
  ensureDir(paths.logsDir);
  ensureDir(paths.reportsDir);
  ensureDir(paths.proposalsDir);
}

export class AtomicCheckpointStore {
  constructor(
    private readonly checkpointFile: string,
    private readonly historyFile: string
  ) {
    ensureDir(join(checkpointFile, ".."));
    ensureDir(join(historyFile, ".."));
  }

  save(envelope: CheckpointEnvelope): void {
    writeJsonAtomic(this.checkpointFile, envelope);
    const cp = envelope.checkpoint;
    appendJsonLine(this.historyFile, {
      savedAt: envelope.savedAt,
      cycleId: envelope.cycleId,
      workflowRunId: envelope.workflowRunId,
      phase: typeof cp.phase === "string" ? cp.phase : "unknown",
      superstep: typeof cp.superstep === "number" ? cp.superstep : -1,
      completedNodeIds: Array.isArray(cp.completedNodeIds) ? cp.completedNodeIds : [],
      nextNodeIds: Array.isArray(cp.nextNodeIds) ? cp.nextNodeIds : []
    });
  }

  load(): CheckpointEnvelope | null {
    if (!existsSync(this.checkpointFile)) {
      return null;
    }
    return JSON.parse(readFileSync(this.checkpointFile, "utf8")) as CheckpointEnvelope;
  }

  hasPendingCheckpoint(): boolean {
    return existsSync(this.checkpointFile);
  }

  clear(): void {
    if (existsSync(this.checkpointFile)) {
      unlinkSync(this.checkpointFile);
    }
  }
}

export class IdempotencyLedger {
  constructor(private readonly ledgerFile: string) {
    ensureDir(join(ledgerFile, ".."));
  }

  has(cycleId: string, stepId: string, idempotencyKey: string): boolean {
    return this.find(cycleId, stepId, idempotencyKey) !== null;
  }

  find(cycleId: string, stepId: string, idempotencyKey: string): LedgerEntry | null {
    const entries = this.readAll();
    const match = entries.find(
      (entry) =>
        entry.cycleId === cycleId &&
        entry.stepId === stepId &&
        entry.idempotencyKey === idempotencyKey
    );
    return match ?? null;
  }

  record(
    cycleId: string,
    stepId: string,
    idempotencyKey: string,
    metadata?: Record<string, unknown>
  ): LedgerEntry {
    const existing = this.find(cycleId, stepId, idempotencyKey);
    if (existing) {
      return existing;
    }
    const entry: LedgerEntry = {
      cycleId,
      stepId,
      idempotencyKey,
      status: "completed",
      recordedAt: new Date().toISOString(),
      ...(metadata ? { metadata } : {})
    };
    appendJsonLine(this.ledgerFile, entry);
    return entry;
  }

  readAll(): LedgerEntry[] {
    return readJsonLines<LedgerEntry>(this.ledgerFile);
  }
}

export class ShiftLogStore {
  constructor(
    private readonly shiftLogFile: string,
    private readonly cyclesFile: string,
    private readonly recoveriesFile: string
  ) {
    ensureDir(join(shiftLogFile, ".."));
    ensureDir(join(cyclesFile, ".."));
    ensureDir(join(recoveriesFile, ".."));
  }

  log(
    kind: ShiftEventKind,
    message: string,
    options?: { cycleId?: string; data?: Record<string, unknown> }
  ): ShiftLogEvent {
    const event: ShiftLogEvent = {
      timestamp: new Date().toISOString(),
      kind,
      message,
      ...(options?.cycleId ? { cycleId: options.cycleId } : {}),
      ...(options?.data ? { data: options.data } : {})
    };
    appendJsonLine(this.shiftLogFile, event);
    return event;
  }

  readEvents(): ShiftLogEvent[] {
    return readJsonLines<ShiftLogEvent>(this.shiftLogFile);
  }

  recordCycle(cycle: ShiftCycleRecord): void {
    appendJsonLine(this.cyclesFile, cycle);
  }

  readCycles(): ShiftCycleRecord[] {
    return readJsonLines<ShiftCycleRecord>(this.cyclesFile);
  }

  recordRecovery(recovery: RecoveryEvent): void {
    appendJsonLine(this.recoveriesFile, recovery);
  }

  readRecoveries(): RecoveryEvent[] {
    return readJsonLines<RecoveryEvent>(this.recoveriesFile);
  }
}
