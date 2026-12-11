import fs from 'node:fs';
import path from 'node:path';

import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import {
  analyzeImpact,
  buildWorkspace,
  diffCurrentSurface,
  loadConfig,
  queryDependencies,
  queryReferences,
  querySearch,
  querySymbol,
  readSurface,
  runDoctor,
  runDoctorRepair,
  statusReport,
  writeBaselineSnapshot,
} from 'anemia-core';
import {
  cleanup,
  indexFixture,
  initProject,
  makeProject,
  TMP_ROOT,
  type IndexedFixture,
} from './helpers.js';

const created: string[] = [];

function project(fixtureName: string, label: string): string {
  const directory = makeProject(fixtureName, label);
  created.push(directory);
  return directory;
}

afterAll(() => {
  for (const directory of created) {
    try {
      cleanup(directory);
    } catch {
      // best effort
    }
  }
});

function firstItems(envelope: {
  items?: Array<Record<string, unknown>>;
  byRoot?: Array<{ items: Array<Record<string, unknown>> }>;
}): Array<Record<string, unknown>> {
  if (Array.isArray(envelope.byRoot)) return envelope.byRoot.flatMap((group) => group.items);
  return envelope.items ?? [];
}

describe('Vue import aliases (P0-2 / P1-3)', () => {
  let fixture: IndexedFixture;

  beforeEach(async () => {
    fixture = await indexFixture('F05-vue-sfc', 'reg-vue');
    created.push(fixture.directory);
  });

  it('resolves an SFC import to a certain dependency edge', async () => {
    // TypeScript cannot resolve `.vue`; the dependency graph must still record
    // an explicit, certain edge (docs/08-relations.md 8.1).
    fs.writeFileSync(
      path.join(fixture.directory, 'src/index.ts'),
      `import ChildCard from './components/ChildCard.vue';\n\nexport { ChildCard };\n`,
    );
    const loaded = await loadConfig({ projectRoot: fixture.directory });
    await buildWorkspace({ projectRoot: fixture.directory, loadedConfig: loaded });

    const result = await queryDependencies(
      { projectRoot: fixture.directory, cwd: fixture.directory, rootId: fixture.rootId },
      'src/index.ts',
      'file',
      false,
    );
    const child = result.envelope.items.find(
      (item) => item.targetFile === 'src/components/ChildCard.vue',
    );
    expect(child).toBeDefined();
    expect(child?.relationClass).toBe('certain');
    expect(child?.unresolvedReason ?? null).toBeNull();

    // `<script setup>` imports are parsed from the SFC body; `.vue` -> `.vue`
    // component imports must be edges as well.
    const fromSfc = await queryDependencies(
      { projectRoot: fixture.directory, cwd: fixture.directory, rootId: fixture.rootId },
      'src/App.vue',
      'file',
      false,
    );
    expect(
      fromSfc.envelope.items.some(
        (item) =>
          item.targetFile === 'src/components/ChildCard.vue' && item.relationClass === 'certain',
      ),
    ).toBe(true);
  }, 240_000);

  it('resolves ChildCard to the component and points template edges at it', async () => {
    const options = {
      projectRoot: fixture.directory,
      cwd: fixture.directory,
      rootId: fixture.rootId,
    };
    const symbol = await querySymbol(options, 'ChildCard', false);
    const symbolItems = firstItems(symbol.envelope as never);
    expect(symbolItems).toHaveLength(1);
    expect(symbolItems[0]?.kind).toBe('component');
    expect(symbolItems[0]?.path).toBe('src/components/ChildCard.vue');

    const references = await queryReferences(options, 'ChildCard', true);
    const items = firstItems(references.envelope as never);
    expect(
      items.some(
        (item) =>
          item.role === 'template:component-use' && item.path === 'src/App.vue' && item.line === 22,
      ),
    ).toBe(true);
    expect(
      items.some((item) => item.role === 'read' && item.path === 'src/App.vue' && item.line === 2),
    ).toBe(true);
  });

  it('collapses duplicate bindings of one external import into one symbol', async () => {
    // Two extra SFCs importing the same external binding must not create two
    // `#hash` symbols (docs/05-data-model.md 5.9).
    fs.writeFileSync(
      path.join(fixture.directory, 'src/components/RefOne.vue'),
      `<script setup lang="ts">\nimport { ref } from 'vue';\nconst value = ref(1);\n</script>\n<template><p>{{ value }}</p></template>\n`,
    );
    fs.writeFileSync(
      path.join(fixture.directory, 'src/components/RefTwo.vue'),
      `<script setup lang="ts">\nimport { ref } from 'vue';\nconst value = ref(2);\n</script>\n<template><p>{{ value }}</p></template>\n`,
    );
    const loaded = await loadConfig({ projectRoot: fixture.directory });
    await buildWorkspace({ projectRoot: fixture.directory, loadedConfig: loaded });

    const options = {
      projectRoot: fixture.directory,
      cwd: fixture.directory,
      rootId: fixture.rootId,
    };
    const search = await querySearch(options, 'ref', {});
    const hits = firstItems(search.envelope as never).filter((item) => item.name === 'ref');
    expect(hits.length).toBe(1);
    const symbol = await querySymbol(options, 'ref', false);
    expect(firstItems(symbol.envelope as never)).toHaveLength(1);
  }, 240_000);
});

