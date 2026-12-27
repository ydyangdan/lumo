import { create } from "zustand";
import { quotaResetTime, quotaWindows, type AgentQuota } from "./agent-usage";
import { call, errorText } from "./bridge";
import { accountKey, instanceAgent, supportsInstances } from "./provider-instances";
import { useHub } from "./store";
import type { Agent } from "./types";

export interface QuotaAccount {
  agentId: string;
  instanceId?: string;
}

export interface QuotaRead {
  reading: boolean;
  error?: string;
  checkedAt?: number;
}

export const supportsQuota = (agent: Agent, instanceId?: string) =>
  supportsInstances(agent) ||
  (!instanceId && agent.protocol === "acp" && ["antigravity", "deveco"].includes(agent.id));

const QUOTA_CACHE_MS = 5 * 60 * 1000;

// The task ledger and the quota readings live in the hub. In-flight requests
// and failures are shared by both entry points for the life of this window.
export const useQuotaReads = create<Record<string, QuotaRead>>(() => ({}));
const requests = new Map<string, Promise<void>>();

export function refreshAccountQuota({ agentId, instanceId }: QuotaAccount) {
  const key = accountKey(agentId, instanceId);
  const existing = requests.get(key);
  if (existing) return existing;
  const request = Promise.resolve().then(async () => {
    const state = useHub.getState();
    let error: string | undefined;
    try {
      const base = state.agents.find((agent) => agent.id === agentId);
      if (!base || !supportsQuota(base, instanceId)) throw Error("此 Agent 暂不支持查询订阅额度。");
      const agent = instanceAgent(base, state.providerInstances, instanceId);
      const quota = await call<Omit<AgentQuota, "updatedAt">>("agent_quota", { agent });
      const latest = useHub.getState();
      if (requests.get(key) === request)
        latest.update({
          agentQuotas: { ...latest.agentQuotas, [key]: { ...quota, updatedAt: Date.now() } },
        });
    } catch (cause) {
      error = errorText(cause);
    } finally {
      if (requests.get(key) === request) {
        requests.delete(key);
        useQuotaReads.setState({ [key]: { reading: false, error, checkedAt: Date.now() } });
      }
    }
  });
  requests.set(key, request);
  useQuotaReads.setState({ [key]: { reading: true } });
  return request;
}

export function clearAccountQuota(agentId: string, instanceId?: string) {
  const key = accountKey(agentId, instanceId);
  requests.delete(key);
  const { [key]: clearedRead, ...reads } = useQuotaReads.getState();
  if (clearedRead) useQuotaReads.setState(reads, true);
  const state = useHub.getState();
  const { [key]: clearedQuota, ...quotas } = state.agentQuotas || {};
  if (clearedQuota) state.update({ agentQuotas: quotas });
}

export function refreshStaleAccountQuota(account: QuotaAccount) {
  const key = accountKey(account.agentId, account.instanceId);
  const quota = useHub.getState().agentQuotas?.[key];
  const read = useQuotaReads.getState()[key];
  const now = Date.now();
  if (read?.reading) return requests.get(key);
  if (read?.error && now - (read.checkedAt ?? 0) < QUOTA_CACHE_MS) return;
  if (
    quota &&
    now - quota.updatedAt < QUOTA_CACHE_MS &&
    !quotaWindows(quota).some(({ window }) => {
      const reset = quotaResetTime(window);
      return reset !== undefined && reset <= now && reset > quota.updatedAt;
    })
  )
    return;
  return refreshAccountQuota(account);
}

export async function refreshAccountQuotas(
  accounts: QuotaAccount[],
  refresh: typeof refreshStaleAccountQuota = refreshAccountQuota,
) {
  const queue = [...accounts];
  const worker = async () => {
    for (let account = queue.shift(); account; account = queue.shift()) await refresh(account);
  };
  await Promise.all([worker(), worker()]);
}
