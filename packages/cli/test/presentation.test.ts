import { describe, expect, it, vi } from 'vitest';

import { renderError, renderPretty } from '../src/render.js';
import { createStyle } from '../src/style.js';
import { resolveColor } from '../src/context.js';
import { createProgressReporter, progressBar, progressLine } from '../src/progress.js';
import type { CliContext } from '../src/context.js';
import { nexusError } from 'anemia-core';

const data = {
  command: 'references',
  counts: { total: 1, returned: 1, certain: 1, heuristic: 0, dynamicUnresolved: 0, partial: 0 },
  coverage: {
    filesCovered: 3,
    filesSkipped: 0,
    filesIgnored: 0,
    filesFailed: 0,
    resolved: 1,
    unresolved: 0,
    unmapped: 0,
    filteredInternal: 0,
  },
  truncated: false,
  nextCursor: null,
  staleness: 'fresh',
  buildFingerprint: 'bf_example',
  degraded: [],
  notes: [],
  items: [
    {
      path: 'src/consumer.ts',
      line: 7,
      col: 0,
      kind: 'fn',
      symbolId: 's_example',
      reason: 'public-api',
      relationClass: 'certain',
      confidence: 'direct',
    },
  ],
};

const options = { color: true, width: 120, explain: false };

describe('pretty-track semantic color', () => {
  it('lets --color always override a global NO_COLOR environment', () => {
    vi.stubEnv('NO_COLOR', '1');
    try {
      expect(resolveColor('always', false)).toBe(true);
      expect(resolveColor('auto', true)).toBe(false);
      expect(resolveColor('never', true)).toBe(false);
      expect(resolveColor(undefined, true)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('paints paths, locations, symbols, relations and statuses with different colors', () => {
    const text = renderPretty({ command: 'references', data }, options);
    expect(text).toContain('\u001b[36msrc/consumer.ts\u001b[0m');
    expect(text).toContain('\u001b[33m7\u001b[0m');
    expect(text).toContain('\u001b[90ms_example\u001b[0m');
    expect(text).toContain('\u001b[32mcertain\u001b[0m');
    expect(text).toContain('\u001b[32mfresh\u001b[0m');
  });

  it('keeps the same visible text when color is disabled', () => {
    const plain = renderPretty({ command: 'references', data }, { ...options, color: false });
    expect(plain).not.toContain('\u001b[');
    expect(plain).toContain('src/consumer.ts:7:0');
    expect(plain).toContain('counts.total=1');
    expect(plain).toContain('buildFingerprint=bf_example');
  });

  it('colors errors and force-enables ANSI independently of NO_COLOR', () => {
    const style = createStyle(true);
    expect(style.path('src/a.ts')).toContain('\u001b[36m');
    const error = nexusError('E00', 'invalid input', {
      reason: 'received a bad value',
      suggestion: 'Use a valid value.',
    });
    const text = renderError(error, 'pretty', 64, true);
    expect(text).toContain('\u001b[31minvalid input\u001b[0m');
    expect(text).toContain('\u001b[33mreceived a bad value\u001b[0m');
  });
});

describe('progress rendering', () => {
  it('draws a deterministic bar and percentage', () => {
    expect(progressBar(0.5, 10)).toBe('█████░░░░░');
    expect(progressBar(0, 4)).toBe('░░░░');
    expect(progressBar(1, 4)).toBe('████');
    const line = progressLine({
      label: 'ui',
      ratio: 0.62,
      elapsedMs: 1500,
      message: 'scip 120 documents',
      frame: 0,
      style: createStyle(false),
    });
    expect(line).toContain('ui');
    expect(line).toContain('62%');
    expect(line).toContain('1.5s');
    expect(line).toContain('scip 120 documents');
    expect(line).toContain(progressBar(0.62));
  });

  it('renders a live line on TTY stderr and a plain stage line otherwise', () => {
    const descriptor = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY');
    const writes: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    });
    try {
      Object.defineProperty(process.stderr, 'isTTY', { value: true, configurable: true });
      const reporter = createProgressReporter({
        color: false,
        quiet: false,
      } as unknown as CliContext);
      reporter.onProgress({ type: 'root-start', rootId: 'ui', message: 'src' });
      reporter.onProgress({ type: 'scan', rootId: 'ui', message: '10 files' });
      reporter.finish();
      const text = writes.join('');
      expect(text).toContain('ui');
      expect(text).toContain('10 files');
      expect(text).toContain('█');
      expect(text).toContain('\r\u001b[2K');
    } finally {
      spy.mockRestore();
      if (descriptor === undefined) {
        delete (process.stderr as { isTTY?: boolean }).isTTY;
      } else {
        Object.defineProperty(process.stderr, 'isTTY', descriptor);
      }
    }
  });
});
