/**
 * Offline suite for the agent index (server/agent-index.ts).
 *
 * No Paseo daemon: a mock `PaseoApi` drives refresh/resolve against canned
 * agent pages. Covers the resolution semantics the daemon-side append logic
 * relies on:
 *
 * - exact `runtimeInfo.sessionId` match against pi-provider agents only
 * - no cwd fallback: agents without a matching sessionId never resolve,
 *   however closely their cwd matches
 * - pagination walks pages and terminates on a repeated cursor
 * - a malformed agent record does not abort the refresh
 * - a failed refresh keeps the previous index and logs
 * - the API handle is re-read on every refresh (getter, not a capture)
 * - stop() halts further refreshes
 *
 * Run: node test/agent-index.mjs
 */

import { createJiti } from "jiti";

import { createHarness, sleep, waitFor } from "./harness.mjs";

const jiti = createJiti(import.meta.url);
const { createAgentIndex } = await jiti.import("../server/agent-index.ts");

const { check, finish } = createHarness();

const SESSION_ID = "01a284d7-1234-4abc-9def-0123456789ab";
const OTHER_SESSION_ID = "02b395e8-2345-4bcd-8efa-123456789abc";

let agentSeq = 0;
function agent(over = {}) {
  return {
    id: `agent-${agentSeq++}`,
    provider: "pi",
    cwd: "/home/dev/proj",
    updatedAt: "2026-01-01T00:00:00Z",
    archivedAt: null,
    runtimeInfo: null,
    ...over,
  };
}

/** Mock PaseoApi serving canned pages keyed by cursor. Entries follow the
 *  real wire shape: `FetchAgentsEntry` wraps the snapshot in `{ agent }`. */
function makeApi(pageList, { fail = false } = {}) {
  let calls = 0;
  return {
    agents: {
      list: async (request) => {
        calls++;
        if (fail) throw new Error("daemon gone");
        const cursor = request?.page?.cursor ?? null;
        const page = cursor === null ? pageList[0] : pageList.find((p) => p.cursor === cursor);
        if (!page) return { entries: [], pageInfo: {} };
        return {
          entries: page.entries.map((agent) => ({ agent })),
          pageInfo: page.nextCursor ? { nextCursor: page.nextCursor } : {},
        };
      },
    },
    calls: () => calls,
  };
}

// ---------------------------------------------------------------------------
// exact match + pagination
// ---------------------------------------------------------------------------
{
  const exact = agent({ id: "exact", runtimeInfo: { sessionId: SESSION_ID } });
  const other = agent({ id: "other", runtimeInfo: { sessionId: OTHER_SESSION_ID } });
  const api = makeApi([
    { entries: [exact], nextCursor: "c1" },
    { cursor: "c1", entries: [other] },
  ]);
  const logs = [];
  const index = createAgentIndex(
    () => api,
    (line) => logs.push(line),
  );
  const ready = await waitFor(() => index.resolve(SESSION_ID) === "exact");
  check("exact sessionId match resolves", ready);
  check("both pages were indexed (pagination walked)", index.resolve(OTHER_SESSION_ID) === "other");
  check("two list calls for two pages", api.calls() === 2, `calls=${api.calls()}`);
  check("unknown session resolves to null", index.resolve("nope") === null);
  check("null session resolves to null", index.resolve(null) === null);
  check("no errors logged", logs.length === 0, logs.join("; "));
  index.stop();
}

// ---------------------------------------------------------------------------
// no cwd fallback
// ---------------------------------------------------------------------------
{
  // Shares the cwd a session header would carry, but has no sessionId.
  const byCwdOnly = agent({ id: "cwd-only" });
  const api = makeApi([{ entries: [byCwdOnly] }]);
  const index = createAgentIndex(
    () => api,
    () => {},
  );
  await waitFor(() => api.calls() >= 1);
  check("agent without runtimeInfo.sessionId does not resolve", index.resolve(SESSION_ID) === null);
  index.stop();
}

// ---------------------------------------------------------------------------
// cursor-loop guard: a page whose nextCursor equals its own cursor terminates
// ---------------------------------------------------------------------------
{
  const a = agent({ id: "loop-a", runtimeInfo: { sessionId: SESSION_ID } });
  const b = agent({ id: "loop-b", runtimeInfo: { sessionId: OTHER_SESSION_ID } });
  const api = makeApi([
    { entries: [a], nextCursor: "stuck" },
    { cursor: "stuck", entries: [b], nextCursor: "stuck" },
  ]);
  const logs = [];
  const index = createAgentIndex(
    () => api,
    (line) => logs.push(line),
  );
  const ready = await waitFor(() => index.resolve(OTHER_SESSION_ID) === "loop-b");
  check(
    "repeated cursor terminates pagination without hanging",
    ready && api.calls() === 2,
    `calls=${api.calls()}`,
  );
  check(
    "no refresh failures for cursor guard",
    logs.every((l) => !/refresh failed/.test(l)),
    logs.join("; "),
  );
  index.stop();
}

