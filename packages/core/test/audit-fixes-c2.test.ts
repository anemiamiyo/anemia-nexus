/**
 * Round-3 regression tests for Agent C storage/recovery fixes.
 *
 *   ANX-C05 FIXED — recovery preserves a live indexing marker, including one
 *     owned by the current process (in-process executor + concurrent query).
 *   ANX-C06 FIXED — lock owner metadata is written atomically right after the
 *     lock directory is created; an ownerless crash leftover is reclaimable
 *     within a short grace window instead of being stuck for ~10 minutes.
 *   ANX-C10 FIXED — only PRAGMA integrity_check / schema failures are corrupt
 *     (E07/E06). SQLITE_BUSY/locked and transient I/O/permission failures are
 *     retryable and never reported as corruption; a failed pending-discard is
 *     not reported as completed.
 *   ANX-C11 FIXED (lock half) — recovery holds the per-root writer lock while
 *     it repairs; a live writer defers recovery.
 *   ANX-C12 FIXED — clearStaleIndexingMarker never removes a marker whose pid
 *     is alive, even after the stale threshold.
 *   ANX-C13 FIXED — countFiles/sampleFilePaths filter by the reader's build_id.
 *   ANX-C15 FIXED — worker result shape/counts/coverage/vue/changed are
 *     validated and the result rootId must match the dispatched root.
 *
 * The seal() flip row-count assertion (commit.ts) is owned by the Lead.
 * All fixtures live under `os.tmpdir()` and are removed afterwards.
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildWorkspace, loadConfig, runInit } from 'anemia-core';

import { withRootLock, clearDeadRootLock, tryAcquireRootLockSync } from '../src/store/lock.js';
import { databasePath, manifestPath, rootDirectory } from '../src/store/manifest.js';
import { countFiles, openReadStore, sampleFilePaths } from '../src/store/read.js';
import { classifyRecoveryFailure, recoverRoot } from '../src/store/recovery.js';
import {
  clearStaleIndexingMarker,
  indexingMarkerPath,
  readIndexingMarker,
} from '../src/store/state.js';
import {
  parseChildMessage,
  rootBuildOutcomeSchema,
  validateRootOutcomeIdentity,
} from '../src/worker/protocol.js';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const CRASH_CHILD = path.join(REPO_ROOT, 'packages', 'core', 'test', 'crash-child.ts');
const TSX_LOADER = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

let auditRoot = '';
let baseline = '';
let rootId = '';

function writeSyntheticProject(directory: string): void {
  fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'package.json'),
    `${JSON.stringify(
      { name: 'anx-fixc2-project', version: '0.0.0', private: true, type: 'module' },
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
    path.join(directory, 'src', 'index.ts'),
    `export function alpha(value: number): number {
  return value + 1;
}

export function beta(value: number): number {
  return alpha(value) * 2;
}
`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(directory, 'src', 'util.ts'),
    'export function label(id: string): string {\n  return `label:${id}`;\n}\n',
    'utf8',
  );
}

function removeLockDirectories(project: string): void {
  const roots = path.join(project, '.nexus', 'roots');
  if (!fs.existsSync(roots)) return;
  for (const entry of fs.readdirSync(roots)) {
    if (entry.endsWith('.lock')) {
      fs.rmSync(path.join(roots, entry), { recursive: true, force: true });
    }
  }
}

function copyBaseline(label: string): string {
  const destination = path.join(auditRoot, label);
  fs.cpSync(baseline, destination, { recursive: true });
  removeLockDirectories(destination);
  return destination;
}

function makeScratchDirectory(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `anx-fixc2-${label}-`));
}

async function buildProject(project: string): Promise<void> {
  const loaded = await loadConfig({ projectRoot: project });
  const result = await buildWorkspace({ projectRoot: project, loadedConfig: loaded });
  expect(result.failedRoots).toEqual([]);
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

/** A pid that has certainly exited (spawn+exit gives us a real, dead pid). */
function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)'], {
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  });
  const pid = child.pid;
  expect(typeof pid).toBe('number');
  return pid as number;
}

function writeMarker(
  project: string,
  marker: { rootId: string; pid: number; startedAt: string; phase: string },
): void {
  fs.writeFileSync(indexingMarkerPath(project, marker.rootId), JSON.stringify(marker), 'utf8');
}

