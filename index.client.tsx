/**
 * Client entry: registers the single timeline renderer this plugin provides.
 *
 * The plugin surfaces one entry kind — pi-judge verdicts — so there is no
 * dispatcher: the schema-typed component is registered directly, and the host
 * validates every row against `piJudgeEntrySchema` before it renders.
 * Supporting a new pi custom-entry type means a new kind + renderer
 * registration here, never a wire-format change.
 */

import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  PI_JUDGE_VERDICT_KIND,
  PI_JUDGE_VERDICT_VERSION,
  piJudgeEntrySchema,
} from "./shared/pi-entry";
import { JudgeCard } from "./client/judge-badge";

export default function contribute(client: PluginClientContext) {
  return client.addTimelineRenderer({
    kind: PI_JUDGE_VERDICT_KIND,
    version: PI_JUDGE_VERDICT_VERSION,
    schema: piJudgeEntrySchema,
    Component: JudgeCard,
  });
}
