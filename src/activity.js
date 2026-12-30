// Pure activity resolution for worker agents. No I/O here.

function nonEmpty(value) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

/**
 * Resolve "what is this worker doing" from a Herdr snapshot agent, first
 * non-empty wins: omo_task token, task token, hp_sub token, status label,
 * title, terminal title, display agent, then "-".
 */
export function resolveActivity(agent) {
  if (!agent || typeof agent !== "object") return "-";
  const tokens = agent.tokens && typeof agent.tokens === "object" ? agent.tokens : {};
  const labels =
    agent.state_labels && typeof agent.state_labels === "object" ? agent.state_labels : {};
  const candidates = [
    tokens.omo_task,
    tokens.task,
    tokens.hp_sub,
    labels[agent.agent_status],
    agent.title,
    agent.terminal_title_stripped,
    agent.display_agent,
  ];
  for (const candidate of candidates) {
    const value = nonEmpty(candidate);
    if (value !== null) return value;
  }
  return "-";
}
