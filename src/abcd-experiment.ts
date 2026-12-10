// A/B/C/D CPU-stage experiment (factory test branch only; off by default).
//
// Every inline invocation still races the normal per-UTC-minute sync gate, so
// only gate winners reach a cut and every cut is a gate winner. The cut is
// chosen once, after the gate claim and before any state read, and is recorded
// on the invocation root span only. Queue mode and an absent/off env value keep
// the unchanged path: no randomness, no span access, no cut.
//
// Three generations share this module:
//   - v1 (`ABCD_EXPERIMENT=1`): four cuts A/B/C/D, tag `inline-v1`.
//   - v2 (exact `ABCD_EXPERIMENT=2`): six cuts A/B/C2/C/D/D_no_fts, tag
//     `inline-v2`. The tag is always written explicitly so v1 and v2 spans can
//     never be aggregated together by accident.
//   - v3 (exact `ABCD_EXPERIMENT=3`): twelve cuts, tag `inline-v3`, chosen by a
//     single 4-byte draw whose last byte selects one of sixteen equal slots.
// Queue mode with `3` only records the `queue-v3` observation tag: no draw and
// no short-circuit.

export type AbcdCut = "A" | "B" | "C2" | "C" | "D" | "D_no_fts";

// Inline v3 cuts. The eleven non-D cuts each own exactly one picker slot; the
// remaining five slots all select the real D path (5/16, no rejection).
export type AbcdCutV3 =
  | "A"
  | "B_state_prelease"
  | "B_lease_acquire"
  | "B"
  | "C2_fetch_decode"
  | "C2_split"
  | "C2_guid_extract"
  | "C2_feed_dedupe"
  | "C2_existing_query"
  | "C2"
  | "C"
  | "D";

// The C-side cuts are the ones that must short-circuit inside `syncRss` after
// the real RSS prefix has run. They all suppress failure diagnostics and the
// outer `persistSyncFailure`, and return the C-compatible synthetic result.
export type AbcdCutC2Side =
  | "C2_fetch_decode"
  | "C2_split"
  | "C2_guid_extract"
  | "C2_feed_dedupe"
  | "C2_existing_query"
  | "C2"
  | "C";

export type AbcdVersion = "1" | "2" | "3";

// Attribute tag identifying each experiment generation (low cardinality).
export const ABCD_EXPERIMENT_TAG = "inline-v1";
export const ABCD_EXPERIMENT_TAG_V2 = "inline-v2";
export const ABCD_EXPERIMENT_TAG_V3 = "inline-v3";
// Observation-only tag for queue mode with `ABCD_EXPERIMENT=3`; no cut is drawn.
export const ABCD_EXPERIMENT_TAG_QUEUE_V3 = "queue-v3";

// The pinned @cloudflare/workers-types release predates the documented
// `getActiveSpan` runtime method, so declare it here to annotate the root span
// without a type escape.
declare global {
  interface Tracing {
    getActiveSpan(): Span | undefined;
  }
}

// Minimal structural view of a Span attribute writer, so this module stays
// usable outside the Workers type environment.
export interface AbcdSpan {
  readonly isTraced: boolean;
  setAttribute(key: string, value: string): void;
}

// Pure mapping. The caller masks the random byte with & 3 (0..3); any other
// input uses only its low two bits, so 4 -> A, 7 -> D, 255 -> D.
export function pickAbcdCut(byte: number): AbcdCut {
  switch (byte & 3) {
    case 0:
      return "A";
    case 1:
      return "B";
    case 2:
      return "C";
    default:
      return "D";
  }
}

// v2 bounded mapping: bytes 0..251 map through `% 6` to the six v2 cuts, and
// 252..255 are rejection markers (each valid remainder has exactly 42
// pre-images). Inputs outside a byte range are treated as a rejection too, so a
// malformed sampler can never invent a cut.
const ABCD_CUT_V2_ORDER: readonly AbcdCut[] = ["A", "B", "C2", "C", "D", "D_no_fts"];
export function pickAbcdCutV2(byte: number): AbcdCut | null {
  if (!Number.isInteger(byte) || byte < 0 || byte > 255) return null;
  if (byte >= 252) return null;
  return ABCD_CUT_V2_ORDER[byte % 6] ?? null;
}

// Bounded multi-byte picker: take the first accepted byte in order; if all
// bytes are rejects (including an empty input) fall back to D. The caller owns
// the single 4-byte RNG read; this helper stays pure and fixture-testable.
export function pickAbcdCutV2FromBytes(bytes: readonly number[]): AbcdCut {
  for (const byte of bytes) {
    const cut = pickAbcdCutV2(byte);
    if (cut !== null) return cut;
  }
  return "D";
}

