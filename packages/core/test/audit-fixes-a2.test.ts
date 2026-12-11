/**
 * Round-3 regression tests for the identity architecture decision:
 * ANX-A03 (evidence-based identityConfidence, low/ambiguous migration output,
 * history locator/successor handling) and ANX-A04 (incremental == from-scratch
 * full build for in-place signature changes).
 *
 * Decision D-1 (docs/05 5.2.2/5.2.4, docs/12 12.2): symbolId is a pure
 * function of `rootId + kind + nameChain + structuralFingerprint`; a previous
 * build is used only to collect migration evidence and confidence. A structure
 * change therefore produces a new deterministic identity in BOTH incremental
 * and full builds, while a body-only change keeps the identity.
 */
import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { buildWorkspace, loadConfig, querySymbol, verifyIncrementalEquivalence } from 'anemia-core';
import { databasePath } from '../src/store/manifest.js';
import { latestCommittedBuild, openDatabase } from '../src/store/db.js';
import {
  cleanup,
  initProject,
  makeEmptyProject,
  makeProject,
  type IndexedFixture,
} from './helpers.js';

const directories: string[] = [];

afterEach(() => {
  while (directories.length > 0) cleanup(directories.pop() as string);
});

function rewrite(file: string, before: string, after: string): void {
  const text = fs.readFileSync(file, 'utf8');
  if (!text.includes(before)) throw new Error(`pattern not found in ${file}: ${before}`);
  fs.writeFileSync(file, text.replace(before, after), 'utf8');
}

async function buildFixture(fixtureName: string, label: string): Promise<IndexedFixture> {
  const directory = makeProject(fixtureName, label);
  directories.push(directory);
  await initProject(directory);
  const loaded = await loadConfig({ projectRoot: directory });
  const build = await buildWorkspace({ projectRoot: directory, loadedConfig: loaded });
  const rootId = loaded.config?.workspaces.roots[0] ?? '';
  return { directory, rootId, loaded, build };
}

async function updateProject(directory: string): Promise<void> {
  const loaded = await loadConfig({ projectRoot: directory });
  const result = await buildWorkspace({
    projectRoot: directory,
    loadedConfig: loaded,
    mode: 'update',
  });
  expect(result.failedRoots).toEqual([]);
}

async function buildFromScratch(sourceDirectory: string, label: string): Promise<string> {
  const target = makeEmptyProject(label);
  directories.push(target);
  for (const entry of ['src', 'packages', 'tsconfig.json', 'package.json']) {
    const source = path.join(sourceDirectory, entry);
    if (fs.existsSync(source)) fs.cpSync(source, path.join(target, entry), { recursive: true });
  }
  fs.mkdirSync(path.join(target, '.nexus'), { recursive: true });
  fs.copyFileSync(
    path.join(sourceDirectory, '.nexus', 'nexus.config.json'),
    path.join(target, '.nexus', 'nexus.config.json'),
  );
  const loaded = await loadConfig({ projectRoot: target });
  const result = await buildWorkspace({ projectRoot: target, loadedConfig: loaded });
  expect(result.failedRoots).toEqual([]);
  return target;
}

interface IdentityRow {
  symbolId: string;
  path: string;
  confidence: string;
  evidence: string[];
}

function identitiesOf(directory: string, rootId: string, name: string): IdentityRow[] {
  const db = openDatabase(databasePath(directory, rootId), { readOnly: true });
  try {
    const build = latestCommittedBuild(db);
    if (build === null) return [];
    const rows = db
      .prepare(
        `select symbol_id as symbolId, path, identity_confidence as confidence,
                identity_evidence_json as evidenceJson
         from symbols where build_id = ? and name = ? order by path`,
      )
      .all(build.buildId, name) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      symbolId: String(row.symbolId ?? ''),
      path: String(row.path ?? ''),
      confidence: String(row.confidence ?? ''),
      evidence: JSON.parse(String(row.evidenceJson ?? '[]')) as string[],
    }));
  } finally {
    db.close();
  }
}

interface HistoryRow {
  symbolId: string;
  locatorPath: string;
  status: string;
  confidence: string;
  evidence: string[];
  validToBuild: string | null;
}

function historyOf(directory: string, rootId: string, symbolId: string): HistoryRow[] {
  const db = openDatabase(databasePath(directory, rootId), { readOnly: true });
  try {
    const rows = db
      .prepare(
        `select symbol_id as symbolId, locator_json as locatorJson, status, confidence,
                evidence_json as evidenceJson, valid_to_build as validToBuild
         from symbol_id_history where symbol_id = ? order by valid_from_build desc`,
      )
      .all(symbolId) as Array<Record<string, unknown>>;
    return rows.map((row) => {
      const locator = JSON.parse(String(row.locatorJson ?? '{}')) as { path?: string };
      return {
        symbolId: String(row.symbolId ?? ''),
        locatorPath: locator.path ?? '',
        status: String(row.status ?? ''),
        confidence: String(row.confidence ?? ''),
        evidence: JSON.parse(String(row.evidenceJson ?? '[]')) as string[],
        validToBuild:
          typeof row.validToBuild === 'string' && row.validToBuild !== '' ? row.validToBuild : null,
      };
    });
  } finally {
    db.close();
  }
}

