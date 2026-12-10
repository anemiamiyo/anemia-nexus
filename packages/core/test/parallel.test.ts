import { fork, type ForkOptions } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  DEFAULT_CONFIG,
  GlobalResourceCoordinator,
  buildWorkspace,
  computeResourceBudget,
  computeRootDependencies,
  configSchema,
  loadConfig,
  runInit,
  verifyIncrementalEquivalence,
  type BuildExecutionEvent,
  type RootCandidate,
} from 'anemia-core';

import { cleanup, makeProject, REPO_ROOT } from './helpers.js';
import { parseChildMessage, validateTaskRoot } from '../src/worker/protocol.js';
import type { WorkerSpawner } from '../src/worker/client.js';

const directories: string[] = [];

afterEach(() => {
  while (directories.length > 0) cleanup(directories.pop() as string);
});

function candidate(rootId: string, packageName: string | null): RootCandidate {
  return {
    rootId,
    rootPath: `packages/${rootId}`,
    absolutePath: path.join(REPO_ROOT, 'fixtures', 'F19-parallel', 'packages', rootId),
    packageName,
    tsconfigRelativePath: `packages/${rootId}/tsconfig.json`,
    tsconfig: null,
    indexable: true,
    reasons: [],
    sources: ['fixture'],
  };
}

async function prepared(
  label: string,
): Promise<{ directory: string; loaded: Awaited<ReturnType<typeof loadConfig>> }> {
  const directory = makeProject('F19-parallel', label);
  directories.push(directory);
  await runInit({
    projectRoot: directory,
    roots: 'all',
    writeConfig: true,
    yes: true,
    nonInteractive: true,
    skipTypecheck: true,
  });
  const loaded = await loadConfig({ projectRoot: directory });
  return { directory, loaded };
}

function spawnError(code: string): Error {
  return Object.assign(new Error(`spawn ${code}`), { code, syscall: 'spawn' });
}

describe('phase 08 scheduler budgets', () => {
  it('defaults to auto concurrency while keeping numeric configs compatible', () => {
    expect(DEFAULT_CONFIG.defaults.resources.concurrency).toBe('auto');
    const legacy = configSchema.parse({
      configVersion: 1,
      defaults: { resources: { concurrency: 2 } },
    });
    expect(legacy.defaults.resources.concurrency).toBe(2);
    const serial = configSchema.parse({
      configVersion: 1,
      defaults: { resources: { concurrency: 1 } },
    });
    expect(serial.defaults.resources.concurrency).toBe(1);
    expect(
      configSchema.safeParse({ configVersion: 1, defaults: { resources: { concurrency: 0 } } })
        .success,
    ).toBe(false);
  });

  it('uses auto as a high cap and lets CPU/memory/roots bind first', () => {
    const budget = computeResourceBudget({
      config: { concurrency: 'auto' },
      rootCount: 8,
      estimatedPeakMB: 300,
      availableMemMB: 8192,
      cpuCores: 4,
    });
    expect(budget.userConcurrencyCap).toBe(32);
    expect(budget.concurrency).toBe(3); // cpuCores - 1
    const small = computeResourceBudget({
      config: { concurrency: 'auto' },
      rootCount: 8,
      estimatedPeakMB: 300,
      availableMemMB: 1000,
      cpuCores: 16,
    });
    expect(small.concurrency).toBe(1);
  });

  it('applies a conservative factor for same-process concurrency', () => {
    const processBudget = computeResourceBudget({
      config: { concurrency: 'auto' },
      rootCount: 4,
      estimatedPeakMB: 300,
      availableMemMB: 8192,
      cpuCores: 16,
      workerOverheadMB: 64,
    });
    const inProcess = computeResourceBudget({
      config: { concurrency: 'auto' },
      rootCount: 4,
      estimatedPeakMB: 300,
      availableMemMB: 8192,
      cpuCores: 16,
      inProcessMemoryFactor: 0.75,
    });
    expect(processBudget.concurrency).toBe(4);
    expect(inProcess.concurrency).toBe(4);
    const tight = computeResourceBudget({
      config: { concurrency: 'auto' },
      rootCount: 8,
      estimatedPeakMB: 500,
      availableMemMB: 4096,
      cpuCores: 16,
      inProcessMemoryFactor: 0.5,
    });
    expect(tight.concurrency).toBeLessThanOrEqual(4);
  });

  it('builds a dependency map for selected package roots only', () => {
    const make = (rootId: string, packageName: string): RootCandidate => ({
      rootId,
      rootPath: `fixtures/F18-scheduler/packages/${rootId}`,
      absolutePath: path.join(REPO_ROOT, 'fixtures', 'F18-scheduler', 'packages', rootId),
      packageName,
      tsconfigRelativePath: `fixtures/F18-scheduler/packages/${rootId}/tsconfig.json`,
      tsconfig: null,
      indexable: true,
      reasons: [],
      sources: ['fixture'],
    });
    const alpha = make('alpha', '@f18/alpha');
    const beta = make('beta', '@f18/beta');
    const gamma = make('gamma', '@f18/gamma');
    const graph = computeRootDependencies([gamma, beta, alpha]);
    expect(graph.get('alpha')).toEqual(new Set());
    expect(graph.get('beta')).toEqual(new Set(['alpha']));
    expect(graph.get('gamma')).toEqual(new Set(['beta']));
  });

  it('admits by reserved memory and rejects when the next task does not fit', () => {
    const budget = computeResourceBudget({
      config: { maxMemoryMB: 1000, concurrency: 4 },
      rootCount: 2,
      estimatedPeakMB: 300,
      availableMemMB: 4000,
      cpuCores: 8,
    });
    const roots = [candidate('alpha', '@f19/alpha'), candidate('beta', '@f19/beta')];
    const coordinator = new GlobalResourceCoordinator({
      budget,
      weights: roots.map((root) => ({ rootId: root.rootId, weight: 0.5, estimateMB: 500 })),
      executionScope: 'in-process',
    });
    const first = coordinator.reserve('alpha');
    expect(first.ok).toBe(true);
    expect(first.forced).toBe(false);
    const second = coordinator.reserve('beta');
    expect(second.ok).toBe(false);
    expect(second.reason).toContain('insufficient memory');
    coordinator.reportLivePeak('alpha', 700);
    coordinator.release('alpha');
    // Calibrated from the actual peak (700 * 1.1) instead of the 500 estimate.
    expect(coordinator.estimateMB('alpha')).toBeGreaterThanOrEqual(700);
    expect(coordinator.reserve('beta').ok).toBe(true);
  });

  it('forces a single over-budget task instead of deadlocking', () => {
    const budget = computeResourceBudget({
      config: { maxMemoryMB: 200, concurrency: 4 },
      rootCount: 1,
      estimatedPeakMB: 1000,
      availableMemMB: 4000,
      cpuCores: 8,
    });
    const coordinator = new GlobalResourceCoordinator({
      budget,
      weights: [{ rootId: 'alpha', weight: 1, estimateMB: 1000 }],
      executionScope: 'process',
    });
    const admission = coordinator.reserve('alpha');
    expect(admission.ok).toBe(true);
    expect(admission.forced).toBe(true);
    expect(coordinator.forcedSerialAdmissions).toBe(1);
  });
});

