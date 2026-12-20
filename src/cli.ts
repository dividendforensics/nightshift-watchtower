import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runShiftDaemon } from "./daemon/shift-daemon.js";
import { writeMorningReports } from "./report/morning-report.js";
import {
  AtomicCheckpointStore,
  ShiftLogStore,
  resolveWatchtowerPaths
} from "./storage/state-store.js";
import type { InspectOptions } from "./tools/repo-scanner.js";
import { buildMorningReportData, runNightShiftCycle } from "./workflow/nightshift-workflow.js";

function parseArgs(argv: string[]): { command: string; flags: Record<string, string> } {
  const command = argv[0] ?? "once";
  const flags: Record<string, string> = {};
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token?.startsWith("--")) {
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = "true";
    }
  }
  return { command, flags };
}

function buildInspectOptions(): InspectOptions {
  return {
    runTests: true,
    runAudit: false,
    githubRepo: process.env.GITHUB_REPO,
    githubToken: process.env.GITHUB_TOKEN,
    sonarProjectKey: process.env.SONAR_PROJECT_KEY,
    sonarToken: process.env.SONAR_TOKEN
  };
}

function generateAndLogReport(stateBaseDir: string, targetDir: string): {
  mdPath: string;
  htmlPath: string;
} {
  const paths = resolveWatchtowerPaths(stateBaseDir);
  const data = buildMorningReportData(stateBaseDir, targetDir);
  const out = writeMorningReports(data, paths.morningReportMd, paths.morningReportHtml);
  const logStore = new ShiftLogStore(paths.shiftLogFile, paths.cyclesFile, paths.recoveriesFile);
  logStore.log("report.generated", `Morning report written to ${out.mdPath}`);
  return out;
}

async function waitForCheckpointAfterTriage(checkpointFile: string, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(checkpointFile)) {
      try {
        const parsed = JSON.parse(readFileSync(checkpointFile, "utf8")) as {
          checkpoint?: { completedNodeIds?: string[] };
        };
        const completed = parsed.checkpoint?.completedNodeIds ?? [];
        if (completed.includes("triage_findings")) {
          return;
        }
      } catch {
        // File might still be mid-write; retry briefly.
      }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("Timed out waiting for post-triage_findings checkpoint on disk.");
}

async function runPullThePlugDemo(targetDir: string, stateBaseDir: string): Promise<void> {
  const paths = resolveWatchtowerPaths(stateBaseDir);
  rmSync(stateBaseDir, { recursive: true, force: true });

  const cliEntry = fileURLToPath(import.meta.url);
  console.log("=== NightShift Watchtower: Live Pull-the-Plug Test ===");
  console.log(`[1/4] Spawning child process targeting: ${targetDir}`);

  const child = spawn(
    process.execPath,
    [
      ...process.execArgv,
      cliEntry,
      "once",
      "--target",
      targetDir,
      "--state-dir",
      stateBaseDir,
      "--hang-at-step",
      "generate_proposals"
    ],
    { stdio: ["ignore", "pipe", "pipe"] }
  );

  await waitForCheckpointAfterTriage(paths.checkpointFile);
  const checkpointStore = new AtomicCheckpointStore(paths.checkpointFile, paths.checkpointsLogFile);
  const saved = checkpointStore.load();
  const cp = saved?.checkpoint as { phase?: string; superstep?: number; completedNodeIds?: string[]; nextNodeIds?: string[] } | undefined;

  console.log(
    `[2/4] Checkpoint saved on disk: phase=${cp?.phase}, superstep=${cp?.superstep}, completed=[${(cp?.completedNodeIds ?? []).join(", ")}], next=[${(cp?.nextNodeIds ?? []).join(", ")}]`
  );
  console.log("[2/4] Pulling the plug! Sending SIGKILL to child process...");
  child.kill("SIGKILL");
  await new Promise((resolveExit) => child.once("exit", () => resolveExit(undefined)));

  console.log("[3/4] Process terminated. Restarting fresh resume from saved checkpoint...");
  const resumed = await runNightShiftCycle({
    targetDir,
    stateBaseDir,
    inspectOptions: buildInspectOptions()
  });
  const report = generateAndLogReport(stateBaseDir, targetDir);

  const logStore = new ShiftLogStore(paths.shiftLogFile, paths.cyclesFile, paths.recoveriesFile);
  const recovery = logStore.readRecoveries().at(-1);

  console.log(`[4/4] Resumed cycle ${resumed.record.cycleId} -> status=${resumed.record.status}`);
  if (recovery) {
    console.log(
      `      Skipped completed nodes: [${recovery.skippedNodes.join(", ")}] | Resumed: [${recovery.resumedNodes.join(", ")}] | Recovery time: ${recovery.resumeDurationMs}ms`
    );
  }
  console.log(`      Morning Report (MD):   ${report.mdPath}`);
  console.log(`      Morning Report (HTML): ${report.htmlPath}`);
}

function loadLocalEnvFile(): void {
  const envPath = resolve(".env");
  if (!existsSync(envPath)) {
    return;
  }
  if (typeof process.loadEnvFile === "function") {
    process.loadEnvFile(envPath);
  }
}

async function main(): Promise<void> {
  loadLocalEnvFile();
  const { command, flags } = parseArgs(process.argv.slice(2));
  const targetDir = resolve(flags.target ?? process.env.NIGHTSHIFT_TARGET_DIR ?? "examples/sample-target-repo");
  const stateBaseDir = resolve(flags["state-dir"] ?? ".nightshift");

  if (command === "once" || command === "resume") {
    const result = await runNightShiftCycle({
      targetDir,
      stateBaseDir,
      hangAtStep: flags["hang-at-step"],
      inspectOptions: buildInspectOptions()
    });
    const report = generateAndLogReport(stateBaseDir, targetDir);
    console.log(
      `Cycle ${result.record.cycleId}: ${result.record.status} (${result.record.triageItems.length} findings, resumed=${result.record.resumedFromCrash})`
    );
    console.log(`Morning Report: ${report.mdPath}`);
    console.log(`HTML Dashboard: ${report.htmlPath}`);
    return;
  }

  if (command === "daemon") {
    const durationHours = Number.parseFloat(flags["duration-hours"] ?? "6");
    const intervalMinutes = Number.parseFloat(flags["interval-minutes"] ?? "20");
    const maxCycles = flags["max-cycles"] ? Number.parseInt(flags["max-cycles"], 10) : undefined;
    const summary = await runShiftDaemon({
      targetDir,
      stateBaseDir,
      durationHours,
      intervalMinutes,
      maxCycles,
      inspectOptions: buildInspectOptions()
    });
    console.log(
      `Shift complete: ${summary.cyclesRun} cycle(s), ${summary.succeeded} succeeded, ${summary.failed} failed.`
    );
    console.log(`Morning Report: ${summary.reportMdPath}`);
    console.log(`HTML Dashboard: ${summary.reportHtmlPath}`);
    return;
  }

  if (command === "report") {
    const report = generateAndLogReport(stateBaseDir, targetDir);
    console.log(`Morning Report: ${report.mdPath}`);
    console.log(`HTML Dashboard: ${report.htmlPath}`);
    return;
  }

  if (command === "pull-the-plug-demo") {
    await runPullThePlugDemo(targetDir, stateBaseDir);
    return;
  }

  console.error(`Unknown command: ${command}. Expected: once | resume | daemon | report | pull-the-plug-demo`);
  process.exitCode = 1;
}

await main();
