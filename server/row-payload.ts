/**
 * Builds the timeline-row payload for one pi-judge verdict, capped
 * daemon-side. Row data is capped at 64 KiB by the daemon; oversized
 * verdicts degrade in place — unbounded optional text is dropped first,
 * then the command is clipped — so the degraded row still satisfies the
 * client's verdict schema and renders a clipped badge instead of being
 * silently dropped. The envelope-level `truncated` flag makes the
 * degradation visible.
 *
 * The row carries no envelope fields (session file, id, time): the only
 * unbounded inputs are the verdict's own text, so a floored command
 * alone is always under the cap and degradation always terminates.
 */

import type { PluginTimelineData } from "@getpaseo/plugin";
import type { JudgeEntryData } from "pi-judge/entry";
import { clipSurrogateSafe } from "../shared/text";

/** Stay below the daemon's 64 KiB row cap with headroom for escaping. */
export const MAX_ROW_BYTES = 60 * 1024;

/** Command floor for the clip loop: 1024 chars × worst-case ~6 bytes/char
 *  escaping ≈ 6 KiB, always below the cap on its own — so degradation
 *  terminates once the optional text is dropped. */
const MIN_COMMAND_CHARS = 1024;

interface PiJudgeRowEnvelope {
  verdict: JudgeEntryData;
}

function fitsUnderCap(candidate: unknown): boolean {
  return Buffer.byteLength(JSON.stringify(candidate), "utf8") <= MAX_ROW_BYTES;
}

/** The envelope is structurally a `PiJudgeRowEnvelope`; the host types it
 *  as the generic `PluginTimelineData` (`JsonValue`). This is the single
 *  cast site — `JudgeEntryData`'s optional fields admit `undefined`, which
 *  `JsonValue` does not, so the cast cannot be a plain assertion. The
 *  wire shape is guarded by `piJudgeEntrySchema` on the client and by
 *  `test/row-payload.mjs` + `test/contract.mjs`. */
function toTimelineData(candidate: unknown): PluginTimelineData {
  return candidate as PluginTimelineData;
}

export function buildRowPayload(envelope: PiJudgeRowEnvelope): PluginTimelineData {
  // The verdict is validated against pi-judge's contract before this
  // point; it is forwarded verbatim except `raw`, which the client never
  // renders (and the shared schema does not carry).
  const { raw: _raw, ...verdict } = envelope.verdict;
  if (fitsUnderCap({ verdict })) return toTimelineData({ verdict });

  // Oversized (pathological) verdicts degrade to the schema-valid core —
  // `kind` + `command` (+ the short `risk` token) is all `JudgeEntryData`
  // needs — dropping the unbounded optional text (summary/reason) that
  // actually bloats a verdict. A degraded row still passes the client's
  // schema, so the host renders it instead of nothing.
  const core: JudgeEntryData = { kind: envelope.verdict.kind, command: envelope.verdict.command };
  if (typeof envelope.verdict.risk === "string") core.risk = envelope.verdict.risk;
  const coreCandidate = { verdict: core, truncated: true };
  if (fitsUnderCap(coreCandidate)) return toTimelineData(coreCandidate);

  // The command itself is pathological: halve it (surrogate-safely) until
  // the row fits, then drop `risk` if the floor still overflows.
  // Unreachable in practice: a floored command alone is ≈6 KiB worst
  // case, well under the cap.
  let command = envelope.verdict.command;
  let risk: string | undefined =
    typeof envelope.verdict.risk === "string" ? envelope.verdict.risk : undefined;
  for (;;) {
    const candidateVerdict: JudgeEntryData = { kind: envelope.verdict.kind, command };
    if (risk !== undefined) candidateVerdict.risk = risk;
    const candidate = { verdict: candidateVerdict, truncated: true };
    if (fitsUnderCap(candidate)) return toTimelineData(candidate);
    if (command.length > MIN_COMMAND_CHARS) {
      command = clipSurrogateSafe(
        command,
        Math.max(MIN_COMMAND_CHARS, Math.floor(command.length / 2)),
      );
    } else if (risk !== undefined) {
      risk = undefined;
    } else {
      return toTimelineData(candidate);
    }
  }
}