describe('nested root API governance (P0-1)', () => {
  it('classifies a removed nested-root public export as breaking', async () => {
    const directory = project('F14-multi-root', 'reg-diff');
    await initProject(directory, { skipTypecheck: true });
    const loaded = await loadConfig({ projectRoot: directory });
    const build = await buildWorkspace({ projectRoot: directory, loadedConfig: loaded });
    expect(build.failedRoots).toEqual([]);
    writeBaselineSnapshot({ projectRoot: directory, loadedConfig: loaded, yes: true });

    fs.writeFileSync(
      path.join(directory, 'packages/lib/src/index.ts'),
      `export const libRenamed = 'lib';\n`,
    );
    const reloaded = await loadConfig({ projectRoot: directory });
    await buildWorkspace({ projectRoot: directory, loadedConfig: reloaded });
    const diff = diffCurrentSurface({ projectRoot: directory, loadedConfig: reloaded });
    // Before the path-normalisation fix the Surface was empty, so the removal
    // was classified `internal` and CI stayed green.
    expect(diff.diff.counts.breaking).toBeGreaterThan(0);
  }, 240_000);
});

describe('impact root ownership (P1-4)', () => {
  it('analyses a path target only in the root that owns it', async () => {
    const directory = project('F14-multi-root', 'reg-impact');
    await initProject(directory, { skipTypecheck: true });
    const loaded = await loadConfig({ projectRoot: directory });
    const build = await buildWorkspace({ projectRoot: directory, loadedConfig: loaded });
    expect(build.failedRoots).toEqual([]);

    const result = await analyzeImpact({
      projectRoot: directory,
      cwd: directory,
      roots: 'all',
      target: 'packages/ui/src/button.ts',
    });
    expect(result.reports.map((report) => report.rootId)).toEqual(['f14-ui']);
    expect(result.notes.some((note) => note.includes('target is not present'))).toBe(true);
  }, 240_000);
});

