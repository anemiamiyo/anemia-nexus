/**
 * Evidence tests for release-audit findings agent-A (ANX-A*).
 *
 * These tests are audit evidence, not product tests: each one asserts the
 * *actual* behaviour that the finding describes (so the suite stays green and
 * the divergence is executable). Findings that assert the documented behaviour
 * live in docs/release-audit/findings/agent-A.md.
 *
 * Only this file is new; no production source is modified.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import {
  buildWorkspace,
  loadConfig,
  runInit,
  verifyIncrementalEquivalence,
  type BuildProgressEvent,
} from 'anemia-core';
import { classifyRootChanges } from '../../../../packages/core/src/index/invalidation.js';
import { assignIdentities, locatorKey } from '../../../../packages/core/src/index/mapping.js';
import { readTsconfig } from '../../../../packages/core/src/discovery/tsconfig.js';
import { IgnoreMatcher } from '../../../../packages/core/src/discovery/ignore.js';
import { scanFiles } from '../../../../packages/core/src/discovery/scan.js';
import { manifestPath, readManifest } from '../../../../packages/core/src/store/manifest.js';
import type { DeclarationRecord } from '../../../../packages/core/src/model.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
const SAND = fs.mkdtempSync(path.join(os.tmpdir(), 'anx-audit-a-'));
const created: string[] = [];

afterAll(() => {
  delete process.env.NEXUS_FILE_FASTPATH;
  for (const dir of created) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
  try {
    fs.rmSync(SAND, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function tempDir(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${label}-`));
  created.push(dir);
  return dir;
}

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

function copyFixture(fixture: string, label: string): string {
  const dir = tempDir(label);
  fs.cpSync(path.join(REPO_ROOT, 'fixtures', fixture), dir, { recursive: true });
  fs.rmSync(path.join(dir, '.nexus'), { recursive: true, force: true });
  return dir;
}

async function initAndBuild(directory: string): Promise<Awaited<ReturnType<typeof buildWorkspace>>> {
  await runInit({
    projectRoot: directory,
    roots: 'all',
    writeConfig: true,
    yes: true,
    nonInteractive: true,
    skipTypecheck: true,
  });
  const loaded = await loadConfig({ projectRoot: directory });
  return buildWorkspace({ projectRoot: directory, loadedConfig: loaded });
}

async function update(
  directory: string,
): Promise<{ result: Awaited<ReturnType<typeof buildWorkspace>>; events: BuildProgressEvent[] }> {
  const loaded = await loadConfig({ projectRoot: directory });
  const events: BuildProgressEvent[] = [];
  const result = await buildWorkspace({
    projectRoot: directory,
    loadedConfig: loaded,
    mode: 'update',
    onProgress: (event) => events.push(event),
  });
  return { result, events };
}

function makeDeclaration(overrides: Partial<DeclarationRecord> = {}): DeclarationRecord {
  return {
    rootId: 'root',
    path: 'src/a.ts',
    name: 'sum',
    nameChain: 'sum',
    kind: 'fn',
    startLine: 5,
    startCol: 0,
    startOffset: 50,
    endLine: 8,
    endCol: 1,
    endOffset: 120,
    nameLine: 5,
    nameCol: 9,
    signature: 'function sum(a: number, b: number): number',
    structuralFingerprint: 'structural-one',
    containerLocatorKey: '',
    overloadOrdinal: 0,
    isExported: true,
    isDefault: false,
    exportKind: 'named',
    visibility: 'exported',
    isTypeOnly: false,
    isAnonymous: false,
    syntaxContextHash: 'ctx',
    sourceHash: 'src-hash',
    ...overrides,
  };
}

describe('ANX-A invalidation / fingerprint evidence', () => {
  it('A1: package.json-only change is classified as fresh (docs/12 12.1 requires invalidation)', async () => {
    const directory = copyFixture('F21-file-fastpath', 'anx-a-pkgjson');
    const built = await initAndBuild(directory);
    const rootId = built.roots[0]?.rootId ?? '';
    expect(rootId).not.toBe('');
    const before = readManifest(manifestPath(directory, rootId)).manifest;
    expect(before).not.toBeNull();

    const packageJson = path.join(directory, 'package.json');
    const parsed = JSON.parse(fs.readFileSync(packageJson, 'utf8')) as Record<string, unknown>;
    parsed.dependencies = { 'left-pad': '1.3.0' };
    fs.writeFileSync(packageJson, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');

    const { result } = await update(directory);
    const after = readManifest(manifestPath(directory, rootId)).manifest;
    // FINDING A1 (actual): the root is skipped as fresh and the fingerprint is
    // byte-identical even though package.json changed.
    expect(result.roots[0]?.skipped).toBe(true);
    expect(after?.buildFingerprint).toBe(before?.buildFingerprint);
    expect(after?.buildId).toBe(before?.buildId);
  });

  it('A2: a missing index.db lets classifyRootChanges return fresh (no rebuild)', async () => {
    const directory = copyFixture('F21-file-fastpath', 'anx-a-missingdb');
    const built = await initAndBuild(directory);
    const rootId = built.roots[0]?.rootId ?? '';
    const manifest = readManifest(manifestPath(directory, rootId)).manifest;
    expect(manifest).not.toBeNull();
    fs.rmSync(path.join(directory, '.nexus', 'roots', rootId, 'index.db'), { force: true });

    // Direct classifier evidence: previous manifest exists, but readCommittedFiles
    // returns null, so no file diff is possible. The classifier still yields
    // 'fresh' whenever the metadata hashes match.
    const plan = classifyRootChanges(
      {
        rootId,
        previousManifest: manifest,
        currentFiles: [],
        currentConfigHash: manifest?.configHash ?? '',
        currentTsconfigHash: manifest?.tsconfigHash ?? '',
        currentIgnoreHash: manifest?.ignoreHash ?? '',
        currentRootSetHash: manifest?.rootSetHash ?? '',
      },
      null,
    );
    expect(plan.mode).toBe('fresh');
    expect(plan.files).toEqual([]);

    const { result } = await update(directory);
    // FINDING A2 (actual): update reports the root fresh with no index.db.
    expect(result.roots[0]?.skipped).toBe(true);
  });

  it('A4: readTsconfig ignores its relativePath argument', () => {
    const directory = tempDir('anx-a-tsconfig-path');
    write(
      path.join(directory, 'tsconfig.alt.json'),
      JSON.stringify({ compilerOptions: { strict: true }, include: ['src/**/*.ts'] }),
    );
    const result = readTsconfig(directory, 'tsconfig.alt.json');
    // FINDING A4 (actual): the alt path is never read; only <root>/tsconfig.json is.
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toContain('tsconfig.json not found');
  });
});

