/**
 * Offline suite for the timeline-row payload builder (server/row-payload.ts).
 *
 * Covers the daemon-side 64 KiB cap logic: small envelopes pass through
 * verbatim; oversized verdicts degrade to a schema-valid core (drop the
 * unbounded optional text, then halve the command to a floor) that still
 * passes piJudgeEntrySchema — so the client renders a clipped badge instead
 * of nothing — and the degradation always terminates (multi-byte,
 * escape-heavy, and surrogate-straddling data included).
 *
 * Run: node test/row-payload.mjs
 */

import { createJiti } from "jiti";
import { createHarness } from "./harness.mjs";

const jiti = createJiti(import.meta.url);
const { buildRowPayload, MAX_ROW_BYTES } = await jiti.import("../server/row-payload.ts");
const { piJudgeEntrySchema } = await jiti.import("../shared/pi-entry.ts");
const { clipSurrogateSafe } = await jiti.import("../shared/text.ts");

const { check, finish } = createHarness();

/** The client-side gate: a payload that fails this renders as nothing. */
const schemaOk = (payload) => piJudgeEntrySchema.safeParse(payload).success;
const bytes = (payload) => Buffer.byteLength(JSON.stringify(payload), "utf8");

// small envelope passes through verbatim
{
  const verdict = { kind: "allow", command: "ls", raw: "low" };
  const payload = buildRowPayload({ verdict });
  check("small payload carries only the verdict", Object.keys(payload).join(",") === "verdict");
  check(
    "small payload keeps verdict verbatim",
    payload.verdict.kind === "allow" && payload.verdict.command === "ls",
  );
  check("small payload drops the never-rendered raw field", !("raw" in payload.verdict));
  check("small payload is not marked truncated", payload.truncated === undefined);
  check("small payload passes the client schema", schemaOk(payload));
}

// oversized command degrades in place, staying schema-valid
{
  const payload = buildRowPayload({
    verdict: { kind: "allow", command: "x".repeat(500 * 1024) },
  });
  check("oversized payload is marked truncated", payload.truncated === true);
  check(
    `degraded payload fits under the ${MAX_ROW_BYTES}-byte cap`,
    bytes(payload) <= MAX_ROW_BYTES,
    `bytes=${bytes(payload)}`,
  );
  check("degraded verdict keeps kind", payload.verdict.kind === "allow");
  check(
    "degraded verdict command is a non-empty string",
    typeof payload.verdict.command === "string" && payload.verdict.command.length > 0,
  );
  check(
    "degraded verdict carries no preview/raw fields",
    !("preview" in payload.verdict) && !("raw" in payload.verdict),
  );
  check("degraded payload passes the client schema", schemaOk(payload));
}

// unbounded optional text is dropped before the command is clipped
{
  const payload = buildRowPayload({
    verdict: {
      kind: "deny",
      command: "rm -rf /tmp/x",
      risk: "high",
      summary: "s".repeat(100 * 1024),
      reason: "r".repeat(100 * 1024),
      raw: "x".repeat(100 * 1024),
    },
  });
  check(
    "unbounded optional text is dropped",
    !("raw" in payload.verdict) &&
      !("summary" in payload.verdict) &&
      !("reason" in payload.verdict),
  );
  check("command survives untouched", payload.verdict.command === "rm -rf /tmp/x");
  check("risk token survives", payload.verdict.risk === "high");
  check("optional-dropped payload is marked truncated", payload.truncated === true);
  check(
    "optional-dropped payload fits under the cap",
    bytes(payload) <= MAX_ROW_BYTES,
    `bytes=${bytes(payload)}`,
  );
  check("optional-dropped payload passes the client schema", schemaOk(payload));
}

// escape-heavy payload still fits and terminates
{
  const payload = buildRowPayload({
    verdict: { kind: "deny", command: '"\\\n'.repeat(200 * 1024) },
  });
  check("escape-heavy payload is marked truncated", payload.truncated === true);
  check("escape-heavy payload fits under the cap", bytes(payload) <= MAX_ROW_BYTES);
  const roundTripped = JSON.parse(JSON.stringify(payload));
  check(
    "escape-heavy payload round-trips through JSON",
    typeof roundTripped.verdict.command === "string",
  );
  check("escape-heavy payload passes the client schema", schemaOk(payload));
}

// multi-byte payload still fits and terminates
{
  const payload = buildRowPayload({
    verdict: { kind: "observe", command: "é\u{1f600}".repeat(200 * 1024) },
  });
  check("multi-byte payload is marked truncated", payload.truncated === true);
  check("multi-byte payload fits under the cap", bytes(payload) <= MAX_ROW_BYTES);
  check("multi-byte payload passes the client schema", schemaOk(payload));
}

// surrogate safety: clipping must never leave a lone high surrogate, which
// serializes to invalid JSON and would make the row unparseable client-side
function hasLoneSurrogate(text) {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true; // unpaired high
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      const prev = text.charCodeAt(i - 1);
      if (!(prev >= 0xd800 && prev <= 0xdbff)) return true; // unpaired low
    }
  }
  return false;
}
{
  // Deterministic straddle: the first halving cut lands exactly on the
  // emoji's high surrogate, and the clipped result still fits under the cap
  // — so the surrogate-awareness of the clip is directly observable.
  const A = 61000; // the clipped command is exactly A × "a"
  const payload = buildRowPayload({
    verdict: { kind: "allow", command: "a".repeat(A) + "\u{1f600}" + "a".repeat(A) },
  });
  check("straddling payload is truncated", payload.truncated === true);
  check(
    "clip drops the pair instead of leaving a lone high surrogate",
    payload.verdict.command === "a".repeat(A),
    `len=${payload.verdict.command.length}`,
  );
  check("no lone surrogates in degraded command", !hasLoneSurrogate(payload.verdict.command));
  check("straddling payload fits under the cap", bytes(payload) <= MAX_ROW_BYTES);
  check("straddling payload passes the client schema", schemaOk(payload));
}
{
  // Repeated emoji: halving cuts land mid-pair unless clipping is
  // surrogate-aware.
  const payload = buildRowPayload({
    verdict: { kind: "deny", command: "é\u{1f600}".repeat(200 * 1024), reason: "x" },
  });
  check("surrogate-heavy payload is truncated", payload.truncated === true);
  check("surrogate-heavy payload fits under the cap", bytes(payload) <= MAX_ROW_BYTES);
  const roundTripped = JSON.parse(JSON.stringify(payload));
  check(
    "surrogate-heavy payload round-trips through JSON",
    typeof roundTripped.verdict.command === "string",
  );
  check("no lone surrogates in degraded command", !hasLoneSurrogate(roundTripped.verdict.command));
  check("surrogate-heavy payload passes the client schema", schemaOk(payload));
}

// shared clip: never splits a surrogate pair
{
  check("clipSurrogateSafe drops a straddling pair", clipSurrogateSafe("a\u{1f600}b", 2) === "a");
  check(
    "clipSurrogateSafe keeps a whole pair",
    clipSurrogateSafe("a\u{1f600}b", 3) === "a\u{1f600}",
  );
  check("clipSurrogateSafe passes short text through", clipSurrogateSafe("abc", 5) === "abc");
}

finish("row-payload tests: all passed");
