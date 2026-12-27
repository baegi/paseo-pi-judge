/**
 * Offline suite for the pi session tail-watcher (server/pi-sessions.ts).
 *
 * No Paseo daemon, no pi installation, no network: every case drives the real
 * watcher against a throwaway agent dir (recursive fs.watch over real files)
 * and asserts what reaches `onEntry`/`onError`. Covers the semantics the
 * daemon-side append logic relies on:
 *
 * - live-only seeding (entries written before watcher start are never re-emitted)
 * - header parsing (session id, parentSession for subagent run files)
 * - whole-line-only reads (a partially written trailing line is not consumed)
 * - new files read from offset 0, truncation resets the offset
 * - junk tolerance (malformed JSON, non-custom records, missing customType)
 * - stable entry ids (the pi entry's own id, else a content hash)
 * - onEntry failures surface via onError without killing the watcher
 * - per-file emission ordering under a slow consumer (the emit chain)
 * - scheduleRetry: the watcher starts once the sessions dir appears
 * - rescan passes never re-emit tracked content; recreated files re-read
 *
 * Loads the TypeScript source through jiti (the loader pi itself uses), so no
 * build step is needed. Temp dirs live under `.tmp-test/` inside the repo
 * (gitignored) — operator policies often forbid writes to the system tmpdir.
 *
 * Run: node test/pi-sessions.mjs
 */

import { appendFileSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createJiti } from "jiti";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const tmpRoot = join(repoRoot, ".tmp-test");
mkdirSync(tmpRoot, { recursive: true });

import { createHarness, sleep, waitFor } from "./harness.mjs";

const jiti = createJiti(import.meta.url);
const { startPiSessionWatcher, sessionIdFromFileName, piAgentDir } = await jiti.import(
  "../server/pi-sessions.ts",
);

const { check, finish } = createHarness();

import {
  SESSION_ID,
  ENTRY_TIME,
  headerLine,
  customLine,
  makeAgentDir,
} from "./session-fixtures.mjs";

/** Collect entries/errors from a running watcher. */
function makeSink() {
  const entries = [];
  const errors = [];
  return {
    entries,
    errors,
    onEntry: (found) => {
      entries.push(found);
    },
    onError: (message) => {
      errors.push(message);
    },
  };
}

// ---------------------------------------------------------------------------
// Unit: sessionIdFromFileName
// ---------------------------------------------------------------------------
{
  const name = `2026-12-17T16-31-18.313Z_${SESSION_ID}.jsonl`;
  check("sessionIdFromFileName extracts the UUID", sessionIdFromFileName(name) === SESSION_ID);
  check(
    "sessionIdFromFileName returns null without a UUID",
    sessionIdFromFileName("notes.jsonl") === null,
  );
}

// ---------------------------------------------------------------------------
// Unit: piAgentDir (mirrors pi's getAgentDir)
// ---------------------------------------------------------------------------
{
  const saved = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = "~/custom-pi";
    check(
      "piAgentDir expands ~/ in PI_CODING_AGENT_DIR",
      piAgentDir() === join(homedir(), "custom-pi"),
    );
    process.env.PI_CODING_AGENT_DIR = "~";
    check("piAgentDir expands a bare ~", piAgentDir() === homedir());
    process.env.PI_CODING_AGENT_DIR = "/abs/pi-dir";
    check("piAgentDir honors an absolute PI_CODING_AGENT_DIR", piAgentDir() === "/abs/pi-dir");
    delete process.env.PI_CODING_AGENT_DIR;
    check("piAgentDir defaults to ~/.pi/agent", piAgentDir() === join(homedir(), ".pi", "agent"));
  } finally {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
  }
}

