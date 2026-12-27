/**
 * Daemon-side entry: wire Paseo agent lifecycle hooks to the
 * {@link PiTimelineService} that watches pi session files, resolves each
 * pi-judge verdict to its Paseo agent, and appends it to that agent's
 * timeline as a plugin row.
 *
 * This plugin surfaces one entry kind only: `pi-judge` verdicts (written by
 * the pi-judge extension via `pi.appendEntry`). The generic
 * session watcher stays entry-type agnostic; the pi-judge filter and the
 * contract validation (`isJudgeEntryData` from pi-judge's `./entry` leaf
 * module) happen in the service, before anything is appended.
 *
 * `PaseoApi` is only handed to plugins inside hook/handler contexts, so the
 * hooks below are the service's sole source of the API handle — never its
 * trigger. See server/timeline-service.ts.
 */

import type { PluginServerContext, PluginHookContext } from "@getpaseo/plugin/server";
import { PiTimelineService } from "./server/timeline-service";

export default function contribute(server: PluginServerContext) {
  const log = (line: string) => console.warn(`[paseo-pi-judge] ${line}`);
  const service = new PiTimelineService({ log });

  // Turn hooks fire for every agent on every active daemon; they only need
  // to re-capture the (possibly disposed) scoped API handle and ensure the
  // watcher is running.
  const captureOnly = async (_event: unknown, context: PluginHookContext) => {
    service.capture(context.paseo);
  };
  // Open/create hooks additionally refresh the resolution index: agents can
  // appear after plugin load (restored after a daemon restart, or newly
  // created), changing which pi session maps to which agent.
  const captureAndRefresh = async (_event: unknown, context: PluginHookContext) => {
    service.capture(context.paseo);
    await service.refresh();
  };

  const unhookTurnBefore = server.addHook("agent.turn.before", captureOnly);
  const unhookTurn = server.addHook("agent.turn.after", captureOnly);
  const unhookOpen = server.addHook("agent.open.before", captureAndRefresh);
  const unhookCreate = server.addHook("agent.create.after", captureAndRefresh);

  return () => {
    unhookTurnBefore();
    unhookTurn();
    unhookOpen();
    unhookCreate();
    service.stop();
  };
}
