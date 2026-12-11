import type { DependencyRecord } from '../model.js';

/**
 * Canonical `missReason` registry (ANX-A16, docs/08-relations.md §8.1.3).
 *
 * The graph layer must emit only these stable codes so machine consumers can
 * switch on them across commands and releases. Analysis-specific detail (for
 * example `package-boundary:root-not-indexed` or a style resolver's
 * `sass-builtin`) is preserved in `estimateMethod` / `manualCheckHint`, not in
 * the enum itself.
 */
export const MISS_REASONS = [
  'dynamic-import',
  'dynamic-path',
  'reflection',
  'runtime-registration',
  'string-key',
  'di-container',
  'event-bus',
  'framework-convention',
  'out-of-scope',
  'ignored',
  'analysis-failed',
  'mapping',
  'package-boundary',
  'unknown',
] as const;

export type MissReason = (typeof MISS_REASONS)[number];

const MISS_REASON_SET: ReadonlySet<string> = new Set(MISS_REASONS);

export function isMissReason(value: string): value is MissReason {
  return MISS_REASON_SET.has(value);
}

/**
 * Legacy / implementation-specific codes mapped onto the canonical enum.
 * `unmapped-project-symbol` is the ANX-A16 offender produced by
 * `index/mapping.ts` (outside this round's write scope); normalizing here keeps
 * graph output stable while that producer is migrated.
 */
const MISS_REASON_ALIASES: Readonly<Record<string, MissReason>> = {
  'unmapped-project-symbol': 'mapping',
  'unmapped-symbol': 'mapping',
  'unresolved-dependency': 'out-of-scope',
  'unresolved-call': 'unknown',
  'unresolved-symbol': 'unknown',
  'dynamic-callee': 'string-key',
  'dynamic-call-target': 'string-key',
  eval: 'reflection',
  'target-not-covered': 'out-of-scope',
  'target-not-scanned': 'out-of-scope',
  'outside-root': 'package-boundary',
  'not-found': 'unknown',
  'skipped-size': 'unknown',
  // Style resolver reasons (graph/style.ts).
  'sass-builtin': 'framework-convention',
  'alias-unresolved': 'framework-convention',
  'external-package': 'out-of-scope',
  'external-url': 'out-of-scope',
  empty: 'unknown',
  'css-modules': 'framework-convention',
};

/** Normalize any producer code to the documented enum (never throws). */
export function normalizeMissReason(reason: string | null | undefined): MissReason {
  if (reason === null || reason === undefined || reason === '') return 'unknown';
  if (isMissReason(reason)) return reason;
  return MISS_REASON_ALIASES[reason] ?? 'unknown';
}

/** Preserve the original detail for the human-facing estimation text. */
export function reasonDetail(reason: string | null | undefined): string | null {
  if (reason === null || reason === undefined || reason === '') return null;
  return isMissReason(reason) ? null : reason;
}

/**
 * False-negative classes that the blind-spot inventory must always cover
 * (docs/08-relations.md §8.2 "代码侧"). A class with no detected relation is
 * still emitted with `affectedFiles: 0` so its absence is explicit rather than
 * silently indistinguishable from "not analyzed".
 */
export const MANDATORY_CODE_MISS_REASONS: readonly MissReason[] = [
  'dynamic-import',
  'dynamic-path',
  'reflection',
  'runtime-registration',
  'string-key',
  'di-container',
  'event-bus',
  'framework-convention',
  'out-of-scope',
];

export const MANDATORY_STYLE_MISS_REASONS: readonly MissReason[] = [
  'dynamic-path',
  'framework-convention',
  'unknown',
];

/**
 * Classify an external callee as a documented dynamic-relation class
 * (ANX-B03). Only used when the callee resolves outside the index — a project
 * function with the same name keeps its normal call edge.
 */
export function frameworkCalleeReason(callee: {
  identifier: string | null;
  property: string | null;
  receiverName: string | null;
}): MissReason | null {
  const identifier = callee.identifier;
  if (identifier === 'provide' || identifier === 'inject') return 'di-container';
  if (identifier === 'eval' || identifier === 'Function') return 'reflection';
  const property = callee.property;
  if (property === null) return null;
  if (property === 'on' || property === 'off' || property === 'once' || property === 'emit') {
    return 'event-bus';
  }
  if (
    property === 'addListener' ||
    property === 'removeListener' ||
    property === 'subscribe' ||
    property === 'unsubscribe'
  ) {
    return 'event-bus';
  }
  if (property === 'component' || property === 'use' || property === 'mixin') {
    // Runtime registration on an application/global object (`app.component`,
    // `app.use`, `Vue.mixin`). Receiver names keep this narrow; any callee that
    // resolved inside the project never reaches this helper.
    const receiver = callee.receiverName;
    if (receiver !== null && /^(app|application|vue|Vue)$/.test(receiver)) {
      return 'runtime-registration';
    }
  }
  return null;
}

/** Multi-root candidates: a real cross-root attempt or an out-of-root relative. */
export function isMultiRootCandidate(dependency: DependencyRecord): boolean {
  return dependency.isCrossRoot || dependency.unresolvedReason === 'outside-root';
}
