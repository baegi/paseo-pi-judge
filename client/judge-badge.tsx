/**
 * Judge verdict card — the renderer registered for `pi-judge-verdict` rows.
 *
 * Mirrors the pi TUI's verdict line (allow ✓ green / deny ✗ red / defer → yellow
 * / observe • accent) as a compact, colour-coded timeline card instead of a raw
 * JSON dump. Colours come from the live theme's `statusSuccess` / `statusDanger`
 * / `statusWarning` / `accent` roles, so the badge follows the user's palette.
 *
 * Rows arrive already validated: the daemon filters session entries to the
 * `pi-judge` customType, checks the verdict against pi-judge's contract
 * (`isJudgeEntryData`), and the client host validates the full envelope
 * against `piJudgeEntrySchema` before this component renders. The verdict type
 * is imported from pi-judge itself (type-only — erased at bundle time).
 *
 * All view-model decisions live in judge-view.ts (pure, tested); this file
 * only maps the view model onto theme colors and React Native primitives.
 */

import { Text, View } from "react-native";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import type { PiJudgeEntry } from "../shared/pi-entry";
import { judgeViewModel, type RiskTier } from "./judge-view";

const RISK_COLOR_KEY: Record<
  RiskTier,
  "statusDanger" | "statusWarning" | "statusSuccess" | "foregroundMuted"
> = {
  danger: "statusDanger",
  warning: "statusWarning",
  success: "statusSuccess",
  muted: "foregroundMuted",
};

export function JudgeCard({ item, theme, layout }: PluginTimelineItemProps<PiJudgeEntry>) {
  const view = judgeViewModel(item.data.verdict, {
    compact: layout.compact || layout.platform !== "web",
    truncated: item.data.truncated === true,
  });
  const verdictColor = theme.colors[view.style.colorKey];

  const s = {
    card: {
      backgroundColor: theme.colors.surface1,
      borderTopWidth: 1,
      borderBottomWidth: 1,
      borderRightWidth: 1,
      borderLeftWidth: 3,
      borderTopColor: theme.colors.border,
      borderBottomColor: theme.colors.border,
      borderRightColor: theme.colors.border,
      borderTopLeftRadius: 8,
      borderBottomLeftRadius: 8,
      borderTopRightRadius: 8,
      borderBottomRightRadius: 8,
      paddingVertical: 8,
      paddingHorizontal: 10,
      gap: 5,
      marginVertical: 4,
      // The verdict color carries the left edge; the other sides stay neutral
      // so the accent reads as a spine, not a full outline. Set per-side (not
      // a borderColor shorthand + override) so RN style resolution is explicit.
      borderLeftColor: verdictColor,
    },
    head: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 6,
      flexWrap: "wrap" as const,
    },
    verdict: {
      color: verdictColor,
      fontSize: theme.fontSize?.base ?? 13,
      fontWeight: "700" as const,
    },
    pill: {
      backgroundColor: theme.colors.surface2,
      borderRadius: 999,
      paddingHorizontal: 7,
      paddingVertical: 2,
    },
    pillText: { fontSize: theme.fontSize?.sm ?? 11, fontWeight: "600" as const },
    note: { color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 13 },
    command: {
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize?.code ?? 12,
    },
    hint: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 11 },
  };

  return (
    <View style={s.card} accessible accessibilityLabel={view.accessibilityLabel}>
      <View style={s.head}>
        <Text style={s.verdict}>
          {view.style.glyph} {view.style.label}
        </Text>
        <View style={s.pill}>
          <Text style={[s.pillText, { color: theme.colors[RISK_COLOR_KEY[view.riskTier]] }]}>
            risk: {view.risk}
          </Text>
        </View>
        {view.truncated ? <Text style={s.hint}>truncated</Text> : null}
      </View>

      {view.note ? <Text style={s.note}>{view.note}</Text> : null}

      <Text style={s.command}>{view.command}</Text>

      {view.hint ? <Text style={s.hint}>{view.hint}</Text> : null}
    </View>
  );
}
