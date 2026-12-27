/**
 * Offline suite for the pure JudgeCard view model (client/judge-view.ts) —
 * the render rules extracted from the RN component so they can be tested
 * without a React Native runtime. Covers kind styling (incl. unknown-kind
 * fallback), note/hint selection, risk tiers, compact/wide clipping,
 * surrogate-safe clipping, and the accessibility label.
 *
 * Run: node test/judge-view.mjs
 */

import { createJiti } from "jiti";
import { createHarness } from "./harness.mjs";

const jiti = createJiti(import.meta.url);
const { judgeViewModel, styleForKind, riskTier, noteFor, hintFor } =
  await jiti.import("../client/judge-view.ts");

const { check, finish } = createHarness();
const wide = { compact: false, truncated: false };
const compact = { compact: true, truncated: false };

// kind styling: all four kinds + prototype-key fallback
check(
  "allow style",
  styleForKind("allow").glyph === "✓" && styleForKind("allow").label === "ALLOW",
);
check(
  "deny style",
  styleForKind("deny").glyph === "✗" && styleForKind("deny").colorKey === "statusDanger",
);
check(
  "defer style",
  styleForKind("defer").glyph === "→" && styleForKind("defer").label === "DEFER",
);
check(
  "observe style",
  styleForKind("observe").glyph === "•" && styleForKind("observe").colorKey === "accent",
);
check("unknown kind falls back to observe", styleForKind("constructor").label === "OBSERVE");
check("unknown kind falls back to observe (2)", styleForKind("bogus").glyph === "•");

// note selection: deny prefers reason, others summary; blank falls through
check(
  "deny prefers reason",
  noteFor({ kind: "deny", command: "x", reason: "  rm -rf /  ", summary: "s" }) === "rm -rf /",
);
check(
  "deny blank reason falls to summary",
  noteFor({ kind: "deny", command: "x", reason: "  ", summary: "s" }) === "s",
);
check("allow uses summary", noteFor({ kind: "allow", command: "x", summary: "s" }) === "s");
check("no note when neither present", noteFor({ kind: "allow", command: "x" }) === null);

// hints
check("defer hint", hintFor("defer") === "you decide");
check("observe hint", hintFor("observe") === "verdict is data — the ask is still yours");
check("allow has no hint", hintFor("allow") === null);
check("deny has no hint", hintFor("deny") === null);
check(
  "non-string reason ignored",
  noteFor({ kind: "deny", command: "x", reason: 42, summary: "s" }) === "s",
);
check(
  "allow carrying a reason still uses summary",
  noteFor({ kind: "allow", command: "x", reason: "r", summary: "s" }) === "s",
);

// risk tiers
check(
  "critical/high are danger",
  riskTier("critical") === "danger" && riskTier("HIGH") === "danger",
);
check("medium is warning", riskTier("medium") === "warning");
check("low/none are success", riskTier("low") === "success" && riskTier("none") === "success");
check(
  "unknown/absent risk is muted",
  riskTier("weird") === "muted" && riskTier(null) === "muted" && riskTier(undefined) === "muted",
);

// view model: clipping, flattening, risk default, accessibility label
{
  const v = judgeViewModel(
    { kind: "deny", command: "rm  -rf\n/tmp", reason: "dangerous", risk: "high" },
    wide,
  );
  check("command is whitespace-flattened", v.command === "rm -rf /tmp");
  check("risk label passes through", v.risk === "high" && v.riskTier === "danger");
  check(
    "accessibility label composes",
    v.accessibilityLabel === "pi-judge verdict: deny, risk high. dangerous. Command: rm -rf /tmp",
    v.accessibilityLabel,
  );
}
{
  const v = judgeViewModel({ kind: "allow", command: "x".repeat(200) }, compact);
  check(
    "compact clips command at 80 + ellipsis",
    v.command.length === 81 && v.command.endsWith("…"),
  );
  const w = judgeViewModel({ kind: "allow", command: "x".repeat(200) }, wide);
  check("wide clips command at 140 + ellipsis", w.command.length === 141);
  const empty = judgeViewModel({ kind: "allow", command: "   " }, wide);
  check("blank command renders placeholder", empty.command === "(no command text)");
  check(
    "missing risk renders ?",
    judgeViewModel({ kind: "allow", command: "ls" }, wide).risk === "?",
  );
}
// exact boundaries: length == max gets no ellipsis
check(
  "exactly 80 compact is not clipped",
  judgeViewModel({ kind: "allow", command: "x".repeat(80) }, compact).command === "x".repeat(80),
);
check(
  "exactly 140 wide is not clipped",
  judgeViewModel({ kind: "allow", command: "x".repeat(140) }, wide).command === "x".repeat(140),
);
// labelNote >200 clipped surrogate-safely (high surrogate at index 199)
{
  const v = judgeViewModel(
    { kind: "allow", command: "ls", summary: "a".repeat(199) + "\u{1f600}" + "b".repeat(50) },
    wide,
  );
  check(
    "labelNote drops straddling surrogate at 200",
    v.labelNote === "a".repeat(199) + "…",
    `len=${v.labelNote?.length}`,
  );
}
// unknown kind through the full view model: style falls back, raw kind in label
{
  const v = judgeViewModel({ kind: "bogus", command: "ls" }, wide);
  check(
    "unknown kind view model falls back",
    v.style.label === "OBSERVE" &&
      v.accessibilityLabel.startsWith("pi-judge verdict: bogus, risk ?"),
  );
}
{
  // Surrogate straddle at the 80-char compact boundary: emoji high surrogate
  // at index 79 must be dropped, not split into a lone surrogate.
  const v = judgeViewModel(
    { kind: "allow", command: "a".repeat(79) + "\u{1f600}" + "b".repeat(50) },
    compact,
  );
  check(
    "clip drops straddling surrogate pair",
    v.command === "a".repeat(79) + "…",
    `len=${v.command.length}`,
  );
  const t = judgeViewModel({ kind: "allow", command: "ls" }, { compact: false, truncated: true });
  check(
    "truncated flag surfaces in accessibility label",
    t.accessibilityLabel.endsWith(" Row truncated."),
  );
}

finish("judge-view tests: all passed");
