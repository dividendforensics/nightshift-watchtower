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
      'Respond strictly with valid JSON matching {"triageItems":[...]}.'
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
      'Respond strictly with valid JSON matching {"headline","executiveSummary","wins","honestHiccups","humanDecisionsNeeded","coffeeNote"}.'
    ].join(" "),
    model: modelId,
    tools: []
  };

  return { triageSpecialist, remediationArchitect, morningEditor };
}
