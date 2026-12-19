import type { PluginContext } from "@paperclipai/plugin-sdk";
import { SEEN_EVENT_IDS_CAP, stateKey } from "./constants.js";

/**
 * Checks whether an event ID (e.g. `mm-post:<id>` or `mm-comment:<id>`)
 * has already been processed for a given agent.
 *
 * Read-only: callers must invoke `markEventSeen` only after side effects
 * succeed so transient failures remain eligible for retry.
 */
export async function hasEventBeenSeen(
  ctx: PluginContext,
  companyId: string,
  agentId: string,
  eventId: string,
): Promise<boolean> {
  const scope = {
    scopeKind: "company" as const,
    scopeId: companyId,
    stateKey: stateKey.seenEventIds(agentId),
  };
  const existing = (await ctx.state.get(scope)) as string[] | null;
  return (existing ?? []).includes(eventId);
}

/**
 * Records an event ID as processed for a given agent, capped at `SEEN_EVENT_IDS_CAP`.
 */
export async function markEventSeen(
  ctx: PluginContext,
  companyId: string,
  agentId: string,
  eventId: string,
): Promise<void> {
  const scope = {
    scopeKind: "company" as const,
    scopeId: companyId,
    stateKey: stateKey.seenEventIds(agentId),
  };
  const existing = (await ctx.state.get(scope)) as string[] | null;
  const seenIds = existing ?? [];
  if (seenIds.includes(eventId)) return;
  const next = [...seenIds, eventId];
  const capped =
    next.length > SEEN_EVENT_IDS_CAP ? next.slice(next.length - SEEN_EVENT_IDS_CAP) : next;
  await ctx.state.set(scope, capped);
}