describe('ANX-A scan/ignore boundary evidence', () => {
  it('A5: `**/generated/**` does not match a project-root-level generated directory', () => {
    const directory = tempDir('anx-a-glob');
    write(path.join(directory, 'generated', 'noise.ts'), 'export const x = 1;\n');
    write(path.join(directory, 'src', 'generated', 'noise.ts'), 'export const y = 1;\n');
    const ignore = new IgnoreMatcher({
      dirs: [],
      files: [],
      globs: ['**/generated/**'],
      include: [],
      modes: ['build', 'update', 'watch'],
      pruneWatcher: true,
    });
    // Standard `**/generated/**` semantics (docs/12 12.5 example) match files
    // under a `generated` directory at any depth.
    expect(ignore.isFileIgnored('src/generated/noise.ts')).toBe(true);
    // FINDING A5 (actual): the `**/` translation keeps the literal slash, so a
    // project-root-level `generated` directory never matches.
    expect(ignore.isDirectoryIgnored('generated')).toBe(false);
    expect(ignore.isFileIgnored('generated/noise.ts')).toBe(false);
    const scan = scanFiles({
      projectRoot: directory,
      rootPath: directory,
      absoluteRoot: directory,
      ignore,
      tsconfigFileNames: undefined,
      scanVue: false,
      scanStyles: false,
    });
    expect(scan.files.map((file) => file.path)).toContain('generated/noise.ts');
  });

  it('A6: nested-root include/ignore rules use different bases for tsconfig files vs walked files', () => {
    const projectRoot = tempDir('anx-a-nested-ignore');
    const rootAbs = path.join(projectRoot, 'packages', 'ui');
    write(path.join(rootAbs, 'dist', 'types', 'x.d.ts'), 'export interface X { a: 1 }\n');
    write(path.join(rootAbs, 'src', 'a.ts'), 'export const a = 1;\n');
    const ignore = new IgnoreMatcher({
      dirs: ['dist'],
      files: [],
      globs: [],
      include: ['dist/types/**'],
      modes: ['build', 'update', 'watch'],
      pruneWatcher: true,
    });
    const viaTsconfig = scanFiles({
      projectRoot,
      rootPath: rootAbs,
      absoluteRoot: rootAbs,
      ignore,
      tsconfigFileNames: [path.join(rootAbs, 'src', 'a.ts'), path.join(rootAbs, 'dist', 'types', 'x.d.ts')],
      scanVue: false,
      scanStyles: false,
    });
    const viaWalk = scanFiles({
      projectRoot,
      rootPath: rootAbs,
      absoluteRoot: rootAbs,
      ignore,
      tsconfigFileNames: undefined,
      scanVue: false,
      scanStyles: false,
    });
    // FINDING A6 (actual): the tsconfig branch matches ignore patterns against
    // project-relative paths, the walk branch against root-relative paths.
    expect(viaTsconfig.files.map((file) => file.path)).toEqual(['packages/ui/src/a.ts']);
    expect(viaWalk.files.map((file) => file.path)).toContain('packages/ui/dist/types/x.d.ts');
  });
});

