import fs from 'node:fs';
import path from 'node:path';

import ts from 'typescript';

import { databasePath, manifestPath, readManifest } from '../store/manifest.js';
import type { RootManifest } from '../store/manifest.js';
import { readCommittedFiles, type RootChangePlan } from './invalidation.js';
import { readPreviousIdentities } from '../store/commit.js';
import { contentHash } from '../util/hash.js';
import { toPosix } from '../util/paths.js';
import {
  detectFileFastPath,
  isFastPathCandidatePath,
  type FastPathDecision,
  type FastPathReasonCode,
  type PreviousSymbolIds,
} from './fastpath.js';
import { readScipIndex, runScipIndex, type ScipDocument, type ScipIndexData } from './scip.js';

/**
 * Runtime half of the experimental narrow file fast path. It owns the
 * derived-data cache (`.nexus/cache/fastpath/<rootId>/`, docs/12-indexing.md
 * 12.3.4: disposable, never authoritative) and the single-file SCIP run.
 *
 * Correctness rule: nothing here may change the index if it cannot be proven
 * equivalent. Every failure returns a reason code and the caller rebuilds the
 * root with the existing full pipeline.
 */

export const FASTPATH_SNAPSHOT_VERSION = 1;
/** Refuse to cache/read snapshots above this size; the fast path then falls back. */
export const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;

export interface FastPathSnapshot {
  kind: 'nexus-file-fastpath-snapshot';
  version: number;
  rootId: string;
  buildId: string;
  buildFingerprint: string;
  filesHash: string;
  configHash: string;
  tsconfigHash: string;
  rootSetHash: string;
  /** path → sourceHash for every TS/TSX file of the build. */
  fileHashes: Record<string, string>;
  /** Fast-path candidate sources only (`.ts` / `.tsx`, never `.d.ts`/`.vue`). */
  sources: Record<string, string>;
  metadata: ScipIndexData['metadata'];
  /** Normalized (root-prefixed, POSIX) TS SCIP documents of the build. */
  documents: ScipDocument[];
}

export function fastPathCachePath(projectRoot: string, rootId: string): string {
  return path.join(projectRoot, '.nexus', 'cache', 'fastpath', rootId, 'snapshot.json');
}

export function readFastPathSnapshot(input: {
  projectRoot: string;
  rootId: string;
}): FastPathSnapshot | null {
  const file = fastPathCachePath(input.projectRoot, input.rootId);
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    return null;
  }
  if (size > MAX_SNAPSHOT_BYTES) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<FastPathSnapshot>;
    if (
      parsed.kind !== 'nexus-file-fastpath-snapshot' ||
      parsed.version !== FASTPATH_SNAPSHOT_VERSION ||
      typeof parsed.rootId !== 'string' ||
      typeof parsed.buildId !== 'string' ||
      typeof parsed.filesHash !== 'string' ||
      typeof parsed.buildFingerprint !== 'string' ||
      typeof parsed.configHash !== 'string' ||
      typeof parsed.tsconfigHash !== 'string' ||
      typeof parsed.rootSetHash !== 'string' ||
      typeof parsed.fileHashes !== 'object' ||
      parsed.fileHashes === null ||
      typeof parsed.sources !== 'object' ||
      parsed.sources === null ||
      typeof parsed.metadata !== 'object' ||
      parsed.metadata === null ||
      !Array.isArray(parsed.documents)
    ) {
      return null;
    }
    return parsed as FastPathSnapshot;
  } catch {
    return null;
  }
}

export interface WriteSnapshotInput {
  projectRoot: string;
  rootId: string;
  manifest: RootManifest;
  metadata: ScipIndexData['metadata'];
  documents: readonly ScipDocument[];
  /** `(project-relative path, sourceHash, absolutePath)` for every scanned file. */
  files: ReadonlyArray<{ path: string; sourceHash: string; absolutePath: string }>;
}

