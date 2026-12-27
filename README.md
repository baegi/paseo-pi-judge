# paseo-pi-judge

A [Paseo](https://paseo.sh) plugin that surfaces **pi-judge verdicts** — the
custom transcript entries written by the
[pi-judge](https://github.com/baegi/pi-judge) extension via
`pi.appendEntry` — in the Paseo timeline, on web and mobile.

## Verdicts in the timeline

Every verdict renders as a colour-coded badge on the agent's timeline:

**Allow** — low-risk commands are auto-approved and run:

![Allow verdict](assets/allow.png)

**Defer** — ambiguous commands are handed to you for a ruling:

![Defer verdict](assets/defer.png)

**Deny** — dangerous commands are blocked, with the model's reasoning:

![Deny verdict](assets/deny.png)

## Why

Pi extensions can persist their own transcript records with `appendEntry`.
Those records are rendered by pi's TUI via `registerEntryRenderer`, but they
are invisible in Paseo: the pi provider's history mapper only forwards custom
entries when an extension hook claims their text, otherwise they are dropped
(see getpaseo/paseo#4947).

This plugin reads pi's session JSONL files directly and appends each
`pi-judge` verdict to the matching agent's Paseo timeline as a colour-coded
badge (allow ✓ / deny ✗ / defer → / observe •). It surfaces exactly one entry
kind: verdicts from any other extension's `customType` are dropped
daemon-side, not appended as rows nothing renders.

## The contract

The verdict shape is owned by the writer. This plugin depends on the published
[pi-judge](https://github.com/baegi/pi-judge) package (≥ 0.2.0), which exposes
the contract through its `./entry` subpath export — a dependency-free leaf
module carrying the `customType` constant, the `JudgeEntryData` type, and the
`isJudgeEntryData` runtime guard — and never imports pi-judge's root export
(which pulls in the pi extension tree).

Drift is guarded three ways:

- `shared/pi-entry.ts` annotates the zod row schema as `z.ZodType<JudgeEntryData>`,
  so the compiler rejects shape drift.
- `test/contract.mjs` validates frozen fixtures against both pi-judge's
  runtime guard and this plugin's schema.
- The server validates every entry with `isJudgeEntryData` before appending;
  malformed verdicts are logged (rate-limited) and skipped, never rendered.

Client code imports pi-judge **type-only** (`import type`), so the client
bundle never has to resolve the pi-judge package at runtime.

## How it works

- **Server** (`index.server.ts`): captures the `PaseoApi` handle from
  lifecycle hooks (`agent.turn.before`, `agent.turn.after`, `agent.open.before`,
  `agent.create.after`), then runs an
  independent `fs.watch` over `<pi-agent-dir>/sessions/**/*.jsonl`. Existing
  files are seeded to EOF (live entries only); new files are read from the
  start. Whole newline-terminated lines only; truncation resets the offset.
  Each emitted entry is filtered to `customType === "pi-judge"` and validated
  against pi-judge's contract before anything is appended.
- **Agent resolution** (`server/agent-index.ts`): a pi session file's UUID
  (from its header line) is matched exactly against **pi-provider** Paseo
  agents via `runtimeInfo.sessionId` — no cwd fallback, since several agents
  can share a directory. Subagent run-session files resolve to their parent
  agent. The index refreshes on agent lifecycle hooks and every 60s.
- **Timeline rows**: `paseo.agents.ref(agentId).timeline.append()` with a
  stable per-entry id (`pi-custom:<session-file-basename>:<entry-id>`), so a re-read
  after truncation replaces rather than duplicates. The serialized envelope is
  measured in bytes; a verdict that exceeds the 64 KiB daemon row cap degrades
  in place — unbounded optional text is dropped, then the command is clipped —
  so degraded rows stay schema-valid and render (flagged `truncated`) instead
  of being dropped.
- **Client** (`index.client.tsx`, `client/judge-badge.tsx`): registers one
  renderer (`kind: pi-judge-verdict`, version 2) whose component is the badge
  itself — no dispatcher, no branching. The host validates every row against
  `piJudgeEntrySchema` before the component renders. Colours come from the
  plugin theme's `statusSuccess`/`statusDanger`/`statusWarning`/`accent`
  roles.

## Configuration

None required. The pi agent directory defaults to `~/.pi/agent` and honors
`PI_CODING_AGENT_DIR` (with `~/` expansion), matching pi itself.

## Install

Requires the [pi-judge](https://github.com/baegi/pi-judge) pi extension on the
same machine — it writes the verdict entries this plugin reads.

```sh
paseo plugin install npm:paseo-pi-judge
paseo plugin enable paseo-pi-judge
# Global plugins master switch (off by default; plugins are trusted and run
# unsandboxed in the daemon). Hot-reloads — no daemon restart needed:
paseo daemon config set pluginsEnabled true
```

Verify with `paseo plugin ls` (status should be `running`) and
`paseo plugin logs paseo-pi-judge`.

## Development

```sh
npm install
npm run typecheck
npm test
paseo plugin reload paseo-pi-judge   # after changes
paseo plugin logs paseo-pi-judge     # daemon-side logs
```

## Wire format

Row `kind`: `pi-judge-verdict`, `version`: 2.

```json
{
  "verdict": {
    "kind": "allow",
    "command": "ls -la",
    "risk": "low",
    "summary": "read-only listing"
  }
}
```

The `verdict` object is pi-judge's `JudgeEntryData` contract minus `raw`,
which the client never renders (`reason` on deny; optional fields omitted
otherwise). Oversized rows add `"truncated": true` and reduce the verdict
to its schema-valid core.