describe('ANX-A symbol identity evidence', () => {
  it('A7: in-place signature change keeps the old symbolId on incremental but mints a new one on full build', () => {
    const before = makeDeclaration({ structuralFingerprint: 'structural-one' });
    const first = assignIdentities([before], 'root', new Map());
    const prior = new Map(
      first.assignments.map((assignment) => [
        locatorKey(assignment.declaration),
        {
          locatorKey: locatorKey(assignment.declaration),
          symbolId: assignment.symbolId,
          confidence: 'high' as const,
          evidence: ['same-build'],
        },
      ]),
    );
    const after = makeDeclaration({ structuralFingerprint: 'structural-two' });
    const incremental = assignIdentities([after], 'root', prior);
    const full = assignIdentities([after], 'root', new Map());
    // FINDING A7 (actual): incremental reuses by locator; a from-scratch build
    // derives the id from the new structural fingerprint. 12.2 requires equality.
    expect(incremental.assignments[0]?.symbolId).toBe(first.assignments[0]?.symbolId);
    expect(full.assignments[0]?.symbolId).not.toBe(incremental.assignments[0]?.symbolId);
  });

  it('A8: fresh declarations are labelled high/same-build with no 5.2.4 evidence code', () => {
    const declarations = [
      makeDeclaration(),
      makeDeclaration({
        name: 'Other',
        nameChain: 'Other',
        startLine: 20,
        startOffset: 300,
        structuralFingerprint: 'other',
      }),
    ];
    const { assignments } = assignIdentities(declarations, 'root', new Map());
    for (const assignment of assignments) {
      expect(assignment.identityConfidence).toBe('high');
      expect(assignment.identityEvidence).toContain('same-build');
      expect(assignment.identityEvidence.filter((entry) => /^E[1-6]$/.test(entry))).toEqual([]);
    }
  });
});

describe('ANX-A fast path vs full path differential', () => {
  it('A9: body-only edit that adds a reference to an ambient global is fast-pathed but is not equivalent to a full build', async () => {
    const directory = tempDir('anx-a-fastpath-global');
    write(
      path.join(directory, 'package.json'),
      JSON.stringify({ name: 'audit-fastpath-globals', version: '0.0.0', private: true }, null, 2),
    );
    write(
      path.join(directory, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            strict: true,
            skipLibCheck: true,
            noEmit: true,
            types: [],
          },
          include: ['src/**/*.ts'],
        },
        null,
        2,
      ),
    );
    write(
      path.join(directory, 'src', 'globals.d.ts'),
      'declare const MAGIC: number;\n',
    );
    write(
      path.join(directory, 'src', 'main.ts'),
      'export function calc(a: number, b: number): number {\n  return a + b;\n}\n',
    );
    write(path.join(directory, 'src', 'other.ts'), 'export const label = "audit";\n');

    process.env.NEXUS_FILE_FASTPATH = '1';
    await initAndBuild(directory);
    const rootId = (await loadConfig({ projectRoot: directory })).config?.workspaces.roots[0] ?? '';
    expect(rootId).not.toBe('');

    write(
      path.join(directory, 'src', 'main.ts'),
      'export function calc(a: number, b: number): number {\n  return a + b + MAGIC;\n}\n',
    );
    const { result, events } = await update(directory);
    expect(result.failedRoots).toEqual([]);
    const applied = events.some(
      (event) => event.message.startsWith('fastpath-applied'),
    );
    // FINDING A9 (actual): the single-file SCIP has no ambient `MAGIC`, yet the
    // definition-set guard passes and the fast path is applied.
    expect(applied).toBe(true);

    // Independent differential: a from-scratch full build over the same sources.
    const reference = tempDir('anx-a-fastpath-global-ref');
    for (const entry of fs.readdirSync(directory)) {
      if (entry === '.nexus') continue;
      fs.cpSync(path.join(directory, entry), path.join(reference, entry), { recursive: true });
    }
    delete process.env.NEXUS_FILE_FASTPATH;
    await initAndBuild(reference);

    const equivalence = verifyIncrementalEquivalence({
      incrementalProject: directory,
      fullProject: reference,
    });
    const broken = equivalence.fields.filter((field) => !field.equal).map((field) => field.field);
    // FINDING A9 (actual): references/edges/counts differ from the full build.
    expect(equivalence.pass).toBe(false);
    expect(broken).toContain('references');
  });
});

