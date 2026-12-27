/**
 * Tail-watcher for pi session files.
 *
 * Pi extensions surface transcript UI through `appendEntry`, which writes
 * `{"type":"custom","customType":…,"data":…}` entries into the session JSONL
 * under `<agentDir>/sessions/<cwd-slug>/<session>.jsonl`. Paseo's pi provider
 * does not render those entries, so this watcher reads them directly from disk
 * and emits them for the plugin to append as timeline rows.
 *
 * The agent-dir derivation mirrors pi's own `getAgentDir()`
 * (`PI_CODING_AGENT_DIR` or `~/.pi/agent`).
 *
 * Semantics:
 * - Existing files at startup are seeked to end-of-file: only entries written
 *   after the plugin loads are emitted. Entry row ids are stable, so even a
 *   re-emit would replace rather than duplicate; live-only keeps startup quiet.
 * - New files are read from offset 0, so their header line (`{"type":"session",
 *   "id":…}`) is parsed for the agent mapping before any custom entry.
 * - A partially written trailing line is never consumed; the offset only
 *   advances past whole lines.
 */

import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  openSync,
  lstatSync,
  readdirSync,
  readSync,
  watch,
  type FSWatcher,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface PiCustomEntryFound {
  customType: string;
  data: unknown;
  /** Stable per-entry id: the pi entry's own `id` when present, else a hash. */
  entryId: string;
  time: string | null;
  sessionFile: string;
  sessionId: string | null;
  /**
   * For subagent run session files: the parent session file path from the
   * header. Entries from subagent files resolve to the parent agent.
   */
  parentSessionFile: string | null;
}

export interface PiSessionWatcherOptions {
  /** Defaults to the derived pi agent dir. */
  agentDir?: string;
  /** Retry cadence override (tests); defaults to {@link RETRY_MS}. */
  retryMs?: number;
  /** Rescan interval override (tests); defaults to {@link RESCAN_MS}. */
  rescanMs?: number;
  onEntry(found: PiCustomEntryFound): void | Promise<void>;
  onError?(message: string): void;
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** Retry cadence while the sessions dir does not exist yet, or after a watcher error. */
const RETRY_MS = 30_000;

/** Periodic re-scan safety net for files the recursive watch may have missed
 *  (e.g. session dirs created while the watcher was down or restarting). */
const RESCAN_MS = 5 * 60_000;

/** Per-pass read cap; larger deltas continue on follow-up passes. */
const MAX_CHUNK_BYTES = 8 * 1024 * 1024;

/** Lines longer than this are skipped instead of parsed. */
const MAX_LINE_BYTES = 4 * 1024 * 1024;

/** Scan bounds for listJsonl: session files live one level below the
 *  sessions dir (`sessions/<cwd-slug>/<file>.jsonl`); allow a little slack
 *  for nesting, and cap the entry count so a pathological tree cannot
 *  stall a rescan. Symlinks are never followed (see listJsonl). */
const MAX_SCAN_DEPTH = 4;
const MAX_SCAN_ENTRIES = 10_000;

/** Bound on a single consumer call: a hung append must not stall the rest of
 *  its session file's entries forever. */
const EMIT_TIMEOUT_MS = 30_000;

/** Expand a leading `~` (bare or `~/…`) against the home directory. */
function expandTilde(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

export function piAgentDir(): string {
  const env = process.env.PI_CODING_AGENT_DIR;
  if (env && env.trim()) return expandTilde(env.trim());
  return join(homedir(), ".pi", "agent");
}

interface FileState {
  offset: number;
  sessionId: string | null;
  parentSessionFile: string | null;
}

function newFileState(): FileState {
  return { offset: 0, sessionId: null, parentSessionFile: null };
}

/** Best-effort header read for a fresh file; failures leave the state
 *  untouched (processFile retries the read). */
function seedHeader(state: FileState, path: string): void {
  try {
    if (!lstatSync(path).isFile()) return; // never read a header through a symlink
    const first = readFirstLine(path);
    if (first) parseHeader(first, state);
  } catch {
    // best-effort; processFile below retries the read
  }
}

function parseHeader(line: string, state: FileState): void {
  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== "object" || parsed === null) return;
    const rec = parsed as Record<string, unknown>;
    if (rec.type === "session") {
      if (typeof rec.id === "string") state.sessionId = rec.id;
      if (typeof rec.parentSession === "string") state.parentSessionFile = rec.parentSession;
    }
  } catch {
    // best-effort
  }
}

class PiSessionWatcher {
  private readonly options: PiSessionWatcherOptions;
  private readonly sessionsDir: string;
  private readonly states = new Map<string, FileState>();
  /** Per-file emission chain: entries from one session file reach the
   *  consumer in order, while different files proceed in parallel. The watch
   *  callback itself never blocks on the consumer. */
  private readonly emitChains = new Map<string, Promise<void>>();
  private watcher: FSWatcher | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private rescanTimer: NodeJS.Timeout | null = null;
  private started = false;
  private stopped = false;

