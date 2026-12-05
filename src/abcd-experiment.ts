// A/B/C/D CPU-stage experiment (factory test branch only; off by default).
//
// Every inline invocation still races the normal per-UTC-minute sync gate, so
// only gate winners reach a cut and every cut is a gate winner. The cut is
// chosen once, after the gate claim and before any state read, and is recorded
// on the invocation root span only. Queue mode and an absent/off env value keep
// the unchanged path: no randomness, no span access, no cut.
//
// Two generations share this module:
//   - v1 (`ABCD_EXPERIMENT=1`): four cuts A/B/C/D, tag `inline-v1`.
//   - v2 (exact `ABCD_EXPERIMENT=2`): six cuts A/B/C2/C/D/D_no_fts, tag
//     `inline-v2`. The tag is always written explicitly so v1 and v2 spans can
//     never be aggregated together by accident.

export type AbcdCut = "A" | "B" | "C2" | "C" | "D" | "D_no_fts";

// Attribute tag identifying the v1 experiment generation (low cardinality).
export const ABCD_EXPERIMENT_TAG = "inline-v1";
// Attribute tag identifying the v2 experiment generation (low cardinality).
export const ABCD_EXPERIMENT_TAG_V2 = "inline-v2";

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

// Resolve the experiment generation. Only inline mode is eligible. Values are
// the build-normalized runtime values: strict "1" is v1 and exact "2" is v2.
// Anything else (absent, "", "0", " 2 ", "true") is off.
export function getAbcdVersion(mode: "inline" | "queue", value: string | undefined): "1" | "2" | undefined {
  if (mode !== "inline") return undefined;
  if (value === "1") return "1";
  if (value === "2") return "2";
  return undefined;
}

// Only inline mode with a recognized generation enables the experiment. The
// gate claim is enforced by call placement (consulted only after the gate is
// won).
export function isAbcdExperimentEnabled(ingestMode: "inline" | "queue", value: string | undefined): boolean {
  return getAbcdVersion(ingestMode, value) !== undefined;
}

// Map a generation to its root-span tag.
export function abcdExperimentTag(version: "1" | "2"): string {
  return version === "2" ? ABCD_EXPERIMENT_TAG_V2 : ABCD_EXPERIMENT_TAG;
}

// Records the chosen cut (experiment tag + cut). Attribute computation only;
// isTraced never decides whether a cut runs.
export function annotateAbcdCut(span: AbcdSpan | undefined, cut: AbcdCut, tag: string): void {
  if (!span || !span.isTraced || !tag) return;
  span.setAttribute("nd.abcd_experiment", tag);
  span.setAttribute("nd.abcd_cut", cut);
}

// Records where the invocation actually went (A/B/C2/C/D/D_no_fts,
// state_recovery, failed). The tag is accepted explicitly so callers can never
// emit a path without first establishing the generation.
export function annotateAbcdPath(span: AbcdSpan | undefined, path: string, tag: string): void {
  if (!span || !span.isTraced || !tag) return;
  span.setAttribute("nd.abcd_path", path);
}
