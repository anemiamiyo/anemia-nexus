import { sha256Base32, sha256Hex } from '../util/hash.js';
import { stableStringify } from '../util/stable-json.js';
import { ANALYZER_VERSION, VUE_COMPILER_SFC_VERSION, VUE_PROJECTOR_VERSION } from './analyzer.js';
import {
  BUILTIN_IGNORE_DIRS,
  BUILTIN_IGNORE_FILES,
  BUILTIN_IGNORE_GLOBS,
} from '../config/builtin.js';

export { SCHEMA_VERSION } from '../store/schema.js';

export interface BuildFingerprintFields {
  filesHash: string;
  configHash: string;
  /**
   * Content hash of the root tsconfig (Phase 06). Path aliases, `include`,
   * `references` and compiler options live here, so a tsconfig change must
   * change the fingerprint (docs/12-indexing.md 12.1).
   */
  tsconfigHash: string;
  /**
   * Content hash of the root `package.json` plus the workspace lockfile
   * (ANX-A01). Dependency/export changes alter external symbol resolution and
   * cross-package edges, so they must change the fingerprint
   * (docs/12-indexing.md 12.1).
   */
  packageHash?: string;
  /**
   * Fingerprint-only ignore hash: the effective ignore rules plus the built-in
   * baseline (ANX-A12, docs/12-indexing.md 12.5). Kept separate from the
   * human-readable `manifest.ignoreHash`, which stays config-only.
   */
  ignoreHash?: string;
  /**
   * SFC projector implementation version (ANX-A10). Every `.vue` projection and
   * coordinate translation depends on it, so it is a fingerprint input even
   * when `analyzerVersion` is unchanged (docs/12-indexing.md 12.1). Defaults to
   * `VUE_PROJECTOR_VERSION`; callers may pass an explicit value.
   */
  projectorVersion?: string;
  /** `@vue/compiler-sfc` version (ANX-A10); same invalidation rule. */
  compilerSfcVersion?: string;
  schemaVersion: number;
  /**
   * Analyzer version tuple. Also carries the Vue projector / SFC compiler
   * versions so `classifyRootChanges` (which compares this tuple) turns a
   * toolchain upgrade into a full rebuild (ANX-A10).
   */
  analyzerVersion: typeof ANALYZER_VERSION;
  /**
   * @deprecated Removed from the canonical input by ANX-A13: docs/05 §5.8 and
   * docs/12 §12.1 require a root-set change to invalidate only the affected
   * roots, so it must not skew the per-root fingerprint of untouched roots.
   * Kept as an accepted-but-ignored field for source compatibility with
   * `index/build.ts`; the workspace-level `rootSetHash` still lives in the
   * workspace manifest and `doctor`.
   */
  rootSetHash?: string;
  nodeVersion: string;
  sqliteVersion: string;
  platform: string;
  degraded: string[];
}

/**
 * `buildFingerprint = "bf_" + base32(sha256(canonical input))[0..20]`
 * (docs/05-data-model.md 5.11). `builtAt` and `gitCommit` are never inputs.
 *
 * ANX-A13 canonical choice: the workspace root set is **not** a per-root
 * fingerprint input. docs/12 §12.1 says a root-set change invalidates only the
 * affected roots; hashing the root set here would make untouched roots differ
 * from a from-scratch build over the new root set (violating the 12.2
 * incremental/full equivalence gate).
 */
export function computeBuildFingerprint(fields: BuildFingerprintFields): string {
  const canonical = stableStringify({
    filesHash: fields.filesHash,
    configHash: fields.configHash,
    tsconfigHash: fields.tsconfigHash,
    packageHash: fields.packageHash ?? '',
    ignoreHash: fields.ignoreHash ?? '',
    projectorVersion: fields.projectorVersion ?? VUE_PROJECTOR_VERSION,
    compilerSfcVersion: fields.compilerSfcVersion ?? VUE_COMPILER_SFC_VERSION,
    schemaVersion: fields.schemaVersion,
    analyzerVersion: fields.analyzerVersion,
    nodeVersion: fields.nodeVersion,
    sqliteVersion: fields.sqliteVersion,
    platform: fields.platform,
    degraded: [...fields.degraded].sort(),
  });
  return `bf_${sha256Base32(canonical, 20)}`;
}

/**
 * Fingerprint input for the ignore boundary: the effective (config-merged)
 * rules plus the built-in baseline. A tool upgrade that changes the built-in
 * baseline must invalidate existing indexes (docs/12-indexing.md 12.5).
 */
export function computeIgnoreFingerprintHash(effectiveIgnoreHash: string): string {
  return sha256Hex(
    stableStringify({
      effectiveIgnoreHash,
      dirs: [...BUILTIN_IGNORE_DIRS].sort(),
      files: [...BUILTIN_IGNORE_FILES].sort(),
      globs: [...BUILTIN_IGNORE_GLOBS].sort(),
    }),
  );
}

export interface RootSetEntry {
  rootId: string;
  rootPath: string;
  packageName: string | null;
  configHash: string;
}

export function computeRootSetHash(entries: readonly RootSetEntry[]): string {
  const canonical = [...entries]
    .sort((left, right) => (left.rootId < right.rootId ? -1 : left.rootId > right.rootId ? 1 : 0))
    .map((entry) => ({
      rootId: entry.rootId,
      rootPath: entry.rootPath,
      packageName: entry.packageName,
      configHash: entry.configHash,
    }));
  return sha256Hex(stableStringify(canonical));
}

export function platformId(): string {
  return `${process.platform}-${process.arch}`;
}
