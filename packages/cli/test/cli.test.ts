import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { run } from '../src/cli.js';
import { findProjectRoot } from '../src/context.js';
import { cleanup, initProject, makeEmptyProject, makeProject } from '../../core/test/helpers.js';

const originalCwd = process.cwd();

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

afterEach(() => {
  process.chdir(originalCwd);
  process.exitCode = 0;
});

describe('help, version and usage errors', () => {
  it('shows grouped help and hides compatibility aliases from the main list', async () => {
    const result = await runCli(['--help']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Lifecycle');
    expect(result.stdout).toContain('Query');
    expect(result.stdout).toContain('Governance');
    expect(result.stdout).toContain('Audit');
    expect(result.stdout).toContain('Access');
    expect(result.stdout).toContain('Test');
    expect(result.stdout).toContain('Compatibility aliases');
    expect(result.stdout).toContain('query        -> search');
    expect(result.stdout).not.toContain('query [term]');
    expect(result.stdout).not.toContain('query [options]');
  });

  it('prints package, version and Node version', async () => {
    const result = await runCli(['--version']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('anemia-cli');
    expect(result.stdout).toContain('node');
    expect(result.stdout).toContain(process.versions.node);
  });

  it('returns 64 for an unknown command', async () => {
    const result = await runCli(['does-not-exist']);
    expect(result.code).toBe(64);
    expect(result.stdout + result.stderr).toContain('E00');
  });

  it('returns 64 for an invalid --format', async () => {
    const result = await runCli(['status', '--format', 'xml']);
    expect(result.code).toBe(64);
    expect(result.stdout).toContain('E00');
  });

  it('returns 64 when --root and --roots are both present', async () => {
    const result = await runCli(['status', '--root', 'a', '--roots', 'all']);
    expect(result.code).toBe(64);
    expect(result.stdout).toContain('E00');
  });

  it('rejects --flag=value for boolean flags', async () => {
    const result = await runCli(['status', '--compact=true']);
    expect(result.code).toBe(64);
    expect(result.stdout).toContain('E00');
  });
});

describe('lifecycle commands', () => {
  it('status is uninitialized and exits 0 without an index', async () => {
    // Must live outside the repository: `findProjectRoot` intentionally walks up
    // and would otherwise discover the initialized workspace root.
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nex-cli-empty-'));
    try {
      const result = await runCli(['status', '--format', 'json'], directory);
      expect(result.code).toBe(0);
      const payload = JSON.parse(result.stdout) as {
        state: string;
        staleness: string;
        capabilities: { styleDependency: string };
      };
      expect(payload.state).toBe('uninitialized');
      expect(payload.staleness).toBe('uninitialized');
      expect(payload.capabilities.styleDependency).toBe('file-level');
    } finally {
      cleanup(directory);
    }
  });

  it('init defaults to all roots and requires --yes in non-interactive mode', async () => {
    const directory = makeProject('F01-reexport-chain', 'cli-init-missing');
    try {
      const result = await runCli(['init', '--non-interactive'], directory);
      // init now writes by default; non-TTY still needs --yes (docs/11-cli.md 11.6).
      expect(result.code).toBe(64);
      expect(result.stdout).toContain('E00');
      expect(fs.existsSync(path.join(directory, '.nexus', 'nexus.config.json'))).toBe(false);
    } finally {
      cleanup(directory);
    }
  });

  it('init --no-write-config prints the plan without writing', async () => {
    const directory = makeProject('F01-reexport-chain', 'cli-init-dry');
    try {
      const result = await runCli(
        ['init', '--no-write-config', '--non-interactive', '--format', 'json'],
        directory,
      );
      expect(result.code).toBe(0);
      const payload = JSON.parse(result.stdout) as { written: boolean; selected: string[] };
      expect(payload.written).toBe(false);
      expect(payload.selected).toEqual(['f01-reexport-chain']);
      expect(fs.existsSync(path.join(directory, '.nexus', 'nexus.config.json'))).toBe(false);
    } finally {
      cleanup(directory);
    }
  });

  it('runs init -> build -> status -> references and keeps four formats consistent', async () => {
    const directory = makeProject('F01-reexport-chain', 'cli-f01');
    try {
      const init = await runCli(
        ['init', '--yes', '--non-interactive', '--format', 'json'],
        directory,
      );
      expect(init.code).toBe(0);
      const initPayload = JSON.parse(init.stdout) as { written: boolean; selected: string[] };
      expect(initPayload.written).toBe(true);
      expect(initPayload.selected).toEqual(['f01-reexport-chain']);
      const writtenConfig = JSON.parse(
        fs.readFileSync(path.join(directory, '.nexus', 'nexus.config.json'), 'utf8'),
      ) as { defaults: { resources: Record<string, unknown> } };
      expect(writtenConfig.defaults.resources.maxMemoryMB).toBeUndefined();

      const build = await runCli(['build', '--format', 'json'], directory);
      expect(build.code).toBe(0);
      const buildPayload = JSON.parse(build.stdout) as {
        failedRoots: string[];
        coverage: { filesCovered: number };
      };
      expect(buildPayload.failedRoots).toEqual([]);
      expect(buildPayload.coverage.filesCovered).toBeGreaterThan(0);

      const status = await runCli(['status', '--format', 'json'], directory);
      expect(status.code).toBe(0);
      const statusPayload = JSON.parse(status.stdout) as { state: string; staleness: string };
      expect(statusPayload.state).toBe('ready');
      expect(statusPayload.staleness).toBe('fresh');

      const deps = await runCli(['deps', 'src/consumer.ts', '--format', 'json'], directory);
      expect(deps.code).toBe(0);
      const depsPayload = JSON.parse(deps.stdout) as {
        counts: { total: number; certain: number };
        items: Array<{ depType: string; evidence: unknown }>;
      };
      expect(depsPayload.counts.total).toBeGreaterThanOrEqual(5);
      expect(depsPayload.counts.certain).toBe(depsPayload.counts.total);
      expect(depsPayload.items.some((item) => item.depType === 'import')).toBe(true);
      expect(depsPayload.items.every((item) => item.evidence !== null)).toBe(true);

      const depsMarkdown = await runCli(
        ['deps', 'src/consumer.ts', '--format', 'markdown'],
        directory,
      );
      expect(depsMarkdown.code).toBe(0);
      expect(depsMarkdown.stdout).toContain(`counts.total=${depsPayload.counts.total}`);
      expect(depsMarkdown.stdout).not.toContain('\u001b');
      const depsPretty = await runCli(
        ['deps', 'src/consumer.ts', '--format', 'pretty', '--explain'],
        directory,
      );
      expect(depsPretty.code).toBe(0);
      expect(depsPretty.stdout).toContain(`counts.total=${depsPayload.counts.total}`);
      expect(depsPretty.stdout).toContain('sourceOfTruth');
      expect(depsPretty.stdout).not.toContain('\u001b');

      const calls = await runCli(
        ['deps', '--type', 'call', 'add', '--reverse', '--format', 'lines'],
        directory,
      );
      expect(calls.code).toBe(0);
      expect(calls.stdout).toContain('counts.total=2');
      expect(calls.stdout).toContain('useAll -> add');

      const badType = await runCli(['deps', '--type', 'bogus', 'x'], directory);
      expect(badType.code).toBe(64);

      const json = await runCli(['references', 'add', '--format', 'json'], directory);
      expect(json.code).toBe(0);
      const jsonPayload = JSON.parse(json.stdout) as {
        counts: { total: number; certain: number };
        items: unknown[];
        coverage: Record<string, number>;
      };
      expect(jsonPayload.counts.total).toBe(7);
      expect(jsonPayload.counts.certain).toBe(7);
      expect(jsonPayload.items).toHaveLength(7);
      expect(jsonPayload.coverage.filesCovered).toBe(10);

      const lines = await runCli(['references', 'add', '--format', 'lines'], directory);
      expect(lines.code).toBe(0);
      expect(lines.stdout).not.toContain('\u001b');
      const entryLines = lines.stdout.split('\n').filter((line) => /^\s*src\//.test(line));
      expect(entryLines).toHaveLength(7);
      expect(lines.stdout).toContain('counts.total=7');
      expect(lines.stdout).toContain('staleness=fresh');
      expect(lines.stdout).toContain('truncated=false');

      const markdown = await runCli(['references', 'add', '--format', 'markdown'], directory);
      expect(markdown.code).toBe(0);
      expect(markdown.stdout).not.toContain('\u001b');
      expect(markdown.stdout).toContain('counts.total=7');
      expect(markdown.stdout.split('\n').filter((line) => line.startsWith('| src/'))).toHaveLength(
        7,
      );

      const pretty = await runCli(['references', 'add', '--format', 'pretty'], directory);
      expect(pretty.code).toBe(0);
      expect(pretty.stdout).not.toContain('\u001b');
      expect(pretty.stdout.split('\n').filter((line) => /^\s*src\//.test(line))).toHaveLength(7);

      const fuzzySymbol = await runCli(['search', 'useAl', '--format', 'json'], directory);
      expect(fuzzySymbol.code).toBe(0);
      const fuzzySymbolPayload = JSON.parse(fuzzySymbol.stdout) as {
        items: Array<{ nameChain: string }>;
      };
      expect(fuzzySymbolPayload.items.some((item) => item.nameChain === 'useAll')).toBe(true);

      const fuzzyFile = await runCli(['search', 'consumer.ts', '--format', 'json'], directory);
      expect(fuzzyFile.code).toBe(0);
      const fuzzyFilePayload = JSON.parse(fuzzyFile.stdout) as {
        files: Array<{ path: string; match: string }>;
      };
      expect(fuzzyFilePayload.files.some((file) => file.path === 'src/consumer.ts')).toBe(true);

      const fuzzyGlob = await runCli(['search', 'src/**/*.ts', '--format', 'json'], directory);
      expect(fuzzyGlob.code).toBe(0);
      const fuzzyGlobPayload = JSON.parse(fuzzyGlob.stdout) as {
        counts: { files: number };
        files: Array<{ path: string }>;
      };
      expect(fuzzyGlobPayload.counts.files).toBeGreaterThan(0);
      expect(fuzzyGlobPayload.files.every((file) => file.path.endsWith('.ts'))).toBe(true);

      const fuzzyPath = await runCli(
        ['search', 'trim', '--path', 'src/utils/**', '--format', 'json'],
        directory,
      );
      expect(fuzzyPath.code).toBe(0);
      const fuzzyPathPayload = JSON.parse(fuzzyPath.stdout) as {
        items: Array<{ nameChain: string; path: string }>;
      };
      expect(fuzzyPathPayload.items.every((item) => item.path.startsWith('src/utils/'))).toBe(true);
    } finally {
      cleanup(directory);
    }
  });

  it('updates a changed root and reports a no-op on the second run', async () => {
    const directory = makeProject('F01-reexport-chain', 'cli-update');
    try {
      const init = await runCli(
        ['init', '--roots', 'all', '--write-config', '--yes', '--no-typecheck', '--format', 'json'],
        directory,
      );
      expect(init.code).toBe(0);
      const build = await runCli(['build', '--format', 'json'], directory);
      expect(build.code).toBe(0);
      fs.appendFileSync(
        path.join(directory, 'src', 'consumer.ts'),
        '\nexport const phase06Cli = true;\n',
      );
      const update = await runCli(['update', '--format', 'json'], directory);
      expect(update.code).toBe(0);
      const updatePayload = JSON.parse(update.stdout) as {
        roots: Array<{ mode: string; changed?: { total: number } }>;
        resources: { budgetMB: number; concurrency: number } | null;
      };
      expect(updatePayload.roots[0]?.mode).toBe('incremental');
      expect(updatePayload.roots[0]?.changed?.total).toBe(1);
      expect(updatePayload.resources?.budgetMB).toBeGreaterThan(0);
      const second = await runCli(['update', '--format', 'json'], directory);
      expect(second.code).toBe(0);
      const secondPayload = JSON.parse(second.stdout) as {
        roots: Array<{ mode: string; skipped?: boolean }>;
      };
      expect(secondPayload.roots[0]?.mode).toBe('fresh');
      expect(secondPayload.roots[0]?.skipped).toBe(true);
      const lines = await runCli(['update', '--format', 'lines'], directory);
      expect(lines.code).toBe(0);
      expect(lines.stdout).not.toContain('\u001b');
      expect(lines.stdout).toContain('mode=fresh');
      const markdown = await runCli(['update', '--format', 'markdown'], directory);
      expect(markdown.code).toBe(0);
      expect(markdown.stdout).toContain('## Roots');
    } finally {
      cleanup(directory);
    }
  });

  it('never returns fake success for unimplemented commands', async () => {
    const directory = makeEmptyProject('cli-stub');
    try {
      const result = await runCli(['test', '--format', 'json'], directory);
      expect(result.code).toBe(1);
      expect(result.stdout).toContain('E24');
      expect(result.stdout).toContain('not provided');
    } finally {
      cleanup(directory);
    }
  });

  it('prints the configuration schema for doctor --schema', async () => {
    const directory = makeEmptyProject('cli-schema');
    try {
      fs.mkdirSync(path.join(directory, '.nexus'), { recursive: true });
      fs.writeFileSync(
        path.join(directory, '.nexus', 'nexus.config.json'),
        JSON.stringify({ configVersion: 1 }),
      );
      const result = await runCli(['doctor', '--schema'], directory);
      expect(result.code).toBe(0);
      const schema = JSON.parse(result.stdout) as {
        type: string;
        properties: Record<string, unknown>;
      };
      expect(schema.type).toBe('object');
      expect(schema.properties.configVersion).toBeDefined();
    } finally {
      cleanup(directory);
    }
  });

  it('writes an explicit --output-file and leaves stdout empty', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nex-cli-output-'));
    try {
      const target = path.join(directory, 'out.json');
      const result = await runCli(
        ['status', '--format', 'json', '--output-file', target],
        directory,
      );
      expect(result.code).toBe(0);
      expect(result.stdout).toBe('');
      const payload = JSON.parse(fs.readFileSync(target, 'utf8')) as { state: string };
      expect(payload.state).toBe('uninitialized');
    } finally {
      cleanup(directory);
    }
  });
});

describe('Phase 05 audit commands', () => {
  it('renders impact and preflight in lines/json/markdown', async () => {
    const directory = makeProject('F08-refactor', 'cli-audit');
    try {
      await runCli(['init', '--roots', 'all', '--write-config', '--yes'], directory);
      await runCli(['build'], directory);

      let result = await runCli(
        ['impact', 'src/core.ts', '--depth', '4', '--format', 'json'],
        directory,
      );
      expect(result.code).toBe(0);
      const impact = JSON.parse(result.stdout) as {
        direct: { count: number };
        indirect: { count: number };
        risk: { level: string; reasons: unknown[] };
      };
      expect(impact.direct.count).toBeGreaterThan(0);
      expect(impact.indirect.count).toBeGreaterThan(0);
      expect(impact.risk.level).toBeTruthy();
      expect(impact.risk.reasons.length).toBeGreaterThan(0);

      result = await runCli(['impact', '--symbol', 'useOverlay', '--format', 'lines'], directory);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('risk');
      expect(result.stdout).not.toContain('\u001b');

      result = await runCli(
        ['preflight', '--task', 'add a close method to the overlay', '--format', 'json'],
        directory,
      );
      expect(result.code).toBe(0);
      const preflight = JSON.parse(result.stdout) as {
        similar: { rulesVersion: string; candidates: unknown[] };
        context: { budget: { layer: string } };
      };
      expect(preflight.similar.rulesVersion).toBe('9.1.1');
      expect(preflight.context.budget.layer).toBe('summary');

      result = await runCli(['preflight', '--symbol', 'useOverlay', '--report', 'md'], directory);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('# nex preflight');
    } finally {
      cleanup(directory);
    }
  });

  it('fails postflight outside a git work tree with E00', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nex-postflight-'));
    try {
      const result = await runCli(['postflight', '--format', 'json'], directory);
      expect(result.code).toBe(64);
      expect(result.stdout).toContain('E00');
    } finally {
      cleanup(directory);
    }
  });

  it('supports verify --dry-run and prefixes multi-root query lines', async () => {
    const directory = makeProject('F14-multi-root', 'cli-routing');
    try {
      await runCli(
        ['init', '--roots', 'all', '--write-config', '--yes', '--no-typecheck'],
        directory,
      );
      await runCli(['build'], directory);
      let result = await runCli(['search', '--roots', 'all', '--format', 'lines'], directory);
      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(/^\[[^\]]+\] /m);
      result = await runCli(['search', '--format', 'lines'], directory);
      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(/^\[[^\]]+\] /m);
      result = await runCli(['verify', '--dry-run', '--format', 'json'], directory);
      expect(result.code).toBe(0);
      const payload = JSON.parse(result.stdout) as { commands: unknown[] };
      expect(Array.isArray(payload.commands)).toBe(true);
    } finally {
      cleanup(directory);
    }
  }, 180_000);
});

describe('API Surface commands', () => {
  it('writes a baseline, refuses an implicit overwrite and fails on breaking diff', async () => {
    const directory = makeProject('F07-api-surface', 'cli-surface');
    try {
      let result = await runCli(['init', '--roots', 'all', '--write-config', '--yes'], directory);
      expect(result.code).toBe(0);
      result = await runCli(['build'], directory);
      expect(result.code).toBe(0);

      result = await runCli(['api-snapshot', '--format', 'json'], directory);
      expect(result.code).toBe(0);
      const snapshot = JSON.parse(result.stdout) as {
        path: string;
        counts: { entries: number };
      };
      expect(snapshot.path).toBe('nexus.baseline.json');
      expect(snapshot.counts.entries).toBeGreaterThan(0);
      const baselinePath = path.join(directory, 'nexus.baseline.json');
      expect(fs.existsSync(baselinePath)).toBe(true);

      result = await runCli(['api-snapshot'], directory);
      expect(result.code).toBe(64);
      expect(result.stdout).toContain('E00');

      result = await runCli(['api-diff', '--format', 'json'], directory);
      expect(result.code).toBe(0);
      const clean = JSON.parse(result.stdout) as { counts: { total: number } };
      expect(clean.counts.total).toBe(0);

      const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8')) as {
        roots: Record<string, { entries: Array<{ name: string }> }>;
      };
      const root = Object.values(baseline.roots)[0]!;
      root.entries = root.entries.filter((entry) => entry.name !== 'add');
      fs.writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);

      result = await runCli(['api-diff', '--format', 'json', '--fail-on', 'additive'], directory);
      expect(result.code).toBe(1);
      const diff = JSON.parse(result.stdout) as {
        counts: { additive: number; breaking: number };
      };
      expect(diff.counts.additive).toBeGreaterThan(0);
      expect(diff.counts.breaking).toBe(0);

      const format = root.entries.find((entry) => entry.name === 'format') as {
        normalizedSignature: string;
      };
      format.normalizedSignature = `${format.normalizedSignature} /* mutated */`;
      fs.writeFileSync(
        baselinePath,
        `${JSON.stringify(baseline, null, 2)}
`,
      );
      result = await runCli(['api-diff', '--format', 'json'], directory);
      expect(result.code).toBe(2);
      const ambiguous = JSON.parse(result.stdout) as { counts: { ambiguous: number } };
      expect(ambiguous.counts.ambiguous).toBeGreaterThan(0);
    } finally {
      cleanup(directory);
    }
  }, 180_000);
});

