/**
 * Offline suite for the daemon-side append pipeline (server/timeline-service.ts).
 *
 * No Paseo daemon: a mock PaseoApi drives the service end-to-end against a
 * throwaway agent dir (real fs.watch over real session files, the same way
 * pi-sessions.mjs does). Covers what the service owns between the watcher
 * and the timeline:
 *
 * - only pi-judge custom entries are appended; other customTypes are dropped
 * - malformed verdicts are skipped (isJudgeEntryData) and rate-limited logged
 * - unresolved sessions are rate-limited logged and never appended
 * - stable per-entry row id: pi-custom:<session-file-basename>:<entry-id>
 * - row shape: type plugin, kind pi-judge-verdict, version 1, verbatim verdict
 * - subagent run files resolve to the parent agent (envelope keeps the child id)
 * - no cwd fallback: agents without runtimeInfo.sessionId never resolve
 * - a throwing timeline.append is logged and does not kill the watcher
 * - capture is idempotent (one "watcher started" log); stop() halts appends
 *
 * The watcher reads the agent dir from PI_CODING_AGENT_DIR synchronously
 * inside capture(), so each block points it at a temp dir for the duration
 * of the capture call.
 *
 * Run: node test/timeline-service.mjs
 */

import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createJiti } from "jiti";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const tmpRoot = join(repoRoot, ".tmp-test");
mkdirSync(tmpRoot, { recursive: true });

import { createHarness, sleep, waitFor } from "./harness.mjs";

const jiti = createJiti(import.meta.url);
const { PiTimelineService } = await jiti.import("../server/timeline-service.ts");
const { JUDGE_ENTRY_TYPE } = await jiti.import("pi-judge/entry");

const { check, finish } = createHarness();

import { SESSION_ID, CWD, headerLine, customLine, makeAgentDir } from "./session-fixtures.mjs";

const PARENT_ID = "01bbbbbb-2222-4ccc-8ddd-eeeeeeeeeeee";
const CHILD_ID = "01cccccc-3333-4ccc-8ddd-ffffffffffff";

function sessionPath(agentDir, name) {
  return join(agentDir, "sessions", "--home-dev-proj--", name);
}

/** Mock PaseoApi: canned pi agents (index wire shape: entries wrap `{ agent }`)
 *  plus a recording timeline.append. */
function makeApi(agents) {
  const appended = [];
  let throwing = false;
  return {
    agents: {
      list: async () => ({ entries: agents.map((agent) => ({ agent })), pageInfo: {} }),
      ref: (id) => ({
        timeline: {
          append: async (row) => {
            if (throwing) throw new Error("daemon gone");
            appended.push({ agentId: id, row });
          },
        },
      }),
    },
    appended,
    setThrowing: (value) => {
      throwing = value;
    },
  };
}

function piAgent(over = {}) {
  return {
    id: "agent-1",
    provider: "pi",
    cwd: CWD,
    updatedAt: "2026-01-01T00:00:00Z",
    archivedAt: null,
    runtimeInfo: { sessionId: SESSION_ID },
    ...over,
  };
}

/** Start a service pointed at a temp agent dir. The watcher reads
 *  PI_CODING_AGENT_DIR synchronously inside capture(), so the env is restored
 *  right after the call returns. */
function start(api, agentDir, logs) {
  const saved = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const service = new PiTimelineService({ log: (line) => logs.push(line) });
  try {
    service.capture(api);
  } finally {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
  }
  return service;
}