beforeAll(async () => {
  auditRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'anx-fixc2-'));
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
  rootId = loaded.config?.workspaces.roots[0] ?? '';
  expect(rootId).not.toBe('');
  const result = await buildWorkspace({
    projectRoot: baseline,
    loadedConfig: loaded,
    executionMode: 'serial',
  });
  expect(result.failedRoots).toEqual([]);
  removeLockDirectories(baseline);
}, 300_000);

afterAll(() => {
  if (auditRoot !== '') fs.rmSync(auditRoot, { recursive: true, force: true });
});

describe('ANX-C05 live indexing marker', () => {
  it('preserves a live marker owned by this very process', () => {
    const project = copyBaseline('c05-live');
    const markerPath = indexingMarkerPath(project, rootId);
    writeMarker(project, {
      rootId,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      phase: 'write',
    });

    const result = recoverRoot(project, rootId);
    expect(result.actions).toContain('indexing');
    expect(result.outcome).toBe('normal');
    expect(fs.existsSync(markerPath)).toBe(true);
  });

  it('still clears a marker whose process is dead', () => {
    const project = copyBaseline('c05-dead');
    const markerPath = indexingMarkerPath(project, rootId);
    writeMarker(project, {
      rootId,
      pid: deadPid(),
      startedAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
      phase: 'write',
    });

    const result = recoverRoot(project, rootId);
    expect(result.actions).toContain('cleared-stale-indexing-marker');
    expect(fs.existsSync(markerPath)).toBe(false);
  });
});

describe('ANX-C06 lock owner metadata', () => {
  it('writes owner metadata atomically and reclaims an ownerless crash lock', async () => {
    const directory = makeScratchDirectory('c06-reclaim');
    const lockDirectory = `${directory}.lock`;
    fs.mkdirSync(lockDirectory);
    // Simulate a SIGKILL between mkdir(lock) and owner.json.
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lockDirectory, old, old);

    let ran = false;
    let owner: { pid?: unknown } | null = null;
    await withRootLock(
      directory,
      async () => {
        ran = true;
        owner = JSON.parse(fs.readFileSync(path.join(lockDirectory, 'owner.json'), 'utf8')) as {
          pid?: unknown;
        };
      },
      5_000,
    );
    expect(ran).toBe(true);
    expect(owner?.pid).toBe(process.pid);
    expect(fs.existsSync(lockDirectory)).toBe(false);
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('never steals a live lock or a fresh ownerless lock inside the write window', async () => {
    const live = makeScratchDirectory('c06-live');
    const liveLock = `${live}.lock`;
    fs.mkdirSync(liveLock);
    fs.writeFileSync(
      path.join(liveLock, 'owner.json'),
      JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
      'utf8',
    );
    expect(clearDeadRootLock(live)).toBe(false);
    expect(tryAcquireRootLockSync(live)).toBeNull();
    fs.rmSync(liveLock, { recursive: true, force: true });
    fs.rmSync(live, { recursive: true, force: true });

    const fresh = makeScratchDirectory('c06-fresh');
    fs.mkdirSync(`${fresh}.lock`);
    let ran = false;
    try {
      await withRootLock(
        fresh,
        async () => {
          ran = true;
        },
        0,
      );
      expect.unreachable('a fresh ownerless lock must not be stolen');
    } catch (error) {
      expect((error as { code?: unknown }).code).toBe('E08');
    }
    expect(ran).toBe(false);
    fs.rmSync(`${fresh}.lock`, { recursive: true, force: true });
    fs.rmSync(fresh, { recursive: true, force: true });
  });
});

describe('ANX-C10 failure classification', () => {
  it('classifies busy/locked and I/O errors as retryable, not corrupt', () => {
    const busy = classifyRecoveryFailure(
      Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 }),
    );
    expect(busy).toEqual({ outcome: 'retryable', errorCode: 'E08', reason: 'database is locked' });

    const permission = classifyRecoveryFailure(
      Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }),
    );
    expect(permission.outcome).toBe('retryable');
    expect(permission.errorCode).toBe('E22');

    const diskFull = classifyRecoveryFailure(
      Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }),
    );
    expect(diskFull.outcome).toBe('retryable');
    expect(diskFull.errorCode).toBe('E10');

    const notADatabase = classifyRecoveryFailure(
      Object.assign(new Error('file is not a database'), { code: 'ERR_SQLITE_ERROR', errcode: 26 }),
    );
    expect(notADatabase.outcome).toBe('corrupt');
    expect(notADatabase.errorCode).toBe('E07');
  });

  it('defers recovery while another writer holds the SQLite write lock (E08, not E07)', () => {
    const project = copyBaseline('c10-busy');
    const crash = crashBuild(project, 'after-commit-before-flip');
    expect(crash.error).toBeUndefined();
    expect(crash.status ?? 1).not.toBe(0);

    const dbPath = databasePath(project, rootId);
    const holder = new DatabaseSync(dbPath);
    try {
      holder.exec('BEGIN IMMEDIATE');
      const deferred = recoverRoot(project, rootId);
      expect(deferred.outcome).toBe('retryable');
      expect(deferred.errorCode).toBe('E08');
      expect(deferred.readable).toBe(true);
      expect(deferred.actions).toContain('recovery-deferred:E08');
      holder.exec('ROLLBACK');
    } finally {
      holder.close();
    }

    // Transient: the same recovery succeeds once the writer is gone.
    const retried = recoverRoot(project, rootId);
    expect(retried.outcome).toBe('pending-discarded');
  }, 120_000);

  it('does not report pending-discarded when the discard transaction fails', () => {
    const project = copyBaseline('c10-discard-fail');
    const crash = crashBuild(project, 'after-commit-before-flip');
    expect(crash.error).toBeUndefined();
    expect(crash.status ?? 1).not.toBe(0);

    const dbPath = databasePath(project, rootId);
    const admin = new DatabaseSync(dbPath);
    try {
      admin.exec(
        "create trigger block_pending_delete before delete on build_record when old.status = 'pending' begin select raise(abort, 'blocked-by-test'); end",
      );
    } finally {
      admin.close();
    }

    const failed = recoverRoot(project, rootId);
    expect(failed.outcome).toBe('retryable');
    expect(failed.actions).toContain('pending-discard-failed');
    expect(failed.actions).not.toContain('pending-discarded:1');

    const check = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = check
        .prepare("select count(*) as count from build_record where status = 'pending'")
        .get() as { count?: unknown };
      expect(row.count).toBe(1);
    } finally {
      check.close();
    }

    const cleanup = new DatabaseSync(dbPath);
    try {
      cleanup.exec('drop trigger block_pending_delete');
    } finally {
      cleanup.close();
    }
    expect(recoverRoot(project, rootId).outcome).toBe('pending-discarded');
  }, 120_000);
});

