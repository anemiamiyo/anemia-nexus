import type { BlindSpot, CallRecord, DependencyRecord } from '../model.js';
import {
  MANDATORY_CODE_MISS_REASONS,
  MANDATORY_STYLE_MISS_REASONS,
  isMultiRootCandidate,
  normalizeMissReason,
  reasonDetail,
  type MissReason,
} from './reasons.js';

export interface BlindSpotInput {
  dependencies: readonly DependencyRecord[];
  calls: readonly CallRecord[];
  dynamicImports: number;
  styleFiles: number;
  styleUnresolvedReasons: Readonly<Record<string, number>>;
  filesIgnored: number;
  filesSkippedBySize: number;
  filesFailed: readonly string[];
  unmappedSymbols: number;
  symbolCountByPath: ReadonlyMap<string, number>;
  /** Project-relative `.vue` paths scanned in this root. */
  vueFiles: readonly string[];
}

function sumSymbols(
  files: ReadonlySet<string>,
  symbolCountByPath: ReadonlyMap<string, number>,
): number | null {
  if (files.size === 0) return 0;
  let total = 0;
  let known = false;
  for (const file of files) {
    const count = symbolCountByPath.get(file);
    if (count === undefined) continue;
    known = true;
    total += count;
  }
  return known ? total : null;
}

function sampleFiles(files: Iterable<string>, limit = 10): string[] {
  const output: string[] = [];
  for (const file of files) {
    if (output.includes(file)) continue;
    output.push(file);
    if (output.length >= limit) break;
  }
  return output.sort();
}

function make(input: Omit<BlindSpot, 'sample'> & { sample: Iterable<string> }): BlindSpot {
  return { ...input, sample: sampleFiles(input.sample) };
}

function detailSuffix(reasons: readonly string[]): string {
  const details = [
    ...new Set(reasons.map((reason) => reasonDetail(reason)).filter(Boolean)),
  ].sort();
  return details.length === 0 ? '' : ` (producer reasons: ${details.join(', ')})`;
}

/** Hints for a mandatory class that produced no relation in this build. */
const ZERO_HINTS: Record<MissReason, string> = {
  'dynamic-import': 'nex deps <file> --explain  # inspect dynamic-import rows',
  'dynamic-path': 'nex deps --type style <file> --reverse  # then inspect template/asset paths',
  reflection: 'nex deps --type call <symbol>  # inspect eval/Function/call/apply callees',
  'runtime-registration':
    'nex deps <file> --explain  # global component/directive/app.use registrations are not resolved',
  'string-key': 'nex deps --type call <symbol>  # inspect obj[key]() call sites',
  'di-container': 'nex deps --type call <symbol>  # provide()/inject() calls are not resolved',
  'event-bus': 'nex deps --type call <symbol>  # bus.on/emit/subscribe handlers are not resolved',
  'framework-convention':
    'nex deps <file>  # auto-imports / conventional routing are not modeled; check framework config',
  'out-of-scope':
    'nex deps <file> --explain  # inspect unresolvedReason; see docs/24 known limitations',
  ignored: 'nex doctor  # print the effective ignore baseline and include rules',
  'analysis-failed': 'nex doctor  # inspect filesFailed and rebuild after fixing the read error',
  mapping: 'nex symbol <symbolId>  # check mappingQuality and identity evidence',
  'package-boundary': 'nex status --roots all  # verify the target root is indexed, then rebuild',
  unknown:
    'nex deps <file> --explain  # inspect unresolvedReason/specifier; report the code if it should be classified',
};

function zeroSpot(category: BlindSpot['category'], reason: MissReason, note: string): BlindSpot {
  return make({
    category,
    missReason: reason,
    affectedFiles: 0,
    potentiallyAffectedSymbols: 0,
    estimateMethod: `${note}; the class is reported explicitly so its absence is not read as coverage`,
    manualCheckHint: ZERO_HINTS[reason],
    sample: [],
    sourceQuery: category === 'style' ? 'nex deps --type style <file> --reverse' : 'nex status',
  });
}

/**
 * Four-category blind-spot registry (docs/08-relations.md §8.2).
 *
 * ANX-B03/A16: every emitted `missReason` is normalized to the documented
 * enum, and every mandatory class (runtime registration, string-key lookup,
 * dependency injection, event bus, framework conventions, ...) is present even
 * when no relation of that class was detected in this build (`affectedFiles:
 * 0`). Producer-specific codes stay visible inside `estimateMethod`.
 */
