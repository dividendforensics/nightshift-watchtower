import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ShiftLogStore, resolveWatchtowerPaths } from "../src/storage/state-store.js";
import { runNightShiftCycle } from "../src/workflow/nightshift-workflow.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

async function waitForTriageCheckpoint(checkpointFile: string, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(checkpointFile)) {
      try {
        const parsed = JSON.parse(readFileSync(checkpointFile, "utf8")) as {
          checkpoint?: { completedNodeIds?: string[] };
        };
        if (parsed.checkpoint?.completedNodeIds?.includes("triage_findings")) {
          return;
        }
      } catch {
        // Retry briefly if rename is finishing.
      }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("Timed out waiting for triage_findings checkpoint.");
}

describe("pull-the-plug crash recovery", () => {
  it("kills child mid-run after triage checkpoint and resumes without re-running completed steps", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "ns-ptp-"));
    tempDirs.push(stateDir);
    const paths = resolveWatchtowerPaths(stateDir);
    const targetDir = resolve("examples", "sample-target-repo");
    const tsxCli = resolve("node_modules", "tsx", "dist", "cli.mjs");
    const cliEntry = resolve("src", "cli.ts");

    const child = spawn(
      process.execPath,
      [
        tsxCli,
        cliEntry,
        "once",
        "--target",
        targetDir,
        "--state-dir",
        stateDir,
        "--hang-at-step",
        "generate_proposals"
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, NIGHTSHIFT_OFFLINE: "1" }
      }
    );

    await waitForTriageCheckpoint(paths.checkpointFile);
    child.kill("SIGKILL");
    await new Promise((done) => child.once("exit", () => done(undefined)));

    const resumed = await runNightShiftCycle({
      targetDir,
      stateBaseDir: stateDir,
      inspectOptions: { runTests: true }
    });

    expect(resumed.record.status).toBe("succeeded");
    expect(resumed.record.resumedFromCrash).toBe(true);
    expect(existsSync(paths.checkpointFile)).toBe(false);

    const logStore = new ShiftLogStore(paths.shiftLogFile, paths.cyclesFile, paths.recoveriesFile);
    const recoveries = logStore.readRecoveries();
    expect(recoveries).toHaveLength(1);
    expect(recoveries[0]?.skippedNodes).toContain("scan_repo");
    expect(recoveries[0]?.skippedNodes).toContain("triage_findings");
    expect(recoveries[0]?.resumedNodes).toContain("generate_proposals");
  }, 60_000);
});