describe('ANX-A04 incremental equals from-scratch full build after an in-place signature change', () => {
  it('mints the same deterministic symbolId on both paths (12.2 gate passes)', async () => {
    const fixture = await buildFixture('F07-api-surface', 'identity-a04');
    const before = identitiesOf(fixture.directory, fixture.rootId, 'oldAdd');
    expect(before).toHaveLength(1);
    const file = path.join(fixture.directory, 'src', 'index.ts');
    rewrite(file, 'oldAdd(a: number, b: number): number', 'oldAdd(a: number, b: string): number');
    await updateProject(fixture.directory);

    const after = identitiesOf(fixture.directory, fixture.rootId, 'oldAdd');
    expect(after).toHaveLength(1);
    // Structure changed, so the deterministic identity changes too.
    expect(after[0]?.symbolId).not.toBe(before[0]?.symbolId);
    expect(after[0]?.confidence).toBe('low');

    const full = await buildFromScratch(fixture.directory, 'identity-a04-full');
    const equivalence = verifyIncrementalEquivalence({
      incrementalProject: fixture.directory,
      fullProject: full,
      // Clean-room twin has no identity history; symbolId/kind/name/signature/
      // visibility are still compared, only the history-dependent migration
      // confidence is excluded (docs/12 12.2 note, decision D-2).
      compareIdentityMetadata: false,
    });
    expect(equivalence.fields.filter((field) => !field.equal)).toEqual([]);
    expect(equivalence.pass).toBe(true);

    // Same-history gate: a full rebuild that can see the same prior identity
    // history must match every field, including identity confidence.
    const sameHistory = makeEmptyProject('identity-a04-same-history');
    directories.push(sameHistory);
    fs.cpSync(fixture.directory, sameHistory, { recursive: true });
    const loaded = await loadConfig({ projectRoot: sameHistory });
    const rebuilt = await buildWorkspace({ projectRoot: sameHistory, loadedConfig: loaded });
    expect(rebuilt.failedRoots).toEqual([]);
    const sameHistoryEquivalence = verifyIncrementalEquivalence({
      incrementalProject: fixture.directory,
      fullProject: sameHistory,
    });
    expect(sameHistoryEquivalence.fields.filter((field) => !field.equal)).toEqual([]);
    expect(sameHistoryEquivalence.pass).toBe(true);
  }, 180_000);
});

describe('ANX-A03 evidence-based identityConfidence and history', () => {
  it('keeps the identity for a body-only change with high confidence', async () => {
    const fixture = await buildFixture('F15-identity/base', 'identity-body');
    const before = identitiesOf(fixture.directory, fixture.rootId, 'changing');
    rewrite(
      path.join(fixture.directory, 'src', 'body-change.ts'),
      'return value + 1;',
      'return value + 2;',
    );
    await updateProject(fixture.directory);
    const after = identitiesOf(fixture.directory, fixture.rootId, 'changing');
    expect(after[0]?.symbolId).toBe(before[0]?.symbolId);
    expect(after[0]?.confidence).toBe('high');
    expect(after[0]?.evidence).toEqual(expect.arrayContaining(['E3', 'E5']));
  }, 120_000);

  it('retires the old identity and records low-confidence evidence on a signature change', async () => {
    const fixture = await buildFixture('F15-identity/base', 'identity-signature');
    const before = identitiesOf(fixture.directory, fixture.rootId, 'stableFn');
    rewrite(
      path.join(fixture.directory, 'src', 'rename-me.ts'),
      'stableFn(value: string): string',
      'stableFn(value: number): string',
    );
    await updateProject(fixture.directory);
    const after = identitiesOf(fixture.directory, fixture.rootId, 'stableFn');
    expect(after).toHaveLength(1);
    expect(after[0]?.symbolId).not.toBe(before[0]?.symbolId);
    expect(after[0]?.confidence).toBe('low');
    expect(after[0]?.evidence).toEqual(
      expect.arrayContaining(['E5', 'structure-changed', 'identityLowConfidence']),
    );

    const oldHistory = historyOf(fixture.directory, fixture.rootId, before[0]?.symbolId ?? '');
    expect(oldHistory[0]?.status).toBe('retired');
    expect(oldHistory[0]?.validToBuild).not.toBeNull();
    const newHistory = historyOf(fixture.directory, fixture.rootId, after[0]?.symbolId ?? '');
    expect(newHistory[0]?.status).toBe('active');
    expect(newHistory[0]?.confidence).toBe('low');
  }, 120_000);

  it('keeps the identity across a file rename and refreshes the history locator', async () => {
    const fixture = await buildFixture('F15-identity/base', 'identity-rename');
    const before = identitiesOf(fixture.directory, fixture.rootId, 'stableFn');
    fs.renameSync(
      path.join(fixture.directory, 'src', 'rename-me.ts'),
      path.join(fixture.directory, 'src', 'renamed-me.ts'),
    );
    await updateProject(fixture.directory);
    const after = identitiesOf(fixture.directory, fixture.rootId, 'stableFn');
    expect(after[0]?.symbolId).toBe(before[0]?.symbolId);
    expect(after[0]?.path).toBe('src/renamed-me.ts');
    expect(after[0]?.confidence).toBe('high');
    expect(after[0]?.evidence).toEqual(expect.arrayContaining(['E3', 'E5', 'moved']));

    const history = historyOf(fixture.directory, fixture.rootId, before[0]?.symbolId ?? '');
    const active = history.filter((row) => row.status === 'active');
    expect(active).toHaveLength(1);
    expect(active[0]?.locatorPath).toBe('src/renamed-me.ts');
    // The previous interval keeps the old locator (5.2.6).
    expect(
      history.some((row) => row.status === 'retired' && row.locatorPath === 'src/rename-me.ts'),
    ).toBe(true);
  }, 120_000);

  it('reports identityAmbiguous/E21 when two same-named declarations swap places', async () => {
    const fixture = await buildFixture('F15-identity/base', 'identity-swap');
    const a = path.join(fixture.directory, 'src', 'swap-a.ts');
    const b = path.join(fixture.directory, 'src', 'swap-b.ts');
    const bodyA = 'export function swap(a: string): string {\n  return a;\n}\n';
    const bodyB = 'export function swap(a: number): string {\n  return String(a);\n}\n';
    fs.writeFileSync(a, bodyA, 'utf8');
    fs.writeFileSync(b, bodyB, 'utf8');
    await updateProject(fixture.directory);
    const before = identitiesOf(fixture.directory, fixture.rootId, 'swap');
    expect(before).toHaveLength(2);

    // Swap the two declarations between the two files: each locator now holds
    // the structure that used to live in the other file.
    fs.writeFileSync(a, bodyB, 'utf8');
    fs.writeFileSync(b, bodyA, 'utf8');
    await updateProject(fixture.directory);
    const after = identitiesOf(fixture.directory, fixture.rootId, 'swap');
    expect(after).toHaveLength(2);
    for (const row of after) {
      expect(row.confidence).toBe('low');
      expect(row.evidence).toEqual(expect.arrayContaining(['E21', 'identityAmbiguous']));
    }
  }, 180_000);
});

