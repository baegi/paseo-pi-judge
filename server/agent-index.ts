/**
 * Maps pi session files to Paseo agents.
 *
 * A pi session file's header carries its UUID; a Paseo agent record carries
 * `runtimeInfo.sessionId` (the pi session UUID). Resolution is therefore
 * exact only: a pi-provider agent whose `runtimeInfo.sessionId` equals the
 * session UUID. No cwd fallback — several agents can share a directory, so
 * cwd-based attribution would be a guess. Unresolved entries are skipped
 * (rate-limited logged by the caller) until the agent's runtimeInfo is
 * populated and the index refreshes.
 *
 * The index refreshes on a slow interval and on agent lifecycle hooks, so
 * agents created after plugin load are picked up without a restart.
 */

import type { PaseoApi } from "@getpaseo/client";

export interface AgentIndex {
  /** Resolve a pi session UUID to a Paseo agent id, or null. */
  resolve(sessionId: string | null): string | null;
  /** Force a refresh (used right after capture, before any watch event).
   *  Concurrent callers share the in-flight pass: resolving means the index
   *  is fresh. */
  refresh(): Promise<void>;
  stop(): void;
}

const REFRESH_INTERVAL_MS = 60_000;

export function createAgentIndex(
  getPaseo: () => PaseoApi | null,
  log: (line: string) => void,
): AgentIndex {
  let bySession = new Map<string, string>();
  let stopped = false;
  let inFlight: Promise<void> | null = null;

  async function refreshOnce(): Promise<void> {
    try {
      // The handle is re-read every refresh: the caller may have replaced it
      // (a scoped API handle can be disposed between turns).
      const paseo = getPaseo();
      if (!paseo) return;
      const session = new Map<string, string>();
      let cursor: string | undefined;
      for (;;) {
        const page: { limit: number; cursor?: string } = { limit: 200 };
        if (cursor) page.cursor = cursor;
        const result = await paseo.agents.list({ page });
        for (const { agent } of result.entries) {
          // Only pi agents can own a pi session UUID.
          if (agent.provider !== "pi") continue;
          if (agent.runtimeInfo?.sessionId) {
            session.set(agent.runtimeInfo.sessionId, agent.id);
          }
        }
        const next = result.pageInfo?.nextCursor ?? null;
        if (!next || next === cursor) break;
        cursor = next;
      }
      bySession = session;
    } catch (error) {
      log(`agent index refresh failed: ${String(error)}`);
    }
  }

  async function refresh(): Promise<void> {
    if (stopped) return;
    if (!inFlight) {
      inFlight = refreshOnce().finally(() => {
        inFlight = null;
      });
    }
    await inFlight;
  }

  function resolve(sessionId: string | null): string | null {
    if (!sessionId) return null;
    return bySession.get(sessionId) ?? null;
  }

  void refresh();
  const timer = setInterval(() => void refresh(), REFRESH_INTERVAL_MS);

  return {
    resolve,
    refresh,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