describe('cross-root consumers (docs/10 10.1)', () => {
  it('reports sibling-root consumers that the cross-root contract keeps out of the graph', async () => {
    const directory = project('F14-multi-root', 'reg-cross-consumer');
    await initProject(directory, { skipTypecheck: true });
    const loaded = await loadConfig({ projectRoot: directory });
    const build = await buildWorkspace({ projectRoot: directory, loadedConfig: loaded });
    expect(build.failedRoots).toEqual([]);

    const result = await analyzeImpact({
      projectRoot: directory,
      cwd: directory,
      roots: 'all',
      target: 'packages/ui/src/button.ts',
    });
    const report = result.reports[0];
    expect(report?.rootId).toBe('f14-ui');
    expect(report?.risk.level).toBe('High');
    expect(
      report?.risk.reasons.some((reason) => reason.rule === 'cross-root-unresolved-consumer'),
    ).toBe(true);
    const blindSpot = report?.blindSpots.find(
      (entry) => entry.missReason === 'package-boundary-consumer',
    );
    expect(blindSpot?.category).toBe('multi-root');
    expect(blindSpot?.affectedFiles).toBe(1);
    expect(blindSpot?.sample).toContain('packages/app/src/main.ts');
  }, 240_000);

  it('does not present the sum of same-name symbols across roots as one reference count', async () => {
    const directory = project('F25-same-name', 'reg-cross-refs');
    await initProject(directory, { skipTypecheck: true });
    const loaded = await loadConfig({ projectRoot: directory });
    const build = await buildWorkspace({ projectRoot: directory, loadedConfig: loaded });
    expect(build.failedRoots).toEqual([]);

    const refs = await queryReferences(
      { projectRoot: directory, cwd: directory, roots: 'all' },
      'Widget',
      true,
    );
    expect(refs.envelope.byRoot?.length ?? 0).toBe(2);
    expect(
      refs.envelope.notes.some((note) =>
        note.includes('matched 2 distinct Symbol identities named "Widget"'),
      ),
    ).toBe(true);
  }, 240_000);
});

describe('Surface degradation visibility (P1-5)', () => {
  it('surfaces empty-Surface reasons in status/doctor and refuses an empty baseline', async () => {
    const directory = project('F07-api-surface', 'reg-surface-degraded');
    await initProject(directory, { skipTypecheck: true });
    const packagePath = path.join(directory, 'package.json');
    const packageJson = JSON.parse(fs.readFileSync(packagePath, 'utf8')) as {
      exports: Record<string, unknown>;
    };
    // `lib/` is not mirrored to `src/` (only the conventional `dist/` layout is),
    // so this stays a genuinely unresolvable build-output export.
    packageJson.exports = { '.': { types: './lib/index.d.ts', import: './lib/index.js' } };
    fs.writeFileSync(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`);
    const loaded = await loadConfig({ projectRoot: directory });
    const build = await buildWorkspace({ projectRoot: directory, loadedConfig: loaded });
    expect(build.failedRoots).toEqual([]);

    const rootId = loaded.config?.workspaces.roots[0] ?? '';
    const surface = readSurface(directory, rootId).surface;
    expect(surface).not.toBeNull();
    expect(surface?.entries.length).toBe(0);
    expect((surface?.warnings.length ?? 0) > 0).toBe(true);

    const status = await statusReport({
      projectRoot: directory,
      cwd: directory,
      self: {
        serverVersion: 'test',
        packageName: 'anemia-core',
        binaryPath: 'nex',
        projectRoot: directory,
        nodeVersion: process.versions.node,
      },
    });
    expect(status.warnings.some((warning) => warning.code === 'E11')).toBe(true);

    const doctor = await runDoctor({ projectRoot: directory });
    const surfaceCheck = doctor.checks.find((entry) => entry.id.startsWith('surface:'));
    expect(surfaceCheck?.status).toBe('warn');
    expect(surfaceCheck?.detail).toContain('0 public entries');

    expect(() =>
      writeBaselineSnapshot({
        projectRoot: directory,
        loadedConfig: loaded,
        yes: true,
      }),
    ).toThrow(/empty API baseline/);
  }, 240_000);
});

describe('doctor --repair zero side effects (P1-6)', () => {
  it('leaves workspace.json untouched when the root set cannot be resolved', async () => {
    const directory = project('F14-multi-root', 'reg-repair');
    await initProject(directory, { skipTypecheck: true });
    const configPath = path.join(directory, '.nexus', 'nexus.config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
      workspaces: { roots: string[] };
    };
    config.workspaces.roots = [];
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    const workspacePath = path.join(directory, '.nexus', 'workspace.json');
    const before = fs.readFileSync(workspacePath, 'utf8');

    const repair = await runDoctorRepair({ projectRoot: directory });
    expect(
      repair.actions.some((action) => action.id === 'config' && action.status === 'failed'),
    ).toBe(true);
    expect(repair.workspace.repaired).toBe(false);
    expect(fs.readFileSync(workspacePath, 'utf8')).toBe(before);
    expect(repair.exitCode).not.toBe(0);
  }, 240_000);
});

void TMP_ROOT;