describe('ANX-A08 enum member references are static, not dynamic-unresolved', () => {
  it('maps `Color.Red` references to a certain project symbol', async () => {
    const directory = makeEmptyProject('identity-enum');
    directories.push(directory);
    fs.writeFileSync(
      path.join(directory, 'package.json'),
      `${JSON.stringify({ name: 'enum-fixture', version: '1.0.0', private: true, type: 'module' }, null, 2)}\n`,
    );
    fs.writeFileSync(
      path.join(directory, 'tsconfig.json'),
      `${JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler' }, include: ['src'] }, null, 2)}\n`,
    );
    fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(directory, 'src', 'colors.ts'),
      'export enum Color {\n  Red = 1,\n  Blue = 2,\n}\n',
    );
    fs.writeFileSync(
      path.join(directory, 'src', 'consumer.ts'),
      "import { Color } from './colors';\nexport const paint = (): number => Color.Red;\n",
    );
    await initProject(directory);
    const loaded = await loadConfig({ projectRoot: directory });
    const result = await buildWorkspace({ projectRoot: directory, loadedConfig: loaded });
    expect(result.failedRoots).toEqual([]);
    const rootId = loaded.config?.workspaces.roots[0] ?? '';

    const db = openDatabase(databasePath(directory, rootId), { readOnly: true });
    try {
      const build = latestCommittedBuild(db);
      expect(build).not.toBeNull();
      const rows = db
        .prepare(
          `select r.relation_class as relationClass, r.target_symbol_id as targetId
           from "references" r
           where r.build_id = ? and r.target_symbol_id in (
             select symbol_id from symbols where build_id = ? and name = 'Red'
           )`,
        )
        .all(build?.buildId ?? '', build?.buildId ?? '') as Array<Record<string, unknown>>;
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((row) => row.relationClass === 'certain')).toBe(true);
      expect(rows.every((row) => typeof row.targetId === 'string' && row.targetId !== '')).toBe(
        true,
      );
    } finally {
      db.close();
    }
  }, 120_000);
});

describe('ANX-A03 symbol query exposes the low-confidence state', () => {
  it('marks a low-confidence migration as ambiguous', async () => {
    const fixture = await buildFixture('F15-identity/base', 'identity-query');
    rewrite(
      path.join(fixture.directory, 'src', 'rename-me.ts'),
      'stableFn(value: string): string',
      'stableFn(value: number): string',
    );
    await updateProject(fixture.directory);
    const result = await querySymbol(
      { projectRoot: fixture.directory, cwd: fixture.directory, rootId: fixture.rootId },
      'stableFn',
      true,
    );
    expect(result.envelope.identityAmbiguous).toBe(true);
    const item = result.envelope.items[0];
    expect(item?.identityConfidence).toBe('low');
  }, 120_000);
});