describe('ANX-C11 recovery holds the per-root lock', () => {
  it('defers repairs to a live writer and releases its own lease afterwards', () => {
    const project = copyBaseline('c11-lock');
    fs.rmSync(manifestPath(project, rootId), { force: true });
    const lockDirectory = `${rootDirectory(project, rootId)}.lock`;
    fs.mkdirSync(lockDirectory, { recursive: true });
    fs.writeFileSync(
      path.join(lockDirectory, 'owner.json'),
      JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
      'utf8',
    );

    const deferred = recoverRoot(project, rootId);
    expect(deferred.outcome).toBe('normal');
    expect(deferred.actions).toContain('lock-held-by-another-writer');
    expect(fs.existsSync(manifestPath(project, rootId))).toBe(false);

    fs.rmSync(lockDirectory, { recursive: true, force: true });
    const repaired = recoverRoot(project, rootId);
    expect(repaired.outcome).toBe('manifest-repaired');
    expect(fs.existsSync(manifestPath(project, rootId))).toBe(true);
    // Recovery released its own lease (no lock directory left behind).
    expect(fs.existsSync(lockDirectory)).toBe(false);
  });
});

describe('ANX-C12 clearStaleIndexingMarker liveness', () => {
  it('keeps a live marker even when it is older than the stale threshold', () => {
    const project = copyBaseline('c12-live');
    writeMarker(project, {
      rootId,
      pid: process.pid,
      startedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      phase: 'write',
    });
    expect(clearStaleIndexingMarker(project, rootId, 30 * 60 * 1000)).toBeNull();
    expect(readIndexingMarker(project, rootId)).not.toBeNull();
  });

  it('removes an old marker whose process is dead', () => {
    const project = copyBaseline('c12-dead');
    const pid = deadPid();
    writeMarker(project, {
      rootId,
      pid,
      startedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      phase: 'write',
    });
    const removed = clearStaleIndexingMarker(project, rootId, 30 * 60 * 1000);
    expect(removed?.pid).toBe(pid);
    expect(readIndexingMarker(project, rootId)).toBeNull();
  });
});

