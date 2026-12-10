/**
 * Agent D audit evidence (read-only production code; this file only exercises
 * existing public APIs). Each test asserts the CURRENT behaviour that a finding
 * in docs/release-audit/findings/agent-D.md describes; it is not a regression
 * test for desired behaviour.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  analyzeImpact,
  buildTaskContext,
  buildWorkspace,
  diffCurrentSurface,
  diffSnapshots,
  impactData,
  isNexusError,
  loadConfig,
  querySearch,
  querySymbol,
  readBaseline,
  readSurface,
  runPostflight,
  runPreflight,
  runSimilar,
  statusReport,
  writeBaselineSnapshot,
  type LoadedConfig,
  type SurfaceBaseline,
  type SurfaceEntry,
  type SurfaceSnapshot,
} from 'anemia-core';

import { cleanup, indexFixture, initProject, makeProject } from '../../../../packages/core/test/helpers.js';

function git(directory: string, args: string[]): string {
  return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim();
}

function initGit(directory: string): void {
  git(directory, ['init', '-q']);
  git(directory, ['config', 'user.email', 'audit@example.test']);
  git(directory, ['config', 'user.name', 'Agent D']);
  fs.writeFileSync(path.join(directory, '.gitignore'), '.nexus/\n', 'utf8');
}

function entry(
  overrides: Partial<SurfaceEntry> & { name: string; normalizedSignature: string },
): SurfaceEntry {
  return {
    kind: 'value',
    exportKind: 'value',
    isTypeOnly: false,
    runtimePresent: true,
    entryPath: '.',
    condition: null,
    evidenceSources: ['package-exports'],
    primaryEvidenceSource: 'package-exports',
    derived: false,
    stability: 'stable',
    since: '1.0.0',
    ownerModule: null,
    docLink: null,
    symbolId: 's_fixed',
    identityConfidence: 'high',
    ...overrides,
  };
}

function snapshotOf(entries: SurfaceEntry[]): SurfaceSnapshot {
  return {
    surfaceVersion: 1,
    surfaceHash: 'sh_test',
    roots: {
      r1: {
        surfaceVersion: 1,
        rootId: 'r1',
        rootPath: '.',
        packageName: 'pkg',
        buildId: 'b1',
        buildFingerprint: 'bf_1',
        packageVersion: '1.0.0',
        surfaceHash: 'sh_r1',
        entries,
        internal: [],
        opaque: [],
        deprecated: [],
        warnings: [],
      },
    },
    warnings: [],
  };
}

function baselineOf(entries: SurfaceEntry[]): SurfaceBaseline {
  return {
    baselineVersion: 1,
    surfaceHash: 'sh_base',
    roots: {
      r1: {
        rootPath: '.',
        packageName: 'pkg',
        buildFingerprint: 'bf_0',
        surfaceHash: 'sh_r1_base',
        entries,
        internal: [],
        opaque: [],
        deprecated: [],
      },
    },
  };
}

describe('ANX-D03 api-diff signature classification conservativeness', () => {
  it('classifies a parameter-order change as ambiguous instead of breaking', () => {
    const before = entry({
      name: 'format',
      normalizedSignature: 'format(a: string, b: number): void',
    });
    const after = entry({
      name: 'format',
      normalizedSignature: 'format(b: number, a: string): void',
    });
    const diff = diffSnapshots(snapshotOf([after]), baselineOf([before]));
    expect(diff.items).toHaveLength(1);
    expect(diff.items[0]?.severity).toBe('ambiguous');
    expect(diff.items[0]?.code).toBe('signature-changed');
    // Control: a new required parameter is still breaking.
    const required = diffSnapshots(
      snapshotOf([
        entry({ name: 'format', normalizedSignature: 'format(a: string, b: number): void' }),
      ]),
      baselineOf([entry({ name: 'format', normalizedSignature: 'format(a: string): void' })]),
    );
    expect(required.items[0]?.severity).toBe('breaking');
  });

  it('classifies a narrowed return type as ambiguous instead of breaking', () => {
    const diff = diffSnapshots(
      snapshotOf([entry({ name: 'format', normalizedSignature: 'format(): "a"' })]),
      baselineOf([entry({ name: 'format', normalizedSignature: 'format(): string' })]),
    );
    expect(diff.items[0]?.severity).toBe('ambiguous');
  });

  it('does not classify a rename as rename; it emits removed + added items', () => {
    const diff = diffSnapshots(
      snapshotOf([entry({ name: 'formatNew', normalizedSignature: 'formatNew(): void' })]),
      baselineOf([entry({ name: 'formatOld', normalizedSignature: 'formatOld(): void' })]),
    );
    const codes = diff.items.map((item) => `${item.severity}:${item.code}`).sort();
    expect(codes).toEqual(['additive:surface-added', 'breaking:surface-removed']);
  });
});

describe('ANX-D02 query search silent truncation', () => {
  it('caps symbol hits at 200 and file hits at 100 without truncated=true', async () => {
    const directory = makeProject('F07-api-surface', 'agentd-search-cap');
    try {
      fs.rmSync(path.join(directory, 'src'), { recursive: true, force: true });
      fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
      const packagePath = path.join(directory, 'package.json');
      fs.writeFileSync(
        packagePath,
        `${JSON.stringify({ name: '@fixture/search-cap', version: '1.0.0', private: true, type: 'module' }, null, 2)}\n`,
        'utf8',
      );
      for (let index = 0; index < 230; index += 1) {
        const id = String(index).padStart(3, '0');
        fs.writeFileSync(
          path.join(directory, 'src', `f${id}.ts`),
          `export function fn${id}(value: string): string {\n  return value;\n}\n`,
          'utf8',
        );
      }
      await initProject(directory, { skipTypecheck: true });
      const loaded = await loadConfig({ projectRoot: directory });
      const build = await buildWorkspace({ projectRoot: directory, loadedConfig: loaded });
      expect(build.failedRoots).toEqual([]);

      const all = await querySearch({ projectRoot: directory, cwd: directory }, '', {});
      expect(all.envelope.counts.total).toBe(200);
      expect(all.envelope.counts.returned).toBe(200);
      expect(all.envelope.truncated).toBe(false);
      expect(all.envelope.nextCursor).toBeNull();

      const files = await querySearch({ projectRoot: directory, cwd: directory }, 'f*.ts', {});
      expect(files.files).toHaveLength(100);
      expect(files.envelope.counts.files).toBe(100);
      expect(files.envelope.truncated).toBe(false);
    } finally {
      cleanup(directory);
    }
  }, 300_000);
});

describe('ANX-D05 context packet silent evidence truncation', () => {
  it('caps tests/docs/similar without setting truncated and emits an unusable cursor', () => {
    const dependent = (index: number) => ({
      path: `src/dep${index}.ts`,
      line: index + 1,
      symbolId: null,
      name: null,
      reason: 'direct-reference',
      relationClass: 'certain',
      confidence: 'typed',
    });
    const packet = buildTaskContext({
      task: null,
      target: null,
      direct: Array.from({ length: 60 }, (_, index) => dependent(index)),
      indirect: [],
      similar: Array.from({ length: 15 }, (_, index) => ({
        name: `sim${index}`,
        path: `src/sim${index}.ts`,
        line: 1,
        symbolId: `s_sim${index}`,
        score: 0.6,
      })),
      tests: Array.from({ length: 30 }, (_, index) => ({
        testFile: `test/t${index}.test.ts`,
        line: index + 1,
        targetName: null,
      })),
      docs: Array.from({ length: 30 }, (_, index) => ({
        path: `docs/d${index}.md`,
        line: index + 1,
        match: 'x',
      })),
      blindSpots: [],
      counts: { total: 0, returned: 0, certain: 0, heuristic: 0, dynamicUnresolved: 0, partial: 0 },
      coverage: null,
      staleness: 'fresh',
      buildFingerprint: null,
      budget: { maxTokens: null, maxFiles: null },
    });
    expect(packet.layers.relations).toHaveLength(50);
    expect(packet.layers.summary.filter((item) => item.kind === 'similar')).toHaveLength(10);
    expect(packet.layers.summary.filter((item) => item.kind === 'test')).toHaveLength(20);
    expect(packet.layers.summary.filter((item) => item.kind === 'doc')).toHaveLength(20);
    expect(packet.truncated).toBe(true);
    // Not a base64url offset token: `nex context --cursor <this>` fails E00.
    expect(packet.nextCursor).toBe('context:relations:100');
  });
});

describe('ANX-D09 impact surface evidence becomes unknown but risk still drops', () => {
  it('reports no surface hit and a lower risk when surface.json is missing', async () => {
    const fixture = await indexFixture('F08-refactor', 'agentd-impact-surface');
    try {
      const first = await analyzeImpact({
        projectRoot: fixture.directory,
        cwd: fixture.directory,
        target: 'src/overlay.ts',
      });
      const firstData = impactData(first);
      const firstSurface = firstData.surface as { affected: unknown[]; diffLevel: string };
      expect(firstSurface.affected.length).toBeGreaterThan(0);
      const firstRisk = (firstData.risk as { level: string }).level;
      expect(firstRisk).toBe('High');

      fs.rmSync(path.join(fixture.directory, '.nexus', 'roots', fixture.rootId, 'surface.json'), {
        force: true,
      });
      const second = await analyzeImpact({
        projectRoot: fixture.directory,
        cwd: fixture.directory,
        target: 'src/overlay.ts',
      });
      const secondData = impactData(second);
      const secondSurface = secondData.surface as { affected: unknown[]; diffLevel: string };
      expect(secondSurface.affected).toEqual([]);
      expect(secondSurface.diffLevel).toBe('not-available');
      expect((secondData.risk as { level: string }).level).toBe('Medium');
      // The per-root note (surface.json is unavailable) never reaches impactData:
      // report.notes are not flattened, only result.notes is.
      expect(secondData.notes.join('\n')).not.toContain('surface.json is unavailable');
    } finally {
      cleanup(fixture.directory);
    }
  }, 240_000);
});

describe('ANX-D14 postflight ignores untracked files', () => {
  it('reports nothing to audit when the only change is a new untracked module', async () => {
    const fixture = await indexFixture('F08-refactor', 'agentd-untracked');
    try {
      initGit(fixture.directory);
      git(fixture.directory, ['add', '-A']);
      git(fixture.directory, ['commit', '-qm', 'baseline']);
      fs.writeFileSync(
        path.join(fixture.directory, 'src', 'brand-new.ts'),
        "export function brandNew(): string {\n  return 'new';\n}\n",
        'utf8',
      );
      const result = await runPostflight({
        projectRoot: fixture.directory,
        cwd: fixture.directory,
        base: 'HEAD',
        failOn: 'breaking',
      });
      expect(result.changed.files).toEqual([]);
      expect(result.notes.some((note) => note.includes('no tracked changes'))).toBe(true);
      // The untracked file only surfaces through index-stale, never as a changed file.
      expect(result.findings.some((finding) => finding.severity === 'error')).toBe(false);
      expect(result.findings.some((finding) => finding.code === 'index-stale')).toBe(true);
    } finally {
      cleanup(fixture.directory);
    }
  }, 240_000);
});

describe('ANX-D06/D07 similar vs preflight candidate basis', () => {
  it('preflight drops every candidate below 0.55 while nex similar keeps them', async () => {
    const fixture = await indexFixture('F08-refactor', 'agentd-similar');
    try {
      const direct = await runSimilar(
        { projectRoot: fixture.directory, cwd: fixture.directory },
        'useOverlay',
        {},
      );
      expect(direct.candidates.length).toBeGreaterThan(0);
      expect(direct.candidates.every((candidate) => candidate.score >= 0.55)).toBe(false);
      const preflight = await runPreflight({
        projectRoot: fixture.directory,
        cwd: fixture.directory,
        target: 'src/overlay.ts',
      });
      expect(preflight.similar.candidates.length).toBeGreaterThan(0);
      expect(preflight.similar.candidates.every((candidate) => candidate.score >= 0.55)).toBe(true);
      const capped = await runSimilar(
        { projectRoot: fixture.directory, cwd: fixture.directory, top: 1 },
        'useOverlay',
      );
      expect(capped.candidates).toHaveLength(1);
      expect(capped.counts.total).toBeGreaterThan(capped.counts.returned);
      expect(capped.truncated).toBe(false);
      expect(capped.nextCursor).toBeNull();
    } finally {
      cleanup(fixture.directory);
    }
  }, 240_000);
});

describe('ANX-D12 E05 conflates not-covered with not-found', () => {
  it('reports an ignored symbol as E05 vanished and gives search no reason code', async () => {
    const directory = makeProject('F08-refactor', 'agentd-not-covered');
    try {
      fs.mkdirSync(path.join(directory, 'src', 'ignored'), { recursive: true });
      fs.writeFileSync(
        path.join(directory, 'src', 'ignored', 'ghost.ts'),
        ['export function ghostFn(): string {', "  return 'ghost';", '}', ''].join(
          String.fromCharCode(10),
        ),
        'utf8',
      );
      await initProject(directory, { skipTypecheck: true });
      const configPath = path.join(directory, '.nexus', 'nexus.config.json');
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
        defaults: { ignore: { dirs: string[] } };
      };
      config.defaults.ignore.dirs = ['src/ignored'];
      fs.writeFileSync(
        configPath,
        `${JSON.stringify(config, null, 2)}
`,
        'utf8',
      );
      const loaded = await loadConfig({ projectRoot: directory });
      const build = await buildWorkspace({ projectRoot: directory, loadedConfig: loaded });
      expect(build.failedRoots).toEqual([]);
      let caught: unknown;
      try {
        await querySymbol({ projectRoot: directory, cwd: directory }, 'ghostFn', false);
      } catch (error) {
        caught = error;
      }
      expect(isNexusError(caught) && caught.code === 'E05').toBe(true);
      const details = caught as unknown as { reason?: string; evidence?: { covered?: boolean } };
      expect(details.reason ?? '').toContain('no symbol named ghostFn');
      expect(details.evidence?.covered).toBe(true);

      const search = await querySearch({ projectRoot: directory, cwd: directory }, 'ghostFn', {});
      expect(search.envelope.items).toEqual([]);
      expect((search.envelope as unknown as Record<string, unknown>).reason).toBeUndefined();
    } finally {
      cleanup(directory);
    }
  }, 240_000);
});

describe('ANX-D18 search hits carry no match/score confidence label', () => {
  it('returns symbol items without the match label that file items have', async () => {
    const fixture = await indexFixture('F08-refactor', 'agentd-match-label');
    try {
      const result = await querySearch(
        { projectRoot: fixture.directory, cwd: fixture.directory },
        'useOverlay',
        {},
      );
      const item = result.envelope.items[0] as unknown as Record<string, unknown>;
      expect(item).toBeDefined();
      expect('match' in item).toBe(false);
      expect('score' in item).toBe(false);
    } finally {
      cleanup(fixture.directory);
    }
  }, 240_000);
});

describe('ANX-D17 manual internal override hides a package export without a conflict notice', () => {
  it('removes a package-exports entry from Surface and records no manual conflict', async () => {
    const fixture = await indexFixture('F07-api-surface', 'agentd-manual-conflict');
    try {
      const before = readSurface(fixture.directory, fixture.rootId).surface;
      expect(before?.entries.some((entry) => entry.name === 'add')).toBe(true);
      const configPath = path.join(fixture.directory, '.nexus', 'nexus.config.json');
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
        surface: { manual: unknown[] };
      };
      config.surface.manual = [{ name: 'add', exposure: 'internal', reason: 'audit probe' }];
      fs.writeFileSync(
        configPath,
        `${JSON.stringify(config, null, 2)}
`,
        'utf8',
      );
      const reloaded = await loadConfig({ projectRoot: fixture.directory });
      await buildWorkspace({ projectRoot: fixture.directory, loadedConfig: reloaded });
      const after = readSurface(fixture.directory, fixture.rootId).surface;
      expect(after?.entries.some((entry) => entry.name === 'add')).toBe(false);
      expect(after?.internal.some((entry) => entry.name === 'add')).toBe(true);
      expect((after?.warnings ?? []).some((warning) => warning.includes('conflict'))).toBe(false);
    } finally {
      cleanup(fixture.directory);
    }
  }, 240_000);
});

describe('ANX-D11 api-diff reads the last build, not the working tree', () => {
  it('reports a clean diff after a breaking source edit without rebuild', async () => {
    const fixture = await indexFixture('F07-api-surface', 'agentd-stale-diff');
    try {
      writeBaselineSnapshot({
        projectRoot: fixture.directory,
        loadedConfig: fixture.loaded,
        yes: true,
      });
      const indexFile = path.join(fixture.directory, 'src', 'index.ts');
      fs.writeFileSync(
        indexFile,
        `${fs
          .readFileSync(indexFile, 'utf8')
          .replace(
            'export function oldAdd(a: number, b: number): number {',
            'export function oldAdd(a: number, b: number, c: number): number {',
          )}`,
        'utf8',
      );
      const clean = diffCurrentSurface({
        projectRoot: fixture.directory,
        loadedConfig: fixture.loaded,
      });
      expect(clean.diff.counts.total).toBe(0);
      expect(clean.diff.items).toEqual([]);
      const status = await statusReport({
        projectRoot: fixture.directory,
        cwd: fixture.directory,
        self: {
          serverVersion: 'test',
          packageName: 'anemia-core',
          binaryPath: 'nex',
          projectRoot: '.',
          nodeVersion: process.versions.node,
        },
      });
      expect(status.roots[0]?.staleness).not.toBe('fresh');
    } finally {
      cleanup(fixture.directory);
    }
  }, 240_000);
});

describe('ANX-D01/D15/D26 multi-root postflight, unicode paths and --root baseline', () => {
  let directory = '';
  let loaded: LoadedConfig;

  beforeAll(async () => {
    directory = makeProject('F14-multi-root', 'agentd-multi');
    // A non-ASCII public entry nested inside packages/ui.
    fs.writeFileSync(
      path.join(directory, 'packages', 'ui', 'src', '\u6309\u94ae.ts'),
      "export function unicodeExport(): string {\n  return 'v1';\n}\n",
      'utf8',
    );
    const uiIndex = path.join(directory, 'packages', 'ui', 'src', 'index.ts');
    fs.writeFileSync(
      uiIndex,
      `export * from './\u6309\u94ae.js';\n${fs.readFileSync(uiIndex, 'utf8')}`,
      'utf8',
    );
    await initProject(directory, { skipTypecheck: true });
    loaded = await loadConfig({ projectRoot: directory });
    const build = await buildWorkspace({ projectRoot: directory, loadedConfig: loaded });
    expect(build.failedRoots).toEqual([]);
    writeBaselineSnapshot({ projectRoot: directory, loadedConfig: loaded, yes: true });
    initGit(directory);
    git(directory, ['add', '-A']);
    git(directory, ['commit', '-qm', 'baseline']);
  }, 300_000);

  afterAll(() => {
    cleanup(directory);
  });

  it('silently drops a breaking change in a non-ASCII nested-root path', async () => {
    const unicodeFile = path.join(directory, 'packages', 'ui', 'src', '\u6309\u94ae.ts');
    fs.writeFileSync(
      unicodeFile,
      'export function unicodeExport(flag: string): string {\n  return flag;\n}\n',
      'utf8',
    );
    const reloaded = await loadConfig({ projectRoot: directory });
    await buildWorkspace({ projectRoot: directory, loadedConfig: reloaded });
    const raw = git(directory, ['diff', '--name-status', 'HEAD']);
    expect(raw).toContain('\\346');
    const result = await runPostflight({
      projectRoot: directory,
      cwd: directory,
      base: 'HEAD',
      failOn: 'breaking',
    });
    expect(result.changed.files).toEqual([]);
    expect(result.notes.some((note) => note.includes('outside every selected root'))).toBe(true);
    expect(result.findings.some((finding) => finding.severity === 'error')).toBe(false);
    expect(result.exit.code).toBe(0);
    expect(result.confidence).toBe('high');
  }, 300_000);

  it('reports every unchanged sibling root as a breaking root-removed surface diff', async () => {
    const buttonFile = path.join(directory, 'packages', 'ui', 'src', 'button.ts');
    fs.writeFileSync(buttonFile, "export const button = 'button-v2';\n", 'utf8');
    const reloaded = await loadConfig({ projectRoot: directory });
    await buildWorkspace({ projectRoot: directory, loadedConfig: reloaded });
    const result = await runPostflight({
      projectRoot: directory,
      cwd: directory,
      base: 'HEAD',
      failOn: 'breaking',
    });
    expect(result.changed.files.map((file) => file.path)).toEqual(['packages/ui/src/button.ts']);
    const removed = result.surfaceDiff.breaking.filter((item) => item.code === 'root-removed');
    expect(removed.map((item) => item.rootId).sort()).toEqual(['f14-lib']);
    expect(result.findings.some((finding) => finding.code === 'surface-breaking')).toBe(true);
    expect(result.exit.code).toBe(1);
  }, 300_000);

  it('overwrites the workspace baseline with only the requested root', () => {
    const written = writeBaselineSnapshot({
      projectRoot: directory,
      loadedConfig: loaded,
      rootId: 'f14-ui',
      yes: true,
    });
    expect(Object.keys(written.baseline.roots)).toEqual(['f14-ui']);
    const reread = readBaseline(path.join(directory, 'nexus.baseline.json'));
    expect(reread.baseline).not.toBeNull();
    expect(Object.keys(reread.baseline?.roots ?? {})).toEqual(['f14-ui']);
  }, 240_000);
});