export interface WriteSnapshotResult {
  written: boolean;
  reason: string | null;
  bytes: number;
}

/**
 * Writes the disposable snapshot used by the next fast-path attempt. Only
 * called when the experimental flag is on; never throws into the build.
 */
export function writeFastPathSnapshot(input: WriteSnapshotInput): WriteSnapshotResult {
  const fileHashes: Record<string, string> = {};
  const sources: Record<string, string> = {};
  for (const file of input.files) {
    fileHashes[file.path] = file.sourceHash;
    if (!isFastPathCandidatePath(file.path)) continue;
    let text: string;
    try {
      text = fs.readFileSync(file.absolutePath, 'utf8');
    } catch {
      return { written: false, reason: 'source-unreadable', bytes: 0 };
    }
    if (contentHash(text) !== file.sourceHash) {
      return { written: false, reason: 'source-hash-mismatch', bytes: 0 };
    }
    sources[file.path] = text;
  }
  const payload: FastPathSnapshot = {
    kind: 'nexus-file-fastpath-snapshot',
    version: FASTPATH_SNAPSHOT_VERSION,
    rootId: input.rootId,
    buildId: input.manifest.buildId,
    buildFingerprint: input.manifest.buildFingerprint,
    filesHash: input.manifest.filesHash,
    configHash: input.manifest.configHash,
    tsconfigHash: input.manifest.tsconfigHash ?? '',
    rootSetHash: input.manifest.rootSetHash,
    fileHashes,
    sources,
    metadata: input.metadata,
    documents: [...input.documents],
  };
  const serialized = JSON.stringify(payload);
  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (bytes > MAX_SNAPSHOT_BYTES) {
    removeFastPathSnapshot(input.projectRoot, input.rootId);
    return { written: false, reason: 'snapshot-too-large', bytes };
  }
  const file = fastPathCachePath(input.projectRoot, input.rootId);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, serialized, 'utf8');
    fs.renameSync(tmp, file);
    return { written: true, reason: null, bytes };
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best effort
    }
    return {
      written: false,
      reason: error instanceof Error ? error.message : String(error),
      bytes,
    };
  }
}

export function removeFastPathSnapshot(projectRoot: string, rootId: string): void {
  try {
    fs.rmSync(fastPathCachePath(projectRoot, rootId), { force: true });
  } catch {
    // cache is disposable
  }
}

/* ------------------------------------------------------------------------- */
/* Eligibility evaluation                                                     */
/* ------------------------------------------------------------------------- */

export interface EvaluateFastPathInput {
  projectRoot: string;
  rootId: string;
  rootPath: string;
  rootSetHash: string;
  configHash: string;
  tsconfigHash: string;
  changePlan: RootChangePlan | null;
  mode: 'full' | 'incremental';
  /** True when the root has at least one `.vue` file. */
  hasVueFiles: boolean;
  previousSymbolIds: PreviousSymbolIds;
}

export type FastPathEvaluation =
  | {
      status: 'eligible';
      snapshot: FastPathSnapshot;
      changedPath: string;
      absolutePath: string;
      newText: string;
      oldDecision: null;
    }
  | {
      status: 'ineligible';
      reasonCode: FastPathReasonCode;
      detail: string;
      changedPath: string | null;
    };

function ineligible(
  reasonCode: FastPathReasonCode,
  detail: string,
  changedPath: string | null = null,
): FastPathEvaluation {
  return { status: 'ineligible', reasonCode, detail, changedPath };
}

/**
 * The cheap half of the fast path: validate the previous build state, recover
 * the previous source text from the disposable snapshot, and ask the pure
 * detector. Runs no analysis and writes nothing.
 */
