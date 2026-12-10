import {
  ROOT_WORKER_PROTOCOL_VERSION,
  fromWireTask,
  parseParentMessage,
  rootBuildTaskSchema,
  serializeBuildError,
  validateTaskRoot,
  type ChildMessage,
  type WireRootBuildOutcome,
} from './protocol.js';
import type { BuildProgressEvent } from '../index/build.js';
import { executeRootBuildTask } from '../index/build.js';
import type { RootBuildTask } from './protocol.js';

/**
 * Internal one-shot root worker (Phase 08). It is not a public CLI command and
 * is never listed in user documentation. One worker process builds at most one
 * root, so its SQLite connection, root lock and temp directory are private.
 */

let task: RootBuildTask | null = null;
let started = false;
let building = false;
let exited = false;
const controller = new AbortController();

function send(message: ChildMessage): void {
  if (exited) return;
  try {
    process.send?.(message);
  } catch {
    // The parent is gone; the process will exit on disconnect.
  }
}

function exitWith(code: number, reason: string): void {
  if (exited) return;
  exited = true;
  const message: ChildMessage = {
    type: 'worker-exit',
    protocolVersion: ROOT_WORKER_PROTOCOL_VERSION,
    code,
    reason: reason.slice(0, 4096),
  };
  // Exit from the IPC send callback so a preceding root-result is flushed
  // before the process goes away. A timer is the fallback for a dead channel.
  const finish = (): void => {
    setTimeout(() => process.exit(code), 0);
  };
  const fallback = setTimeout(finish, 2_000);
  fallback.unref?.();
  try {
    if (process.send === undefined) {
      clearTimeout(fallback);
      finish();
      return;
    }
    process.send(message, () => {
      clearTimeout(fallback);
      finish();
    });
  } catch {
    clearTimeout(fallback);
    finish();
  }
}

function rejectInit(reason: string): void {
  exitWith(2, reason);
}

process.on('message', (raw: unknown) => {
  const parsed = parseParentMessage(raw);
  if (!parsed.ok) {
    rejectInit(`invalid parent message: ${parsed.reason}`);
    return;
  }
  const message = parsed.message;
  if (message.type === 'worker-init') {
    if (message.probe === true) {
      send({
        type: 'worker-ready',
        protocolVersion: ROOT_WORKER_PROTOCOL_VERSION,
        pid: process.pid,
      });
      return;
    }
    if (message.task === null) {
      rejectInit('worker-init requires a task');
      return;
    }
    const validated = rootBuildTaskSchema.safeParse(message.task);
    if (!validated.success) {
      rejectInit('root task failed schema validation');
      return;
    }
    const restored = fromWireTask(validated.data);
    const rootError = validateTaskRoot(restored);
    if (rootError !== null) {
      rejectInit(rootError);
      return;
    }
    task = restored;
    send({
      type: 'worker-ready',
      protocolVersion: ROOT_WORKER_PROTOCOL_VERSION,
      pid: process.pid,
    });
    return;
  }

  if (message.type === 'build-root') {
    if (task === null || building) {
      exitWith(2, 'build-root received without a task or while building');
      return;
    }
    building = true;
    void runBuild(task);
    return;
  }

  if (message.type === 'cancel') {
    controller.abort(new Error(message.reason));
    return;
  }

  if (message.type === 'shutdown') {
    exitWith(0, building ? 'shutdown while building' : 'shutdown');
  }
});

async function runBuild(current: RootBuildTask): Promise<void> {
  started = true;
  send({
    type: 'root-start',
    protocolVersion: ROOT_WORKER_PROTOCOL_VERSION,
    rootId: current.root.rootId,
  });
  const rssMB = (): number => Math.round(process.memoryUsage().rss / (1024 * 1024));
  const report = (phase: string): void =>
    send({
      type: 'resource-report',
      protocolVersion: ROOT_WORKER_PROTOCOL_VERSION,
      report: { rootId: current.root.rootId, rssMB: rssMB(), phase },
    });
  report('start');
  const timer = setInterval(() => report('running'), 250);
  const onProgress = (event: BuildProgressEvent): void => {
    send({
      type: 'root-progress',
      protocolVersion: ROOT_WORKER_PROTOCOL_VERSION,
      event,
    });
  };
  try {
    const result = await executeRootBuildTask(current, {
      signal: controller.signal,
      onProgress,
    });
    clearInterval(timer);
    report('done');
    send({
      type: 'root-result',
      protocolVersion: ROOT_WORKER_PROTOCOL_VERSION,
      result: result as unknown as WireRootBuildOutcome,
    });
    // Keep the worker alive until the parent sends `shutdown`. Exiting right
    // after the result created a real IPC race where the parent observed
    // `exit` before the result message under load.
  } catch (error) {
    clearInterval(timer);
    report('failed');
    send({
      type: 'root-error',
      protocolVersion: ROOT_WORKER_PROTOCOL_VERSION,
      error: serializeBuildError(error, { started }),
    });
  } finally {
    clearInterval(timer);
    building = false;
  }
}

process.on('disconnect', () => {
  exited = true;
  process.exit(0);
});

process.on('uncaughtException', (error) => {
  exitWith(3, `uncaught exception: ${error instanceof Error ? error.message : String(error)}`);
});

process.on('unhandledRejection', (reason) => {
  exitWith(3, `unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`);
});
