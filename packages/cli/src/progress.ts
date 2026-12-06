import type { BuildProgressEvent } from 'anemia-core';

import type { CliContext } from './context.js';
import { createStyle, type Style } from './style.js';

/**
 * Human-terminal progress for long-running build/update commands.
 *
 * The indexer emits coarse stage events (scan → vue → scip → write → done).
 * We render a live stderr line with a bar, elapsed time and a spinner so a
 * quiet or slow stage never looks like a hang. Non-TTY output stays a small
 * number of plain lines, matching the "no progress spam in CI" contract.
 */
const STAGE_RATIO: Record<BuildProgressEvent['type'], number> = {
  'root-start': 0.03,
  scan: 0.2,
  vue: 0.4,
  scip: 0.62,
  write: 0.82,
  'root-done': 1,
  'root-failed': 1,
  'workspace-done': 1,
};

export interface ProgressReporter {
  onProgress: (event: BuildProgressEvent) => void;
  finish: () => void;
}

export function progressBar(ratio: number, width = 18): string {
  const bounded = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  const filled = Math.round(bounded * width);
  return `${'█'.repeat(filled)}${'░'.repeat(width - filled)}`;
}

export function progressLine(input: {
  label: string;
  ratio: number;
  elapsedMs: number;
  message: string;
  frame: number;
  style: Style;
  failed?: boolean;
}): string {
  const { label, ratio, elapsedMs, message, frame, style, failed } = input;
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  const spinner = style.dim(frames[frame % frames.length] as string);
  const bar = failed ? style.error(progressBar(ratio)) : style.path(progressBar(ratio));
  const percent = `${String(Math.round(Math.max(0, Math.min(1, ratio)) * 100)).padStart(3, ' ')}%`;
  const elapsed = `${(elapsedMs / 1000).toFixed(1)}s`;
  const detail = message.length > 96 ? `${message.slice(0, 93)}...` : message;
  return `${spinner} ${style.bold(label)} ${bar} ${style.num(percent)} ${style.dim(elapsed)} ${style.dim(detail)}`;
}

function plainReporter(context: CliContext): ProgressReporter {
  return {
    onProgress: (event) => {
      if (context.quiet) return;
      const prefix = event.rootId === '' ? 'build' : event.rootId;
      process.stderr.write(`[${prefix}] ${event.message}\n`);
    },
    finish: () => {},
  };
}

export function createProgressReporter(context: CliContext): ProgressReporter {
  if (process.stderr.isTTY !== true) return plainReporter(context);
  if (context.quiet) return plainReporter(context);

  const style = createStyle(context.color);
  let label = 'build';
  let ratio = 0;
  let message = 'starting';
  let frame = 0;
  let startedAt = Date.now();
  let active = false;
  let failed = false;

  const render = (): void => {
    if (!active) return;
    const line = progressLine({
      label,
      ratio,
      elapsedMs: Date.now() - startedAt,
      message,
      frame,
      style,
      failed,
    });
    process.stderr.write(`\r\u001b[2K${line}`);
  };

  const timer = setInterval(() => {
    frame += 1;
    render();
  }, 120);

  const finishLine = (): void => {
    if (!active) return;
    render();
    process.stderr.write('\n');
    active = false;
  };

  const onProgress = (event: BuildProgressEvent): void => {
    const stage = STAGE_RATIO[event.type] ?? 0;
    if (event.type === 'root-start' || event.type === 'workspace-done') {
      if (active) finishLine();
      label = event.rootId === '' ? 'workspace' : event.rootId;
      ratio = stage;
      startedAt = Date.now();
      failed = false;
      active = true;
    } else {
      if (!active) {
        label = event.rootId === '' ? 'workspace' : event.rootId;
        startedAt = Date.now();
        active = true;
      }
      // Report the furthest stage reached for the current root; a late
      // non-monotonic event must not make the bar jump backwards.
      ratio = Math.max(ratio, stage);
      if (event.type === 'root-failed') failed = true;
    }
    message = event.message;
    render();
    if (
      event.type === 'root-done' ||
      event.type === 'root-failed' ||
      event.type === 'workspace-done'
    ) {
      finishLine();
    }
  };

  return {
    onProgress,
    finish: () => {
      clearInterval(timer);
      finishLine();
    },
  };
}