export function evaluateFastPath(input: EvaluateFastPathInput): FastPathEvaluation {
  if (input.mode !== 'incremental') {
    return ineligible('not-a-single-file', 'build mode is not incremental');
  }
  const plan = input.changePlan;
  if (plan === null) return ineligible('not-a-single-file', 'no change plan');
  if (plan.mode !== 'incremental') {
    return ineligible('not-a-single-file', `change plan mode is ${plan.mode}`);
  }
  if (plan.files.length > 1) {
    return ineligible('not-a-single-file', `${plan.files.length} files changed`);
  }
  const change = plan.files[0];
  if (change === undefined) return ineligible('not-a-single-file', 'no changed file');
  if (change.kind === 'added') return ineligible('file-added', 'file was added', change.path);
  if (change.kind === 'deleted') return ineligible('file-deleted', 'file was deleted', change.path);
  if (change.kind === 'renamed') return ineligible('file-renamed', 'file was renamed', change.path);
  if (change.kind !== 'modified') {
    return ineligible(
      'not-a-single-file',
      `unsupported change kind ${String(change.kind)}`,
      change.path,
    );
  }
  const changedPath = change.path;
  if (changedPath.endsWith('.vue')) {
    // The per-condition `.vue` rules (template/style/custom block/macro/script
    // top level) live in `fastpath.ts` and are unit-tested. At runtime any
    // `.vue` edit is refused here: the SFC shadow SCIP is per-build, so a
    // script-body change cannot be re-analysed without the whole shadow
    // program (see docs/24-implementation-status.md §24.4).
    return ineligible(
      'vue-scip-full-required',
      '.vue changes require the full-SFC SCIP',
      changedPath,
    );
  }
  if (input.hasVueFiles) {
    // v1: a Vue root needs the per-build shadow SCIP (its symbol strings embed
    // the shadow token), so no part of a Vue root is fast-pathed.
    return ineligible(
      'vue-root-requires-shadow-program',
      'root contains .vue files; the Vue shadow SCIP is per-build',
      changedPath,
    );
  }
  if (!isFastPathCandidatePath(changedPath)) {
    return ineligible(
      'unsupported-file-type',
      `${changedPath} is not a supported file type`,
      changedPath,
    );
  }

  const manifestResult = readManifest(manifestPath(input.projectRoot, input.rootId));
  const manifest = manifestResult.manifest;
  if (manifest === null) {
    return ineligible('old-build-not-committed', 'no previous manifest', changedPath);
  }
  if (manifest.buildId === '' || manifest.buildFingerprint === '') {
    return ineligible(
      'old-build-not-committed',
      'previous manifest has no committed build',
      changedPath,
    );
  }
  const committed = readCommittedFiles(input.projectRoot, input.rootId);
  if (committed === null) {
    return ineligible('old-build-not-committed', 'no committed build row in index.db', changedPath);
  }
  if (committed.buildId !== manifest.buildId) {
    return ineligible(
      'old-build-not-committed',
      `index.db committed build ${committed.buildId} != manifest ${manifest.buildId}`,
      changedPath,
    );
  }
  if (manifest.rootSetHash !== input.rootSetHash) {
    return ineligible('old-build-mismatch', 'rootSetHash changed', changedPath);
  }
  if (manifest.configHash !== input.configHash) {
    return ineligible('old-build-mismatch', 'configHash changed', changedPath);
  }
  if ((manifest.tsconfigHash ?? '') !== input.tsconfigHash) {
    return ineligible('old-build-mismatch', 'tsconfigHash changed', changedPath);
  }
  if (manifest.coverage.hashCollisions > 0) {
    return ineligible(
      'identity-collisions',
      'previous build has symbol id collisions; positional suffixes are not re-derivable',
      changedPath,
    );
  }

  const snapshot = readFastPathSnapshot({ projectRoot: input.projectRoot, rootId: input.rootId });
  if (snapshot === null) {
    return ineligible('old-content-unavailable', 'no usable fast-path snapshot', changedPath);
  }
  if (
    snapshot.rootId !== input.rootId ||
    snapshot.buildId !== manifest.buildId ||
    snapshot.filesHash !== manifest.filesHash
  ) {
    return ineligible('source-cache-mismatch', 'snapshot belongs to another build', changedPath);
  }
  const oldSourceHash = committed.files.get(changedPath) ?? snapshot.fileHashes[changedPath];
  if (oldSourceHash === undefined) {
    return ineligible(
      'source-cache-mismatch',
      'previous build has no source hash for the file',
      changedPath,
    );
  }
  const oldText = snapshot.sources[changedPath] ?? null;
  if (oldText === null) {
    return ineligible('old-content-unavailable', 'previous source text is not cached', changedPath);
  }

  const absolutePath = path.join(input.projectRoot, changedPath);
  let newText: string;
  try {
    newText = fs.readFileSync(absolutePath, 'utf8');
  } catch {
    return ineligible('new-source-parse-error', 'changed file could not be read', changedPath);
  }

  const decision: FastPathDecision = detectFileFastPath({
    path: changedPath,
    rootId: input.rootId,
    oldText,
    newText,
    previousSymbolIds: input.previousSymbolIds,
    expectedOldSourceHash: oldSourceHash,
  });
  if (!decision.eligible) {
    return ineligible(decision.reasonCode ?? 'fastpath-error', decision.detail, changedPath);
  }
  return {
    status: 'eligible',
    snapshot,
    changedPath,
    absolutePath,
    newText,
    oldDecision: null,
  };
}

