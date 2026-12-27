/**
 * Pure render logic for the judge verdict card — no React Native imports,
 * so the view-model rules (kind styling, note/hint selection, clipping,
 * risk tiers, accessibility label) are unit-testable via jiti. The
 * component in judge-badge.tsx only maps this view model onto theme
 * colors and RN primitives.
 */

import type { JudgeEntryData } from "pi-judge/entry";
import { clipSurrogateSafe } from "../shared/text";

type JudgeEntryKind = JudgeEntryData["kind"];

export interface KindStyle {
  /** Theme color key resolved at render time. */
  colorKey: "statusSuccess" | "statusDanger" | "statusWarning" | "accent";
  glyph: string;
  label: string;
}

const KIND_STYLE: Record<JudgeEntryKind, KindStyle> = {
  allow: { colorKey: "statusSuccess", glyph: "✓", label: "ALLOW" },
  deny: { colorKey: "statusDanger", glyph: "✗", label: "DENY" },
  defer: { colorKey: "statusWarning", glyph: "→", label: "DEFER" },
  observe: { colorKey: "accent", glyph: "•", label: "OBSERVE" },
};

/** Fall back if host validation ever renders an unknown kind instead of
 *  dropping the row; KIND_STYLE is exhaustive over the typed kinds. */
export function styleForKind(kind: JudgeEntryData["kind"]): KindStyle {
  // hasOwnProperty guard, not `??`: `KIND_STYLE["constructor"]` resolves
  // through Object.prototype and is truthy.
  return Object.prototype.hasOwnProperty.call(KIND_STYLE, kind)
    ? KIND_STYLE[kind]
    : KIND_STYLE.observe;
}

export type RiskTier = "danger" | "warning" | "success" | "muted";

const RISK_TIER: Record<string, RiskTier> = {
  critical: "danger",
  high: "danger",
  medium: "warning",
  // "none" is pi-judge's zero-side-effect tier (pure inspection); it shares
  // the safe band with "low" — the pill text carries the exact level.
  low: "success",
  none: "success",
};

/** Risk severity → pill color tier. Unknown/absent risk stays muted. */
export function riskTier(risk: string | null | undefined): RiskTier {
  return RISK_TIER[(risk ?? "").toLowerCase()] ?? "muted";
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return "(no command text)";
  return flat.length > max ? `${clipSurrogateSafe(flat, max)}…` : flat;
}

/** Secondary line: a deny shows its reason; everything else its summary. */
export function noteFor(data: JudgeEntryData): string | null {
  if (data.kind === "deny" && typeof data.reason === "string" && data.reason.trim()) {
    return data.reason.trim();
  }
  return typeof data.summary === "string" && data.summary.trim() ? data.summary.trim() : null;
}

export function hintFor(kind: JudgeEntryData["kind"]): string | null {
  if (kind === "defer") return "you decide";
  if (kind === "observe") return "verdict is data — the ask is still yours";
  return null;
}

export interface JudgeViewModel {
  style: KindStyle;
  note: string | null;
  hint: string | null;
  command: string;
  risk: string;
  riskTier: RiskTier;
  truncated: boolean;
  labelNote: string | null;
  accessibilityLabel: string;
}

export function judgeViewModel(
  data: JudgeEntryData,
  options: { compact: boolean; truncated: boolean },
): JudgeViewModel {
  const note = noteFor(data);
  const command = clip(
    typeof data.command === "string" ? data.command : "",
    options.compact ? 80 : 140,
  );
  const risk = typeof data.risk === "string" && data.risk ? data.risk : "?";
  // Screen-reader label: cap the free-text note so long judge reasons don't
  // make the label unwieldy.
  const labelNote = note ? (note.length > 200 ? `${clipSurrogateSafe(note, 200)}…` : note) : null;
  return {
    style: styleForKind(data.kind),
    note,
    hint: hintFor(data.kind),
    command,
    risk,
    riskTier: riskTier(risk),
    truncated: options.truncated,
    labelNote,
    accessibilityLabel: `pi-judge verdict: ${data.kind}, risk ${risk}.${
      labelNote ? ` ${labelNote}.` : ""
    } Command: ${command}${options.truncated ? " Row truncated." : ""}`,
  };
}