describe('ANX-A config hash evidence', () => {
  it('A11: toggling experimental.fileFastPath / workspaces.followTsReferences does not change configHash', async () => {
    const { DEFAULT_CONFIG } = await import('anemia-core');
    const { resolveRootConfig } = await import('../src/config/merge.js');
    const base = structuredClone(DEFAULT_CONFIG) as typeof DEFAULT_CONFIG;
    const before = resolveRootConfig(base, 'audit-root');
    const toggled = structuredClone(DEFAULT_CONFIG) as typeof DEFAULT_CONFIG;
    toggled.experimental = { ...toggled.experimental, fileFastPath: true };
    toggled.workspaces = { ...toggled.workspaces, followTsReferences: true };
    const after = resolveRootConfig(toggled, 'audit-root');
    // FINDING A11 (actual): docs/05 5.8.1 says the experimental toggle changes
    // configHash; it does not.
    expect(after.configHash).toBe(before.configHash);
    expect(after.ignoreHash).toBe(before.ignoreHash);
  });
});

describe('ANX-A mapping association evidence', () => {
  it('A10: enum-member / overload / merged-declaration references are downgraded or pinned to one identity', async () => {
    const directory = tempDir('anx-a-mapping');
    write(
      path.join(directory, 'package.json'),
      JSON.stringify({ name: 'audit-mapping', version: '0.0.0', private: true }, null, 2),
    );
    write(
      path.join(directory, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            strict: true,
            skipLibCheck: true,
            noEmit: true,
            types: [],
          },
          include: ['src/**/*.ts'],
        },
        null,
        2,
      ),
    );
    write(
      path.join(directory, 'src', 'symbols.ts'),
      [
        'export enum Color { Red, Blue }',
        'export function useColor(): Color { return Color.Red; }',
        'export function pick(value: string): string;',
        'export function pick(value: number): number;',
        'export function pick(value: string | number): string | number { return value; }',
        'export function callPick(): string { return pick("x"); }',
        'export interface Merged { a: string }',
        'export interface Merged { b: number }',
        'export const merged: Merged = { a: "x", b: 1 };',
        '',
      ].join('\n'),
    );
    const built = await initAndBuild(directory);
    const rootId = built.roots[0]?.rootId ?? '';
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(
      path.join(directory, '.nexus', 'roots', rootId, 'index.db'),
      { readOnly: true },
    );
    try {
      const build = db
        .prepare("select build_id as buildId from build_record where status = 'committed'")
        .get() as { buildId?: string };
      const buildId = build.buildId ?? '';
      const refs = db
        .prepare(
          'select target_symbol_id as targetId, target_scip_symbol as scipSymbol, relation_class as relationClass from "references" where build_id = ?',
        )
        .all(buildId) as Array<{ targetId: string | null; scipSymbol: string; relationClass: string }>;
      const symbols = db
        .prepare('select symbol_id as symbolId, name, kind from symbols where build_id = ?')
        .all(buildId) as Array<{ symbolId: string; name: string; kind: string }>;

      const enumRefs = refs.filter((row) => /Color#.*Red|Color.Red/.test(row.scipSymbol ?? ''));
      // FINDING A10a (actual): enum-member references are emitted as
      // `dynamic-unresolved` even though TS resolves them statically.
      expect(enumRefs.length).toBeGreaterThan(0);
      expect(enumRefs.every((row) => row.relationClass === 'dynamic-unresolved')).toBe(true);

      const pickSymbols = symbols.filter((symbol) => symbol.name === 'pick' && symbol.kind === 'fn');
      const referenced = new Set(refs.map((row) => row.targetId).filter((id): id is string => id !== null));
      const pickWithRefs = pickSymbols.filter((symbol) => referenced.has(symbol.symbolId));
      // FINDING A10b (actual): only one of the overload identities receives
      // the reference; the other overload/implementation symbols get zero.
      expect(pickSymbols.length).toBeGreaterThan(1);
      expect(pickWithRefs.length).toBe(1);
    } finally {
      db.close();
    }
  });
});

