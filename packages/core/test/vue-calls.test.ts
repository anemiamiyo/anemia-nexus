import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  analyzeImpact,
  buildWorkspace,
  loadConfig,
  queryDependencies,
  queryReferences,
  statusReport,
  verifyIncrementalEquivalence,
} from 'anemia-core';

import { databasePath } from '../src/store/manifest.js';
import { openReadStore, readCalls, readSymbolById } from '../src/store/read.js';
import { cleanup, indexFixture, makeEmptyProject } from './helpers.js';

const directories: string[] = [];

afterEach(() => {
  while (directories.length > 0) cleanup(directories.pop() as string);
});

const SELF = {
  serverVersion: '0.0.0',
  packageName: 'anemia-cli',
  binaryPath: 'main.js',
  projectRoot: '.',
  nodeVersion: process.versions.node,
};

interface FlatCall {
  callerFile: string;
  line: number;
  col: number;
  calleeFile: string | null;
  calleeName: string | null;
  callerName: string | null;
  resolution: string;
  relationClass: string;
  analysisEngine: string;
  unresolvedReason: string | null;
}

function callsOf(directory: string, rootId: string): FlatCall[] {
  const store = openReadStore(databasePath(directory, rootId));
  if (store === null) throw new Error('no store');
  try {
    return readCalls(store, {}).map((call) => ({
      callerFile: call.callerFile,
      line: call.line,
      col: call.col,
      calleeFile: call.calleeFile,
      calleeName:
        call.calleeSymbolId === null
          ? null
          : (readSymbolById(store, call.calleeSymbolId)?.nameChain ?? null),
      callerName:
        call.callerSymbolId === null
          ? null
          : (readSymbolById(store, call.callerSymbolId)?.nameChain ?? null),
      resolution: call.resolution,
      relationClass: call.relationClass,
      analysisEngine: call.analysisEngine,
      unresolvedReason: call.unresolvedReason,
    }));
  } finally {
    store.db.close();
  }
}

