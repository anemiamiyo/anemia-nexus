/**
 * Regression test for ANX-E01: `api-snapshot` before any successful build used
 * to write an empty baseline (`roots: {}`) and exit 0, which made every later
 * `api-diff --fail-on breaking` pass. The core writer must refuse instead.
 */
import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { isNexusError, writeBaselineSnapshot } from 'anemia-core';

import { cleanup, initProject, makeProject } from './helpers.js';

describe('ANX-E01 api-snapshot refuses an empty baseline', () => {
  it('throws E19 and leaves no baseline file when no root has been built', async () => {
    const directory = makeProject('F07-api-surface', 'fixe-empty-baseline');
    try {
      await initProject(directory, { skipTypecheck: true });
      let caught: unknown;
      try {
        writeBaselineSnapshot({ projectRoot: directory, loadedConfig: null, yes: true });
      } catch (error) {
        caught = error;
      }
      expect(isNexusError(caught)).toBe(true);
      expect((caught as { code?: string }).code).toBe('E19');
      expect(fs.existsSync(path.join(directory, 'nexus.baseline.json'))).toBe(false);
    } finally {
      cleanup(directory);
    }
  }, 120_000);
});
