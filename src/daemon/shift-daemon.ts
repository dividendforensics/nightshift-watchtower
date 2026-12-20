import { writeMorningReports } from "../report/morning-report.js";
import {
  ShiftLogStore,
  ensureWatchtowerDirs,
  resolveWatchtowerPaths
} from "../storage/state-store.js";
import type { InspectOptions } from "../tools/repo-scanner.js";
import {
  buildMorningReportData,
  runNightShiftCycle
} from "../workflow/nightshift-workflow.js";

export interface ShiftDaemonOptions {
  targetDir: string;
  stateBaseDir: string;
  durationHours: number;
  intervalMinutes: number;
  maxCycles?: number;
  inspectOptions?: InspectOptions;
  sleepFn?: (ms: number) => Promise<void>;
}

export interface ShiftDaemonSummary {
  cyclesRun: number;
  succeeded: number;
  failed: number;
  reportMdPath: string;
  reportHtmlPath: string;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runShiftDaemon(options: ShiftDaemonOptions): Promise<ShiftDaemonSummary> {
  const paths = resolveWatchtowerPaths(options.stateBaseDir);
  ensureWatchtowerDirs(paths);
  const logStore = new ShiftLogStore(paths.shiftLogFile, paths.cyclesFile, paths.recoveriesFile);
  const sleep = options.sleepFn ?? defaultSleep;

  const durationMs = Math.max(0, options.durationHours * 3600 * 1000);
  const intervalMs = Math.max(0, options.intervalMinutes * 60 * 1000);
  const deadline = Date.now() + durationMs;

  logStore.log(
    "shift.started",
    `Unattended NightShift started (duration=${options.durationHours}h, interval=${options.intervalMinutes}m).`,
    {
      data: {
        targetDir: options.targetDir,
        durationHours: options.durationHours,
        intervalMinutes: options.intervalMinutes,
        maxCycles: options.maxCycles ?? null
      }
    }
  );

  let cyclesRun = 0;
  let succeeded = 0;
  let failed = 0;

  while (true) {
    if (options.maxCycles !== undefined && cyclesRun >= options.maxCycles) {
      break;
    }
    cyclesRun += 1;
    try {
      const result = await runNightShiftCycle({
        targetDir: options.targetDir,
        stateBaseDir: options.stateBaseDir,
        inspectOptions: options.inspectOptions
      });
      if (result.record.status === "succeeded") {
        succeeded += 1;
      } else {
        failed += 1;
      }
    } catch (error) {
      failed += 1;
      const msg = error instanceof Error ? error.message : String(error);
      logStore.log("cycle.failed", `Cycle ${cyclesRun} threw an error: ${msg}`);
    }

    const reportData = buildMorningReportData(options.stateBaseDir, options.targetDir);
    writeMorningReports(reportData, paths.morningReportMd, paths.morningReportHtml);
    logStore.log("report.generated", `Updated Morning Reports at ${paths.reportsDir}.`);

    const reachedMax = options.maxCycles !== undefined && cyclesRun >= options.maxCycles;
    const remainingMs = deadline - Date.now();
    if (reachedMax || remainingMs <= 0) {
      break;
    }
    await sleep(Math.min(intervalMs, remainingMs));
  }

  logStore.log(
    "shift.completed",
    `NightShift finished: ${cyclesRun} cycle(s), ${succeeded} succeeded, ${failed} failed.`
  );

  return {
    cyclesRun,
    succeeded,
    failed,
    reportMdPath: paths.morningReportMd,
    reportHtmlPath: paths.morningReportHtml
  };
}