describe('Vue <script> call graph (docs/08 8.1, docs/24 §24.4)', () => {
  it(
    'extracts script-setup/script/composable/import-alias/cross-SFC calls and never template calls',
    { timeout: 180_000 },
    async () => {
      const fixture = await indexFixture('F20-vue-script-calls', 'f20-calls');
      directories.push(fixture.directory);
      expect(fixture.build.failedRoots).toEqual([]);

      const calls = callsOf(fixture.directory, fixture.rootId);
      expect(calls).toHaveLength(11);
      expect(calls.every((call) => call.analysisEngine === 'vue-script')).toBe(true);

      const edges = calls.map(
        (call) =>
          `${call.callerFile}:${call.line}:${call.col} -> ${call.calleeFile ?? '-'} ${call.calleeName ?? '?'} ${call.resolution}`,
      );
      expect(edges).toEqual([
        'src/Both.vue:6:26 -> src/Both.vue plainSide direct',
        'src/Both.vue:14:19 -> src/Both.vue setupSide direct',
        'src/Parent.vue:7:9 -> src/math.ts add typed',
        'src/Parent.vue:11:2 -> src/Parent.vue local direct',
        'src/Parent.vue:12:2 -> src/Child.vue childHelper typed',
        'src/Parent.vue:13:2 -> - ? unresolved',
        'src/Parent.vue:14:24 -> src/composables/useCounter.ts useCounter typed',
        'src/Parent.vue:16:7 -> src/math.ts format typed',
        'src/Parent.vue:19:0 -> src/Parent.vue run direct',
        'src/Plain.vue:5:9 -> src/math.ts add typed',
        'src/Plain.vue:8:21 -> src/math.ts add typed',
      ]);

      // Template expressions are inside <template>; the shadow program contains
      // them, so this asserts the isInsideTemplate interception actually ran.
      expect(calls.some((call) => call.callerFile === 'src/TemplateOnly.vue')).toBe(false);
      expect(calls.some((call) => call.callerFile === 'src/Child.vue')).toBe(false);
      expect(
        calls
          .filter((call) => call.callerFile === 'src/Parent.vue')
          .every((call) => call.line <= 19),
      ).toBe(true);
      expect(calls.some((call) => call.calleeName === 'increment')).toBe(false);

      const missing = calls.find(
        (call) => call.callerFile === 'src/Parent.vue' && call.line === 13,
      );
      expect(missing?.resolution).toBe('unresolved');
      expect(missing?.calleeFile).toBeNull();
      expect(missing?.calleeName).toBeNull();
      expect(missing?.unresolvedReason).toBe('unresolved-symbol');
      expect(missing?.relationClass).toBe('dynamic-unresolved');

      const runCallers = calls.filter(
        (call) => call.callerFile === 'src/Parent.vue' && call.line >= 11 && call.line <= 16,
      );
      expect(runCallers.every((call) => call.callerName === 'run')).toBe(true);
    },
  );

  it(
    'discloses template calls as a blind spot, keeps deps notes aligned and exposes accurate capabilities',
    { timeout: 180_000 },
    async () => {
      const fixture = await indexFixture('F20-vue-script-calls', 'f20-disclosure');
      directories.push(fixture.directory);

      const deps = await queryDependencies(
        { projectRoot: fixture.directory, cwd: fixture.directory, rootId: fixture.rootId },
        'childHelper',
        'call',
        true,
      );
      expect(deps.envelope.items).toHaveLength(1);
      expect(deps.envelope.items[0]?.sourceFile).toBe('src/Parent.vue');
      expect(deps.envelope.items[0]?.line).toBe(12);
      expect(deps.envelope.items[0]?.analysisEngine).toBe('vue-script');
      expect(deps.envelope.notes.join('\n')).toContain('Vue template calls are not analyzed');

      const blindSpots = deps.data.blindSpots as Array<{
        category: string;
        missReason: string;
        affectedFiles: number;
        potentiallyAffectedSymbols: number | null;
        manualCheckHint: string;
        sample: string[];
      }>;
      const templateBlindSpot = blindSpots.find((spot) => spot.missReason === 'out-of-scope');
      expect(templateBlindSpot).toBeDefined();
      expect(templateBlindSpot?.category).toBe('code');
      expect(templateBlindSpot?.affectedFiles).toBe(5);
      expect(templateBlindSpot?.potentiallyAffectedSymbols).toBeNull();
      expect(templateBlindSpot?.manualCheckHint).toContain('Vue <script>');
      expect(templateBlindSpot?.sample).toEqual([
        'src/Both.vue',
        'src/Child.vue',
        'src/Parent.vue',
        'src/Plain.vue',
        'src/TemplateOnly.vue',
      ]);

      const status = await statusReport({
        projectRoot: fixture.directory,
        cwd: fixture.directory,
        self: SELF,
      });
      expect(status.capabilities.callGraph).toBe('static-ts+vue-script');
      expect(status.capabilities.callGraphTemplate).toBe('not-analyzed');
      expect(status.roots[0]?.calls).toBe(11);
      expect(status.coverage.calls).toBe(11);
    },
  );

  it(
    'keeps script call sites as references without promoting template call sites to calls',
    { timeout: 180_000 },
    async () => {
      const fixture = await indexFixture('F20-vue-script-calls', 'f20-references');
      directories.push(fixture.directory);

      const references = await queryReferences(
        { projectRoot: fixture.directory, cwd: fixture.directory, rootId: fixture.rootId },
        'format',
        true,
      );
      const referenceSites = references.envelope.items.map(
        (item) => `${item.path}:${item.line}:${item.col}`,
      );
      // Script call point and both template call points remain references.
      expect(referenceSites).toContain('src/Parent.vue:16:7');
      expect(referenceSites).toContain('src/Parent.vue:23:26');
      expect(referenceSites).toContain('src/Parent.vue:24:28');

      const calls = await queryDependencies(
        { projectRoot: fixture.directory, cwd: fixture.directory, rootId: fixture.rootId },
        'format',
        'call',
        true,
      );
      expect(calls.envelope.items).toHaveLength(1);
      expect(calls.envelope.items[0]?.sourceFile).toBe('src/Parent.vue');
      expect(calls.envelope.items[0]?.line).toBe(16);
      expect(calls.envelope.items.every((item) => item.analysisEngine === 'vue-script')).toBe(true);
      expect(calls.envelope.items.some((item) => item.line === 23 || item.line === 24)).toBe(false);

      // A reference edge and a call edge for the same site are merged, not
      // counted twice (docs/08-relations.md 8.3).
      const impact = await analyzeImpact({
        projectRoot: fixture.directory,
        cwd: fixture.directory,
        rootId: fixture.rootId,
        target: 'useCounter',
        depth: 2,
      });
      const direct = impact.reports[0]?.direct.items ?? [];
      const atCallSite = direct.filter(
        (item) => item.path === 'src/Parent.vue' && item.line === 14,
      );
      expect(atCallSite).toHaveLength(1);
      expect(
        direct.filter(
          (item, index) =>
            direct.findIndex(
              (other) =>
                other.path === item.path &&
                other.line === item.line &&
                other.col === item.col &&
                other.reason === item.reason,
            ) === index,
        ).length,
      ).toBe(direct.length);
    },
  );

  it(
    'is deterministic and passes the 12.2 incremental/full equivalence gate for call edges',
    { timeout: 240_000 },
    async () => {
      const fixture = await indexFixture('F20-vue-script-calls', 'f20-equivalence');
      directories.push(fixture.directory);
      const before = callsOf(fixture.directory, fixture.rootId);

      const rebuilt = await buildWorkspace({
        projectRoot: fixture.directory,
        loadedConfig: fixture.loaded,
      });
      expect(rebuilt.failedRoots).toEqual([]);
      expect(callsOf(fixture.directory, fixture.rootId)).toEqual(before);

      // Touch the SFC without touching script/template call positions.
      fs.appendFileSync(
        path.join(fixture.directory, 'src', 'Parent.vue'),
        '\n<!-- equivalence touch -->\n',
      );
      const incremental = await buildWorkspace({
        projectRoot: fixture.directory,
        loadedConfig: fixture.loaded,
        mode: 'update',
      });
      expect(incremental.failedRoots).toEqual([]);
      const incrementalCalls = callsOf(fixture.directory, fixture.rootId);

      const fullDirectory = makeEmptyProject('f20-full');
      directories.push(fullDirectory);
      for (const entry of ['src', 'tsconfig.json', 'package.json']) {
        fs.cpSync(path.join(fixture.directory, entry), path.join(fullDirectory, entry), {
          recursive: true,
        });
      }
      fs.mkdirSync(path.join(fullDirectory, '.nexus'), { recursive: true });
      fs.copyFileSync(
        path.join(fixture.directory, '.nexus', 'nexus.config.json'),
        path.join(fullDirectory, '.nexus', 'nexus.config.json'),
      );
      const fullLoaded = await loadConfig({ projectRoot: fullDirectory });
      const fullBuild = await buildWorkspace({
        projectRoot: fullDirectory,
        loadedConfig: fullLoaded,
      });
      expect(fullBuild.failedRoots).toEqual([]);

      const equivalence = verifyIncrementalEquivalence({
        incrementalProject: fixture.directory,
        fullProject: fullDirectory,
      });
      expect(equivalence.fields.filter((field) => !field.equal)).toEqual([]);
      expect(equivalence.pass).toBe(true);

      const fullRootId = fullLoaded.config?.workspaces.roots[0] ?? '';
      expect(callsOf(fullDirectory, fullRootId)).toEqual(incrementalCalls);
    },
  );
});

