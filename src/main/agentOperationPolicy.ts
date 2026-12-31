export type AgentPolicyDecision =
  | { ok: true; mutableUntil: string | null }
  | { ok: false; status: 403; code: string; error: string; mutableUntil: string | null };

export function evaluateAgentRemovalWindow(input: {
  createdAt: string | number | Date | null | undefined;
  windowHours: number;
  nowMs?: number;
}): AgentPolicyDecision {
  const now = input.nowMs ?? Date.now();
  const created = input.createdAt == null ? NaN : new Date(input.createdAt).getTime();
  const hours = input.windowHours;
  const valid = Number.isInteger(hours) && hours >= 0 && hours <= 8760;
  const untilMs = valid && hours > 0 && Number.isFinite(created) ? created + hours * 3_600_000 : NaN;
  const untilDate = new Date(untilMs);
  const mutableUntil = Number.isFinite(untilDate.getTime()) ? untilDate.toISOString() : null;
  if (valid && Number.isFinite(now) && Number.isFinite(created) && created <= now &&
      (hours === 0 || now - created <= hours * 3_600_000)) return { ok: true, mutableUntil };
  return { ok: false, status: 403, code: 'AGENT_WINDOW_EXPIRED', mutableUntil,
    error: `超出 Agent 可操作时间窗口（当前 ${hours} 小时），请在桌面端移除或前往设置调整时间窗口` };
}

export function evaluateAgentVaultOrganize(settings: { agent: { vaultOrganizeEnabled: boolean } }): AgentPolicyDecision {
  return settings.agent.vaultOrganizeEnabled
    ? { ok: true, mutableUntil: null }
    : { ok: false, status: 403, code: 'AGENT_VAULT_ORGANIZE_DISABLED', mutableUntil: null,
        error: 'Agent 整理笔记库目录已关闭，请在桌面端设置中开启' };
}