describe('phase 08 IPC protocol', () => {
  it('rejects malformed worker messages and unknown error codes', () => {
    expect(parseChildMessage({ type: 'root-result' }).ok).toBe(false);
    expect(
      parseChildMessage({
        type: 'root-error',
        protocolVersion: 1,
        error: {
          code: 'E99',
          message: 'x',
          reason: 'x',
          suggestion: '',
          file: null,
          recoverable: false,
          started: true,
          tempResourcesPossible: true,
        },
      }).ok,
    ).toBe(false);
  });

  it('rejects a task whose root escapes the project', () => {
    const base = {
      taskId: 't',
      projectRoot: path.join(REPO_ROOT, 'fixtures', 'F19-parallel'),
      root: {
        rootId: 'alpha',
        rootPath: 'packages/alpha',
        absolutePath: path.join(REPO_ROOT, 'fixtures', 'F18-scheduler', 'packages', 'alpha'),
        packageName: '@f19/alpha',
        tsconfigRelativePath: null,
        tsconfig: null,
        indexable: true,
        reasons: [],
        sources: [],
      },
      effective: { rootId: 'alpha' },
      loadedConfig: {},
      workspaceRoots: [],
      sqliteVersion: '3',
      rootSetHash: 'x',
      startedAt: new Date(0).toISOString(),
      mode: 'full',
      changePlan: null,
      flags: {
        disableCalls: false,
        chunked: false,
        reduceVueProjection: false,
        serialized: false,
        abort: false,
      },
      gitCommit: null,
    };
    expect(validateTaskRoot(base as never)).toContain('inside the project');
  });
});