describe('Vue <script> dependencies under a nested root (F23)', () => {
  it(
    'resolves .vue and .ts script imports when the root is not the project root',
    { timeout: 180_000 },
    async () => {
      const fixture = await indexFixture('F23-vue-script-subroot', 'f23-vue-subroot');
      directories.push(fixture.directory);
      expect(fixture.build.failedRoots).toEqual([]);
      expect(fixture.loaded.config?.workspaces.roots).toHaveLength(1);

      const deps = await queryDependencies(
        { projectRoot: fixture.directory, cwd: fixture.directory, rootId: fixture.rootId },
        'packages/app/src/App.vue',
        'file',
        false,
      );
      const edges = deps.envelope.items
        .map(
          (item) =>
            `${item.specifier} -> ${item.targetFile ?? '-'} ${item.relationClass}/${item.confidence}`,
        )
        .sort();
      expect(edges).toEqual([
        './Child.vue -> packages/app/src/Child.vue certain/typed',
        './math -> packages/app/src/math.ts certain/typed',
      ]);
      expect(
        deps.envelope.items.every((item) => item.unresolvedReason === null),
        `unexpected unresolved vue-script edges: ${JSON.stringify(
          deps.envelope.items.map((item) => [item.specifier, item.unresolvedReason]),
        )}`,
      ).toBe(true);
    },
  );

  it('accepts a cwd-relative target from inside a nested root', { timeout: 180_000 }, async () => {
    const fixture = await indexFixture('F23-vue-script-subroot', 'f23-cwd');
    directories.push(fixture.directory);
    const cwd = path.join(fixture.directory, 'packages', 'app');

    const deps = await queryDependencies(
      { projectRoot: fixture.directory, cwd, rootId: fixture.rootId },
      'src/App.vue',
      'file',
      false,
    );
    expect(deps.envelope.items).toHaveLength(2);
    expect(deps.envelope.notes.some((note) => note.startsWith('path-basis'))).toBe(true);

    const impact = await analyzeImpact({
      projectRoot: fixture.directory,
      cwd,
      rootId: fixture.rootId,
      target: 'src/App.vue',
    });
    expect(impact.reports).toHaveLength(1);
    expect(impact.reports[0]?.target.filePath).toBe('packages/app/src/App.vue');
  });
});
