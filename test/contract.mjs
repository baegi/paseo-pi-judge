/**
 * Contract drift guard between pi-judge (the writer) and this plugin (the
 * reader).
 *
 * The verdict shape is owned by pi-judge's `./entry` leaf module. This suite
 * validates frozen fixtures against BOTH sides' runtime validators:
 *
 * - every well-formed verdict the pi-judge link writes passes
 *   `isJudgeEntryData` (server-side filter) AND `piJudgeEntrySchema`
 *   (client-side row schema)
 * - malformed verdicts (unknown kind, missing command, prototype-pollution
 *   kind strings) are rejected by both
 *
 * If either side changes the shape without updating the other, one of these
 * checks fails. Type-level drift is additionally rejected at compile time by
 * the `z.ZodType<JudgeEntryData>` annotation in shared/pi-entry.ts.
 *
 * Run: node test/contract.mjs
 */

import { createJiti } from "jiti";

import { createHarness } from "./harness.mjs";

const jiti = createJiti(import.meta.url);
const { JUDGE_ENTRY_TYPE, isJudgeEntryData } = await jiti.import("pi-judge/entry");
const { piJudgeEntrySchema, PI_JUDGE_VERDICT_KIND } = await jiti.import("../shared/pi-entry.ts");

const { check, finish } = createHarness();

check("wire kind is pi-judge-verdict", PI_JUDGE_VERDICT_KIND === "pi-judge-verdict");
check("writer wire string is pi-judge", JUDGE_ENTRY_TYPE === "pi-judge");

/** Every shape src/judge.ts actually writes, plus the minimal form. */
const validVerdicts = [
  { kind: "allow", command: "ls -la", risk: "low", summary: "read-only listing" },
  {
    kind: "deny",
    command: "rm -rf /tmp/x",
    risk: "high",
    summary: "destructive",
    reason: "too broad",
  },
  { kind: "defer", command: "curl example.com", risk: null, summary: null, raw: "allow" },
  { kind: "observe", command: "git push", risk: "medium", summary: "s", raw: "deny" },
  { kind: "allow", command: "echo hi" },
];
for (const verdict of validVerdicts) {
  check(`writer shape passes server guard: ${verdict.kind}`, isJudgeEntryData(verdict) === true);
  const parsed = piJudgeEntrySchema.safeParse({ verdict });
  check(
    `writer shape passes client schema: ${verdict.kind}`,
    parsed.success === true,
    parsed.success ? "" : String(parsed.error),
  );
}

// The degrade path (server/row-payload.ts) may reduce an oversized verdict to
// its schema-valid core and flag the envelope; pin that the flag survives
// host validation so the client can surface it.
{
  const parsed = piJudgeEntrySchema.safeParse({
    verdict: { kind: "observe", command: "git push" },
    truncated: true,
  });
  check(
    "truncated envelope passes client schema",
    parsed.success === true,
    parsed.success ? "" : String(parsed.error),
  );
  check("truncated flag survives schema output", parsed.success && parsed.data.truncated === true);
}

/** Malformed verdicts must be rejected by BOTH sides, or a bad entry would
 *  slip through one layer into a renderer that cannot handle it. */
const invalidVerdicts = [
  ["null", null],
  ["missing kind", { command: "ls" }],
  ["unknown kind", { kind: "approve", command: "ls" }],
  ["prototype-pollution kind", { kind: "constructor", command: "ls" }],
  ["missing command", { kind: "allow", risk: "low" }],
  ["non-string command", { kind: "allow", command: 42 }],
];
for (const [name, verdict] of invalidVerdicts) {
  check(`server guard rejects ${name}`, isJudgeEntryData(verdict) === false);
  const parsed = piJudgeEntrySchema.safeParse({ verdict });
  check(`client schema rejects ${name}`, parsed.success === false);
}

finish();