describe('root discovery and usage exit codes (P2-7 / P2-8)', () => {
  it('maps a missing required argument to usage exit 64', async () => {
    const directory = makeEmptyProject('cli-missing-arg');
    try {
      const result = await runCli(['references'], directory);
      expect(result.code).toBe(64);
      expect(result.stdout).toContain('E00');
    } finally {
      cleanup(directory);
    }
  });

  it('prints the versioned status JSON Schema', async () => {
    const directory = makeEmptyProject('cli-status-schema');
    try {
      const result = await runCli(['status', '--json-schema'], directory);
      expect(result.code).toBe(0);
      const schema = JSON.parse(result.stdout) as {
        type: string;
        properties: { command: { const: string } };
      };
      expect(schema.type).toBe('object');
      expect(schema.properties.command.const).toBe('status');
    } finally {
      cleanup(directory);
    }
  });

  it('finds the enclosing project from a subdirectory', async () => {
    const directory = makeProject('F01-reexport-chain', 'cli-discover');
    try {
      await initProject(directory, { skipTypecheck: true });
      const nested = path.join(directory, 'src');
      fs.mkdirSync(nested, { recursive: true });
      expect(findProjectRoot(nested)).toBe(directory);
      const result = await runCli(['status', '--format', 'json'], nested);
      expect(result.code).toBe(0);
      const payload = JSON.parse(result.stdout) as {
        config: { sourceKind: string };
        state: string;
      };
      // Without upward discovery this read as "uninitialized / config none";
      // after `init` the workspace snapshot already exists, so the correct
      // reading from the sub-directory is ready + json config.
      expect(payload.config.sourceKind).toBe('json');
      expect(payload.state).toBe('ready');
    } finally {
      cleanup(directory);
    }
  });
});