describe('ANX-C13 build-scoped file reads', () => {
  it('counts and samples only the current committed build', async () => {
    const project = copyBaseline('c13-build-id');
    // Second build: delete a file so the retained previous build has a path the
    // current build no longer contains.
    fs.rmSync(path.join(project, 'src', 'util.ts'));
    await buildProject(project);

    const store = openReadStore(databasePath(project, rootId));
    expect(store).not.toBeNull();
    try {
      const current = store!;
      const unscoped = current.db.prepare('select count(*) as count from files').get() as {
        count?: unknown;
      };
      // pruneBuilds(keep=2) keeps both committed builds in `files`.
      expect(unscoped.count).toBeGreaterThan(1);
      expect(countFiles(current)).toBe(1);
      expect(sampleFilePaths(current, 50)).toEqual(['src/index.ts']);
    } finally {
      store!.db.close();
    }
  }, 120_000);
});

describe('ANX-C15 worker IPC result validation', () => {
  const coverage = {
    filesCovered: 1,
    filesSkipped: 0,
    filesIgnored: 0,
    filesFailed: 0,
    resolved: 2,
    unresolved: 0,
    unmapped: 0,
    filteredInternal: 0,
    semanticCoverage: 1,
    filesSkippedBySize: 0,
    filesOutsideRoot: 0,
    hashCollisions: 0,
  };
  const vue = {
    files: 0,
    projected: 0,
    failed: 0,
    symbols: 0,
    mappedSymbols: 0,
    unmappedSymbols: 0,
    filteredInternal: 0,
    components: 0,
    propsCoverage: { resolved: 0, total: 0, unresolved: [] },
    templateEdges: { total: 0, certain: 0, heuristic: 0, dynamicUnresolved: 0 },
    unmappedReasons: {},
    errors: [],
  };
  const validOutcome = {
    rootId: 'alpha',
    ok: true as const,
    buildId: 'build-1',
    buildFingerprint: 'fp-1',
    files: 1,
    symbols: 2,
    references: 3,
    dependencies: 0,
    calls: 0,
    tests: 0,
    coverage,
    vue,
    degraded: [],
    peakRssMB: 12,
    mode: 'full' as const,
    changed: { added: 0, modified: 0, deleted: 0, renamed: 0, total: 0, reasons: [] },
    invalidatedFiles: [],
  };

  it('accepts a well-formed result and rejects out-of-range or unshaped fields', () => {
    expect(
      parseChildMessage({ type: 'root-result', protocolVersion: 1, result: validOutcome }).ok,
    ).toBe(true);

    const cases: Array<Record<string, unknown>> = [
      { ...validOutcome, rootId: '' },
      { ...validOutcome, files: -1 },
      { ...validOutcome, symbols: 1.5 },
      { ...validOutcome, peakRssMB: -3 },
      { ...validOutcome, coverage: {} },
      { ...validOutcome, coverage: { ...coverage, resolved: -1 } },
      { ...validOutcome, vue: { files: 0 } },
      { ...validOutcome, vue: { ...vue, errors: [1] } },
      { ...validOutcome, changed: { added: 0 } },
      { ...validOutcome, invalidatedFiles: [42] },
    ];
    for (const result of cases) {
      expect(
        parseChildMessage({ type: 'root-result', protocolVersion: 1, result }).ok,
        JSON.stringify(result).slice(0, 120),
      ).toBe(false);
      expect(rootBuildOutcomeSchema.safeParse(result).success).toBe(false);
    }
  });

  it('rejects a result that belongs to a different root', () => {
    expect(validateRootOutcomeIdentity(validOutcome, 'alpha')).toBeNull();
    expect(validateRootOutcomeIdentity(validOutcome, 'beta')).toContain('does not match');
    expect(validateRootOutcomeIdentity(validOutcome, '')).toContain('empty');
  });
});
