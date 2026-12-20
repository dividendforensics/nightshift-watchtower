import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchOptionalGitHubIssues,
  fetchOptionalSonarStatus,
  inspectRepository,
  scanCodeMarkers,
  scanDependencies,
  scanGitHealth
} from "../src/tools/repo-scanner.js";

const tempDirs: string[] = [];

function createTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "ns-scan-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("repo-scanner", () => {
  it("detects TODO/FIXME/HACK markers and oversized files", () => {
    const repo = createTempRepo();
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(
      join(repo, "src", "app.ts"),
      [
        "// TODO: add caching",
        "// FIXME: guard empty input",
        "// HACK: temporary fallback",
        "export const x = 1;"
      ].join("\n"),
      "utf8"
    );
    const bigLines = Array.from({ length: 320 }, (_, i) => `export const v${i} = ${i};`).join("\n");
    writeFileSync(join(repo, "src", "big.ts"), bigLines, "utf8");

    const result = scanCodeMarkers(repo);
    expect(result.codeMarkers.map((m) => m.tag)).toEqual(["TODO", "FIXME", "HACK"]);
    expect(result.largeFiles).toHaveLength(1);
    expect(result.largeFiles[0]?.file).toBe("src/big.ts");
  });

  it("flags unpinned, url, and missing engines dependencies", () => {
    const repo = createTempRepo();
    writeFileSync(
      join(repo, "package.json"),
      JSON.stringify({
        name: "demo",
        dependencies: { alpha: "latest", beta: "https://example.com/beta.tgz" },
        devDependencies: { gamma: "*" }
      }),
      "utf8"
    );

    const deps = scanDependencies(repo);
    expect(deps.some((d) => d.packageName === "package.json" && d.section === "metadata")).toBe(true);
    expect(deps.some((d) => d.packageName === "alpha" && d.severity === "P1")).toBe(true);
    expect(deps.some((d) => d.packageName === "beta" && d.severity === "P2")).toBe(true);
    expect(deps.some((d) => d.packageName === "gamma" && d.severity === "P2")).toBe(true);
  });

  it("handles non-git directories gracefully and runs sample target tests", async () => {
    const sampleDir = join(process.cwd(), "examples", "sample-target-repo");
    expect(scanGitHealth(sampleDir).isGitRepo).toBe(false);

    const scan = await inspectRepository(sampleDir, { runTests: true });
    expect(scan.codeMarkers.length).toBeGreaterThanOrEqual(3);
    expect(scan.dependencies.length).toBeGreaterThanOrEqual(2);
    expect(scan.testSummary.executed).toBe(true);
    expect(scan.testSummary.failed).toBeGreaterThanOrEqual(1);
    expect(scan.githubIssues.status).toBe("skipped");
    expect(scan.sonarStatus.status).toBe("skipped");
  });

  it("parses optional GitHub and SonarQube responses cleanly", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("api.github.com")) {
          return new Response(
            JSON.stringify([
              {
                number: 12,
                title: "Stale timeout issue",
                html_url: "https://github.com/org/repo/issues/12",
                updated_at: "2026-10-01T00:00:00Z"
              },
              {
                number: 13,
                title: "Open PR",
                html_url: "https://github.com/org/repo/pull/13",
                updated_at: "2026-11-01T00:00:00Z",
                pull_request: {}
              }
            ]),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            projectStatus: {
              status: "ERROR",
              conditions: [{ metricKey: "new_coverage", status: "ERROR", actualValue: "45.0" }]
            }
          }),
          { status: 200 }
        );
      })
    );

    const gh = await fetchOptionalGitHubIssues("org/repo");
    const sonar = await fetchOptionalSonarStatus("demo-project");
    expect(gh.status).toBe("ok");
    expect(gh.items).toHaveLength(1);
    expect(sonar.status).toBe("ok");
    expect(sonar.items[0]?.id).toBe("SONAR-new_coverage");
  });
});
