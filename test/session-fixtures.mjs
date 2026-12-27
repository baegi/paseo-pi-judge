/** Shared pi session-file fixtures for the watcher/service suites. */

import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";

export const SESSION_ID = "01a284d7-1234-4abc-9def-0123456789ab";
export const CWD = "/home/dev/proj";
export const ENTRY_TIME = "2026-12-17T16:31:18.313Z";

export function headerLine(id = SESSION_ID, extra = {}) {
  return JSON.stringify({ type: "session", id, cwd: CWD, ...extra });
}

export function customLine(customType, data, extra = {}) {
  return JSON.stringify({
    type: "custom",
    id: `entry-${Math.random().toString(36).slice(2, 10)}`,
    customType,
    data,
    timestamp: ENTRY_TIME,
    ...extra,
  });
}

/** Fresh temp agent dir with a sessions/<slug> subdir. `tmpRoot` is the
 *  caller-owned .tmp-test directory; `prefix` keeps suites' dirs distinct. */
export function makeAgentDir(tmpRoot, prefix, label) {
  const dir = mkdtempSync(join(tmpRoot, `${prefix}-${label}-`));
  mkdirSync(join(dir, "sessions", "--home-dev-proj--"), { recursive: true });
  return dir;
}
