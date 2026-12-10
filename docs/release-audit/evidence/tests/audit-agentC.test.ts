/**
 * Focused crash / concurrency / durability evidence for the Anemia Nexus
 * pre-release audit (Agent C scope: store/**, worker/**, scheduler.ts).
 *
 * Conventions
 * -----------
 * - Every project fixture is created under `os.tmpdir()`; the repository and
 *   its real `.nexus/` are never touched (AUDIT-CHARTER.md §6.3).
 * - Crash injection uses the existing `test/crash-child.ts` helper and the
 *   documented `NEXUS_CRASH_AT` hook; the child is `SIGKILL`ed exactly like a
 *   killed build process (no finally blocks run).
 * - `it.fails(...)` is used deliberately for spec assertions the current
 *   implementation violates: the wrapped assertion is the evidence. Its
 *   failure (-> `it.fails` passes) proves the defect without breaking the
 *   repository-wide suite. Each of those tests names the corresponding
 *   finding ID (docs/release-audit/findings/agent-C.md).
 *
 * Covered findings (Round 2 status):
 *   ANX-C01 FIXED: pending discard restores symbol_id_history (store/commit.ts,
 *                  store/recovery.ts) — positive assertions below.
 *   ANX-C02 FIXED: openReadStore pins its committed snapshot (store/read.ts).
 *   ANX-C03 FIXED: ensureSchema checks the version before any DDL (store/db.ts).
 *   ANX-C04 buildWorkspace ignores the invalid/E19 recovery classification (P2)
 *   ANX-C05 same-process indexing marker treated as stale by recovery (P2)
 *   ANX-C06 no-owner lock is not reclaimable until proper-lockfile staleness (P2)
 *   ANX-C07 reverted build leaves a symbol without an active history row (P2)
 *   ANX-C08 manifest temp file left behind by a crash (P3)
 *
 * Passing tests additionally pin down the invariants that *do* hold:
 * lock mutual exclusion, dead-owner lock reclamation, recovery idempotency,
 * multi-process serialization, and clean-build history consistency.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL, fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildWorkspace, loadConfig, runInit } from 'anemia-core';

import { ensureSchema, latestCommittedBuild, openDatabase, pendingBuilds } from '../../../../packages/core/src/store/db.js';
import { withRootLock } from '../../../../packages/core/src/store/lock.js';
import { databasePath, manifestPath, readManifest, rootDirectory } from '../../../../packages/core/src/store/manifest.js';
import { countSymbols, openReadStore, readSymbolsForFile } from '../../../../packages/core/src/store/read.js';
import { recoverWorkspace } from '../../../../packages/core/src/store/recovery.js';
import { indexingMarkerPath, readIndexingMarker } from '../../../../packages/core/src/store/state.js';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const CRASH_CHILD = path.join(REPO_ROOT, 'packages', 'core', 'test', 'crash-child.ts');
const TSX_LOADER = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
const MAIN_FILE = 'src/index.ts';
const UTIL_FILE = 'src/util.ts';

const BASELINE_UTIL = `export function label(id: string): string {
  return \`label:\${id}\`;
}
`;

let auditRoot = '';
let baseline = '';
let rootId = '';

function writeSyntheticProject(directory: string): void {
  fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'package.json'),
    `${JSON.stringify(
      { name: 'anx-audit-project', version: '0.0.0', private: true, type: 'module' },
      null,
      2,
    )}\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(directory, 'tsconfig.json'),
    `${JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          strict: false,
          skipLibCheck: true,
          types: [],
        },
        include: ['src'],
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(directory, MAIN_FILE),
    `export function alpha(value: number): number {
  return value + 1;
}

export function beta(value: number): number {
  return alpha(value) * 2;
}

export function gamma(): string {
  return 'gamma';
}
`,
    'utf8',
  );
  fs.writeFileSync(path.join(directory, UTIL_FILE), BASELINE_UTIL, 'utf8');
}

function copyBaseline(label: string): string {
  const destination = path.join(auditRoot, label);
  fs.cpSync(baseline, destination, { recursive: true });
  // A copied project must not inherit a lock directory from the baseline build.
  const rootsDir = path.join(destination, '.nexus', 'roots');
  if (fs.existsSync(rootsDir)) {
    for (const entry of fs.readdirSync(rootsDir)) {
      if (entry.endsWith('.lock')) {
        fs.rmSync(path.join(rootsDir, entry), { recursive: true, force: true });
      }
    }
  }
  return destination;
}

async function buildProject(project: string): Promise<void> {
  const loaded = await loadConfig({ projectRoot: project });
  const result = await buildWorkspace({ projectRoot: project, loadedConfig: loaded });
  expect(result.failedRoots, `build failed for ${project}`).toEqual([]);
}

function crashBuild(project: string, point: string) {
  return spawnSync(process.execPath, ['--import', TSX_LOADER, CRASH_CHILD], {
    cwd: project,
    env: { ...process.env, NEXUS_CRASH_AT: point },
    encoding: 'utf8',
    timeout: 300_000,
    windowsHide: true,
  });
}

async function spawnBuild(project: string): Promise<number | null> {
  const child = spawn(process.execPath, ['--import', TSX_LOADER, CRASH_CHILD], {
    cwd: project,
    // Explicitly empty so the crash hook is inert for the concurrency test.
    env: { ...process.env, NEXUS_CRASH_AT: '' },
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  return await new Promise<number | null>((resolve) => {
    child.once('exit', (code) => resolve(code));
    child.once('error', () => resolve(null));
  });
}

function readAllSymbolIds(db: DatabaseSync, buildId: string): Set<string> {
  const rows = db
    .prepare('select symbol_id as id from symbols where build_id = ?')
    .all(buildId) as Array<{ id?: unknown }>;
  return new Set(rows.map((row) => String(row.id ?? '')));
}

function readActiveHistoryIds(db: DatabaseSync): Set<string> {
  const rows = db
    .prepare("select symbol_id as id from symbol_id_history where status = 'active'")
    .all() as Array<{ id?: unknown }>;
  return new Set(rows.map((row) => String(row.id ?? '')));
}

function removeDirectoryWithRetry(directory: string): void {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      fs.rmSync(directory, { recursive: true, force: true });
      return;
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
      if (code !== 'EBUSY' && code !== 'EPERM' && code !== 'ENOTEMPTY') throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
  fs.rmSync(directory, { recursive: true, force: true });
}

async function waitForLine(child: ChildProcess, needle: string, timeoutMs = 20_000): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(
      () => reject(new Error(`child did not print ${needle} within ${timeoutMs}ms`)),
      timeoutMs,
    );
    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      if (buffer.includes(needle)) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('exit', () => {
      clearTimeout(timer);
      reject(new Error(`child exited before printing ${needle}`));
    });
  });
}

function waitForExit(child: ChildProcess): Promise<void> {
  return new Promise<void>((resolve) => {
    if (child.exitCode !== null) {
      resolve();
      return;
    }
    child.once('exit', () => resolve());
  });
}

beforeAll(async () => {
  auditRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'anx-agentc-'));
  baseline = path.join(auditRoot, 'baseline');
  writeSyntheticProject(baseline);
  await runInit({
    projectRoot: baseline,
    roots: 'all',
    writeConfig: true,
    yes: true,
    nonInteractive: true,
    skipTypecheck: true,
  });
  const loaded = await loadConfig({ projectRoot: baseline });
  const build = await buildWorkspace({ projectRoot: baseline, loadedConfig: loaded });
  expect(build.failedRoots).toEqual([]);
  rootId = loaded.config?.workspaces.roots[0] ?? '';
  expect(rootId).not.toBe('');
}, 300_000);

afterAll(() => {
  if (auditRoot !== '') removeDirectoryWithRetry(auditRoot);
});

describe('Agent C — transaction / recovery invariants', () => {
  it('ANX-C01 FIXED: pending discard restores symbol_id_history to the committed build', async () => {
    const project = copyBaseline('c01-history');
    const before = readManifest(manifestPath(project, rootId)).manifest;
    expect(before).not.toBeNull();

    // The pending build both retires a committed symbol (`label`) and introduces
    // a new one, so recovery must reverse both history mutations.
    fs.writeFileSync(path.join(project, UTIL_FILE), 'export const auditAdded = 1;\n', 'utf8');
    const crash = crashBuild(project, 'after-commit-before-flip');
    expect(crash.error).toBeUndefined();
    expect(crash.status ?? 1, 'crash child must exit abnormally').not.toBe(0);

    const recovery = recoverWorkspace(project);
    const root = recovery.roots.find((entry) => entry.rootId === rootId);
    expect(root?.outcome).toBe('pending-discarded');
    expect(root?.readable).toBe(true);

    // The manifest still points at the last committed build; that is correct.
    const after = readManifest(manifestPath(project, rootId)).manifest;
    const db = openDatabase(databasePath(project, rootId), { readOnly: true });
    try {
      const committed = latestCommittedBuild(db);
      expect(committed).not.toBeNull();
      expect(after?.buildId).toBe(committed?.buildId);
      expect(after?.buildId).toBe(before?.buildId);

      const committedIds = readAllSymbolIds(db, committed?.buildId ?? '');
      const activeIds = readActiveHistoryIds(db);

      // docs/12-indexing.md 12.3.3: after discarding the pending build the
      // active history set must equal the committed symbol set (both directions).
      expect([...activeIds].sort()).toEqual([...committedIds].sort());

      // The symbol retired by the discarded build is active again...
      const label = db
        .prepare("select symbol_id as id from symbols where build_id = ? and name = 'label'")
        .get(committed?.buildId ?? '') as { id?: unknown } | undefined;
      expect(typeof label?.id).toBe('string');
      expect(activeIds.has(String(label?.id))).toBe(true);
      // ...and every build-scoped row introduced by the discarded build is gone.
      const leftover = db
        .prepare("select count(*) as count from symbols where name = 'auditAdded'")
        .get() as { count?: unknown };
      expect(leftover.count).toBe(0);
    } finally {
      db.close();
    }
  });

  it('ANX-C02 FIXED: a live reader snapshot survives concurrent builds and pruning', async () => {
    const project = copyBaseline('c02-torn-read');
    const dbPath = databasePath(project, rootId);
    const store = openReadStore(dbPath);
    expect(store).not.toBeNull();
    if (store === null) return;
    try {
      const symbolCountBefore = readSymbolsForFile(store, MAIN_FILE).length;
      const buildIdBefore = store.build.buildId;
      expect(symbolCountBefore).toBeGreaterThan(0);

      // Two further builds (which prune the first committed build). The open
      // read transaction must not block the writers, and must keep this
      // reader's snapshot complete.
      await buildProject(project);
      await buildProject(project);

      expect(store.build.buildId).toBe(buildIdBefore);
      expect(readSymbolsForFile(store, MAIN_FILE)).toHaveLength(symbolCountBefore);
      expect(countSymbols(store)).toBeGreaterThan(0);
      const stillStored = store.db
        .prepare('select count(*) as count from build_record where build_id = ?')
        .get(store.build.buildId) as { count?: unknown };
      expect(stillStored.count).toBe(1);

      // A reader opened after the builds sees the new committed build.
      const fresh = openReadStore(dbPath);
      expect(fresh).not.toBeNull();
      if (fresh !== null) {
        try {
          expect(fresh.build.buildId).not.toBe(buildIdBefore);
        } finally {
          fresh.db.close();
        }
      }
    } finally {
      store.db.close();
    }
  });

  it('ANX-C03 FIXED: schema-mismatched DB is not mutated before E06', async () => {
    const directory = path.join(auditRoot, 'c03-schema');
    fs.mkdirSync(directory, { recursive: true });
    const dbPath = path.join(directory, 'index.db');
    const created = ensureSchema(dbPath);
    created.db.close();

    // Simulate an older index: schemaVersion 3 and a table that only the
    // current DDL knows about (as a real version upgrade would add).
    const raw = new DatabaseSync(dbPath);
    raw.exec('drop table tests');
    raw.prepare("update meta set value = '3' where key = 'schema_version'").run();
    raw.close();

    let code: unknown = null;
    try {
      const reopened = ensureSchema(dbPath);
      reopened.db.close();
    } catch (error) {
      code = (error as { code?: unknown }).code ?? null;
    }
    expect(code).toBe('E06');

    const verify = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = verify
        .prepare("select name from sqlite_master where type = 'table' and name = 'tests'")
        .get();
      // docs/24 §24.2.3: old-version DBs are reported as E06 and are *not*
      // migrated. A rejected DB must be left exactly as it was.
      expect(row, 'schema DDL was applied to a DB rejected with E06').toBeUndefined();
    } finally {
      verify.close();
    }
  });

  it.fails(
    'ANX-C05: a live in-process indexing marker is preserved by recovery (currently violated)',
    async () => {
      const project = copyBaseline('c05-same-pid-marker');
      const markerPath = indexingMarkerPath(project, rootId);
      fs.writeFileSync(
        markerPath,
        `${JSON.stringify(
          {
            rootId,
            pid: process.pid,
            startedAt: new Date().toISOString(),
            phase: 'write',
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
      expect(readIndexingMarker(project, rootId)).not.toBeNull();
      recoverWorkspace(project);
      // docs/12-indexing.md 12.3.3: recovery must not touch a build whose
      // process is still alive (same-process in-process executor included).
      expect(readIndexingMarker(project, rootId)).not.toBeNull();
    },
  );

  it('recovery is idempotent and does not depend on the indexing marker', async () => {
    const project = copyBaseline('c-idempotent');
    const before = readManifest(manifestPath(project, rootId)).manifest;
    fs.appendFileSync(path.join(project, UTIL_FILE), '\nexport const auditAdded = 1;\n', 'utf8');
    const crash = crashBuild(project, 'after-commit-before-flip');
    expect(crash.status ?? 1).not.toBe(0);

    // Simulate a crash during recovery *after* the marker was removed: the
    // pending build must still be discarded on the next attempt.
    fs.rmSync(indexingMarkerPath(project, rootId), { force: true });

    const first = recoverWorkspace(project);
    expect(first.roots[0]?.outcome).toBe('pending-discarded');
    const second = recoverWorkspace(project);
    expect(second.roots[0]?.outcome).toBe('normal');
    expect(second.roots[0]?.readable).toBe(true);

    const after = readManifest(manifestPath(project, rootId)).manifest;
    expect(after?.buildId).toBe(before?.buildId);

    const db = openDatabase(databasePath(project, rootId), { readOnly: true });
    try {
      expect(pendingBuilds(db)).toEqual([]);
      const committed = latestCommittedBuild(db);
      expect(committed?.buildId).toBe(before?.buildId);
    } finally {
      db.close();
    }

    const store = openReadStore(databasePath(project, rootId));
    expect(store).not.toBeNull();
    if (store !== null) {
      try {
        expect(countSymbols(store)).toBeGreaterThan(0);
      } finally {
        store.db.close();
      }
    }
  }, 120_000);

  it('ANX-C04 evidence: a build proceeds over a DB classified invalid (E19) instead of refusing', async () => {
    const project = copyBaseline('c04-invalid-db');
    const dbPath = databasePath(project, rootId);

    // "no build_record but tables contain data" (docs/12-indexing.md 12.3.3)
    const raw = new DatabaseSync(dbPath);
    raw.exec('delete from build_record');
    raw.close();

    const classified = recoverWorkspace(project).roots.find((entry) => entry.rootId === rootId);
    expect(classified?.outcome).toBe('invalid');
    expect(classified?.readable).toBe(false);
    expect(classified?.errorCode).toBe('E19');

    // Current behavior: `buildWorkspace` ignores the classification and builds
    // anyway (the documented handling is E19 + explicit rebuild/repair).
    await buildProject(project);

    const db = openDatabase(dbPath, { readOnly: true });
    try {
      expect(latestCommittedBuild(db)).not.toBeNull();
      const orphan = db
        .prepare('select count(distinct build_id) as count from symbols')
        .get() as { count?: unknown };
      // Rows from the unidentifiable state are never deleted by the rebuild.
      expect(typeof orphan.count === 'number' && orphan.count > 1).toBe(true);
    } finally {
      db.close();
    }
  }, 120_000);

  it('ANX-C08 evidence: a crash between manifest tmp-write and rename leaves a tmp file behind', async () => {
    const project = copyBaseline('c08-manifest-tmp');
    const crash = crashBuild(project, 'manifest-tmp-written');
    expect(crash.status ?? 1, 'crash child must exit abnormally').not.toBe(0);
    const recovery = recoverWorkspace(project);
    expect(recovery.roots[0]?.outcome).toBe('manifest-repaired');

    const leftover = fs
      .readdirSync(rootDirectory(project, rootId))
      .filter((entry) => entry.startsWith('.manifest.json.') && entry.endsWith('.tmp'));
    // docs/12-indexing.md 12.3.4: build temp state must be cleaned; recovery
    // never removes the atomic-write temp file (it is not under .nexus/tmp).
    expect(leftover.length).toBeGreaterThan(0);
  });

  it('clean multi-process builds serialize on the per-root lock and keep history consistent', async () => {
    const project = copyBaseline('c-multiprocess');
    // Two independent processes build the same root at the same time.
    const [firstCode, secondCode] = await Promise.all([
      spawnBuild(project),
      spawnBuild(project),
    ]);
    expect(firstCode).toBe(0);
    expect(secondCode).toBe(0);

    const db = openDatabase(databasePath(project, rootId));
    try {
      expect(pendingBuilds(db)).toEqual([]);
      const committed = latestCommittedBuild(db);
      expect(committed).not.toBeNull();
      const committedIds = readAllSymbolIds(db, committed?.buildId ?? '');
      const activeIds = readActiveHistoryIds(db);
      expect([...activeIds].sort()).toEqual([...committedIds].sort());

      const manifest = readManifest(manifestPath(project, rootId)).manifest;
      expect(manifest?.buildId).toBe(committed?.buildId);
      expect(manifest?.buildFingerprint).toBe(committed?.fingerprint);
    } finally {
      db.close();
    }
  }, 300_000);

  it('a dead-owner lock left by SIGKILL is reclaimed; a lock without owner metadata is not (ANX-C06)', async () => {
    const directory = path.join(auditRoot, 'lock-dead-owner');
    fs.mkdirSync(directory, { recursive: true });
    const lockDir = `${directory}.lock`;
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(
      path.join(lockDir, 'owner.json'),
      JSON.stringify({ pid: 999999, startedAt: new Date().toISOString() }),
      'utf8',
    );
    let ran = false;
    await withRootLock(
      directory,
      async () => {
        ran = true;
      },
      2_000,
    );
    expect(ran).toBe(true);
    expect(fs.existsSync(lockDir)).toBe(false);

    // Crash between `lockfile.lock()` resolving and the owner.json write: the
    // lock directory exists but has no owner. `clearDeadLock` cannot identify
    // the owner and refuses to remove it; proper-lockfile will not treat it as
    // stale until `stale` (10 min) elapses.
    const directory2 = path.join(auditRoot, 'lock-no-owner');
    fs.mkdirSync(directory2, { recursive: true });
    const lockDir2 = `${directory2}.lock`;
    fs.mkdirSync(lockDir2, { recursive: true });
    let ran2 = false;
    let code: unknown = null;
    try {
      await withRootLock(
        directory2,
        async () => {
          ran2 = true;
        },
        1_000,
      );
    } catch (error) {
      code = (error as { code?: unknown }).code ?? null;
    }
    expect(ran2).toBe(false);
    expect(code).toBe('E08');
    fs.rmSync(lockDir2, { recursive: true, force: true });
  }, 60_000);

  it('per-root lock excludes a second process (E08) and survives a killed holder', async () => {
    const directory = path.join(auditRoot, 'lock-holder');
    fs.mkdirSync(directory, { recursive: true });
    const script = path.join(auditRoot, 'lock-holder.mjs');
    const lockModuleUrl = pathToFileURL(
      path.join(REPO_ROOT, 'packages', 'core', 'src', 'store', 'lock.ts'),
    ).href;
    fs.writeFileSync(
      script,
      `import { withRootLock } from ${JSON.stringify(lockModuleUrl)};\n` +
        `const directory = process.argv[2];\n` +
        `const holdMs = Number(process.argv[3] ?? '8000');\n` +
        `await withRootLock(directory, async () => {\n` +
        `  process.stdout.write('LOCKED\\n');\n` +
        `  await new Promise((resolve) => setTimeout(resolve, holdMs));\n` +
        `});\n` +
        `process.stdout.write('RELEASED\\n');\n`,
      'utf8',
    );
    const child = spawn(process.execPath, ['--import', TSX_LOADER, script, directory, '8000'], {
      cwd: auditRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    try {
      await waitForLine(child, 'LOCKED');
      let code: unknown = null;
      try {
        await withRootLock(directory, async () => undefined, 0);
      } catch (error) {
        code = (error as { code?: unknown }).code ?? null;
      }
      expect(code).toBe('E08');

      // SIGKILL the holder exactly like a crashed build, then recover.
      child.kill('SIGKILL');
      await waitForExit(child);
      let recovered = false;
      await withRootLock(
        directory,
        async () => {
          recovered = true;
        },
        10_000,
      );
      expect(recovered).toBe(true);
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  }, 120_000);

  it('ANX-C07 evidence: a reverted build leaves a symbol without an active history row', async () => {
    const project = copyBaseline('c07-revert');
    const dbPath = databasePath(project, rootId);

    // B1 = baseline (committed by beforeAll). Record the label symbol id.
    const labelId = (() => {
      const db1 = openDatabase(dbPath, { readOnly: true });
      try {
        const committed = latestCommittedBuild(db1);
        const row = db1
          .prepare("select symbol_id as id from symbols where build_id = ? and name = 'label'")
          .get(committed?.buildId ?? '') as { id?: unknown } | undefined;
        return typeof row?.id === 'string' ? row.id : '';
      } finally {
        db1.close();
      }
    })();
    expect(labelId).not.toBe('');

    // B2: remove the declaration (its history row becomes `retired`).
    fs.writeFileSync(path.join(project, UTIL_FILE), '// label removed\nexport const x = 1;\n', 'utf8');
    await buildProject(project);

    // B3: revert to the exact baseline content. The build fingerprint is again
    // the B1 fingerprint, which collides with the primary key
    // (symbol_id, valid_from_build) of the row retired in B2.
    fs.writeFileSync(path.join(project, UTIL_FILE), BASELINE_UTIL, 'utf8');
    await buildProject(project);

    const db = openDatabase(dbPath, { readOnly: true });
    try {
      const committed = latestCommittedBuild(db);
      const committedIds = readAllSymbolIds(db, committed?.buildId ?? '');
      const activeIds = readActiveHistoryIds(db);
      expect(committedIds.has(labelId), 'committed build contains the reverted symbol').toBe(true);
      // docs/05 §5.2.6: a symbol present in the committed build must have an
      // `active` history row. Current behavior: the re-insert collides and is
      // silently ignored ("insert or ignore"), so the row stays `retired`.
      expect(activeIds.has(labelId)).toBe(false);
    } finally {
      db.close();
    }
  }, 300_000);
});
