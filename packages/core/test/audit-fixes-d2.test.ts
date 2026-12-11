/**
 * Regression tests for the Agent-D 1.0.0 audit fixes (ANX-D06 .. ANX-D19)
 * that are owned by the audit/query/surface (non-diff) scope.
 *
 * Every test uses an isolated copy of a fixture under `.nexus/test-tmp/` and an
 * isolated temporary directory; nothing is written into the repository.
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
  impactData,
  isNexusError,
  loadConfig,
  querySearch,
  querySymbol,
  readSurface,
  runContext,
  runPostflight,
  runPreflight,
  runSimilar,
  runVerify,
  writeBaselineSnapshot,
  type LoadedConfig,
} from 'anemia-core';
import { decodeOffsetCursor } from '../src/query/cursor.js';

import { cleanup, indexFixture, initProject, makeProject } from './helpers.js';

function git(directory: string, args: string[]): string {
  return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim();
}

function initGit(directory: string): void {
  git(directory, ['init']);
  git(directory, ['config', 'user.email', 'audit@example.test']);
  git(directory, ['config', 'user.name', 'Audit Test']);
  fs.writeFileSync(path.join(directory, '.gitignore'), '.nexus/\n', 'utf8');
}

describe('ANX-D06 context totals, truncation and cursor', () => {
  it('keeps every layer item and reports the pre-truncation total', () => {
    const relation = (index: number) => ({
      path: `src/dependency-${index}.ts`,
      line: index + 1,
      symbolId: `s_dep_${index}`,
      name: `dep${index}`,
      reason: 'direct-importer',
      relationClass: 'certain',
      confidence: 'typed',
    });
    const packet = buildTaskContext({
      task: null,
      target: null,
      direct: Array.from({ length: 60 }, (_, index) => relation(index)),
      indirect: [],
      similar: Array.from({ length: 15 }, (_, index) => ({
        name: `similar${index}`,
        path: `src/similar-${index}.ts`,
        line: index + 1,
        symbolId: `s_sim_${index}`,
        score: 0.5,
      })),
      tests: Array.from({ length: 30 }, (_, index) => ({
        testFile: `src/test-${index}.test.ts`,
        line: index + 1,
        targetName: null,
      })),
      docs: Array.from({ length: 30 }, (_, index) => ({
        path: `docs/doc-${index}.md`,
        line: index + 1,
        match: 'match',
      })),
      blindSpots: [],
      counts: {
        total: 0,
        returned: 0,
        certain: 60,
        heuristic: 45,
        dynamicUnresolved: 0,
        partial: 0,
      },
      coverage: null,
      staleness: 'fresh',
      buildFingerprint: null,
      budget: { maxTokens: null, maxFiles: null },
    });
    expect(packet.layers.relations).toHaveLength(60);
    expect(packet.layers.summary).toHaveLength(15 + 30 + 30);
    expect(packet.counts.total).toBe(135);
    expect(packet.counts.returned).toBe(135);
    // No fake cursor: the packet is complete, so there is nothing to page.
    expect(packet.truncated).toBe(false);
    expect(packet.nextCursor).toBeNull();
  });

  it('exposes a consumable nextCursor from runContext with full totals', async () => {
    const fixture = await indexFixture('F08-refactor', 'fixd2-context');
    try {
      const options = {
        projectRoot: fixture.directory,
        cwd: fixture.directory,
        rootId: fixture.rootId,
        roots: null,
        trustConfig: false,
      };
      const first = await runContext({ ...options, target: 'src/button.ts', pageSize: 1 });
      expect(first.truncated).toBe(true);
      expect(first.nextCursor).not.toBeNull();
      expect(first.counts.total).toBeGreaterThan(first.counts.returned);
      expect(decodeOffsetCursor(first.nextCursor as string, { command: 'context' })).toBe(1);
      const second = await runContext({
        ...options,
        target: 'src/button.ts',
        pageSize: 1,
        cursor: first.nextCursor,
      });
      expect(second.counts.total).toBe(first.counts.total);
      const key = (item: { path: string; line: number; reason: string }): string =>
        `${item.path}:${String(item.line)}:${item.reason}`;
      const firstKeys = new Set(
        [...first.layers.summary, ...first.layers.relations, ...first.layers.source].map(key),
      );
      for (const item of [...second.layers.summary, ...second.layers.relations]) {
        expect(firstKeys.has(key(item))).toBe(false);
      }
    } finally {
      cleanup(fixture.directory);
    }
  }, 180_000);
});

describe('ANX-D07/D16/D17 similar candidates, ownership and search labels', () => {
  let fixture: Awaited<ReturnType<typeof indexFixture>>;
  let options: {
    projectRoot: string;
    cwd: string;
    rootId: string;
    roots: null;
    trustConfig: false;
  };

  beforeAll(async () => {
    fixture = await indexFixture('F07-api-surface', 'fixd2-reuse');
    options = {
      projectRoot: fixture.directory,
      cwd: fixture.directory,
      rootId: fixture.rootId,
      roots: null,
      trustConfig: false,
    };
  }, 240_000);

  afterAll(() => {
    cleanup(fixture.directory);
  });

  it('reports top truncation with a consumable cursor and no duplicate page', async () => {
    const first = await runSimilar({ ...options, top: 1 }, 'add');
    expect(first.truncated).toBe(true);
    expect(first.nextCursor).not.toBeNull();
    expect(first.counts.total).toBeGreaterThan(first.counts.returned);
    expect(decodeOffsetCursor(first.nextCursor as string, { command: 'similar' })).toBe(1);
    const second = await runSimilar({ ...options, top: 1, cursor: first.nextCursor }, 'add');
    expect(second.counts.total).toBe(first.counts.total);
    const firstIds = new Set(first.candidates.map((candidate) => candidate.candidate.symbolId));
    for (const candidate of second.candidates) {
      expect(firstIds.has(candidate.candidate.symbolId)).toBe(false);
    }
  }, 120_000);

  it('uses the same candidate set as preflight (no 0.55 pre-filter)', async () => {
    const similar = await runSimilar({ ...options, top: 10 }, 'add');
    const preflight = await runPreflight({
      ...options,
      target: '',
      symbol: 'add',
      depth: 2,
    });
    const similarIds = similar.candidates.map((candidate) => candidate.candidate.symbolId).sort();
    const preflightIds = preflight.similar.candidates
      .map((candidate) => candidate.candidate.symbolId)
      .sort();
    expect(preflightIds).toEqual(similarIds);
    expect(preflight.similar.total).toBe(similar.counts.total);
    // Preflight carries suggestion tiers, including the `new` band entry points;
    // every candidate must expose one of the 9.1.3 tiers.
    for (const candidate of preflight.similar.candidates) {
      expect(['reuse', 'extend', 'new']).toContain(candidate.suggestion);
    }
  }, 120_000);

  it('scopes public similar candidates by Surface ownership, not isPublic', async () => {
    // `internalHelper` is a module export (isPublic=true) but not a Surface
    // entry; the old filter would include it in --scope public.
    const search = await querySearch(options, 'internalHelper', {});
    expect(search.envelope.items.some((item) => item.isPublic && item.surface === 'internal')).toBe(
      true,
    );
    const publicOnly = await runSimilar({ ...options, scope: 'public', top: 50 }, 'add');
    expect(
      publicOnly.candidates.some((candidate) => candidate.candidate.name === 'internalHelper'),
    ).toBe(false);
    const all = await runSimilar({ ...options, scope: 'all', top: 50 }, 'add');
    expect(all.counts.total).toBeGreaterThanOrEqual(publicOnly.counts.total);
  }, 120_000);

  it('labels symbol search hits with match and score', async () => {
    const result = await querySearch(options, 'add', {});
    const exact = result.envelope.items.find(
      (item) => item.name === 'add' && item.path.endsWith('math.ts'),
    );
    expect(exact).toBeDefined();
    expect(exact?.match).toBe('exact');
    expect(exact?.score).toBe(1000);
    const fuzzy = await querySearch(options, 'ovrl', {});
    const fuzzyHit = fuzzy.envelope.items.find((item) => item.name === 'overload');
    expect(fuzzyHit).toBeDefined();
    expect(fuzzyHit?.match).toBe('fuzzy');
    expect(typeof fuzzyHit?.score).toBe('number');
    expect(fuzzyHit?.score).toBeGreaterThan(500);
    expect(fuzzyHit?.score).toBeLessThan(1000);
  }, 120_000);

  it('classifies a truly missing name as not-found', async () => {
    const result = await querySearch(options, 'definitelyMissingSymbol', {});
    expect(result.envelope.items).toHaveLength(0);
    expect(result.reason?.code).toBe('not-found');
    expect(result.reason?.coverage.filesIgnored).toBe(0);
  }, 120_000);
});

describe('ANX-D08 manual internal override conflict', () => {
  it('warns when a manual internal override hides an automated package export', async () => {
    const fixture = await indexFixture('F07-api-surface', 'fixd2-manual');
    try {
      const configPath = path.join(fixture.directory, '.nexus', 'nexus.config.json');
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
        surface: { manual: unknown[] };
      };
      config.surface.manual = [{ name: 'add', exposure: 'internal', reason: 'test override' }];
      fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
      const loaded = await loadConfig({ projectRoot: fixture.directory });
      await buildWorkspace({ projectRoot: fixture.directory, loadedConfig: loaded });
      const read = readSurface(fixture.directory, fixture.rootId);
      expect(read.surface).not.toBeNull();
      expect(
        read.surface?.warnings.some(
          (warning) =>
            warning.includes('manual override conflict') &&
            warning.includes('manual internal overrides automated public evidence'),
        ),
      ).toBe(true);
      expect(read.surface?.entries.some((entry) => entry.name === 'add')).toBe(false);
      const internal = read.surface?.internal.find((record) => record.name === 'add');
      expect(internal).toBeDefined();
      expect(internal?.manualOverrideConflict).toBe(true);
      expect(internal?.evidenceSources).toContain('package-exports');
    } finally {
      cleanup(fixture.directory);
    }
  }, 240_000);
});

describe('ANX-D09 api-diff staleness', () => {
  it('warns and reports staleness when the source changed after the last build', async () => {
    const fixture = await indexFixture('F07-api-surface', 'fixd2-stale');
    try {
      writeBaselineSnapshot({
        projectRoot: fixture.directory,
        loadedConfig: fixture.loaded,
        yes: true,
      });
      const mathPath = path.join(fixture.directory, 'src', 'math.ts');
      fs.writeFileSync(
        mathPath,
        `${fs.readFileSync(mathPath, 'utf8')}\nexport function brandNewApi(value: string): string {\n  return value;\n}\n`,
        'utf8',
      );
      const result = diffCurrentSurface({
        projectRoot: fixture.directory,
        loadedConfig: fixture.loaded,
        rootId: fixture.rootId,
      });
      expect(result.diff.staleness).not.toBe('fresh');
      expect(result.diff.staleReason).not.toBeNull();
      expect(
        result.diff.warnings.some(
          (warning) =>
            warning.code === 'E13' && warning.message.includes('workspace has unindexed changes'),
        ),
      ).toBe(true);
      expect(result.diff.notes.join('\n')).toContain('diff is not fresh');
    } finally {
      cleanup(fixture.directory);
    }
  }, 240_000);
});

describe('ANX-D10 impact when Surface evidence is unavailable', () => {
  it('does not downgrade risk, records a blind spot and merges per-root notes', async () => {
    const fixture = await indexFixture('F07-api-surface', 'fixd2-surface-missing');
    try {
      fs.rmSync(path.join(fixture.directory, '.nexus', 'roots', fixture.rootId, 'surface.json'), {
        force: true,
      });
      const result = await analyzeImpact({
        projectRoot: fixture.directory,
        cwd: fixture.directory,
        target: 'src/math.ts',
        depth: 2,
      });
      const data = impactData(result);
      const surface = data.surface as { available: boolean; diffLevel: string };
      expect(surface.available).toBe(false);
      expect(surface.diffLevel).toBe('not-available');
      const risk = data.risk as { level: string; reasons: Array<{ rule: string }> };
      expect(risk.level).toBe('High');
      expect(risk.reasons.some((reason) => reason.rule === 'surface-unavailable')).toBe(true);
      const blindSpots = data.blindSpots as Array<{ missReason: string }>;
      expect(blindSpots.some((spot) => spot.missReason === 'surface-unavailable')).toBe(true);
      expect((data.notes as string[]).join('\n')).toContain('surface evidence unavailable');
      // No-op dependency scan still reports the explicit non-truncated flag.
      expect(result.reports[0]?.dependenciesTruncated).toBe(false);
      expect(data.truncated).toBe(false);
    } finally {
      cleanup(fixture.directory);
    }
  }, 240_000);
});

describe('ANX-D11 postflight includes untracked files', () => {
  it('audits a brand-new untracked module as an added file', async () => {
    const fixture = await indexFixture('F07-api-surface', 'fixd2-untracked');
    try {
      initGit(fixture.directory);
      git(fixture.directory, ['add', '-A']);
      git(fixture.directory, ['commit', '-qm', 'baseline']);
      const newFile = path.join(fixture.directory, 'src', 'brand-new.ts');
      fs.writeFileSync(
        newFile,
        'export function brandNewExport(value: string): string {\n  return value;\n}\n',
        'utf8',
      );
      const result = await runPostflight({
        projectRoot: fixture.directory,
        cwd: fixture.directory,
        base: 'HEAD',
        failOn: 'breaking',
      });
      const changed = result.changed.files.find((file) => file.path === 'src/brand-new.ts');
      expect(changed).toBeDefined();
      expect(changed?.status).toBe('A');
      expect(result.notes.join('\n')).toContain('untracked file(s) included as added');
    } finally {
      cleanup(fixture.directory);
    }
  }, 240_000);
});

describe('ANX-D12 E05 no-result reason codes', () => {
  it('distinguishes not-covered from not-found instead of claiming covered=true', async () => {
    const directory = makeProject('F07-api-surface', 'fixd2-e05');
    try {
      await initProject(directory);
      const configPath = path.join(directory, '.nexus', 'nexus.config.json');
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
        defaults: { ignore: { files: string[] } };
      };
      config.defaults.ignore.files = ['src/internal.ts'];
      fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
      const loaded = await loadConfig({ projectRoot: directory });
      await buildWorkspace({ projectRoot: directory, loadedConfig: loaded });
      const options = { projectRoot: directory, cwd: directory, trustConfig: false };
      let caught: unknown = null;
      try {
        await querySymbol(
          { ...options, rootId: loaded.config?.workspaces.roots[0] ?? null },
          'InternalShape',
          false,
        );
      } catch (error) {
        caught = error;
      }
      expect(isNexusError(caught)).toBe(true);
      if (isNexusError(caught)) {
        expect(caught.code).toBe('E05');
        expect(caught.evidence.reasonCode).toBe('not-covered');
        expect(caught.evidence.covered).toBe(false);
      }
      const search = await querySearch(
        { ...options, rootId: loaded.config?.workspaces.roots[0] ?? null },
        'InternalShape',
        {},
      );
      expect(search.envelope.items).toHaveLength(0);
      expect(search.reason?.code).toBe('not-covered');
    } finally {
      cleanup(directory);
    }
  }, 240_000);
});

describe('ANX-D14 test-coverage-missing origin', () => {
  it('marks a pre-existing symbol as pre-existing and a new symbol as introduced', async () => {
    const fixture = await indexFixture('F08-refactor', 'fixd2-coverage');
    try {
      initGit(fixture.directory);
      git(fixture.directory, ['add', '-A']);
      git(fixture.directory, ['commit', '-qm', 'baseline']);
      const panelPath = path.join(fixture.directory, 'src', 'panel.ts');
      fs.writeFileSync(
        panelPath,
        "import { Button } from './button';\n\nexport function Panel(title: string, suffix = ''): string {\n  return Button(title) + suffix;\n}\n",
        'utf8',
      );
      const newPath = path.join(fixture.directory, 'src', 'brand-new.ts');
      fs.writeFileSync(
        newPath,
        'export function brandNewWithoutTests(): string {\n  return "new";\n}\n',
        'utf8',
      );
      git(fixture.directory, ['add', 'src/brand-new.ts']);
      await buildWorkspace({ projectRoot: fixture.directory, loadedConfig: fixture.loaded });
      const result = await runPostflight({
        projectRoot: fixture.directory,
        cwd: fixture.directory,
        base: 'HEAD',
        failOn: 'none',
      });
      const coverageFindings = result.findings.filter(
        (finding) => finding.code === 'test-coverage-missing',
      );
      const panelFinding = coverageFindings.find((finding) => finding.file === 'src/panel.ts');
      const newFinding = coverageFindings.find((finding) => finding.file === 'src/brand-new.ts');
      expect(panelFinding).toBeDefined();
      expect(panelFinding?.origin).toBe('pre-existing');
      expect(newFinding).toBeDefined();
      expect(newFinding?.origin).toBe('introduced');
    } finally {
      cleanup(fixture.directory);
    }
  }, 240_000);
});

describe('ANX-D15 verify summary truncation', () => {
  it('sets truncated=true when the 4000-char output summary is cut', async () => {
    const directory = makeProject('F07-api-surface', 'fixd2-verify');
    try {
      fs.rmSync(path.join(directory, 'src'), { recursive: true, force: true });
      fs.rmSync(path.join(directory, 'package.json'), { force: true });
      fs.rmSync(path.join(directory, 'tsconfig.json'), { force: true });
      fs.mkdirSync(path.join(directory, '.nexus'), { recursive: true });
      fs.mkdirSync(path.join(directory, 'scripts'), { recursive: true });
      fs.writeFileSync(
        path.join(directory, 'scripts', 'big-output.cjs'),
        "process.stdout.write('x'.repeat(5000));\n",
        'utf8',
      );
      fs.writeFileSync(
        path.join(directory, '.nexus', 'nexus.config.json'),
        `${JSON.stringify(
          {
            configVersion: 1,
            commands: {
              allow: [
                {
                  id: 'big-output',
                  cmd: 'node',
                  args: ['scripts/big-output.cjs'],
                  cwd: '.',
                  timeoutMs: 60_000,
                },
              ],
            },
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
      const loaded = await loadConfig({ projectRoot: directory });
      expect(loaded.config).not.toBeNull();
      const result = await runVerify({
        projectRoot: directory,
        config: loaded.config as NonNullable<LoadedConfig['config']>,
        yes: true,
        explicit: false,
        purpose: 'test',
      });
      const command = result.commands[0];
      expect(command).toBeDefined();
      expect(command?.stdoutBytes).toBeGreaterThan(4000);
      expect(command?.stdoutSummary.length).toBe(4000);
      expect(command?.truncated).toBe(true);
    } finally {
      cleanup(directory);
    }
  }, 120_000);
});

describe('ANX-D19 multi-root docs are merged', () => {
  it('keeps documentation hits from every root in impact and preflight', async () => {
    const directory = makeProject('F14-multi-root', 'fixd2-docs');
    try {
      for (const root of ['packages/lib/src/index.ts', 'packages/ui/src/index.ts']) {
        fs.appendFileSync(
          path.join(directory, root),
          '\nexport function sharedDocTarget(value: string): string {\n  return value;\n}\n',
          'utf8',
        );
      }
      await initProject(directory);
      const loaded = await loadConfig({ projectRoot: directory });
      await buildWorkspace({ projectRoot: directory, loadedConfig: loaded });
      const result = await analyzeImpact({
        projectRoot: directory,
        cwd: directory,
        target: 'sharedDocTarget',
        depth: 1,
      });
      expect(result.reports.length).toBeGreaterThanOrEqual(2);
      const expectedSearched = result.reports.reduce(
        (total, report) => total + report.docs.searchedFiles,
        0,
      );
      expect(result.reports[0]?.docs.searchedFiles).toBeGreaterThan(0);
      const data = impactData(result);
      const docs = data.docs as { searchedFiles: number; related: unknown[] };
      expect(docs.searchedFiles).toBe(expectedSearched);
      const unionKeys = new Set(
        result.reports.flatMap((report) =>
          report.docs.related.map((match) => `${match.path}\u0000${String(match.line)}`),
        ),
      );
      expect(docs.related).toHaveLength(unionKeys.size);

      const preflight = await runPreflight({
        projectRoot: directory,
        cwd: directory,
        target: 'sharedDocTarget',
        depth: 1,
      });
      expect(preflight.docs.searchedFiles).toBe(expectedSearched);
    } finally {
      cleanup(directory);
    }
  }, 300_000);
});
