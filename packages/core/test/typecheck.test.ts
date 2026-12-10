import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { runInit } from 'anemia-core';

import { checkTypecheck, hasVueSources } from '../src/discovery/typecheck.js';

import { REPO_ROOT, cleanup, makeProject } from './helpers.js';

const F05 = path.join(REPO_ROOT, 'fixtures', 'F05-vue-sfc');

describe('root typecheck gate', () => {
  const directories: string[] = [];

  afterEach(() => {
    for (const directory of directories.splice(0)) cleanup(directory);
  });

  it('accepts a Vue root whose .ts files import .vue components without a shim', async () => {
    expect(hasVueSources(F05)).toBe(true);
    const result = await checkTypecheck(F05, path.join(F05, 'tsconfig.json'));
    expect(result.outputSummary).toBe('');
    expect(result.ok).toBe(true);
  });

  it('selects the Vue root during init instead of aborting with E15', async () => {
    // runInit writes `.nexus/nexus.config.json` by default, so it must run on a
    // copy: mutating the checked-in fixture made the second local run fail with
    // "configuration already exists".
    const directory = makeProject('F05-vue-sfc', 'typecheck-init');
    directories.push(directory);
    const plan = await runInit({
      projectRoot: directory,
      roots: 'all',
      nonInteractive: true,
      yes: true,
    });
    expect(plan.selected).toEqual(['fixture-vue-sfc']);
    expect(plan.candidates.find((candidate) => candidate.selected)?.typecheck).toBe('pass');
  });

  it('reports real type errors inside .vue files instead of only suppressing TS2307', async () => {
    const directory = makeProject('F05-vue-sfc', 'typecheck-vue-error');
    directories.push(directory);
    const appPath = path.join(directory, 'src', 'App.vue');
    const source = fs.readFileSync(appPath, 'utf8');
    fs.writeFileSync(
      appPath,
      source.replace(/\n<\/template>\s*$/, '\n  <p>{{ missingThing }}</p>\n</template>\n'),
      'utf8',
    );

    const result = await checkTypecheck(directory, path.join(directory, 'tsconfig.json'));
    expect(result.ok).toBe(false);
    expect(result.outputSummary).toContain('App.vue');
    expect(result.outputSummary).toContain('missingThing');
  });
});
