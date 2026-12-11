import { fork, type ChildProcess, type ForkOptions } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { nexusError, type NexusError } from '../errors.js';
import type { BuildProgressEvent, RootBuildOutcome } from '../index/build.js';
import {
  ROOT_WORKER_PROTOCOL_VERSION,
  deserializeBuildError,
  parseChildMessage,
  rootBuildOutcomeSchema,
  toWireTask,
  validateRootOutcomeIdentity,
  type ChildMessage,
  type RootBuildTask,
} from './protocol.js';

const MAX_STDERR_BYTES = 8192;
const READY_TIMEOUT_MS = 15_000;
const DEFAULT_ROOT_TIMEOUT_MS = 30 * 60 * 1000;
const CANCEL_GRACE_MS = 5_000;

export type WorkerSpawner = (
  modulePath: string,
  args: readonly string[],
  options: ForkOptions,
) => ChildProcess;

export interface WorkerRuntimeOptions {
  projectRoot: string;
  signal?: AbortSignal;
  onProgress?: (event: BuildProgressEvent) => void;
  onStarted?: () => void;
  onResource?: (report: { rootId: string; rssMB: number; phase: string }) => void;
  timeoutMs?: number;
  readyTimeoutMs?: number;
  /** Test hook; production uses `child_process.fork`. */
  spawner?: WorkerSpawner;
}

/** The environment cannot start a worker at all (capability, not build issue). */
export class WorkerUnavailableError extends Error {
  readonly code: string;
  readonly reason: string;

  constructor(reason: string, code = 'WORKER_UNAVAILABLE') {
    super(reason);
    this.name = 'WorkerUnavailableError';
    this.code = code;
    this.reason = reason;
  }
}

/** A worker was started but the root build failed or the worker crashed. */
export class WorkerRunError extends Error {
  readonly nexus: NexusError;
  readonly started: boolean;
  readonly tempResourcesPossible: boolean;

  constructor(
    nexus: NexusError,
    options: { started: boolean; tempResourcesPossible?: boolean } = { started: true },
  ) {
    super(nexus.message);
    this.name = 'WorkerRunError';
    this.nexus = nexus;
    this.started = options.started;
    this.tempResourcesPossible = options.tempResourcesPossible ?? options.started;
  }
}

interface WorkerCommand {
  type: 'worker-init' | 'build-root' | 'cancel' | 'shutdown';
  [key: string]: unknown;
}

function isSourceModule(filePath: string): boolean {
  return filePath.endsWith('.ts') || filePath.endsWith('.mts');
}

/**
 * Resolves the worker entry from the *bundled* module location. In source
 * (Vitest) the entry is TypeScript and is loaded through `tsx`; in the built
 * package it is the sibling `worker.js` entry emitted by tsup.
 */
export function resolveWorkerEntry(): { entryPath: string; execArgv: string[] } {
  const current = fileURLToPath(import.meta.url);
  const directory = path.dirname(current);
  if (isSourceModule(current)) {
    const require = createRequire(import.meta.url);
    let loader: string;
    try {
      loader = require.resolve('tsx');
    } catch {
      throw new WorkerUnavailableError('tsx loader is not available for the source worker');
    }
    return {
      entryPath: path.join(directory, 'entry.ts'),
      execArgv: ['--import', pathToFileURL(loader).href],
    };
  }
  return { entryPath: path.join(directory, 'worker.js'), execArgv: [] };
}

