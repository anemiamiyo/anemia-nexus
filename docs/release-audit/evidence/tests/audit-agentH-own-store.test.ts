/**
 * Agent H — own finding ANX-H01: with a readable manifest but an unreadable
 * index database, `symbol` / `references` answer "E05 symbol does not exist"
 * and `search` answers success with zero hits, while `status` already knows the
 * root is `failed`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterAll, describe, expect, it } from 'vitest';

import {
  buildWorkspace,
  loadConfig,
  queryDependencies,
  queryReferences,
  querySearch,
  querySymbol,
  runInit,
  statusReport,
} from 'anemia-core';

import { databasePath, manifestPath, readManifest } from '../../../../packages/core/src/store/manifest.js';

const SAND = fs.mkdtempSync(path.join(os.tmpdir(), 'anx-audit-h-h01-'));
const created: string[] = [];

afterAll(() => {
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

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

const TS_CONFIG = `${JSON.stringify(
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
)}\n`;

interface Broken {
  directory: string;
  rootId: string;
  dbFile: string;
}

async function brokenProject(label: string, breaker: (dbFile: string) => void): Promise<Broken> {
  const directory = fs.mkdtempSync(path.join(SAND, `${label}-`));
  created.push(directory);
  write(
    path.join(directory, 'package.json'),
    `${JSON.stringify({ name: `h-${label}`, private: true, version: '0.0.0', type: 'module' })}\n`,
  );
  write(path.join(directory, 'tsconfig.json'), TS_CONFIG);
  write(
    path.join(directory, 'src/index.ts'),
    'export function alpha(value: number): number {\n  return value + 1;\n}\nexport const beta = 2;\n',
  );
  await runInit({
    projectRoot: directory,
    roots: 'all',
    writeConfig: true,
    yes: true,
    nonInteractive: true,
    skipTypecheck: true,
  });
  const loaded = await loadConfig({ projectRoot: directory });
  const built = await buildWorkspace({ projectRoot: directory, loadedConfig: loaded });
  const rootId = built.roots[0]?.rootId ?? '';
  const dbFile = databasePath(directory, rootId);
  expect(fs.existsSync(dbFile)).toBe(true);
  breaker(dbFile);
  return { directory, rootId, dbFile };
}

const CASES: Array<{
  label: string;
  breaker: (dbFile: string) => void;
  expectedStatus: 'failed' | 'fresh';
}> = [
  { label: 'missing-db', breaker: (dbFile) => fs.rmSync(dbFile), expectedStatus: 'failed' },
  {
    label: 'corrupt-db',
    breaker: (dbFile) => fs.writeFileSync(dbFile, 'this is not sqlite '.repeat(200)),
    expectedStatus: 'fresh',
  },
  {
    label: 'schema-v3-db',
    breaker: (dbFile) => {
      const db = new DatabaseSync(dbFile);
      db.exec("update meta set value = '3' where key = 'schema_version'");
      db.close();
    },
    expectedStatus: 'fresh',
  },
];

describe('H own finding ANX-H01: unreadable index is reported as symbol absence', () => {
  for (const testCase of CASES) {
    it(`ANX-H01 ${testCase.label}: symbol/references say E05, search says success, status says failed`, async () => {
      const project = await brokenProject(testCase.label, testCase.breaker);
      const manifest = readManifest(manifestPath(project.directory, project.rootId)).manifest;
      expect(manifest).not.toBeNull();

      const status = await statusReport({
        projectRoot: project.directory,
        cwd: project.directory,
        trustConfig: false,
        self: {
          serverVersion: '',
          packageName: '',
          binaryPath: '',
          projectRoot: '.',
          nodeVersion: process.versions.node,
        },
      });
      // Observed: a missing DB is classified `failed`, while a corrupt DB or a
      // schema-mismatched DB keeps `staleness: fresh` (the manifest alone is
      // trusted); either way the query layer below answers as if the symbol had
      // been searched in a healthy index.
      expect(status.state).toBe('ready');
      expect(status.roots[0]?.staleness).toBe(testCase.expectedStatus);

      // ... but a symbol query reports confirmed absence (docs/16 E05 must
      // distinguish "confirmed absent" from "index not covered").
      await expect(
        querySymbol({ projectRoot: project.directory, cwd: project.directory, rootId: project.rootId }, 'alpha', false),
      ).rejects.toMatchObject({ code: 'E05' });
      await expect(
        queryReferences(
          { projectRoot: project.directory, cwd: project.directory, rootId: project.rootId },
          'alpha',
          true,
          true,
        ),
      ).rejects.toMatchObject({ code: 'E05' });

      // `search` returns a successful empty result (12.4.1 says `failed` must
      // refuse to answer rather than return data).
      const search = await querySearch(
        { projectRoot: project.directory, cwd: project.directory, rootId: project.rootId },
        'alpha',
        {},
      );
      expect(search.envelope.items).toEqual([]);
      expect(search.envelope.truncated).toBe(false);
      expect(search.envelope.staleness).toBe(testCase.expectedStatus);
      expect(search.notes.some((note) => note.includes('no committed index'))).toBe(true);
      expect(search.notes.some((note) => note.includes('no matches'))).toBe(true);

      // Control: `deps` on the same state reports E01, which is the expected
      // error family for a missing index.
      await expect(
        queryDependencies(
          { projectRoot: project.directory, cwd: project.directory, rootId: project.rootId },
          'src/index.ts',
          'file',
          false,
        ),
      ).rejects.toMatchObject({ code: 'E01' });
    });
  }
});