  constructor(options: PiSessionWatcherOptions) {
    this.options = options;
    this.sessionsDir = join(options.agentDir ?? piAgentDir(), "sessions");
  }

  /** Start watching. Idempotent: a second call must not leak a watcher or
   *  interval (stop() could only tear down the most recent handles). */
  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.tryStart();
    this.rescanTimer = setInterval(() => this.rescan(), this.options.rescanMs ?? RESCAN_MS);
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.rescanTimer) clearInterval(this.rescanTimer);
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // best-effort
      }
    }
    this.states.clear();
    this.emitChains.clear();
  }

  /** Report through the consumer's onError without ever letting a throwing
   *  handler become an unhandled rejection (plugin code runs unsandboxed). */
  private reportError(message: string): void {
    try {
      this.options.onError?.(message);
    } catch {
      // best-effort
    }
  }

  private emit(found: PiCustomEntryFound): void {
    const prev = this.emitChains.get(found.sessionFile) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined) // a previous failure was already reported; keep the chain alive
      .then(async () => {
        if (this.stopped) return undefined;
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`onEntry timed out after ${EMIT_TIMEOUT_MS}ms`)),
            EMIT_TIMEOUT_MS,
          );
        });
        try {
          // Bounded: a hung consumer must not stall this file's later entries.
          // A late completion is still harmless — row ids are stable.
          await Promise.race([this.options.onEntry(found), timeout]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      })
      .catch((error: unknown) => this.reportError(`onEntry failed: ${String(error)}`));
    this.emitChains.set(found.sessionFile, next);
  }

  /** Safety net: pick up untracked files (session dirs created while the
   *  the watcher was down), re-check tracked files (appends a dead or missing
   *  watcher missed — a no-op unless the file grew), and evict state for
   *  deleted files. */
  private rescan(): void {
    if (this.stopped) return;
    try {
      const existing = this.listJsonl(this.sessionsDir);
      const seen = new Set(existing);
      for (const full of [...this.states.keys()]) {
        if (!seen.has(full)) {
          this.states.delete(full);
          this.emitChains.delete(full);
        }
      }
      for (const full of existing) {
        let state = this.states.get(full);
        if (!state) {
          state = newFileState();
          this.states.set(full, state);
          seedHeader(state, full);
        }
        this.processFile(full, state);
      }
    } catch (error) {
      // A persistently broken sessions dir must be visible, not silent.
      this.reportError(`rescan failed: ${String(error)}`);
    }
  }

  /** Schedule a single restart of tryStart. The handle is cleared when the
   *  timer fires, so a later failure can schedule a fresh restart (a stale
   *  truthy handle would otherwise block all future retries). */
  private scheduleRetry(): void {
    if (this.stopped || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.tryStart();
    }, this.options.retryMs ?? RETRY_MS);
  }

  private processFile(path: string, state: FileState): void {
    try {
      const stat = lstatSync(path);
      if (!stat.isFile()) return; // never tail a symlink or other non-regular file
      const { size } = stat;
      if (size < state.offset) {
        // Truncated or rewritten: restart from the beginning. Stable row ids
        // make any re-emitted entries replace their previous rows.
        state.offset = 0;
        state.sessionId = null;
        state.parentSessionFile = null;
      }
      if (size === state.offset) return;
      let remaining = size - state.offset;
      while (remaining > 0) {
        const length = Math.min(remaining, MAX_CHUNK_BYTES);
        const buf = Buffer.alloc(length);
        const fd = openSync(path, "r");
        let got = 0;
        try {
          // readSync may return short; loop until the chunk is complete.
          while (got < length) {
            const n = readSync(fd, buf, got, length - got, state.offset + got);
            if (n === 0) break;
            got += n;
          }
        } finally {
          closeSync(fd);
        }
        if (got === 0) return;
        const text = buf.toString("utf8", 0, got);
        const lastNewline = text.lastIndexOf("\n");
        if (lastNewline === -1) return; // no whole line yet; offset stays put
        const complete = text.slice(0, lastNewline + 1);
        const consumed = Buffer.byteLength(complete, "utf8");
        state.offset += consumed;
        remaining -= consumed;
        for (const raw of complete.split("\n")) {
          const line = raw.trim();
          if (!line) continue;
          if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) continue;
          let rec: unknown;
          try {
            rec = JSON.parse(line);
          } catch {
            continue;
          }
          if (typeof rec !== "object" || rec === null) continue;
          const entry = rec as Record<string, unknown>;
          if (entry.type === "session") {
            parseHeader(line, state);
            continue;
          }
          if (entry.type !== "custom") continue;
          const customType = entry.customType;
          if (typeof customType !== "string" || !customType) continue;
          const found: PiCustomEntryFound = {
            customType,
            data: entry.data ?? null,
            entryId:
              typeof entry.id === "string" && entry.id
                ? entry.id
                : createHash("sha1").update(line).digest("hex").slice(0, 12),
            time: typeof entry.timestamp === "string" ? entry.timestamp : null,
            sessionFile: path,
            sessionId: state.sessionId,
            parentSessionFile: state.parentSessionFile,
          };
          this.emit(found);
        }
        if (remaining > 0 && got === length) {
          // Large delta: keep reading in follow-up passes so the event loop
          // can breathe between chunks.
          setTimeout(() => {
            if (!this.stopped) this.processFile(path, state);
          }, 0);
          return;
        }
      }
    } catch (error) {
      this.reportError(`processFile(${path}) failed: ${String(error)}`);
    }
  }

  private listJsonl(dir: string): string[] {
    const out: string[] = [];
    const stack: Array<{ dir: string; depth: number }> = [{ dir, depth: 0 }];
    let visited = 0;
    while (stack.length) {
      const { dir: current, depth } = stack.pop() as { dir: string; depth: number };
      let entries;
      try {
        entries = readdirSync(current, { withFileTypes: true });
      } catch {
        continue; // unreadable dir: skip, rescan will retry later
      }
      for (const entry of entries) {
        if (++visited > MAX_SCAN_ENTRIES) return out;
        if (entry.isSymbolicLink()) continue; // never follow out of the agent dir
        const full = join(current, entry.name);
        if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(full);
        else if (entry.isDirectory() && !entry.name.startsWith(".") && depth < MAX_SCAN_DEPTH) {
          stack.push({ dir: full, depth: depth + 1 });
        }
      }
    }
    return out;
  }

  private tryStart(): void {
    if (this.stopped) return;
    if (!existsSync(this.sessionsDir)) {
      this.scheduleRetry();
      return;
    }
    try {
      this.watcher = watch(this.sessionsDir, { recursive: true }, (event, filename) => {
        if (this.stopped || !filename) return;
        const full = join(this.sessionsDir, filename);
        if (!full.endsWith(".jsonl")) return;
        if (event === "rename" && !existsSync(full)) {
          this.states.delete(full);
          this.emitChains.delete(full);
          return;
        }
        let state = this.states.get(full);
        if (!state) {
          state = newFileState();
          this.states.set(full, state);
          // Read any header already on disk before processing appends.
          seedHeader(state, full);
        }
        this.processFile(full, state);
      });
      // A watcher error with no listener would crash the daemon (plugin code
      // runs unsandboxed): log, tear down, and schedule a restart.
      this.watcher.on("error", (error) => {
        this.reportError(`watch error: ${String(error)}`);
        try {
          this.watcher?.close();
        } catch {
          // best-effort
        }
        this.watcher = null;
        this.scheduleRetry();
      });
      // Seed state for files that already exist: header parsed, body seeked
      // past (live-only).
      for (const full of this.listJsonl(this.sessionsDir)) {
        if (this.states.has(full)) continue;
        const state = newFileState();
        this.states.set(full, state);
        try {
          seedHeader(state, full);
          const stat = lstatSync(full);
          if (!stat.isFile()) throw new Error(`not a regular file: ${full}`);
          state.offset = stat.size; // live-only: seek past pre-existing content
        } catch {
          this.states.delete(full);
        }
      }
    } catch (error) {
      this.reportError(`watch failed: ${String(error)}`);
      this.scheduleRetry();
    }
  }
}

/** Create a watcher and start it; returns its stop function. */
export function startPiSessionWatcher(options: PiSessionWatcherOptions): () => void {
  const instance = new PiSessionWatcher(options);
  instance.start();
  return () => instance.stop();
}

/** Read the first line of a file, capped at 64 KiB. A header line larger
 *  than the cap comes back truncated and fails JSON parsing — the caller
 *  treats that as "no header" (best-effort, not fatal). */
function readFirstLine(path: string): string | null {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(64 * 1024);
    const read = readSync(fd, buf, 0, buf.length, 0);
    if (read === 0) return null;
    const text = buf.toString("utf8", 0, read);
    const newline = text.indexOf("\n");
    return newline === -1 ? text : text.slice(0, newline);
  } finally {
    closeSync(fd);
  }
}

/** Pi session file basename: `<timestamp>_<uuid>.jsonl`. */
export function sessionIdFromFileName(name: string): string | null {
  const match = name.match(UUID_RE);
  return match ? match[0] : null;
}