// ---------------------------------------------------------------------------
// non-pi providers never resolve, even with a matching sessionId
// ---------------------------------------------------------------------------
{
  const nonPi = agent({ id: "non-pi", provider: "claude", runtimeInfo: { sessionId: SESSION_ID } });
  const api = makeApi([{ entries: [nonPi] }]);
  const index = createAgentIndex(
    () => api,
    () => {},
  );
  await waitFor(() => api.calls() >= 1);
  check(
    "non-pi agent with matching sessionId does not resolve",
    index.resolve(SESSION_ID) === null,
  );
  index.stop();
}

// ---------------------------------------------------------------------------
// malformed record tolerance: a bad record must not abort the refresh
// ---------------------------------------------------------------------------
{
  const good = agent({ id: "good", runtimeInfo: { sessionId: SESSION_ID } });
  const bad = agent({ id: "bad", cwd: undefined, runtimeInfo: { sessionId: OTHER_SESSION_ID } });
  const api = makeApi([{ entries: [bad, good] }]);
  const logs = [];
  const index = createAgentIndex(
    () => api,
    (line) => logs.push(line),
  );
  const ready = await waitFor(() => index.resolve(SESSION_ID) === "good");
  check("malformed record does not abort refresh", ready);
  check("records after a malformed one still index", index.resolve(OTHER_SESSION_ID) === "bad");
  check("no errors for malformed record", logs.length === 0, logs.join("; "));
  index.stop();
}

// ---------------------------------------------------------------------------
// failed refresh keeps the previous index; handle is re-read every refresh
// ---------------------------------------------------------------------------
{
  const api = makeApi([
    { entries: [agent({ id: "first", runtimeInfo: { sessionId: SESSION_ID } })] },
  ]);
  let current = api;
  const logs = [];
  const index = createAgentIndex(
    () => current,
    (line) => logs.push(line),
  );
  const ready = await waitFor(() => index.resolve(SESSION_ID) === "first");
  check("initial refresh indexes agents", ready);

  current = makeApi([], { fail: true });
  await index.refresh();
  check("failed refresh keeps the previous index", index.resolve(SESSION_ID) === "first");
  check(
    "failure is logged",
    logs.some((l) => /refresh failed/.test(l)),
    logs.join("; "),
  );

  // A replaced handle is picked up by the next refresh (getter, not capture).
  current = makeApi([
    { entries: [agent({ id: "second", runtimeInfo: { sessionId: SESSION_ID } })] },
  ]);
  await index.refresh();
  check("index re-reads the API handle on refresh", index.resolve(SESSION_ID) === "second");
  index.stop();
}

// ---------------------------------------------------------------------------
// concurrent refreshes share one in-flight pass
// ---------------------------------------------------------------------------
{
  let calls = 0;
  const api = {
    agents: {
      list: async () => {
        calls++;
        await sleep(100);
        return {
          entries: [{ agent: agent({ id: "shared", runtimeInfo: { sessionId: SESSION_ID } }) }],
          pageInfo: {},
        };
      },
    },
  };
  const index = createAgentIndex(
    () => api,
    () => {},
  );
  // The creation-time refresh is already in flight; join it twice.
  await Promise.all([index.refresh(), index.refresh()]);
  check("concurrent refreshes share one in-flight pass", calls === 1, `calls=${calls}`);
  check("index is fresh when refresh resolves", index.resolve(SESSION_ID) === "shared");
  index.stop();
}

// ---------------------------------------------------------------------------
// stop() halts refreshes
// ---------------------------------------------------------------------------
{
  const api = makeApi([
    { entries: [agent({ id: "stoppable", runtimeInfo: { sessionId: SESSION_ID } })] },
  ]);
  const index = createAgentIndex(
    () => api,
    () => {},
  );
  await waitFor(() => index.resolve(SESSION_ID) === "stoppable");
  const before = api.calls();
  index.stop();
  await index.refresh();
  await sleep(100);
  check(
    "refresh after stop() makes no list calls",
    api.calls() === before,
    `before=${before} after=${api.calls()}`,
  );
}

finish();