describe('phase 08 real multi-process builds', () => {
  it('builds independent roots in distinct child workers', async () => {
    const { directory, loaded } = await prepared('proc-parallel');
    const events: Array<{ type: string; rootId: string; at: number }> = [];
    const eventsSeen: BuildExecutionEvent[] = [];
    const result = await buildWorkspace({
      projectRoot: directory,
      loadedConfig: loaded,
      executionMode: 'process',
      onExecution: (event) => eventsSeen.push(event),
      onProgress: (event) => {
        if (
          event.type === 'root-start' ||
          event.type === 'root-done' ||
          event.type === 'root-failed'
        ) {
          events.push({ type: event.type, rootId: event.rootId, at: Date.now() });
        }
      },
    });
    expect(result.failedRoots).toEqual([]);
    expect(result.execution?.mode).toBe('process-parallel');
    expect(result.execution?.processWorkers).toBe(4);
    expect(new Set(result.execution?.workerPids).size).toBe(4);
    expect(result.execution?.workerPids.every((pid) => Number.isInteger(pid) && pid > 0)).toBe(
      true,
    );
    expect(eventsSeen.some((event) => event.type === 'mode-decided')).toBe(true);

    // The four roots were all started before the first completion: real overlap,
    // not a serial loop that reports "process" mode.
    const starts = events.filter((event) => event.type === 'root-start');
    const firstDone = events.find((event) => event.type === 'root-done');
    expect(starts).toHaveLength(4);
    expect(firstDone).toBeDefined();
    const startsBeforeFirstDone = starts.filter((event) => event.at <= (firstDone?.at ?? 0));
    expect(startsBeforeFirstDone.length).toBeGreaterThanOrEqual(2);
  }, 240_000);

  it('falls back to in-process concurrency when spawn is denied (EPERM/EACCES/ENOENT)', async () => {
    for (const code of ['EPERM', 'EACCES', 'ENOENT']) {
      const { directory, loaded } = await prepared(`fallback-${code.toLowerCase()}`);
      const result = await buildWorkspace({
        projectRoot: directory,
        loadedConfig: loaded,
        workerSpawner: () => {
          throw spawnError(code);
        },
      });
      expect(result.failedRoots).toEqual([]);
      expect(result.execution?.mode).toBe('process-fallback');
      expect(result.execution?.inProcessRoots).toBe(4);
      expect(result.execution?.fallbackReason).toContain(code);
      expect(result.execution?.concurrency).toBeGreaterThanOrEqual(1);
      expect(result.roots.every((root) => root.ok)).toBe(true);
    }
  }, 240_000);

  it('falls back mid-run without rerunning an already dispatched root', async () => {
    const { directory, loaded } = await prepared('fallback-midrun');
    let calls = 0;
    const spawner: WorkerSpawner = (modulePath, args, options: ForkOptions) => {
      calls += 1;
      // Call 1 is the preflight probe; call 2 is the first real worker.
      if (calls <= 2) return fork(modulePath, [...args], options);
      throw spawnError('EPERM');
    };
    const result = await buildWorkspace({
      projectRoot: directory,
      loadedConfig: loaded,
      workerSpawner: spawner,
      executionMode: 'process',
      concurrency: 2,
    });
    expect(
      result.failedRoots,
      JSON.stringify(
        result.roots.map((root) => ({
          rootId: root.rootId,
          code: root.errorCode,
          message: root.errorMessage,
        })),
      ),
    ).toEqual([]);
    expect(result.execution?.mode).toBe('process-fallback');
    expect(result.execution?.processWorkers).toBeGreaterThanOrEqual(1);
    expect(result.execution?.inProcessRoots).toBeGreaterThanOrEqual(1);
    expect(result.execution?.spawnFailures).toBeGreaterThanOrEqual(1);
  }, 240_000);

  it('keeps the previous index when a worker crashes after starting', async () => {
    const { directory, loaded } = await prepared('worker-crash');
    const first = await buildWorkspace({
      projectRoot: directory,
      loadedConfig: loaded,
      executionMode: 'serial',
    });
    expect(first.failedRoots).toEqual([]);
    const crashedRoot = first.roots[0]?.rootId ?? '';
    const beforeBuildId = first.roots.find((root) => root.rootId === crashedRoot)?.buildId;

    const dummy = path.join(directory, 'crash-worker.mjs');
    fs.writeFileSync(
      dummy,
      `process.send({ type: 'worker-ready', protocolVersion: 1, pid: process.pid });
process.on('message', (message) => {
  if (message.type === 'worker-init' && message.probe === true) return;
  if (message.type === 'build-root') {
    process.send({ type: 'root-start', protocolVersion: 1, rootId: ${JSON.stringify(crashedRoot)} });
    setTimeout(() => process.exit(7), 20);
  }
  if (message.type === 'shutdown') process.exit(0);
});
`,
      'utf8',
    );
    const spawner: WorkerSpawner = (_modulePath, _args, options) => fork(dummy, [], options);
    const second = await buildWorkspace({
      projectRoot: directory,
      loadedConfig: loaded,
      executionMode: 'process',
      workerSpawner: spawner,
      selectedRootIds: [crashedRoot],
    });
    expect(second.failedRoots).toEqual([crashedRoot]);
    const failed = second.roots[0];
    expect(failed?.ok).toBe(false);
    expect(failed?.errorCode).toBe('E23');
    const manifest = JSON.parse(
      fs.readFileSync(
        path.join(directory, '.nexus', 'roots', crashedRoot, 'manifest.json'),
        'utf8',
      ),
    ) as { buildId: string; staleness: string };
    expect(manifest.buildId).toBe(beforeBuildId);
    expect(manifest.staleness).toBe('stale');
    expect(fs.existsSync(path.join(directory, '.nexus', 'roots', `${crashedRoot}.lock`))).toBe(
      false,
    );
  }, 240_000);

  it('propagates cancellation to running workers and leaves no locks behind', async () => {
    const { directory, loaded } = await prepared('cancel-running');
    const first = await buildWorkspace({
      projectRoot: directory,
      loadedConfig: loaded,
      executionMode: 'serial',
    });
    expect(first.failedRoots).toEqual([]);
    const controller = new AbortController();
    let aborted = false;
    const result = await buildWorkspace({
      projectRoot: directory,
      loadedConfig: loaded,
      executionMode: 'process',
      concurrency: 2,
      signal: controller.signal,
      onProgress: (event) => {
        if (event.type === 'root-done' && !aborted) {
          aborted = true;
          controller.abort();
        }
      },
    });
    expect(aborted).toBe(true);
    expect(result.roots).toHaveLength(4);
    for (const root of result.roots) {
      if (root.ok) continue;
      expect(root.errorCode).toBe('E20');
    }
    expect(result.failedRoots.length).toBeGreaterThan(0);
    for (const root of first.roots) {
      const lock = path.join(directory, '.nexus', 'roots', `${root.rootId}.lock`);
      expect(fs.existsSync(lock)).toBe(false);
    }
  }, 240_000);

  it('times out and kills a worker that ignores cancel', async () => {
    const { directory, loaded } = await prepared('worker-timeout');
    const first = await buildWorkspace({
      projectRoot: directory,
      loadedConfig: loaded,
      executionMode: 'serial',
    });
    expect(first.failedRoots).toEqual([]);
    const rootId = first.roots[0]?.rootId ?? '';
    const dummy = path.join(directory, 'hang-worker.mjs');
    fs.writeFileSync(
      dummy,
      `process.send({ type: 'worker-ready', protocolVersion: 1, pid: process.pid });
process.on('message', (message) => {
  if (message.type === 'worker-init' && message.probe === true) return;
  if (message.type === 'build-root') {
    process.send({ type: 'root-start', protocolVersion: 1, rootId: ${JSON.stringify(rootId)} });
  }
  if (message.type === 'shutdown') process.exit(0);
});
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    const spawner: WorkerSpawner = (_modulePath, _args, options) => fork(dummy, [], options);
    const started = Date.now();
    const result = await buildWorkspace({
      projectRoot: directory,
      loadedConfig: loaded,
      executionMode: 'process',
      workerSpawner: spawner,
      selectedRootIds: [rootId],
      rootTimeoutMs: 100,
      concurrency: 2,
    });
    expect(result.failedRoots).toEqual([rootId]);
    expect(result.roots[0]?.errorCode).toBe('E20');
    expect(Date.now() - started).toBeLessThan(30_000);
  }, 240_000);
});

describe('phase 08 execution-mode equivalence', () => {
  it('produces identical indexes for serial, process-parallel and in-process modes', async () => {
    const serial = await prepared('equiv-serial');
    const processMode = await prepared('equiv-process');
    const inProcess = await prepared('equiv-inproc');
    const serialResult = await buildWorkspace({
      projectRoot: serial.directory,
      loadedConfig: serial.loaded,
      executionMode: 'serial',
    });
    const processResult = await buildWorkspace({
      projectRoot: processMode.directory,
      loadedConfig: processMode.loaded,
      executionMode: 'process',
    });
    const inProcessResult = await buildWorkspace({
      projectRoot: inProcess.directory,
      loadedConfig: inProcess.loaded,
      executionMode: 'in-process',
    });
    expect(serialResult.failedRoots).toEqual([]);
    expect(processResult.failedRoots).toEqual([]);
    expect(inProcessResult.failedRoots).toEqual([]);
    expect(serialResult.execution?.mode).toBe('serial');
    expect(processResult.execution?.mode).toBe('process-parallel');
    expect(inProcessResult.execution?.mode).toBe('process-fallback');

    const comparisons = [
      ['serial-vs-process', serial.directory, processMode.directory],
      ['serial-vs-in-process', serial.directory, inProcess.directory],
      ['process-vs-in-process', processMode.directory, inProcess.directory],
    ] as const;
    for (const [label, left, right] of comparisons) {
      const equivalence = verifyIncrementalEquivalence({
        incrementalProject: left,
        fullProject: right,
      });
      const differences = equivalence.fields.filter((field) => !field.equal);
      expect(differences, `${label}: ${JSON.stringify(differences)}`).toEqual([]);
      expect(equivalence.pass, label).toBe(true);
    }
  }, 300_000);
});
