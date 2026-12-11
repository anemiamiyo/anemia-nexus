import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { run } from '../src/cli.js';
import { installBrokenPipeGuard } from '../src/io.js';
import { installSqliteWarningFilter, isSqliteExperimentalWarning } from '../src/warnings.js';
import {
  REPO_ROOT,
  cleanup,
  indexFixture,
  makeEmptyProject,
  makeProject,
  type IndexedFixture,
} from '../../core/test/helpers.js';

const originalCwd = process.cwd();
const directories: string[] = [];

vi.setConfig({ testTimeout: 120_000 });

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function runCli(args: string[], cwd?: string): Promise<RunResult> {
  if (cwd !== undefined) process.chdir(cwd);
  const stdout: string[] = [];
  const stderr: string[] = [];
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    stdout.push(String(chunk));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    stderr.push(String(chunk));
    return true;
  });
  process.exitCode = undefined;
  try {
    const code = await run(['node', 'nex', ...args]);
    return { code, stdout: stdout.join(''), stderr: stderr.join('') };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
    process.chdir(originalCwd);
    process.exitCode = 0;
  }
}

function track(directory: string): string {
  directories.push(directory);
  return directory;
}

async function fixture(): Promise<IndexedFixture> {
  const indexed = await indexFixture('F01-reexport-chain', 'audit-e');
  track(indexed.directory);
  return indexed;
}

function parseJson(text: string): Record<string, unknown> {
  return JSON.parse(text) as Record<string, unknown>;
}

/** Visible length of a line, ignoring ANSI SGR sequences. */
function visibleLength(line: string): number {
  let width = 0;
  for (let index = 0; index < line.length;) {
    if (line[index] === '\u001b' && line[index + 1] === '[') {
      const end = line.indexOf('m', index + 2);
      if (end !== -1) {
        index = end + 1;
        continue;
      }
    }
    index += 1;
    width += 1;
  }
  return width;
}

afterEach(() => {
  while (directories.length > 0) cleanup(directories.pop() as string);
  process.chdir(originalCwd);
  process.exitCode = 0;
});

describe('ANX-E03 early errors honor --format json', () => {
  it('renders unknown-option errors as JSON when --format json is present', async () => {
    const result = await runCli(['status', '--format', 'json', '--nope']);
    expect(result.code).toBe(64);
    const payload = parseJson(result.stdout) as { code: string; exitCode: number };
    expect(payload.code).toBe('E00');
    expect(payload.exitCode).toBe(64);
  });

  it('honors --format=json for unknown commands and invalid early flags', async () => {
    const unknown = await runCli(['bogus-command', '--format=json']);
    expect(unknown.code).toBe(64);
    expect((parseJson(unknown.stdout) as { code: string }).code).toBe('E00');

    const badColor = await runCli(['status', '--format=json', '--color', 'bogus']);
    expect(badColor.code).toBe(64);
    expect((parseJson(badColor.stdout) as { code: string }).code).toBe('E00');
  });

  it('keeps --format=value rejection for boolean flags in JSON', async () => {
    const result = await runCli(['status', '--format=json', '--quiet=true']);
    expect(result.code).toBe(64);
    expect((parseJson(result.stdout) as { code: string }).code).toBe('E00');
  });
});

describe('ANX-E04 broken pipe', () => {
  it('exits 0 silently on EPIPE and rethrows other stream errors', () => {
    const stream = new EventEmitter() as unknown as NodeJS.WriteStream;
    const exit = vi.fn();
    installBrokenPipeGuard(stream, exit);
    stream.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' }));
    expect(exit).toHaveBeenCalledWith(0);
    expect(() => stream.emit('error', Object.assign(new Error('io'), { code: 'EIO' }))).toThrow(
      'io',
    );
  });
});

