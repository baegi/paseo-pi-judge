/**
 * Owns the daemon-side pipeline state: the Paseo API handle captured from
 * lifecycle hooks, the agent-resolution index, the session-file watcher, and
 * the append/observability counters.
 *
 * `PaseoApi` is only handed to plugins inside hook/handler contexts, so the
 * service captures it via {@link PiTimelineService.capture} from agent
 * lifecycle hooks and re-assigns it every time (a scoped handle may be
 * disposed between turns). The filesystem watch runs independently of hooks:
 * pi `appendEntry` writes are not Paseo lifecycle events, so a hook is only
 * the source of the API handle, never the trigger.
 */

import { basename } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { JUDGE_ENTRY_TYPE, isJudgeEntryData } from "pi-judge/entry";
import { PI_JUDGE_VERDICT_KIND, PI_JUDGE_VERDICT_VERSION } from "../shared/pi-entry";
import { createAgentIndex, type AgentIndex } from "./agent-index";
import { buildRowPayload } from "./row-payload";
import {
  startPiSessionWatcher,
  sessionIdFromFileName,
  type PiCustomEntryFound,
} from "./pi-sessions";

export interface PiTimelineServiceOptions {
  /** Prefix-free log sink; the caller adds its process tag. */
  log: (line: string) => void;
}

export class PiTimelineService {
  private readonly log: (line: string) => void;
  private paseoApi: PaseoApi | null = null;
  private index: AgentIndex | null = null;
  private stopWatcher: (() => void) | null = null;
  private appendedCount = 0;
  private unresolvedCount = 0;
  private invalidCount = 0;
  /** Latched by stop(): a late hook firing after cleanup must not restart
   *  the watcher/index (ensureStarted would otherwise resurrect them). */
  private stopped = false;

  constructor(options: PiTimelineServiceOptions) {
    this.log = options.log;
  }

  /**
   * Re-assign the scoped API handle (every lifecycle hook calls this — a
   * handle may be disposed between turns) and start the watcher on the first
   * capture. Idempotent after the first start.
   */
  capture(api: PaseoApi): void {
    if (this.stopped) return;
    this.paseoApi = api;
    this.ensureStarted();
  }

  /**
   * Force an agent-index refresh. Agent open/create events may change the
   * resolution index; concurrent callers share the in-flight pass.
   */
  async refresh(): Promise<void> {
    await this.index?.refresh();
  }

  stop(): void {
    this.stopped = true;
    if (this.stopWatcher) this.stopWatcher();
    if (this.index) this.index.stop();
    this.stopWatcher = null;
    this.index = null;
    this.paseoApi = null;
  }

  /** Log the first occurrence of a repeated event, then every 50th. */
  private logEvery(count: number, line: string): void {
    if (count === 1 || count % 50 === 0) this.log(line);
  }

  private ensureStarted(): void {
    if (this.stopped || this.stopWatcher || !this.paseoApi) return;
    // Getter, not a captured handle: the scoped API handle may be disposed
    // between turns, and the index refreshes long after this point.
    this.index = createAgentIndex(() => this.paseoApi, this.log);
    this.stopWatcher = startPiSessionWatcher({
      onEntry: (found) => this.appendEntry(found),
      onError: this.log,
    });
    this.log("watcher started; tailing pi session files for custom entries");
  }

  private async appendEntry(found: PiCustomEntryFound): Promise<void> {
    if (this.stopped) return;
    const api = this.paseoApi;
    if (!api || !this.index) return;
    // Only pi-judge verdicts are surfaced; other customTypes are dropped.
    if (found.customType !== JUDGE_ENTRY_TYPE) return;
    if (!isJudgeEntryData(found.data)) {
      // Malformed verdict (writer bug or hand-edited session file): log,
      // rate-limited, and skip — never append a row the client can't render.
      this.invalidCount += 1;
      this.logEvery(
        this.invalidCount,
        `skipped ${this.invalidCount} malformed ${found.customType} entr(ies); latest session=${found.sessionId ?? "?"}`,
      );
      return;
    }
    // Subagent run-session files carry their parent session in the header;
    // their entries belong on the parent agent's timeline.
    const parentUuid = found.parentSessionFile
      ? sessionIdFromFileName(basename(found.parentSessionFile))
      : null;
    const agentId = this.index.resolve(parentUuid ?? found.sessionId);
    if (!agentId) {
      // No Paseo agent for this pi session — nothing to show. Rate-limited
      // log so a misconfigured agent dir is diagnosable without spam.
      this.unresolvedCount += 1;
      this.logEvery(
        this.unresolvedCount,
        `no Paseo agent for ${this.unresolvedCount} entr(ies) yet: latest ${found.customType} session=${found.sessionId ?? "?"}`,
      );
      return;
    }

    const payload = buildRowPayload({ verdict: found.data });

    const fileBase = basename(found.sessionFile);
    try {
      await api.agents.ref(agentId).timeline.append({
        type: "plugin",
        // Stable per-entry id: re-appending replaces the row, so a watch
        // re-read after truncation can never duplicate.
        id: `pi-custom:${fileBase}:${found.entryId}`,
        kind: PI_JUDGE_VERDICT_KIND,
        version: PI_JUDGE_VERDICT_VERSION,
        data: payload,
      });
      this.appendedCount += 1;
      // First append proves the end-to-end path; then stay quiet but keep a
      // periodic heartbeat so a silently-stalled watcher is still visible.
      this.logEvery(
        this.appendedCount,
        `appended ${this.appendedCount} entr(ies); latest ${found.customType} -> agent ${agentId}`,
      );
    } catch (error) {
      this.log(`timeline.append failed for ${fileBase}: ${String(error)}`);
    }
  }
}
