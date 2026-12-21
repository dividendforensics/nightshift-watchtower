# NightShift Watchtower

Autonomous overnight repository maintenance agent team built for the **WeMakeDevs Night Shift Hackathon** using **Sonar Tirion**, **SonarQube**, and **Future AGI Omega**.

While you sleep, NightShift Watchtower inspects your repository across failing tests, dependency risks, `TODO`/`FIXME`/`HACK` debt, oversized files, git health, and optional GitHub/SonarQube APIs — then leaves a **crash-resumable Morning Report** (Markdown + standalone HTML dashboard) and safe remediation briefs waiting over coffee.

**Demo Video (48s):** https://youtu.be/8uGA2cx1QIs  
**SonarQube Cloud:** https://sonarcloud.io/project/overview?id=dividendforensics_nightshift-watchtower

## Architecture

```mermaid
flowchart LR
  Input["Shift Input\n(targetDir, cycleId)"] --> Scan["scan_repo\n(toolStep + retry)"]
  Scan --> Triage["triage_findings\n(Omega agentStep + Omega Memory)"]
  Triage --> Proposals["generate_proposals\n(idempotent ledger toolStep)"]
  Proposals --> Verify["verify_night_patch\n(Isolated sandbox + test gate)"]
  Verify --> Briefing["compose_briefing\n(Omega morningEditor agentStep)"]
  Briefing --> Out["Morning Report\n(MD + HTML Dashboard + Diff)"]

  Scan -. "atomic checkpoint" .-> CP[("checkpoint.json\n+ ledger.jsonl")]
  Triage -. "atomic checkpoint" .-> CP
  CP -. "SIGKILL resume" .-> Proposals
```

### How Both Hackathon Tools Work Together
- **Future AGI Omega (`@future-agi/omega-core`)**: Orchestrates the multi-agent overnight workflow (`defineWorkflow`, `AgentWorkflowRunner`, `toolStep`, `agentStep`), verifies candidate fixes inside an isolated temporary sandbox (`verify_night_patch`) before emitting `.patch` diffs, persists cross-cycle context in Omega `InMemoryMemoryStore` via atomic JSON snapshots (cross-platform on Windows, macOS, and Linux — avoiding symlink lock errors), and guarantees crash survival via atomic `workflow.checkpointed` snapshots + `runner.resume(...)`.
- **Sonar Tirion & SonarQube**: Codebase is designed for strict SonarQube Quality Gate compliance (clean modular TypeScript, `execFileSync` arg arrays with zero shell interpolation, zero hardcoded secrets, >=80% Vitest v8 coverage in `coverage/lcov.info`). Run `sonar-project.properties` directly against SonarQube Cloud.

## 60-Second Quickstart

Requires **Node.js >= 22.18.0** (no Docker required).

```bash
npm install
npm run typecheck
npm run test:coverage
```

Run a single overnight inspection against the included sample target repository:

```bash
npm run shift:once -- --target examples/sample-target-repo
```

Open the generated briefings:
- `.nightshift/reports/morning-report.md`
- `.nightshift/reports/morning-report.html`

## Judge Pull-the-Plug Test (One Command)

```bash
npm run test:pull-the-plug
```

This command:
1. Spawns a real child process running the Omega workflow against `examples/sample-target-repo` with `--hang-at-step generate_proposals`.
2. Waits until the atomic checkpoint after `triage_findings` is flushed to `.nightshift/state/checkpoint.json`.
3. Force-kills the child process with `SIGKILL`.
4. Restarts a fresh resume from disk, proving `scan_repo` and `triage_findings` are **skipped** (never re-run) while `generate_proposals` and `compose_briefing` complete cleanly.
5. Writes the recovery event and timing into the Morning Report.

## 6-Hour Unattended Night Shift

```bash
npm run shift:daemon -- --target <path-to-repo> --duration-hours 6 --interval-minutes 20
```

Structured JSONL logs are streamed to `.nightshift/logs/shift-run.jsonl` and checkpoint transitions to `.nightshift/logs/checkpoints.jsonl`. Both Morning Report files update after every cycle.

## Provider Modes (Transparent by Design)

Copy `.env.example` to `.env` if you want to connect a live LLM or external read-only APIs:

| Variable | Purpose |
| --- | --- |
| `OMEGA_MODEL` | e.g. `google:gemini-3-flash-preview`, `openai:gpt-4.1-mini`, `anthropic:claude-sonnet-4-5` |
| `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `GEMINI_API_KEY` | Matching API key for `OMEGA_MODEL` |
| `GITHUB_REPO` / `GITHUB_TOKEN` | Optional read-only stale GitHub issue fetch |
| `SONAR_PROJECT_KEY` / `SONAR_TOKEN` | Optional read-only SonarQube Cloud quality gate fetch |

When `OMEGA_MODEL` is unset, Watchtower transparently runs in `offline-deterministic` mode (labeled clearly in logs and the Morning Report) so CI and judge pull-the-plug verification work with zero API keys.

## Verified 6-Hour Unattended Run & Morning Report

Real overnight run captured on `2026-12-20T12:11:18Z` → `2026-12-20T18:11:22Z` (**6h 0m 3s**, 19 scheduled cycles, 85 Omega checkpoints saved, Live `google:gemini-3-flash-preview` + live GitHub/SonarQube Cloud APIs):

- **6-Hour Run Log**: [`artifacts/6h-unattended-run.jsonl`](artifacts/6h-unattended-run.jsonl)
- **Morning Report (Markdown)**: [`artifacts/morning-report.md`](artifacts/morning-report.md)
- **Morning Report (HTML Dashboard + Diff)**: [`artifacts/morning-report.html`](artifacts/morning-report.html)
- **Verified Sandbox Patch**: [`artifacts/TEST-FAIL-1.patch`](artifacts/TEST-FAIL-1.patch)

> During the overnight shift, Watchtower stayed alive for the full 6 hours even after the free-tier Gemini API hit its daily request limit — honestly reporting the rate-limited cycles in *Honest Hiccups* while preserving verified sandbox patches (`3/3 TESTS PASS`) and all Omega checkpoints.

## License

[MIT](LICENSE)