// v3 sixteen-slot map. Slots 0..10 each carry one non-D cut (1/16 each); slots
// 11..15 all select D (5/16). Total is exactly 16/16, so there is no rejection
// and no bias toward any non-D cut.
export const ABCD_CUT_V3_SLOTS: readonly AbcdCutV3[] = [
  "A",
  "B_state_prelease",
  "B_lease_acquire",
  "B",
  "C2_fetch_decode",
  "C2_split",
  "C2_guid_extract",
  "C2_feed_dedupe",
  "C2_existing_query",
  "C2",
  "C",
  "D",
  "D",
  "D",
  "D",
  "D"
];

// v3 picker. The caller performs one 4-byte draw; the first three bytes are
// ignored and the last byte's low four bits choose the slot. A missing or
// non-integer last byte falls back to D (the real path), never an invented cut.
export function pickAbcdCutV3FromBytes(bytes: readonly number[]): AbcdCutV3 {
  const last = bytes[3];
  if (typeof last !== "number" || !Number.isInteger(last)) return "D";
  return ABCD_CUT_V3_SLOTS[last & 15] ?? "D";
}

// Resolve the experiment generation with the v3 precedence: exact "3", exact
// "2", then a trimmed "1" (legacy whitespace tolerance). Anything else is off.
// Only inline mode is eligible; queue never resolves a cut generation.
export function getAbcdVersion(mode: "inline" | "queue", value: string | undefined): AbcdVersion | undefined {
  if (mode !== "inline") return undefined;
  if (value === "3") return "3";
  if (value === "2") return "2";
  if ((value ?? "").trim() === "1") return "1";
  return undefined;
}

// Only inline mode with a recognized generation enables the experiment. The
// gate claim is enforced by call placement (consulted only after the gate is
// won).
export function isAbcdExperimentEnabled(ingestMode: "inline" | "queue", value: string | undefined): boolean {
  return getAbcdVersion(ingestMode, value) !== undefined;
}

// Queue-mode observation tag. Queue never draws a cut or short-circuits; it
// only records that the deployed build carries the v3 experiment so queue-mode
// spans can be separated from inline-v3 in analysis.
export function getAbcdQueueObservationTag(mode: "inline" | "queue", value: string | undefined): string | undefined {
  return mode === "queue" && value === "3" ? ABCD_EXPERIMENT_TAG_QUEUE_V3 : undefined;
}

// Map a generation to its root-span tag.
export function abcdExperimentTag(version: AbcdVersion): string {
  if (version === "3") return ABCD_EXPERIMENT_TAG_V3;
  return version === "2" ? ABCD_EXPERIMENT_TAG_V2 : ABCD_EXPERIMENT_TAG;
}

// True for the C-side cuts that must return the synthetic result and suppress
// failure diagnostics.
export function isAbcdC2SideCut(cut: string | undefined): cut is AbcdCutC2Side {
  return cut === "C2_fetch_decode"
    || cut === "C2_split"
    || cut === "C2_guid_extract"
    || cut === "C2_feed_dedupe"
    || cut === "C2_existing_query"
    || cut === "C2"
    || cut === "C";
}

// Records the chosen cut (experiment tag + cut). Attribute computation only;
// isTraced never decides whether a cut runs.
export function annotateAbcdCut(span: AbcdSpan | undefined, cut: AbcdCut | AbcdCutV3, tag: string): void {
  if (!span || !span.isTraced || !tag) return;
  span.setAttribute("nd.abcd_experiment", tag);
  span.setAttribute("nd.abcd_cut", cut);
}

// Records only the generation tag, used for the queue-mode observation and for
// v3 gate losers (which carry a tag but no cut).
export function annotateAbcdExperiment(span: AbcdSpan | undefined, tag: string): void {
  if (!span || !span.isTraced || !tag) return;
  span.setAttribute("nd.abcd_experiment", tag);
}

// Records where the invocation actually went (A/B/C2/C/D/D_no_fts,
// state_recovery, failed). The tag is accepted explicitly so callers can never
// emit a path without first establishing the generation.
export function annotateAbcdPath(span: AbcdSpan | undefined, path: string, tag: string): void {
  if (!span || !span.isTraced || !tag) return;
  span.setAttribute("nd.abcd_path", path);
}

// Nested-stage recording lives in ./abcd-stages.ts (fixed three-attribute
// bitmap); this module only owns the cut selection and annotation contract.