export function buildBlindSpots(input: BlindSpotInput): BlindSpot[] {
  const output: BlindSpot[] = [];
  const emitted = new Set<MissReason>();

  const pushCode = (spot: BlindSpot): void => {
    output.push(spot);
    emitted.add(normalizeMissReason(spot.missReason));
  };

  const dynamicFiles = new Set(
    input.dependencies
      .filter((dependency) => dependency.depType === 'dynamic-import')
      .map((dependency) => dependency.sourceFile),
  );
  pushCode(
    make({
      category: 'code',
      missReason: 'dynamic-import',
      affectedFiles: dynamicFiles.size,
      potentiallyAffectedSymbols: sumSymbols(dynamicFiles, input.symbolCountByPath),
      estimateMethod:
        'sum of indexed declarations in files that contain a dynamic import; the import target itself is not resolved as certain',
      manualCheckHint: 'nex deps <file> --explain  # inspect dynamic-import rows',
      sample: dynamicFiles,
      sourceQuery: 'nex deps --type file <file>',
    }),
  );

  // Unresolved dependencies grouped by canonical reason instead of one bucket
  // named after the implementation detail (docs/08 §8.1.3, ANX-A16).
  const unresolvedDeps = input.dependencies.filter(
    (dependency) =>
      dependency.relationClass !== 'certain' &&
      dependency.depType !== 'dynamic-import' &&
      !dependency.depType.startsWith('style-') &&
      !isMultiRootCandidate(dependency),
  );
  const depsByReason = new Map<MissReason, DependencyRecord[]>();
  for (const dependency of unresolvedDeps) {
    const reason = normalizeMissReason(dependency.unresolvedReason);
    const list = depsByReason.get(reason) ?? [];
    list.push(dependency);
    depsByReason.set(reason, list);
  }
  for (const reason of [...depsByReason.keys()].sort()) {
    const subset = depsByReason.get(reason) as DependencyRecord[];
    const files = new Set(subset.map((dependency) => dependency.sourceFile));
    pushCode(
      make({
        category: 'code',
        missReason: reason,
        affectedFiles: files.size,
        potentiallyAffectedSymbols: sumSymbols(files, input.symbolCountByPath),
        estimateMethod:
          `sum of indexed declarations in files with an unresolved import; the missing target is not counted` +
          detailSuffix(subset.map((dependency) => dependency.unresolvedReason ?? '')),
        manualCheckHint: 'nex deps <file> --explain  # read unresolvedReason and specifier',
        sample: files,
        sourceQuery: 'nex deps --type file <file>',
      }),
    );
  }

  // Unresolved calls grouped by canonical reason (ANX-B03): this is where
  // provide/inject, event-bus, runtime-registration and reflection surface.
  const unresolvedCalls = input.calls.filter((call) => call.resolution === 'unresolved');
  const callsByReason = new Map<MissReason, CallRecord[]>();
  for (const call of unresolvedCalls) {
    const reason = normalizeMissReason(call.unresolvedReason);
    const list = callsByReason.get(reason) ?? [];
    list.push(call);
    callsByReason.set(reason, list);
  }
  for (const reason of [...callsByReason.keys()].sort()) {
    const subset = callsByReason.get(reason) as CallRecord[];
    const files = new Set(subset.map((call) => call.callerFile));
    pushCode(
      make({
        category: 'code',
        missReason: reason,
        affectedFiles: files.size,
        potentiallyAffectedSymbols: sumSymbols(files, input.symbolCountByPath),
        estimateMethod:
          'sum of indexed declarations in caller files; the callee symbol set cannot be bounded without runtime information' +
          detailSuffix(subset.map((call) => call.unresolvedReason ?? '')),
        manualCheckHint: ZERO_HINTS[reason],
        sample: files,
        sourceQuery: 'nex deps --type call <symbol>',
      }),
    );
  }

  const vueFiles = new Set(input.vueFiles);
  pushCode(
    make({
      category: 'code',
      missReason: 'out-of-scope',
      affectedFiles: vueFiles.size,
      potentiallyAffectedSymbols: null,
      estimateMethod:
        'Vue template expressions are not analyzed; the callee set reachable only from templates cannot be bounded',
      manualCheckHint:
        'nex deps --type call <symbol>  # covers TS/TSX and Vue <script>/<script setup> only; inspect nex references for template call sites',
      sample: vueFiles,
      sourceQuery: 'nex deps --type call <symbol>',
    }),
  );

  for (const reason of MANDATORY_CODE_MISS_REASONS) {
    if (emitted.has(reason)) continue;
    pushCode(zeroSpot('code', reason, `no ${reason} relation was detected in this build`));
  }

  // Style side (docs/08 §8.2): unresolved at-rules are grouped by canonical
  // reason; mandatory classes are always present.
  const styleUnresolved = input.dependencies.filter(
    (dependency) =>
      dependency.depType.startsWith('style-') && dependency.relationClass === 'dynamic-unresolved',
  );
  const styleByReason = new Map<MissReason, DependencyRecord[]>();
  for (const dependency of styleUnresolved) {
    const reason = normalizeMissReason(dependency.unresolvedReason);
    const list = styleByReason.get(reason) ?? [];
    list.push(dependency);
    styleByReason.set(reason, list);
  }
  for (const reason of [...styleByReason.keys()].sort()) {
    const subset = styleByReason.get(reason) as DependencyRecord[];
    const files = new Set(subset.map((dependency) => dependency.sourceFile));
    output.push(
      make({
        category: 'style',
        missReason: reason,
        affectedFiles: files.size,
        potentiallyAffectedSymbols: null,
        estimateMethod:
          `style files do not own symbols; use affectedFiles and the reverse style query` +
          detailSuffix(subset.map((dependency) => dependency.unresolvedReason ?? '')),
        manualCheckHint: 'nex deps --type style <file> --reverse  # inspect the unresolved at-rule',
        sample: files,
        sourceQuery: 'nex deps --type style <file> --reverse',
      }),
    );
  }
  for (const reason of MANDATORY_STYLE_MISS_REASONS) {
    if ([...styleByReason.keys()].includes(reason)) continue;
    output.push(
      zeroSpot(
        'style',
        reason,
        `no style relation of class ${reason} was detected (${input.styleFiles} style files scanned)`,
      ),
    );
  }

  // Multi-root side: real cross-root attempts plus out-of-root relative
  // imports from either chain (ts-ast and vue-script now agree, ANX-B09).
  const multiRoot = input.dependencies.filter(
    (dependency) => isMultiRootCandidate(dependency) && dependency.relationClass !== 'certain',
  );
  if (multiRoot.length === 0) {
    output.push(
      make({
        category: 'multi-root',
        missReason: 'package-boundary',
        affectedFiles: 0,
        potentiallyAffectedSymbols: 0,
        estimateMethod: 'no cross-root edge was attempted in this build',
        manualCheckHint: 'nex deps <file> --explain  # crossRootEdges section',
        sample: [],
        sourceQuery: 'nex deps <file>',
      }),
    );
  } else {
    const files = new Set(multiRoot.map((dependency) => dependency.sourceFile));
    output.push(
      make({
        category: 'multi-root',
        missReason: 'package-boundary',
        affectedFiles: files.size,
        potentiallyAffectedSymbols: null,
        estimateMethod:
          'target root is not expanded by design (5.7); symbol impact requires the target root index' +
          detailSuffix(multiRoot.map((dependency) => dependency.unresolvedReason ?? '')),
        manualCheckHint:
          'nex status --roots all  # verify the target root is indexed; relative imports cannot cross roots (docs/20 #30)',
        sample: files,
        sourceQuery: 'nex deps <file> --explain',
      }),
    );
  }

  if (input.filesIgnored > 0) {
    output.push(
      make({
        category: 'coverage',
        missReason: 'ignored',
        affectedFiles: input.filesIgnored,
        potentiallyAffectedSymbols: null,
        estimateMethod:
          'ignored files are never opened; no symbol upper bound is computed in Phase 04',
        manualCheckHint: 'nex doctor  # print the effective ignore baseline and include rules',
        sample: [],
        sourceQuery: 'nex status',
      }),
    );
  }
  if (input.filesSkippedBySize > 0) {
    output.push(
      make({
        category: 'coverage',
        missReason: 'unknown',
        affectedFiles: input.filesSkippedBySize,
        potentiallyAffectedSymbols: null,
        estimateMethod:
          'files above the size limit are not parsed; declarations are unknown (producer reason: skipped-size)',
        manualCheckHint: 'nex doctor  # files-over-size are reported from the manifest',
        sample: [],
        sourceQuery: 'nex status',
      }),
    );
  }
  if (input.filesFailed.length > 0) {
    output.push(
      make({
        category: 'coverage',
        missReason: 'analysis-failed',
        affectedFiles: input.filesFailed.length,
        potentiallyAffectedSymbols: null,
        estimateMethod:
          'failed files have no parsed declarations; the count is the affected-file count',
        manualCheckHint:
          'nex doctor  # inspect filesFailed and rebuild after fixing the read error',
        sample: input.filesFailed,
        sourceQuery: 'nex status',
      }),
    );
  }
  if (input.unmappedSymbols > 0) {
    output.push(
      make({
        category: 'coverage',
        missReason: 'mapping',
        affectedFiles: 0,
        potentiallyAffectedSymbols: input.unmappedSymbols,
        estimateMethod: 'symbols whose engine mapping did not reach exact/structural quality',
        manualCheckHint: 'nex symbol <symbolId>  # check mappingQuality and identity evidence',
        sample: [],
        sourceQuery: 'nex symbol <symbolId>',
      }),
    );
  }

  output.sort((left, right) => {
    if (left.category !== right.category) return left.category < right.category ? -1 : 1;
    if (left.missReason !== right.missReason) return left.missReason < right.missReason ? -1 : 1;
    return 0;
  });
  return output;
}