export function previousSymbolIdsFor(projectRoot: string, rootId: string): PreviousSymbolIds {
  const map = new Map<string, string>();
  const previous = readPreviousIdentities(databasePath(projectRoot, rootId));
  for (const [locator, row] of previous) map.set(locator, row.symbolId);
  return map;
}

/* ------------------------------------------------------------------------- */
/* Single-file SCIP                                                           */
/* ------------------------------------------------------------------------- */

const INHERITED_OPTIONS = [
  'target',
  'module',
  'moduleResolution',
  'jsx',
  'lib',
  'strict',
  'noImplicitAny',
  'strictNullChecks',
  'strictFunctionTypes',
  'strictBindCallApply',
  'strictPropertyInitialization',
  'noImplicitThis',
  'alwaysStrict',
  'paths',
  'types',
  'esModuleInterop',
  'allowSyntheticDefaultImports',
  'resolveJsonModule',
  'isolatedModules',
  'verbatimModuleSyntax',
  'moduleDetection',
  'useDefineForClassFields',
  'experimentalDecorators',
  'emitDecoratorMetadata',
  'downlevelIteration',
  'allowJs',
  'checkJs',
  'noUncheckedIndexedAccess',
  'exactOptionalPropertyTypes',
  'noImplicitOverride',
  'preserveConstEnums',
  'allowImportingTsExtensions',
  'customConditions',
] as const;

function libEntryToOptionName(entry: unknown): unknown {
  if (typeof entry !== 'string') return entry;
  const base = path.basename(entry);
  if (!base.startsWith('lib.') || !base.endsWith('.d.ts')) return entry;
  return base.slice('lib.'.length, -'.d.ts'.length);
}

/**
 * Serializes the real tsconfig options for a temp tsconfig that lives outside
 * the root: every path-bearing option is made absolute against the root so
 * resolution matches the real project.
 */