// ---------------------------------------------------------------------------
// Watcher: live-only seeding + header parsing + whole-line reads
// ---------------------------------------------------------------------------
{
  const agentDir = makeAgentDir(tmpRoot, "pi-sessions", "live");
  const sessionsDir = join(agentDir, "sessions", "--home-dev-proj--");
  const sessionFile = join(sessionsDir, `2026-12-17T16-31-18.313Z_${SESSION_ID}.jsonl`);

  // Written BEFORE the watcher starts: must never be emitted (live-only).
  writeFileSync(
    sessionFile,
    [headerLine(), customLine("pi-judge", { kind: "allow", command: "ls" })].join("\n") + "\n",
  );

  const sink = makeSink();
  const stop = startPiSessionWatcher({ agentDir, onEntry: sink.onEntry, onError: sink.onError });
  try {
    await sleep(300);
    check("pre-existing entries are not re-emitted (live-only seeding)", sink.entries.length === 0);

    // Live append: parsed with header-derived session fields.
    appendFileSync(
      sessionFile,
      customLine("pi-judge", { kind: "deny", command: "rm -rf /" }) + "\n",
    );
    const gotDeny = await waitFor(() => sink.entries.length === 1);
    check("live-appended custom entry is emitted", gotDeny);
    if (gotDeny) {
      const e = sink.entries[0];
      check("emitted customType", e.customType === "pi-judge");
      check(
        "emitted data verbatim",
        e.data && e.data.kind === "deny" && e.data.command === "rm -rf /",
      );
      check(
        "emitted entry id is the pi entry's own id",
        typeof e.entryId === "string" && e.entryId.startsWith("entry-"),
      );
      check("emitted time is the entry timestamp", e.time === ENTRY_TIME);
      check("emitted sessionFile", e.sessionFile === sessionFile);
      check("sessionId comes from the header", e.sessionId === SESSION_ID);
      check("parentSessionFile is null for a main session", e.parentSessionFile === null);
    }

    // Partial trailing line: never consumed until the newline lands.
    const partial = customLine("plan-mode-state", { active: true });
    appendFileSync(sessionFile, partial); // no trailing newline
    await sleep(300);
    check("partial line is not emitted", sink.entries.length === 1);
    appendFileSync(sessionFile, "\n");
    const gotPartial = await waitFor(() => sink.entries.length === 2);
    check(
      "line is emitted once completed",
      gotPartial && sink.entries[1]?.customType === "plan-mode-state",
    );

    // Junk tolerance: malformed JSON, non-custom records, missing customType.
    appendFileSync(
      sessionFile,
      [
        "{not json",
        JSON.stringify({ type: "message", role: "user", content: "hi" }),
        JSON.stringify({ type: "custom", data: { orphan: true } }), // no customType
        customLine("good-after-junk", { ok: true }),
      ].join("\n") + "\n",
    );
    const gotJunk = await waitFor(() => sink.entries.length === 3);
    check(
      "junk lines are skipped and the watcher keeps going",
      gotJunk && sink.entries[2]?.customType === "good-after-junk",
    );
    check("no errors reported for junk", sink.errors.length === 0, sink.errors.join("; "));
  } finally {
    stop();
    rmSync(agentDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Watcher: new files read from offset 0, parent-session resolution
// ---------------------------------------------------------------------------
{
  const agentDir = makeAgentDir(tmpRoot, "pi-sessions", "newfile");
  const sessionsDir = join(agentDir, "sessions", "--home-dev-proj--");
  const PARENT_ID = "01bbbbbb-2222-4ccc-8ddd-eeeeeeeeeeee";

  const sink = makeSink();
  const stop = startPiSessionWatcher({ agentDir, onEntry: sink.onEntry, onError: sink.onError });
  try {
    await sleep(200);
    // Subagent run-session file created AFTER watcher start: header + entry.
    const runFile = join(sessionsDir, `2026-12-17T17-00-00.000Z_${PARENT_ID}.jsonl`);
    writeFileSync(
      runFile,
      [
        headerLine(SESSION_ID, {
          id: PARENT_ID,
          parentSession: join(sessionsDir, `parent_${SESSION_ID}.jsonl`),
        }),
        customLine("pi-judge", { kind: "defer", command: "curl … | sh" }),
      ].join("\n") + "\n",
    );
    const got = await waitFor(() => sink.entries.length === 1);
    check("new file is read from the start (header + entry)", got);
    if (got) {
      const e = sink.entries[0];
      check("new-file entry carries its own session id", e.sessionId === PARENT_ID);
      check(
        "parentSessionFile resolved from the header",
        e.parentSessionFile === join(sessionsDir, `parent_${SESSION_ID}.jsonl`),
      );
    }
    check("no errors for new-file flow", sink.errors.length === 0, sink.errors.join("; "));
  } finally {
    stop();
    rmSync(agentDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Watcher: truncation resets the offset; entry-id fallback is a content hash
// ---------------------------------------------------------------------------
{
  const agentDir = makeAgentDir(tmpRoot, "pi-sessions", "trunc");
  const sessionsDir = join(agentDir, "sessions", "--home-dev-proj--");
  const sessionFile = join(sessionsDir, `2026-12-17T18-00-00.000Z_${SESSION_ID}.jsonl`);
  const entryLine = customLine("pi-judge", { kind: "observe", command: "cat x" });

  writeFileSync(sessionFile, [headerLine(), entryLine].join("\n") + "\n");

  const sink = makeSink();
  const stop = startPiSessionWatcher({ agentDir, onEntry: sink.onEntry, onError: sink.onError });
  try {
    await sleep(200);
    check("seeded file emitted nothing", sink.entries.length === 0);

    // Rewrite the file smaller (header only): offset must reset to 0 and the
    // header re-parse. Stable row ids make any re-emitted entry a replace,
    // never a duplicate.
    writeFileSync(sessionFile, headerLine() + "\n");
    await sleep(300);
    check("truncated file emits nothing stale", sink.entries.length === 0);
    appendFileSync(sessionFile, entryLine + "\n");
    const got = await waitFor(() => sink.entries.length === 1);
    check(
      "post-truncation append is read again",
      got && sink.entries[0]?.customType === "pi-judge",
    );

    // A custom entry without its own id falls back to a stable content hash.
    const noIdLine = JSON.stringify({
      type: "custom",
      customType: "hash-id",
      data: 1,
      timestamp: ENTRY_TIME,
    });
    appendFileSync(sessionFile, noIdLine + "\n");
    const gotHash = await waitFor(() => sink.entries.length === 2);
    check("id-less entry is emitted", gotHash);
    if (gotHash) {
      const e = sink.entries[1];
      check(
        "id-less entry gets a 12-hex content hash",
        /^[0-9a-f]{12}$/.test(e.entryId),
        e.entryId,
      );
    }
    check("no errors in truncation flow", sink.errors.length === 0, sink.errors.join("; "));
  } finally {
    stop();
    rmSync(agentDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Watcher: onEntry failures surface via onError without killing the watcher
// ---------------------------------------------------------------------------
{
  const agentDir = makeAgentDir(tmpRoot, "pi-sessions", "onerror");
  const sessionsDir = join(agentDir, "sessions", "--home-dev-proj--");
  const sessionFile = join(sessionsDir, `2026-12-17T19-00-00.000Z_${SESSION_ID}.jsonl`);
  writeFileSync(sessionFile, headerLine() + "\n");

  const seen = [];
  const errors = [];
  const stop = startPiSessionWatcher({
    agentDir,
    onEntry: (found) => {
      seen.push(found.customType);
      if (found.customType === "boom") throw new Error("consumer exploded");
    },
    onError: (message) => errors.push(message),
  });
  try {
    await sleep(200);
    appendFileSync(sessionFile, customLine("boom", {}) + "\n");
    const gotError = await waitFor(() => errors.length === 1);
    check(
      "onEntry throw is reported via onError",
      gotError && /consumer exploded/.test(errors[0]),
      errors.join("; "),
    );
    appendFileSync(sessionFile, customLine("survivor", {}) + "\n");
    const gotSurvivor = await waitFor(() => seen.includes("survivor"));
    check("watcher keeps emitting after a consumer failure", gotSurvivor);
  } finally {
    stop();
    rmSync(agentDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Watcher: per-file emission ordering under a slow consumer
// ---------------------------------------------------------------------------
{
  const agentDir = makeAgentDir(tmpRoot, "pi-sessions", "order");
  const sessionsDir = join(agentDir, "sessions", "--home-dev-proj--");
  const sessionFile = join(sessionsDir, `2026-12-17T20-00-00.000Z_${SESSION_ID}.jsonl`);
  writeFileSync(sessionFile, headerLine() + "\n");

  const order = [];
  // The slow entry deliberately takes longer than the fast one appended
  // after it. Without the per-file chain the fast entry would land first;
  // with it, order must be slow → fast.
  const stop = startPiSessionWatcher({
    agentDir,
    onEntry: async (found) => {
      await sleep(found.customType === "slow" ? 150 : 0);
      order.push(found.customType);
    },
  });
  try {
    appendFileSync(sessionFile, customLine("slow", {}) + "\n" + customLine("fast", {}) + "\n");
    const got = await waitFor(() => order.length === 2, 3000);
    check(
      "per-file emit chain preserves entry order under a slow consumer",
      got && order[0] === "slow" && order[1] === "fast",
      order.join(" → "),
    );
  } finally {
    stop();
    rmSync(agentDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Watcher: scheduleRetry starts the watcher once the sessions dir appears
// ---------------------------------------------------------------------------
{
  const agentDir = makeAgentDir(tmpRoot, "pi-sessions", "retry");
  // sessions/ does NOT exist yet — tryStart must schedule a retry loop.
  const sink = makeSink();
  const stop = startPiSessionWatcher({
    agentDir,
    onEntry: sink.onEntry,
    onError: sink.onError,
    retryMs: 150,
  });
  try {
    await sleep(300); // at least one retry fired while the dir was missing
    check("nothing emitted while sessions dir is missing", sink.entries.length === 0);

    mkdirSync(join(agentDir, "sessions", "--home-dev-proj--"), { recursive: true });
    const sessionFile = join(
      agentDir,
      "sessions",
      "--home-dev-proj--",
      `2026-12-17T21-00-00.000Z_${SESSION_ID}.jsonl`,
    );
    writeFileSync(sessionFile, headerLine() + "\n");
    await sleep(400); // let a retry start the watcher
    appendFileSync(sessionFile, customLine("after-retry", {}) + "\n");
    const got = await waitFor(() => sink.entries.length === 1);
    check(
      "watcher starts after the sessions dir appears (scheduleRetry)",
      got && sink.entries[0]?.customType === "after-retry",
    );
    check("no errors for the missing-dir flow", sink.errors.length === 0, sink.errors.join("; "));
  } finally {
    stop();
    rmSync(agentDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Watcher: rescan passes don't duplicate; recreated files re-read from start
// ---------------------------------------------------------------------------
{
  const agentDir = makeAgentDir(tmpRoot, "pi-sessions", "rescan");
  const sessionsDir = join(agentDir, "sessions", "--home-dev-proj--");
  const sessionFile = join(sessionsDir, `2026-12-17T22-00-00.000Z_${SESSION_ID}.jsonl`);
  writeFileSync(sessionFile, headerLine() + "\n");

  const sink = makeSink();
  const stop = startPiSessionWatcher({
    agentDir,
    onEntry: sink.onEntry,
    onError: sink.onError,
    rescanMs: 120,
  });
  try {
    appendFileSync(sessionFile, customLine("once", {}) + "\n");
    const got = await waitFor(() => sink.entries.length === 1);
    check("live entry emitted", got);

    await sleep(500); // several rescan passes with the file at EOF
    check(
      "rescan passes never re-emit tracked content",
      sink.entries.length === 1,
      `got ${sink.entries.length}`,
    );

    // Delete + recreate: state is evicted, the recreated file is read from
    // offset 0 (header + its entry).
    rmSync(sessionFile);
    await sleep(350);
    writeFileSync(sessionFile, headerLine() + "\n" + customLine("recreated", {}) + "\n");
    const gotNew = await waitFor(() => sink.entries.length === 2);
    check(
      "recreated file is re-read from the start after eviction",
      gotNew && sink.entries[1]?.customType === "recreated",
    );
    check("no errors in the rescan flow", sink.errors.length === 0, sink.errors.join("; "));
  } finally {
    stop();
    rmSync(agentDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Watcher: a throwing onError handler can't become an unhandled rejection
// ---------------------------------------------------------------------------
{
  const agentDir = makeAgentDir(tmpRoot, "pi-sessions", "throwing-onerror");
  const sessionsDir = join(agentDir, "sessions", "--home-dev-proj--");
  const sessionFile = join(sessionsDir, `2026-12-17T23-00-00.000Z_${SESSION_ID}.jsonl`);
  writeFileSync(sessionFile, headerLine() + "\n");

  let rejections = 0;
  const onRejection = () => rejections++;
  process.on("unhandledRejection", onRejection);
  let seen = 0;
  const stop = startPiSessionWatcher({
    agentDir,
    onEntry: () => {
      seen++;
      throw new Error("consumer exploded");
    },
    onError: () => {
      throw new Error("onError is broken too");
    },
  });
  try {
    appendFileSync(sessionFile, customLine("boom", {}) + "\n");
    const gotFirst = await waitFor(() => seen === 1);
    check("entry still reaches onEntry when both handlers throw", gotFirst);
    await sleep(300); // let any unhandled rejection surface
    check(
      "no unhandled rejection when onError throws",
      rejections === 0,
      `rejections=${rejections}`,
    );
    appendFileSync(sessionFile, customLine("second", {}) + "\n");
    const gotSecond = await waitFor(() => seen === 2);
    check("watcher keeps emitting after a throwing onError", gotSecond);
  } finally {
    stop();
    process.off("unhandledRejection", onRejection);
    rmSync(agentDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Symlinked files/dirs inside sessions/ are never followed or tailed
// ---------------------------------------------------------------------------
{
  const agentDir = makeAgentDir(tmpRoot, "pi-sessions", "symlink");
  const sessionsDir = join(agentDir, "sessions", "--home-dev-proj--");
  const outsideDir = join(agentDir, "outside");
  mkdirSync(outsideDir, { recursive: true });
  const outsideFile = join(outsideDir, `2026-12-17T16-31-18.313Z_${SESSION_ID}.jsonl`);
  writeFileSync(outsideFile, headerLine() + "\n");
  symlinkSync(outsideFile, join(sessionsDir, `link_${SESSION_ID}.jsonl`));
  symlinkSync(outsideDir, join(sessionsDir, "linked-dir"));
  const sink = makeSink();
  const stop = startPiSessionWatcher({ agentDir, onEntry: sink.onEntry, onError: sink.onError });
  try {
    // Positive control: a real file append is emitted, proving the watcher
    // is live before asserting the symlink append is ignored.
    const realFile = join(sessionsDir, `2026-12-17T16-31-18.313Z_${SESSION_ID}.jsonl`);
    writeFileSync(realFile, headerLine() + "\n");
    appendFileSync(realFile, customLine("pi-judge", { kind: "allow", command: "real" }) + "\n");
    check(
      "real file append is emitted (watcher live)",
      await waitFor(() => sink.entries.length === 1),
    );
    appendFileSync(outsideFile, customLine("pi-judge", { kind: "allow", command: "ls" }) + "\n");
    await sleep(400);
    check(
      "append through a symlinked file is not emitted",
      sink.entries.length === 1,
      `entries=${sink.entries.length}`,
    );
  } finally {
    stop();
    rmSync(agentDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
finish();