function sanitizedEnv(): NodeJS.ProcessEnv {
  const source = process.env;
  const env: NodeJS.ProcessEnv = {
    PATH: source.PATH ?? '',
    NO_COLOR: '1',
    NEXUS_ROOT_WORKER: '1',
  };
  for (const key of [
    'SystemRoot',
    'TEMP',
    'TMP',
    'HOME',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    // Internal experiment switch (docs/24-implementation-status.md §24.4):
    // a worker must observe the same value as the parent, otherwise a
    // multi-root build would silently disable the fast path per root.
    'NEXUS_FILE_FASTPATH',
  ]) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function spawnErrorMessage(error: unknown): { reason: string; code: string } {
  if (typeof error === 'object' && error !== null) {
    const record = error as { code?: unknown; message?: unknown };
    const code = typeof record.code === 'string' ? record.code : 'WORKER_UNAVAILABLE';
    const message = typeof record.message === 'string' ? record.message : 'worker spawn failed';
    return { reason: message, code };
  }
  return { reason: String(error), code: 'WORKER_UNAVAILABLE' };
}

interface Waiter {
  predicate: (message: ChildMessage) => boolean;
  resolve: (message: ChildMessage) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class RootWorkerClient {
  private readonly child: ChildProcess;
  private readonly options: WorkerRuntimeOptions;
  private readonly startedRoot: boolean;
  /** ANX-C15: the only rootId this worker is allowed to report. */
  private readonly expectedRootId: string | null;
  private readonly onProgress: ((event: BuildProgressEvent) => void) | undefined;
  private readonly onStarted: (() => void) | undefined;
  private readonly onResource: WorkerRuntimeOptions['onResource'];
  private readonly timeoutMs: number;
  private readonly queue: ChildMessage[] = [];
  private waiter: Waiter | null = null;
  private exited = false;
  private exitCode: number | null = null;
  private exitReason = '';
  private stderr = '';
  private memoryStarted = false;

  private constructor(
    child: ChildProcess,
    options: WorkerRuntimeOptions,
    startedRoot: boolean,
    expectedRootId: string | null,
  ) {
    this.child = child;
    this.options = options;
    this.startedRoot = startedRoot;
    this.expectedRootId = expectedRootId;
    this.onProgress = options.onProgress;
    this.onStarted = options.onStarted;
    this.onResource = options.onResource;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_ROOT_TIMEOUT_MS;
    child.on('message', (raw: unknown) => this.handleMessage(raw));
    child.on('error', (error: unknown) => {
      this.exited = true;
      this.exitReason = spawnErrorMessage(error).reason;
      this.failWaiter(new WorkerUnavailableError(this.exitReason, spawnErrorMessage(error).code));
    });
    child.on('exit', (code) => {
      this.exited = true;
      this.exitCode = code;
      const reason =
        this.exitReason !== ''
          ? this.exitReason
          : `worker exited with code ${code ?? 'null'}${this.stderr === '' ? '' : `: ${this.stderr}`}`;
      this.failWaiter(new WorkerUnavailableError(reason, 'WORKER_EXIT'));
    });
    const stderr = child.stderr;
    if (stderr !== null && stderr !== undefined) {
      stderr.on('data', (chunk: Buffer) => {
        if (this.stderr.length >= MAX_STDERR_BYTES) return;
        this.stderr += chunk.toString('utf8').slice(0, MAX_STDERR_BYTES - this.stderr.length);
      });
    }
    if (options.signal !== undefined) {
      if (options.signal.aborted) this.cancel('abort signal already aborted');
      else
        options.signal.addEventListener('abort', () => this.cancel('abort signal'), { once: true });
    }
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  static async probe(options: WorkerRuntimeOptions): Promise<void> {
    const client = await RootWorkerClient.startProcess(options, null);
    try {
      await client.waitFor(
        (message) => message.type === 'worker-ready',
        options.readyTimeoutMs ?? READY_TIMEOUT_MS,
        'worker did not become ready',
      );
    } finally {
      await client.shutdown();
    }
  }

  static async start(
    task: RootBuildTask,
    options: WorkerRuntimeOptions,
  ): Promise<RootWorkerClient> {
    const client = await RootWorkerClient.startProcess(options, task);
    try {
      await client.waitFor(
        (message) => message.type === 'worker-ready',
        options.readyTimeoutMs ?? READY_TIMEOUT_MS,
        'worker did not become ready',
      );
    } catch (error) {
      client.kill();
      throw error;
    }
    return client;
  }

  private static async startProcess(
    options: WorkerRuntimeOptions,
    task: RootBuildTask | null,
  ): Promise<RootWorkerClient> {
    const { entryPath, execArgv } = resolveWorkerEntry();
    const spawner: WorkerSpawner =
      options.spawner ??
      ((modulePath, args, forkOptions) => fork(modulePath, [...args], forkOptions));
    let child: ChildProcess;
    try {
      child = spawner(entryPath, [], {
        cwd: options.projectRoot,
        execArgv,
        env: sanitizedEnv(),
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        windowsHide: true,
      });
    } catch (error) {
      const failure = spawnErrorMessage(error);
      throw new WorkerUnavailableError(failure.reason, failure.code);
    }
    const client = new RootWorkerClient(
      child,
      options,
      task !== null,
      task === null ? null : task.root.rootId,
    );
    try {
      client.send({
        type: 'worker-init',
        protocolVersion: ROOT_WORKER_PROTOCOL_VERSION,
        probe: task === null,
        task: task === null ? null : toWireTask(task),
      });
    } catch (error) {
      client.kill();
      throw error;
    }
    return client;
  }

  /** Send a command; a dead IPC channel becomes an unavailable worker. */
  private send(command: WorkerCommand): void {
    try {
      if (!this.child.connected) throw new Error('worker IPC channel is closed');
      this.child.send(command);
    } catch (error) {
      throw new WorkerUnavailableError(spawnErrorMessage(error).reason, 'WORKER_IPC');
    }
  }

  private handleMessage(raw: unknown): void {
    const parsed = parseChildMessage(raw);
    if (!parsed.ok) {
      this.failWaiter(
        new WorkerUnavailableError(
          `worker sent an invalid IPC message: ${parsed.reason}`,
          'WORKER_IPC',
        ),
      );
      return;
    }
    const message = parsed.message;
    // ANX-C15: a worker is bound to exactly one dispatched root.
    if (message.type === 'root-start' && this.expectedRootId !== null) {
      const mismatch = validateRootOutcomeIdentity({ rootId: message.rootId }, this.expectedRootId);
      if (mismatch !== null) {
        this.failWaiter(new WorkerUnavailableError(mismatch, 'WORKER_IPC'));
        return;
      }
    }
    if (message.type === 'root-progress') {
      this.onProgress?.(message.event);
      return;
    }
    if (message.type === 'resource-report') {
      this.onResource?.(message.report);
      return;
    }
    if (message.type === 'worker-exit') {
      this.exitReason = message.reason;
      this.exitCode = message.code;
    }
    if (message.type === 'root-start' && !this.memoryStarted) {
      this.memoryStarted = true;
      this.onStarted?.();
    }
    if (this.waiter !== null && this.waiter.predicate(message)) {
      const waiter = this.waiter;
      this.waiter = null;
      clearTimeout(waiter.timer);
      waiter.resolve(message);
      return;
    }
    if (this.queue.length >= 64) this.queue.shift();
    this.queue.push(message);
  }

  private failWaiter(error: Error): void {
    if (this.waiter === null) return;
    const waiter = this.waiter;
    this.waiter = null;
    clearTimeout(waiter.timer);
    waiter.reject(error);
  }

  private waitFor(
    predicate: (message: ChildMessage) => boolean,
    timeoutMs: number,
    timeoutMessage: string,
  ): Promise<ChildMessage> {
    const queuedIndex = this.queue.findIndex(predicate);
    if (queuedIndex >= 0) {
      const [message] = this.queue.splice(queuedIndex, 1);
      return Promise.resolve(message as ChildMessage);
    }
    if (this.exited) {
      return Promise.reject(
        new WorkerUnavailableError(this.exitReason || 'worker already exited', 'WORKER_EXIT'),
      );
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiter !== null) this.waiter = null;
        reject(new WorkerUnavailableError(timeoutMessage, 'WORKER_TIMEOUT'));
      }, timeoutMs);
      this.waiter = { predicate, resolve, reject, timer };
    });
  }

  cancel(reason: string): void {
    if (this.exited) return;
    try {
      this.send({
        type: 'cancel',
        protocolVersion: ROOT_WORKER_PROTOCOL_VERSION,
        reason: reason.slice(0, 2048),
      });
    } catch {
      // The exit handler reports the worker failure.
    }
  }

  async run(): Promise<RootBuildOutcome> {
    if (!this.startedRoot) {
      throw new WorkerUnavailableError('worker was started in probe mode', 'WORKER_IPC');
    }
    this.send({ type: 'build-root', protocolVersion: ROOT_WORKER_PROTOCOL_VERSION });
    const outcome = this.awaitOutcome(this.timeoutMs);
    return outcome;
  }

  private async awaitOutcome(timeoutMs: number): Promise<RootBuildOutcome> {
    const resultPromise = this.waitFor(
      (message) => message.type === 'root-result' || message.type === 'root-error',
      timeoutMs,
      'root build timed out in worker',
    );
    let message: ChildMessage;
    try {
      message = await resultPromise;
    } catch (error) {
      if (error instanceof WorkerUnavailableError && error.code === 'WORKER_TIMEOUT') {
        this.cancel('root build timed out');
        try {
          message = await this.waitFor(
            (candidate) => candidate.type === 'root-result' || candidate.type === 'root-error',
            CANCEL_GRACE_MS,
            'worker did not stop after timeout',
          );
        } catch {
          this.kill();
          throw new WorkerRunError(
            nexusError('E20', 'root build timed out', {
              reason: `worker exceeded ${timeoutMs} ms and did not stop within ${CANCEL_GRACE_MS} ms`,
              suggestion: 'Increase the timeout or reduce the root scope.',
              evidence: { timeoutMs, rootStarted: this.memoryStarted },
            }),
            { started: this.memoryStarted },
          );
        }
      } else if (error instanceof WorkerUnavailableError) {
        if (this.memoryStarted) {
          throw new WorkerRunError(
            nexusError('E23', 'root worker exited unexpectedly', {
              reason: error.reason,
              suggestion:
                'The previous committed index is intact; rerun the build. If this repeats, run nex doctor.',
              evidence: { exitCode: this.exitCode, rootStarted: true },
            }),
            { started: true },
          );
        }
        throw error;
      } else {
        throw error;
      }
    }
    if (message.type === 'root-error') {
      const deserialized = deserializeBuildError(message.error);
      throw new WorkerRunError(deserialized.error, {
        started: deserialized.started,
        tempResourcesPossible: deserialized.tempResourcesPossible,
      });
    }
    if (message.type !== 'root-result') {
      throw new WorkerRunError(
        nexusError('E23', 'worker returned an unexpected message', {
          reason: `expected root-result, received ${message.type}`,
        }),
        { started: this.memoryStarted },
      );
    }
    const validated = rootBuildOutcomeSchema.safeParse(message.result);
    if (!validated.success) {
      throw new WorkerRunError(
        nexusError('E23', 'worker returned an invalid result payload', {
          reason: validated.error.issues.map((issue) => issue.message).join('; '),
          suggestion: 'This is an implementation defect; rerun with --serial to recover.',
        }),
        { started: this.memoryStarted },
      );
    }
    const identityError =
      this.expectedRootId === null
        ? 'worker is not bound to a root'
        : validateRootOutcomeIdentity(validated.data, this.expectedRootId);
    if (identityError !== null) {
      throw new WorkerRunError(
        nexusError('E23', 'worker returned a result for another root', {
          reason: identityError,
          suggestion: 'This is an implementation defect; rerun with --serial to recover.',
        }),
        { started: this.memoryStarted },
      );
    }
    return validated.data as unknown as RootBuildOutcome;
  }

  kill(): void {
    if (this.exited) return;
    try {
      this.child.kill('SIGKILL');
    } catch {
      // best effort
    }
  }

  async shutdown(graceMs = 2000): Promise<void> {
    if (this.exited) return;
    try {
      this.send({ type: 'shutdown', protocolVersion: ROOT_WORKER_PROTOCOL_VERSION });
    } catch {
      // fall through to kill
    }
    const exited = await new Promise<boolean>((resolve) => {
      if (this.exited) {
        resolve(true);
        return;
      }
      const timer = setTimeout(() => resolve(false), graceMs);
      this.child.once('exit', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    if (!exited) this.kill();
  }
}
