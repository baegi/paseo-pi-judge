/**
 * Wire format for pi-judge verdict timeline rows.
 *
 * This plugin surfaces exactly one kind of pi custom session entry: the
 * `pi-judge` verdict written by the pi-judge extension via
 * `pi.appendEntry`. The verdict shape itself is owned by the writer and
 * consumed through pi-judge's `./entry` subpath export (a dependency-free
 * leaf module) — this module only adds the degradation flag and the
 * renderer kind/version.
 *
 * The row carries only what the client renders: the verdict (minus `raw`,
 * which no renderer shows) and `truncated`. Session provenance stays on
 * the daemon, in the stable row id.
 *
 * Drift between the zod schema below and pi-judge's contract is guarded by
 * test/contract.mjs, which validates frozen fixtures against both.
 */

import { z } from "zod";
import type { JudgeEntryData } from "pi-judge/entry";

// Type-only: erased at bundle time, so the client bundle never resolves
// pi-judge (whose root export pulls in the pi extension tree). The
// z.ZodType<JudgeEntryData> annotation below makes the compiler reject drift.

/** Renderer kind for pi-judge verdict rows. Lowercase, hyphens only —
 *  Paseo rejects other shapes for plugin timeline kinds. */
export const PI_JUDGE_VERDICT_KIND = "pi-judge-verdict";
export const PI_JUDGE_VERDICT_VERSION = 2;

/** Verdict payload schema — mirrors pi-judge's `JudgeEntryData` contract,
 *  except `raw`, which the client never renders. The host validates rows
 *  against it before rendering. */
const judgeVerdictSchema: z.ZodType<JudgeEntryData> = z.object({
  kind: z.enum(["allow", "deny", "defer", "observe"]),
  command: z.string(),
  risk: z.string().nullable().optional(),
  summary: z.string().nullable().optional(),
  reason: z.string().nullable().optional(),
});

/** The full timeline-row payload for one pi-judge verdict. */
export const piJudgeEntrySchema = z.object({
  verdict: judgeVerdictSchema,
  /** True when the server degraded an oversized verdict (see
   *  server/row-payload.ts): the verdict was reduced to its schema-valid
   *  core. Optional — absent on verbatim rows. */
  truncated: z.boolean().optional(),
});

export type PiJudgeEntry = z.output<typeof piJudgeEntrySchema>;