describe('ANX-E05 global --cursor is only for paginated commands', () => {
  const token = Buffer.from(JSON.stringify({ o: 1 })).toString('base64url');

  it('rejects --cursor on references instead of slicing the result', async () => {
    const directory = track(makeEmptyProject('audit-e-cursor'));
    const result = await runCli(
      ['references', 'format', '--format', 'json', '--cursor', token],
      directory,
    );
    expect(result.code).toBe(64);
    const payload = parseJson(result.stdout) as { code: string; reason: string };
    expect(payload.code).toBe('E00');
    expect(payload.reason).toContain('cursor');
  });
});

describe('ANX-E06 defaults.output.format', () => {
  it('uses the configured JSON format without a flag', async () => {
    const directory = track(makeEmptyProject('audit-e-config'));
    fs.mkdirSync(path.join(directory, '.nexus'), { recursive: true });
    fs.writeFileSync(
      path.join(directory, '.nexus', 'nexus.config.json'),
      JSON.stringify({ configVersion: 1, defaults: { output: { format: 'json' } } }),
    );
    const result = await runCli(['status'], directory);
    expect(result.code).toBe(0);
    expect(result.stdout.trimStart().startsWith('{')).toBe(true);
    expect((parseJson(result.stdout) as { state: string }).state).toBe('uninitialized');
  });

  it('lets NEXUS_FORMAT override the configured format', async () => {
    const directory = track(makeEmptyProject('audit-e-config-env'));
    fs.mkdirSync(path.join(directory, '.nexus'), { recursive: true });
    fs.writeFileSync(
      path.join(directory, '.nexus', 'nexus.config.json'),
      JSON.stringify({ configVersion: 1, defaults: { output: { format: 'json' } } }),
    );
    vi.stubEnv('NEXUS_FORMAT', 'lines');
    try {
      const result = await runCli(['status'], directory);
      expect(result.code).toBe(0);
      expect(result.stdout.startsWith('state ')).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('wires configured pretty width into rendering', async () => {
    const directory = track(makeEmptyProject('audit-e-config-width'));
    fs.mkdirSync(path.join(directory, '.nexus'), { recursive: true });
    fs.writeFileSync(
      path.join(directory, '.nexus', 'nexus.config.json'),
      JSON.stringify({
        configVersion: 1,
        defaults: { output: { format: 'pretty', width: 20 } },
      }),
    );
    const result = await runCli(['status'], directory);
    expect(result.code).toBe(0);
    const longest = Math.max(...result.stdout.split('\n').map((line) => visibleLength(line)));
    expect(longest).toBeLessThanOrEqual(20);
  });
});

describe('ANX-E07 status honors --root/--roots and reports E16', () => {
  it('returns E16 for an explicitly unknown root', async () => {
    const directory = track(makeEmptyProject('audit-e-status-root'));
    const result = await runCli(['status', '--root', 'nope', '--format', 'json'], directory);
    expect(result.code).toBe(64);
    const payload = parseJson(result.stdout) as { code: string };
    expect(payload.code).toBe('E16');
  });

  it('returns E16 for --roots with an unknown id and filters known ids', async () => {
    const indexed = await fixture();
    const unknown = await runCli(
      ['status', '--roots', 'nope', '--format', 'json'],
      indexed.directory,
    );
    expect(unknown.code).toBe(64);
    expect((parseJson(unknown.stdout) as { code: string }).code).toBe('E16');

    const filtered = await runCli(
      ['status', '--roots', indexed.rootId, '--format', 'json'],
      indexed.directory,
    );
    expect(filtered.code).toBe(0);
    const payload = parseJson(filtered.stdout) as { roots: Array<{ rootId: string }> };
    expect(payload.roots.map((root) => root.rootId)).toEqual([indexed.rootId]);
  });
});

describe('ANX-E08 bare nex and help exit codes', () => {
  it('prints help and returns 64 for bare nex', async () => {
    const result = await runCli([]);
    expect(result.code).toBe(64);
    expect(result.stdout).toContain('Usage: nex');
    expect(result.stdout).toContain('Lifecycle');
  });

  it('prints help and returns 64 for nex help <unknown>', async () => {
    const result = await runCli(['help', 'does-not-exist']);
    expect(result.code).toBe(64);
    expect(result.stdout).toContain('Usage: nex');
  });
});

describe('ANX-E09 doctor --repair uses stdin TTY', () => {
  it('fails fast when stdout is a TTY but stdin is not', async () => {
    const directory = track(makeEmptyProject('audit-e-stdin'));
    const descriptor = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    const stdinDescriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    try {
      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
      Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
      const result = await runCli(['doctor', '--repair', '--format', 'json'], directory);
      expect(result.code).toBe(64);
      expect((parseJson(result.stdout) as { code: string }).code).toBe('E00');
    } finally {
      if (descriptor === undefined) {
        delete (process.stdout as { isTTY?: boolean }).isTTY;
      } else {
        Object.defineProperty(process.stdout, 'isTTY', descriptor);
      }
      if (stdinDescriptor === undefined) {
        delete (process.stdin as { isTTY?: boolean }).isTTY;
      } else {
        Object.defineProperty(process.stdin, 'isTTY', stdinDescriptor);
      }
    }
  });
});

describe('ANX-E10/E18 deps target errors and normalization', () => {
  it('reports E05 for a target that is not covered', async () => {
    const indexed = await fixture();
    const result = await runCli(
      ['deps', 'does-not-exist.ts', '--format', 'json'],
      indexed.directory,
    );
    expect(result.code).toBe(1);
    expect((parseJson(result.stdout) as { code: string }).code).toBe('E05');
  });

  it('echoes project-relative, forward-slash targets', async () => {
    const indexed = await fixture();
    const absolute = path.join(indexed.directory, 'src', 'consumer.ts');
    const result = await runCli(['deps', absolute, '--format', 'json'], indexed.directory);
    expect(result.code).toBe(0);
    const payload = parseJson(result.stdout) as { target: string };
    expect(payload.target).toBe('src/consumer.ts');
    expect(payload.target.includes('\\')).toBe(false);
    expect(path.isAbsolute(payload.target)).toBe(false);
  });
});

describe('ANX-E11 --output-file failures', () => {
  it('maps a missing parent directory to E00 and hides absolute paths', async () => {
    const directory = track(makeEmptyProject('audit-e-output'));
    const result = await runCli(
      ['status', '--format', 'json', '--output-file', 'missing-dir/x.json'],
      directory,
    );
    expect(result.code).toBe(64);
    const payload = parseJson(result.stdout) as { code: string; reason: string };
    expect(payload.code).toBe('E00');
    expect(payload.reason).toContain('missing-dir/x.json');
    expect(payload.reason).not.toContain(directory.replaceAll('\\', '/'));
  });

  it('maps a directory target to E00 instead of an internal E23', async () => {
    const directory = track(makeEmptyProject('audit-e-output-dir'));
    const result = await runCli(['status', '--format', 'json', '--output-file', '.'], directory);
    expect(result.code).toBe(64);
    expect((parseJson(result.stdout) as { code: string }).code).toBe('E00');
  });
});

describe('ANX-E12 output-control flags are wired or rejected', () => {
  it('folds pretty lines to an explicit --width', async () => {
    const directory = track(makeEmptyProject('audit-e-width'));
    const result = await runCli(['status', '--format', 'pretty', '--width', '20'], directory);
    expect(result.code).toBe(0);
    const longest = Math.max(...result.stdout.split('\n').map((line) => visibleLength(line)));
    expect(longest).toBeLessThanOrEqual(20);
  });

  it('rejects the unimplemented --pager auto and --budget-hint', async () => {
    const directory = track(makeEmptyProject('audit-e-pager'));
    const pager = await runCli(['status', '--pager', 'auto', '--format', 'json'], directory);
    expect(pager.code).toBe(64);
    expect((parseJson(pager.stdout) as { code: string }).code).toBe('E00');

    const budget = await runCli(['status', '--budget-hint', '5', '--format', 'json'], directory);
    expect(budget.code).toBe(64);
    expect((parseJson(budget.stdout) as { code: string }).code).toBe('E00');
  });

  it('rejects --no-truncate on commands that cannot honor it', async () => {
    const directory = track(makeEmptyProject('audit-e-no-truncate'));
    const result = await runCli(['search', 'x', '--no-truncate', '--format', 'json'], directory);
    expect(result.code).toBe(64);
    expect((parseJson(result.stdout) as { code: string }).code).toBe('E00');
  });

  it('keeps --no-truncate working for context', async () => {
    const indexed = await fixture();
    const result = await runCli(
      ['context', '--symbol', 'add', '--no-truncate', '--format', 'json'],
      indexed.directory,
    );
    expect(result.code).toBe(0);
    expect((parseJson(result.stdout) as { command: string }).command).toBe('context');
  });
});

describe('ANX-E13 init --root', () => {
  it('accepts the global --root without a false mutual-exclusion error', async () => {
    const directory = track(makeProject('F01-reexport-chain', 'audit-e-init-root'));
    const result = await runCli(
      ['init', '--root', 'f01-reexport-chain', '--yes', '--non-interactive', '--format', 'json'],
      directory,
    );
    expect(result.code).toBe(0);
    const payload = parseJson(result.stdout) as { selected: string[]; written: boolean };
    expect(payload.written).toBe(true);
    expect(payload.selected).toEqual(['f01-reexport-chain']);
  });

  it('still rejects --root together with --roots', async () => {
    const directory = track(makeProject('F01-reexport-chain', 'audit-e-init-both'));
    const result = await runCli(
      ['init', '--root', 'a', '--roots', 'b', '--yes', '--non-interactive'],
      directory,
    );
    expect(result.code).toBe(64);
  });
});

describe('ANX-E14 version fingerprint from a subdirectory', () => {
  it('keeps the build fingerprint when run below the project root', async () => {
    const indexed = await fixture();
    const nested = path.join(indexed.directory, 'src');
    const result = await runCli(['-v'], nested);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`anemia-cli ${packageVersion()}`);
    expect(result.stdout).toMatch(/build bf_/u);
  });
});

describe('ANX-E15 build options', () => {
  it('honors --budget-mb and reads --rebuild', async () => {
    const indexed = await fixture();
    const result = await runCli(
      ['build', '--budget-mb', '64', '--rebuild', '--format', 'json'],
      indexed.directory,
    );
    expect(result.code).toBe(0);
    const payload = parseJson(result.stdout) as {
      resources: { budgetMB: number } | null;
      failedRoots: string[];
      budgetHintMB: number | null;
      fullRebuild: boolean;
    };
    expect(payload.failedRoots).toEqual([]);
    expect(payload.resources).not.toBeNull();
    // The scheduler summary reports its own derived global budget; the CLI
    // surfaces the hint it actually forwarded to buildWorkspace.
    expect(payload.budgetHintMB).toBe(64);
    expect(payload.fullRebuild).toBe(true);
  }, 180_000);
});

describe('ANX-E16/E17 enum and numeric validation', () => {
  it('rejects references --depth (unsupported, no longer inert)', async () => {
    const directory = track(makeEmptyProject('audit-e-ref-depth'));
    const result = await runCli(['references', 'add', '--depth', '2'], directory);
    expect(result.code).toBe(64);
    expect(result.stdout).toContain('E00');
  });

  it('rejects invalid search --type and impact --depth', async () => {
    const directory = track(makeEmptyProject('audit-e-enums'));
    const search = await runCli(
      ['search', 'format', '--type', 'bogus', '--format', 'json'],
      directory,
    );
    expect(search.code).toBe(64);
    expect((parseJson(search.stdout) as { code: string }).code).toBe('E00');

    const impact = await runCli(
      ['impact', 'src/index.ts', '--depth', 'abc', '--format', 'json'],
      directory,
    );
    expect(impact.code).toBe(64);
    expect((parseJson(impact.stdout) as { code: string }).code).toBe('E00');
  });

  it('rejects invalid preflight --fail-on', async () => {
    const directory = track(makeEmptyProject('audit-e-fail-on'));
    const result = await runCli(
      ['preflight', 'src/index.ts', '--fail-on', 'bogus', '--format', 'json'],
      directory,
    );
    expect(result.code).toBe(64);
    expect((parseJson(result.stdout) as { code: string }).code).toBe('E00');
  });
});

describe('ANX-E19 init lines reason and JSON path hygiene', () => {
  it('shows an exclusion reason and never echoes absolute paths', async () => {
    const directory = track(makeProject('F14-multi-root', 'audit-e-init-reason'));
    fs.writeFileSync(path.join(directory, 'packages', 'lib', 'tsconfig.json'), '{ bad json');
    const result = await runCli(
      [
        'init',
        '--no-write-config',
        '--non-interactive',
        '--yes',
        '--no-typecheck',
        '--format',
        'lines',
      ],
      directory,
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('reason');
    const json = await runCli(
      [
        'init',
        '--no-write-config',
        '--non-interactive',
        '--yes',
        '--no-typecheck',
        '--format',
        'json',
      ],
      directory,
    );
    expect(json.code).toBe(0);
    const normalized = directory.replaceAll('\\', '/');
    expect(json.stdout).not.toContain(normalized);
    expect(json.stdout).not.toContain(directory);
    expect(json.stdout).not.toContain('Debug Failure');
  });
});

describe('ANX-E20/G07 warning filter and version', () => {
  it('recognizes only the SQLite ExperimentalWarning', () => {
    expect(
      isSqliteExperimentalWarning({
        name: 'ExperimentalWarning',
        message: 'SQLite is an experimental feature',
      }),
    ).toBe(true);
    expect(isSqliteExperimentalWarning({ name: 'ExperimentalWarning', message: 'fetch' })).toBe(
      false,
    );
    expect(isSqliteExperimentalWarning({ name: 'DeprecationWarning', message: 'SQLite' })).toBe(
      false,
    );
    expect(isSqliteExperimentalWarning(null)).toBe(false);
  });

  it('forwards non-SQLite warnings to embedder listeners instead of dropping them', async () => {
    const received: string[] = [];
    const host = (warning: Error): void => {
      received.push(warning.message);
    };
    process.on('warning', host);
    try {
      installSqliteWarningFilter();
      // The filter replaces the listener set with one forwarding listener, but
      // the embedder's listener is still invoked for non-SQLite warnings.
      process.emitWarning('SQLite is an experimental feature', {
        type: 'ExperimentalWarning',
        code: 'NEXUS_TEST_SQLITE',
      });
      expect(received.filter((message) => message.includes('SQLite'))).toHaveLength(0);
      process.emitWarning('embedder warning', { type: 'DeprecationWarning' });
      await new Promise((resolve) => setImmediate(resolve));
      expect(received.filter((message) => message.includes('embedder warning'))).toHaveLength(1);
      expect(process.listenerCount('warning')).toBeGreaterThan(0);
    } finally {
      process.removeListener('warning', host);
    }
  });

  it('comes from packages/cli/package.json, not a hardcoded literal', async () => {
    const version = packageVersion();
    expect(version).not.toBe('unknow');
    const result = await runCli(['--version']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`anemia-cli ${version}`);
  });
});

describe('ANX-E21 compatibility aliases match their targets', () => {
  it('query accepts the search option set', async () => {
    const indexed = await fixture();
    const search = await runCli(
      ['search', 'add', '--type', 'fn', '--format', 'json'],
      indexed.directory,
    );
    const alias = await runCli(
      ['query', 'add', '--type', 'fn', '--format', 'json'],
      indexed.directory,
    );
    expect(alias.code).toBe(search.code);
    expect(JSON.parse(alias.stdout)).toEqual(JSON.parse(search.stdout));
  });

  it('mcp-config rejects unknown options like print mcp-config', async () => {
    const directory = track(makeEmptyProject('audit-e-alias'));
    const alias = await runCli(['mcp-config', '--bogus'], directory);
    expect(alias.code).toBe(64);
    const direct = await runCli(['print', 'mcp-config', '--bogus'], directory);
    expect(direct.code).toBe(64);
  });
});

describe('ANX-E22 --output-file with skipRender commands', () => {
  it('writes schema output to the file and keeps stdout empty', async () => {
    const directory = track(makeEmptyProject('audit-e-schema-file'));
    const result = await runCli(
      ['status', '--json-schema', '--output-file', 'schema.json'],
      directory,
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toBe('');
    const written = JSON.parse(fs.readFileSync(path.join(directory, 'schema.json'), 'utf8')) as {
      type: string;
    };
    expect(written.type).toBe('object');
  });

  it('clearly rejects --output-file for mcp', async () => {
    const directory = track(makeEmptyProject('audit-e-mcp-file'));
    const result = await runCli(['mcp', '--output-file', 'x.txt', '--format', 'json'], directory);
    expect(result.code).toBe(64);
    expect((parseJson(result.stdout) as { code: string }).code).toBe('E00');
  });
});

describe('ANX-E23 print mcp-config points at the real entry', () => {
  it('never points the MCP client at the internal cli module', async () => {
    const directory = track(makeEmptyProject('audit-e-entry'));
    const result = await runCli(['print', 'mcp-config'], directory);
    expect(result.code).toBe(0);
    const payload = parseJson(result.stdout) as {
      mcpServers: Record<string, { args: string[] }>;
    };
    const entry = payload.mcpServers['anemia-nexus']?.args[0] ?? '';
    expect(path.basename(entry)).not.toBe('cli.ts');
    expect(['main.ts', 'main.js']).toContain(path.basename(entry));
    expect(fs.existsSync(entry)).toBe(true);
  });
});

describe('ANX-E24 strict numeric parsing', () => {
  it('rejects trailing garbage and fractional values', async () => {
    const directory = track(makeEmptyProject('audit-e-strict'));
    const width = await runCli(['status', '--width', '12abc', '--format', 'json'], directory);
    expect(width.code).toBe(64);
    expect((parseJson(width.stdout) as { code: string }).code).toBe('E00');

    const threshold = await runCli(
      ['audit-duplicates', '--threshold', '0.8abc', '--format', 'json'],
      directory,
    );
    expect(threshold.code).toBe(64);
    expect((parseJson(threshold.stdout) as { code: string }).code).toBe('E00');
  });

  it('rejects fractional --concurrency on a real project', async () => {
    const indexed = await fixture();
    const result = await runCli(
      ['build', '--concurrency', '2.9', '--format', 'json'],
      indexed.directory,
    );
    expect(result.code).toBe(64);
    expect((parseJson(result.stdout) as { code: string }).code).toBe('E00');
  }, 180_000);
});

describe('ANX-E02/G05 status fingerprint and empty database', () => {
  it('reports the real build fingerprint and never ready/fresh for a 0-byte index.db', async () => {
    const indexed = await fixture();
    const fresh = await runCli(['status', '--format', 'json'], indexed.directory);
    expect(fresh.code).toBe(0);
    const freshPayload = parseJson(fresh.stdout) as { buildFingerprint: string | null };
    expect(freshPayload.buildFingerprint).toMatch(/^bf_/u);

    const dbPath = path.join(indexed.directory, '.nexus', 'roots', indexed.rootId, 'index.db');
    fs.writeFileSync(dbPath, '');
    const broken = await runCli(['status', '--format', 'json'], indexed.directory);
    expect(broken.code).toBe(0);
    const payload = parseJson(broken.stdout) as {
      staleness: string;
      roots: Array<{ state: string; staleness: string; staleReason: string[] }>;
      warnings: Array<{ code: string }>;
    };
    expect(payload.staleness).toBe('failed');
    expect(payload.roots[0]?.state).toBe('failed');
    expect(payload.roots[0]?.staleness).toBe('failed');
    expect(payload.roots[0]?.staleReason).toContain('db-empty');
    expect(payload.warnings.some((warning) => warning.code === 'E19')).toBe(true);
  }, 180_000);
});

function packageVersion(): string {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'packages', 'cli', 'package.json'), 'utf8'),
  ) as { version: string };
  return pkg.version;
}
