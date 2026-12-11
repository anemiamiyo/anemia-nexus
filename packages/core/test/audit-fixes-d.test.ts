/**
 * Regression tests for the Lead-owned P1 fixes from the pre-release audit:
 *   ANX-D01 root-scoped Surface diff must not report sibling roots as removed
 *   ANX-D02 search truncation must be observable (truncated/counts)
 *   ANX-D04 `api-snapshot --root` must preserve the other baseline roots
 *   ANX-D05 git paths must be read literally (non-ASCII / quoted paths)
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  buildWorkspace,
  diffCurrentSurface,
  loadConfig,
  querySearch,
  readBaseline,
  writeBaselineSnapshot,
  type LoadedConfig,
} from 'anemia-core';
// `diffNameStatus` is an internal audit helper, not part of the public index.
import { diffNameStatus } from '../src/audit/git.js';

import { cleanup, initProject, makeEmptyProject, makeProject } from './helpers.js';

const UNICODE_NAME = '\u6309\u94ae.ts';

function git(directory: string, args: string[]): string {
  return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim();
}

describe('ANX-D05 git diff paths are literal', () => {
  it('reports a modified non-ASCII path instead of a quoted escape sequence', () => {
    const directory = makeEmptyProject('fixd-git-unicode');
    try {
      git(directory, ['init', '-q']);
      git(directory, ['config', 'user.email', 'audit@example.test']);
      git(directory, ['config', 'user.name', 'Audit']);
      fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
      const file = path.join(directory, 'src', UNICODE_NAME);
      fs.writeFileSync(file, 'export const value = 1;\n', 'utf8');
      git(directory, ['add', '-A']);
      git(directory, ['commit', '-qm', 'base']);
      fs.writeFileSync(file, 'export const value = 2;\n', 'utf8');

      const changes = diffNameStatus(directory, 'HEAD');
      expect(changes).toHaveLength(1);
      expect(changes[0]?.status).toBe('M');
      expect(changes[0]?.file).toBe(`src/${UNICODE_NAME}`);
    } finally {
      cleanup(directory);
    }
  }, 60_000);
});

describe('ANX-D02 search truncation is observable', () => {
  it('sets truncated=true and keeps the full hit total when the symbol cap is hit', async () => {
    const directory = makeEmptyProject('fixd-search-cap');
    try {
      fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(directory, 'package.json'),
        JSON.stringify({
          name: 'fixd-search-cap',
          version: '0.0.0',
          private: true,
          type: 'module',
        }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(directory, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            strict: true,
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            target: 'ES2022',
          },
          include: ['src/**/*.ts'],
        }),
        'utf8',
      );
      const lines: string[] = [];
      for (let index = 0; index < 230; index += 1) {
        lines.push(`export function fn${String(index).padStart(3, '0')}(): number {`);
        lines.push(`  return ${index};`);
        lines.push('}');
      }
      fs.writeFileSync(path.join(directory, 'src', 'symbols.ts'), `${lines.join('\n')}\n`, 'utf8');
      await initProject(directory, { skipTypecheck: true });
      const loaded = await loadConfig({ projectRoot: directory });
      const build = await buildWorkspace({ projectRoot: directory, loadedConfig: loaded });
      expect(build.failedRoots).toEqual([]);

      const result = await querySearch({ projectRoot: directory, cwd: directory }, 'fn', {});
      expect(result.envelope.items.length).toBe(200);
      expect(result.envelope.truncated).toBe(true);
      expect(result.envelope.counts.total).toBeGreaterThanOrEqual(230);
      expect(result.envelope.counts.returned).toBe(200);
      expect(result.notes.some((note) => note.includes('capped at 200 symbols'))).toBe(true);
    } finally {
      cleanup(directory);
    }
  }, 240_000);
});

describe('ANX-D01/D04 root-scoped Surface diff and baseline update', () => {
  let directory = '';
  let loaded: LoadedConfig;
  let baselineRoots: string[] = [];

  beforeAll(async () => {
    directory = makeProject('F14-multi-root', 'fixd-multi-root');
    fs.writeFileSync(
      path.join(directory, 'packages', 'ui', 'src', UNICODE_NAME),
      "export function unicodeExport(): string {\n  return 'v1';\n}\n",
      'utf8',
    );
    const uiIndex = path.join(directory, 'packages', 'ui', 'src', 'index.ts');
    fs.writeFileSync(
      uiIndex,
      `export * from './${UNICODE_NAME.replace(/\.ts$/, '.js')}';\n${fs.readFileSync(uiIndex, 'utf8')}`,
      'utf8',
    );
    await initProject(directory, { skipTypecheck: true });
    loaded = await loadConfig({ projectRoot: directory });
    const build = await buildWorkspace({ projectRoot: directory, loadedConfig: loaded });
    expect(build.failedRoots).toEqual([]);
    writeBaselineSnapshot({ projectRoot: directory, loadedConfig: loaded, yes: true });
    baselineRoots = Object.keys(
      readBaseline(path.join(directory, 'nexus.baseline.json')).baseline?.roots ?? {},
    ).sort();
    expect(baselineRoots.length).toBeGreaterThanOrEqual(2);
  }, 300_000);

  afterAll(() => {
    cleanup(directory);
  });

  it('does not report an unchanged sibling root as root-removed', () => {
    const result = diffCurrentSurface({
      projectRoot: directory,
      loadedConfig: loaded,
      rootId: 'f14-ui',
    });
    expect(result.diff.items.filter((item) => item.code === 'root-removed')).toEqual([]);
    expect(result.diff.items.filter((item) => item.rootId === 'f14-lib')).toEqual([]);
  }, 120_000);

  it('updates one root without dropping the other baseline roots', () => {
    const written = writeBaselineSnapshot({
      projectRoot: directory,
      loadedConfig: loaded,
      rootId: 'f14-ui',
      yes: true,
    });
    expect(Object.keys(written.baseline.roots).sort()).toEqual(baselineRoots);
    const reread = readBaseline(path.join(directory, 'nexus.baseline.json')).baseline;
    expect(reread).not.toBeNull();
    expect(Object.keys(reread?.roots ?? {}).sort()).toEqual(baselineRoots);
  }, 120_000);
});