export function fastPathCompilerOptions(
  options: ts.CompilerOptions,
  rootAbsolutePath: string,
): Record<string, unknown> {
  const source = options as Record<string, unknown>;
  const output: Record<string, unknown> = {};
  for (const key of INHERITED_OPTIONS) {
    const value = source[key];
    if (value === undefined || value === null) continue;
    output[key] = value;
  }
  if (Array.isArray(output.lib)) output.lib = output.lib.map(libEntryToOptionName);
  for (const [key, enumObject] of [
    ['target', ts.ScriptTarget],
    ['module', ts.ModuleKind],
    ['moduleResolution', ts.ModuleResolutionKind],
    ['jsx', ts.JsxEmit],
    ['moduleDetection', ts.ModuleDetectionKind],
  ] as const) {
    const value = output[key];
    if (typeof value === 'number') {
      const name = (enumObject as Record<number, string>)[value];
      if (name !== undefined) output[key] = name;
    }
  }
  const baseUrl = typeof source.baseUrl === 'string' ? source.baseUrl : undefined;
  if (baseUrl !== undefined) output.baseUrl = path.resolve(rootAbsolutePath, baseUrl);
  else if (output.paths !== undefined) output.baseUrl = rootAbsolutePath;
  const typeRoots = source.typeRoots;
  if (Array.isArray(typeRoots)) {
    output.typeRoots = typeRoots.map((entry) => path.resolve(rootAbsolutePath, String(entry)));
  }
  output.noEmit = true;
  output.skipLibCheck = true;
  delete output.declaration;
  delete output.declarationMap;
  delete output.composite;
  delete output.incremental;
  delete output.tsBuildInfoFile;
  return output;
}

export interface SingleFileScipResult {
  document: ScipDocument;
  durationMs: number;
  tsconfigPath: string;
  indexPath: string;
}

/**
 * Files from the root scan that may contribute ambient/global declarations to
 * the single-file program (ANX-A02). Declaration files are passed separately
 * from the tsconfig; this picks up ordinary `.ts`/`.tsx` modules that contain
 * `declare global`, `declare module` or a top-level `declare` statement, e.g.
 * `src/env.ts` with `declare global { var NEXUS_MAGIC: number }`.
 *
 * Deterministic: candidates are sorted by project path, read-only, bounded by
 * `maxFiles` and a total byte cap. Files are already ignore-filtered because
 * they come from the root scan. The caller's guard still refuses the fast path
 * if this heuristic misses something.
 */
export interface AmbientContextFile {
  path: string;
  absolutePath: string;
  language: string;
}

const AMBIENT_MAX_BYTES = 4 * 1024 * 1024;

function hasAmbientDeclaration(text: string): boolean {
  return (
    /declare\s+global\b/.test(text) ||
    /declare\s+module\b/.test(text) ||
    /(^|\n)[ \t]*declare\s+/.test(text)
  );
}

export function collectAmbientContextFiles(
  files: readonly AmbientContextFile[],
  maxFiles = 256,
): string[] {
  const candidates = files
    .filter(
      (file) => (file.language === 'ts' || file.language === 'tsx') && !file.path.endsWith('.d.ts'),
    )
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const selected: string[] = [];
  let totalBytes = 0;
  for (const file of candidates) {
    if (selected.length >= maxFiles || totalBytes >= AMBIENT_MAX_BYTES) break;
    let text: string;
    try {
      text = fs.readFileSync(file.absolutePath, 'utf8');
    } catch {
      continue;
    }
    if (!hasAmbientDeclaration(text)) continue;
    selected.push(path.resolve(file.absolutePath));
    totalBytes += Buffer.byteLength(text, 'utf8');
  }
  return selected;
}

/**
 * Indexes exactly one file with scip-typescript (same `--cwd`, same package
 * root and same compiler options as the full run). `ProjectIndexer` only
 * indexes the tsconfig `files` list, so the produced document covers the
 * changed file alone; symbol strings are path/package based and — verified by
 * the caller's `scip-document-mismatch` guard — identical to a full run.
 */