// ---------------------------------------------------------------------------
// Happy path: row shape, stable id, heartbeat, capture idempotence
// ---------------------------------------------------------------------------
{
  const agentDir = makeAgentDir(tmpRoot, "timeline-service", "happy");
  const fileName = `2026-12-17T16-31-18.313Z_${SESSION_ID}.jsonl`;
  const file = sessionPath(agentDir, fileName);
  writeFileSync(file, headerLine() + "\n");

  const api = makeApi([piAgent()]);
  const logs = [];
  const service = start(api, agentDir, logs);
  try {
    await sleep(250); // watcher up, initial index refresh settled
    check(
      "watcher-started log fires on first capture",
      logs.filter((l) => l.includes("watcher started")).length === 1,
    );

    const verdict = { kind: "allow", command: "ls -la", risk: "low", summary: "read-only listing" };
    appendFileSync(file, customLine(JUDGE_ENTRY_TYPE, verdict, { id: "entry-fixed" }) + "\n");

    const got = await waitFor(() => api.appended.length === 1);
    check("valid pi-judge verdict is appended", got);
    if (got) {
      const { agentId, row } = api.appended[0];
      check("appended to the resolved agent", agentId === "agent-1");
      check("row type is plugin", row.type === "plugin");
      check(
        "row kind is pi-judge-verdict v2",
        row.kind === "pi-judge-verdict" && row.version === 2,
      );
      check(
        "stable row id: pi-custom:<file basename>:<entry id>",
        row.id === `pi-custom:${fileName}:entry-fixed`,
        row.id,
      );
      check(
        "verdict forwarded verbatim",
        row.data.verdict.kind === "allow" &&
          row.data.verdict.command === "ls -la" &&
          row.data.verdict.summary === "read-only listing",
      );
      check(
        "row carries only the verdict, no envelope metadata",
        Object.keys(row.data).sort().join(",") === "verdict" &&
          row.data.verdict.kind === "allow" &&
          row.data.verdict.command === "ls -la",
      );
    }
    check(
      "first-append heartbeat logged",
      logs.some((l) => l.includes("appended 1 entr(ies)")),
    );

    // A later capture re-assigns the handle but must not restart the watcher.
    service.capture(api);
    await sleep(150);
    check(
      "re-capture does not restart the watcher",
      logs.filter((l) => l.includes("watcher started")).length === 1,
    );
  } finally {
    service.stop();
    rmSync(agentDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Filter: only pi-judge verdicts are appended; other customTypes are dropped
// ---------------------------------------------------------------------------
{
  const agentDir = makeAgentDir(tmpRoot, "timeline-service", "filter");
  const file = sessionPath(agentDir, `2026-12-17T16-31-18.313Z_${SESSION_ID}.jsonl`);
  writeFileSync(file, headerLine() + "\n");

  const api = makeApi([piAgent()]);
  const logs = [];
  const service = start(api, agentDir, logs);
  try {
    await sleep(250);
    appendFileSync(
      file,
      [
        customLine("plan-mode-state", { active: true }),
        customLine("other-ext", { note: "hi" }),
        customLine(JUDGE_ENTRY_TYPE, { kind: "allow", command: "ls" }),
      ].join("\n") + "\n",
    );
    const got = await waitFor(() => api.appended.length === 1);
    check("non-pi-judge custom entries are dropped, the verdict passes", got);
    await sleep(200);
    check("only the verdict row was appended", api.appended.length === 1);
    check(
      "dropped entries produce no errors",
      logs.every((l) => !/failed|error/i.test(l)),
      logs.join("; "),
    );
  } finally {
    service.stop();
    rmSync(agentDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Malformed verdicts: skipped (never appended), logged rate-limited
// ---------------------------------------------------------------------------
{
  const agentDir = makeAgentDir(tmpRoot, "timeline-service", "invalid");
  const file = sessionPath(agentDir, `2026-12-17T16-31-18.313Z_${SESSION_ID}.jsonl`);
  writeFileSync(file, headerLine() + "\n");

  const api = makeApi([piAgent()]);
  const logs = [];
  const service = start(api, agentDir, logs);
  try {
    await sleep(250);
    const malformed = { kind: "approve", command: "ls" }; // unknown kind
    appendFileSync(
      file,
      [customLine(JUDGE_ENTRY_TYPE, malformed), customLine(JUDGE_ENTRY_TYPE, malformed)].join(
        "\n",
      ) + "\n",
    );
    const gotFirst = await waitFor(() => logs.some((l) => l.includes("skipped 1 malformed")));
    check("first malformed verdict is logged", gotFirst);
    await sleep(200);
    check(
      "malformed logging is rate-limited (not per entry)",
      logs.filter((l) => l.includes("malformed")).length === 1,
    );
    check("malformed verdicts are never appended", api.appended.length === 0);

    // 48 more → 50 total → the next rate-limit log fires.
    appendFileSync(
      file,
      Array.from({ length: 48 }, () => customLine(JUDGE_ENTRY_TYPE, malformed)).join("\n") + "\n",
    );
    const gotFiftieth = await waitFor(() => logs.some((l) => l.includes("skipped 50 malformed")));
    check("rate-limit log fires again at 50", gotFiftieth);
    check("still nothing appended", api.appended.length === 0);
  } finally {
    service.stop();
    rmSync(agentDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Unresolved session: logged rate-limited, never appended
// ---------------------------------------------------------------------------
{
  const agentDir = makeAgentDir(tmpRoot, "timeline-service", "unresolved");
  const file = sessionPath(agentDir, `2026-12-17T16-31-18.313Z_${CHILD_ID}.jsonl`);
  // Header claims a cwd no pi agent carries; the session id matches nobody.
  writeFileSync(
    file,
    JSON.stringify({ type: "session", id: CHILD_ID, cwd: "/no/such/dir" }) + "\n",
  );

  const api = makeApi([piAgent()]);
  const logs = [];
  const service = start(api, agentDir, logs);
  try {
    await sleep(250);
    appendFileSync(file, customLine(JUDGE_ENTRY_TYPE, { kind: "allow", command: "ls" }) + "\n");
    const gotLog = await waitFor(() =>
      logs.some((l) => l.includes("no Paseo agent for 1 entr(ies)")),
    );
    check("unresolved session is logged", gotLog);
    await sleep(200);
    appendFileSync(file, customLine(JUDGE_ENTRY_TYPE, { kind: "allow", command: "pwd" }) + "\n");
    await sleep(300);
    check(
      "unresolved logging is rate-limited",
      logs.filter((l) => l.includes("no Paseo agent")).length === 1,
    );
    check("unresolved entries are never appended", api.appended.length === 0);
  } finally {
    service.stop();
    rmSync(agentDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Subagent run files resolve to the parent agent; the envelope keeps the
// child session id (the file the entry actually came from)
// ---------------------------------------------------------------------------
{
  const agentDir = makeAgentDir(tmpRoot, "timeline-service", "subagent");
  const sessionsDir = join(agentDir, "sessions", "--home-dev-proj--");
  const childFile = sessionPath(agentDir, `2026-12-17T17-00-00.000Z_${CHILD_ID}.jsonl`);
  const parentFile = `2026-12-16T09-00-00.000Z_${PARENT_ID}.jsonl`;
  writeFileSync(
    childFile,
    headerLine(CHILD_ID, { parentSession: join(sessionsDir, parentFile) }) + "\n",
  );

  const api = makeApi([piAgent({ id: "parent-agent", runtimeInfo: { sessionId: PARENT_ID } })]);
  const logs = [];
  const service = start(api, agentDir, logs);
  try {
    await sleep(250);
    appendFileSync(
      childFile,
      customLine(JUDGE_ENTRY_TYPE, { kind: "defer", command: "curl … | sh" }, { id: "sub-entry" }) +
        "\n",
    );
    const got = await waitFor(() => api.appended.length === 1);
    check("subagent entry is appended", got);
    if (got) {
      const { agentId, row } = api.appended[0];
      check("resolves to the parent agent", agentId === "parent-agent");
      check(
        "stable row id keys off the child session file",
        row.id === `pi-custom:${basename(childFile)}:sub-entry`,
        row.id,
      );
      check("row carries only the verdict", Object.keys(row.data).join(",") === "verdict");
    }
  } finally {
    service.stop();
    rmSync(agentDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// no cwd fallback: agents without runtimeInfo.sessionId never resolve,
// even when their cwd matches the session header
// ---------------------------------------------------------------------------
{
  const agentDir = makeAgentDir(tmpRoot, "timeline-service", "no-cwd-fallback");
  const file = sessionPath(agentDir, `2026-12-17T16-31-18.313Z_${SESSION_ID}.jsonl`);
  writeFileSync(file, headerLine() + "\n");

  const api = makeApi([piAgent({ id: "cwd-agent", runtimeInfo: null })]);
  const logs = [];
  const service = start(api, agentDir, logs);
  try {
    await sleep(250);
    appendFileSync(
      file,
      customLine(JUDGE_ENTRY_TYPE, { kind: "observe", command: "cat x" }) + "\n",
    );
    await sleep(250);
    check("entry is not appended without a sessionId match", api.appended.length === 0);
    check(
      "unresolved entry is logged",
      logs.some((l) => l.includes("no Paseo agent")),
      logs.join("; "),
    );
  } finally {
    service.stop();
    rmSync(agentDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// A throwing timeline.append is logged and does not kill the watcher
// ---------------------------------------------------------------------------
{
  const agentDir = makeAgentDir(tmpRoot, "timeline-service", "append-failure");
  const file = sessionPath(agentDir, `2026-12-17T16-31-18.313Z_${SESSION_ID}.jsonl`);
  writeFileSync(file, headerLine() + "\n");

  const api = makeApi([piAgent()]);
  const logs = [];
  const service = start(api, agentDir, logs);
  try {
    await sleep(250);
    api.setThrowing(true);
    appendFileSync(file, customLine(JUDGE_ENTRY_TYPE, { kind: "allow", command: "ls" }) + "\n");
    const gotLog = await waitFor(() => logs.some((l) => l.includes("timeline.append failed")));
    check("append failure is logged", gotLog);

    api.setThrowing(false);
    appendFileSync(file, customLine(JUDGE_ENTRY_TYPE, { kind: "allow", command: "pwd" }) + "\n");
    const gotSecond = await waitFor(() => api.appended.length === 1);
    check("watcher keeps appending after a failed append", gotSecond);
  } finally {
    service.stop();
    rmSync(agentDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// stop() halts appends
// ---------------------------------------------------------------------------
{
  const agentDir = makeAgentDir(tmpRoot, "timeline-service", "stop");
  const file = sessionPath(agentDir, `2026-12-17T16-31-18.313Z_${SESSION_ID}.jsonl`);
  writeFileSync(file, headerLine() + "\n");

  const api = makeApi([piAgent()]);
  const logs = [];
  const service = start(api, agentDir, logs);
  try {
    await sleep(250);
    appendFileSync(file, customLine(JUDGE_ENTRY_TYPE, { kind: "allow", command: "ls" }) + "\n");
    const got = await waitFor(() => api.appended.length === 1);
    check("entry appended before stop", got);
    service.stop();
    // A late hook must not resurrect the watcher/index after stop().
    service.capture(api);
    check(
      "watcher started exactly once",
      logs.filter((l) => /watcher started/.test(l)).length === 1,
      logs.join("; "),
    );
    appendFileSync(file, customLine(JUDGE_ENTRY_TYPE, { kind: "allow", command: "pwd" }) + "\n");
    await sleep(400);
    check("no appends after stop()", api.appended.length === 1);
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
}

finish();
