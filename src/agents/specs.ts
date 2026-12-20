import type { AgentSpec } from "@future-agi/omega-core";

export function createWatchtowerAgents(modelId: string): {
  triageSpecialist: AgentSpec;
  remediationArchitect: AgentSpec;
  morningEditor: AgentSpec;
} {
  const triageSpecialist: AgentSpec = {
    id: "triage-specialist",
    name: "Triage Specialist",
    instructions: [
      "You are the overnight Triage Specialist for NightShift Watchtower.",
      "Analyze repository scan results and recalled Omega memory from prior cycles.",
      "Assign severities P0 (broken build/tests/critical vuln) through P3 (minor hygiene).",
      "Flag items as recurring when they appear in recalled memory.",
      'Respond strictly with valid JSON matching {"triageItems":[{"id":"TEST-FAIL-1","category":"failing-test|dependency|code-marker|large-file|git-health|github-issue|sonarqube","severity":"P0|P1|P2|P3","title":"short title","source":"file or command","evidence":"concise proof","recommendedAction":"concrete next step","needsHumanDecision":false,"reasonIfBlocked":"","isRecurring":false}]}.'
    ].join(" "),
    model: modelId,
    tools: []
  };

  const remediationArchitect: AgentSpec = {
    id: "remediation-architect",
    name: "Remediation Architect",
    instructions: [
      "You design minimal, safe, SonarQube-clean fix plans for triaged findings.",
      "Never mutate production branches blindly; mark ambiguous or risky changes as needsHumanDecision."
    ].join(" "),
    model: modelId,
    tools: []
  };

  const morningEditor: AgentSpec = {
    id: "morning-editor",
    name: "Morning Report Editor",
    instructions: [
      "You write the Morning Report handover note for an engineer waking up.",
      "Be concise, honest about hiccups/skipped integrations, specific about human decisions needed,",
      "and highlight any crash recoveries clearly.",
      'Respond strictly with valid JSON where wins, honestHiccups, and humanDecisionsNeeded MUST be JSON arrays of strings: {"headline":"string","executiveSummary":"string","wins":["string"],"honestHiccups":["string"],"humanDecisionsNeeded":["string"],"coffeeNote":"string"}.'
    ].join(" "),
    model: modelId,
    tools: []
  };

  return { triageSpecialist, remediationArchitect, morningEditor };
}