export async function runSingleFileScip(input: {
  projectRoot: string;
  rootAbsolutePath: string;
  absoluteFilePath: string;
  compilerOptions: ts.CompilerOptions;
  tmpDir: string;
  /**
   * Declaration files from the root tsconfig (ANX-A02). They provide ambient
   * globals/global augmentations that the changed file may reference without
   * importing them; leaving them out makes the single-file program resolve
   * differently from the full program.
   */
  declarationFiles?: readonly string[];
}): Promise<SingleFileScipResult> {
  fs.mkdirSync(input.tmpDir, { recursive: true });
  const tsconfigPath = path.join(input.tmpDir, 'fastpath-tsconfig.json');
  const files = [
    path.resolve(input.absoluteFilePath),
    ...(input.declarationFiles ?? []).map((file) => path.resolve(file)),
  ];
  const tsconfig = {
    compilerOptions: fastPathCompilerOptions(input.compilerOptions, input.rootAbsolutePath),
    files: [...new Set(files)],
    include: [],
  };
  fs.writeFileSync(tsconfigPath, `${JSON.stringify(tsconfig, null, 2)}\n`, 'utf8');
  const indexPath = path.join(input.tmpDir, 'fastpath-index.scip');
  const run = await runScipIndex({
    projectRoot: input.projectRoot,
    rootPath: input.rootAbsolutePath,
    outputPath: indexPath,
    tsconfigPath,
  });
  const index = readScipIndex(run.indexPath);
  const documents = index.documents;
  const target = documents.find(
    (document) =>
      path.resolve(input.rootAbsolutePath, document.path) === path.resolve(input.absoluteFilePath),
  );
  if (target === undefined) {
    throw new Error(
      `single-file SCIP produced no document for ${toPosix(input.absoluteFilePath)} (documents: ${documents
        .map((document) => document.path)
        .join(', ')})`,
    );
  }
  return { document: target, durationMs: run.durationMs, tsconfigPath, indexPath };
}

/* ------------------------------------------------------------------------- */
/* Document guard                                                             */
/* ------------------------------------------------------------------------- */

function isLocalScipSymbol(symbol: string): boolean {
  return symbol === '' || symbol.startsWith('local ') || symbol.startsWith('typeLiteral');
}

export function projectDefinitionSymbols(document: ScipDocument): string[] {
  const symbols: string[] = [];
  for (const occurrence of document.occurrences) {
    if ((occurrence.symbolRoles & 1) === 0) continue;
    if (isLocalScipSymbol(occurrence.symbol)) continue;
    symbols.push(occurrence.symbol);
  }
  return symbols.sort();
}

/**
 * A body-only edit may add/remove local symbols but must not change the set of
 * project definition symbols of the file. A mismatch means the single-file
 * program resolved the file differently from the full program, so the fast path
 * must fall back instead of writing a different index.
 *
 * ANX-A02 guard tightening:
 * - an occurrence with the empty symbol means the single-file program could not
 *   resolve that identifier (ambient global, type-root, etc.) and the full
 *   program may resolve it to a different target;
 * - a `local N` / `typeLiteralN` *reference* with no matching definition in the
 *   fresh document is an unresolved identifier (the full program may resolve
 *   it to a project or ambient symbol), not a legitimate function-body local.
 *
 * Both cases refuse the fast path (reason=scip-document-mismatch upstream)
 * instead of writing a potentially inequivalent index.
 */
export function scipDocumentMatches(
  oldDocument: ScipDocument,
  freshDocument: ScipDocument,
): boolean {
  const localDefinitions = new Set<string>();
  for (const occurrence of freshDocument.occurrences) {
    if (occurrence.symbol === '') return false;
    if ((occurrence.symbolRoles & 1) !== 0) localDefinitions.add(occurrence.symbol);
  }
  for (const occurrence of freshDocument.occurrences) {
    if ((occurrence.symbolRoles & 1) !== 0) continue;
    if (!isLocalScipSymbol(occurrence.symbol)) continue;
    if (!localDefinitions.has(occurrence.symbol)) return false;
  }
  const before = projectDefinitionSymbols(oldDocument);
  const after = projectDefinitionSymbols(freshDocument);
  if (before.length !== after.length) return false;
  for (let index = 0; index < before.length; index += 1) {
    if (before[index] !== after[index]) return false;
  }
  return true;
}
