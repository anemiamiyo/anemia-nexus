import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import {
  buildWorkspace,
  nexusError,
  mapUnknownError,
  exitCodeForError,
  isNexusError,
  loadConfig,
  runDoctor,
  runDoctorRepair,
  runInit,
  dumpVueMap,
  queryReferences,
  querySearch,
  querySymbol,
  queryDependencies,
  statusReport,
  statusJsonSchema,
  analyzeImpact,
  impactData,
  runPreflight,
  runPostflight,
  runVerify,
  runSimilar,
  runAuditDuplicates,
  runContext,
  writeBaselineSnapshot,
  diffCurrentSurface,
  type Coverage,
  type DependencyQueryType,
  type BuildExecutionEvent,
  type QueryEnvelope,
  type StatusReport,
} from 'anemia-core';
import { startMcpServer } from 'anemia-mcp';
import { Command, CommanderError, Option } from 'commander';

import {
  autoColor,
  BOOLEAN_FLAGS,
  CURSOR_COMMANDS,
  createContext,
  findProjectRoot,
  NO_TRUNCATE_COMMANDS,
  parseStrictInteger,
  parseStrictNumber,
  type CliContext,
  type OutputFormat,
} from './context.js';
import {
  agentsAsset,
  clientTarget,
  isPrintAsset,
  isPrintClient,
  mcpConfigAsset,
  skillAsset,
  type PrintAsset,
} from './assets.js';
import { probeMcpServer, withProbeDirectory } from './mcp-probe.js';
import { createProgressReporter } from './progress.js';
import { PACKAGE_NAME, PACKAGE_VERSION, versionText } from './version.js';
import { renderError, renderOutput } from './render.js';

interface ActionOutcome {
  data: Record<string, unknown>;
  exitCode: number;
  skipRender?: boolean;
  /** Raw text for modes that bypass the renderer (schemas, Vue map). */
  rawOutput?: string;
  format?: OutputFormat;
}

type ActionHandler = (context: CliContext, command: Command) => Promise<ActionOutcome>;

function fallbackFormat(): OutputFormat {
  return process.stdout.isTTY === true ? 'pretty' : 'lines';
}

/**
 * ANX-E03: usage/startup errors are reported before a CliContext exists, so the
 * format must be recoverable from raw argv. Only a valid `--format <fmt>` /
 * `--format=<fmt>` selects a machine format; an invalid value keeps the
 * human-readable fallback (the value itself is reported as E00).
 */
function formatFromArgv(argv: readonly string[]): OutputFormat | null {
  const valid: readonly OutputFormat[] = ['pretty', 'lines', 'json', 'markdown'];
  const candidate = (value: string | undefined): OutputFormat | null =>
    value !== undefined && (valid as readonly string[]).includes(value)
      ? (value as OutputFormat)
      : null;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] as string;
    if (argument.startsWith('--format=')) return candidate(argument.slice('--format='.length));
    if (argument === '--format') return candidate(argv[index + 1]);
  }
  return null;
}

/**
 * ANX-E03/E11 use the argv format before createContext succeeds. `run` is not
 * re-entrant (the CLI process handles one invocation); tests and embedders call
 * it sequentially, so a module-level hint is sufficient and avoids threading a
 * parameter through every command handler.
 */
let earlyFormatHint: OutputFormat | null = null;

/**
 * Phase 08 execution-mode log. It is deliberately written to stderr so JSON /
 * lines output on stdout stays machine-parseable, and it reuses the existing
 * quiet-mode contract instead of adding a new verbosity flag.
 */
function executionReporter(context: CliContext): (event: BuildExecutionEvent) => void {
  return (event) => {
    if (context.quiet) return;
    if (event.type === 'mode-decided') {
      process.stderr.write(`Build execution mode: ${event.mode}\n`);
      process.stderr.write(`Resource budget: ${event.concurrency} workers\n`);
      process.stderr.write(`Roots: ${event.roots}\n`);
      process.stderr.write(`Reason: ${event.reason}\n`);
      if (event.fallbackReason !== undefined) {
        process.stderr.write(`Fallback reason: ${event.fallbackReason}\n`);
      }
      return;
    }
    if (event.type === 'fallback') {
      process.stderr.write(`Build execution mode: ${event.mode}\n`);
      process.stderr.write(`Reason: ${event.fallbackReason ?? event.reason}\n`);
      process.stderr.write(`Fallback concurrency: ${event.concurrency}\n`);
      return;
    }
    process.stderr.write(`Build concurrency adjusted to ${event.concurrency} (${event.reason})\n`);
  };
}

function parseConcurrency(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = parseStrictInteger(
    typeof raw === 'string' || typeof raw === 'number' ? raw : String(raw),
    '--concurrency',
    { min: 1, max: 32 },
  );
  return parsed ?? undefined;
}

/** Early failures (argument parsing, Node gate) have no CliContext yet. */
function colorFromArgv(argv: readonly string[]): boolean {
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--color=always') return true;
    if (argument === '--color' && argv[index + 1] === 'always') return true;
    if (argument === '--color=never' || argument === '--no-color') return false;
    if (argument === '--color' && argv[index + 1] === 'never') return false;
  }
  return autoColor();
}

function writeStdout(text: string): void {
  process.stdout.write(`${text}\n`);
}

function writeStderr(text: string): void {
  process.stderr.write(`${text}\n`);
}

function reportError(error: unknown, format: OutputFormat, color = autoColor()): number {
  const nexus = mapUnknownError(error);
  const exitCode = nexus.code === 'E23' ? 70 : exitCodeForError(nexus);
  writeStdout(renderError(nexus, format, exitCode, color));
  return exitCode;
}

/**
 * ANX-E04: re-exported so the entry installs the broken-pipe guard before the
 * CLI (and anemia-core) is dynamically imported.
 */
export { installBrokenPipeGuard } from './io.js';

function displayPath(cwd: string, value: string): string {
  if (!path.isAbsolute(value)) return value.replaceAll('\\', '/');
  const relative = path.relative(cwd, value).replaceAll('\\', '/');
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    return path.basename(value);
  }
  return relative;
}

/**
 * ANX-E11: an explicit `--output-file` path is user input, so write failures are
 * usage/permission errors (E00/E22) and must never echo an absolute host path or
 * be misreported as an internal E23 with exit 70.
 */
function writeOutputFile(context: CliContext, text: string): void {
  const outputFile = context.outputFile;
  if (outputFile === null) return;
  const target = path.resolve(context.cwd, outputFile);
  try {
    fs.writeFileSync(target, `${text}\n`, 'utf8');
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null
        ? String((error as NodeJS.ErrnoException).code ?? '')
        : '';
    const shown = displayPath(context.cwd, outputFile);
    const suggestion =
      'Create the parent directory first, choose a writable path, or omit --output-file to write to stdout.';
    if (code === 'EACCES' || code === 'EPERM') {
      throw nexusError('E22', 'cannot write --output-file', {
        reason: `permission denied for ${shown}`,
        suggestion,
        evidence: { outputFile: shown, syscallCode: code },
      });
    }
    const reason =
      code === 'EISDIR'
        ? `${shown} is a directory, not a file`
        : code === 'ENOENT'
          ? `the parent directory of ${shown} does not exist`
          : `${shown} could not be written${code === '' ? '' : ` (${code})`}`;
    throw nexusError('E00', 'cannot write --output-file', {
      reason,
      suggestion,
      evidence: { outputFile: shown, syscallCode: code },
    });
  }
  if (!context.quiet) writeStderr(`wrote ${displayPath(context.cwd, outputFile)}`);
}

async function execute(command: Command, handler: ActionHandler): Promise<void> {
  let context: CliContext;
  try {
    context = createContext(command.optsWithGlobals(), command.name());
  } catch (error) {
    process.exitCode = reportError(error, earlyFormatHint ?? fallbackFormat());
    return;
  }
  try {
    // ANX-E05: `--cursor` is a pagination token, not a generic "skip N items"
    // switch. Only commands that feed it into the core pagination API accept
    // it; the render layer no longer slices complete result sets.
    if (context.cursor !== null && !CURSOR_COMMANDS.has(command.name())) {
      throw nexusError('E00', `--cursor is not supported by ${command.name()}`, {
        reason: 'this command does not implement cursor pagination',
        suggestion:
          'Use --cursor only with `nex context`, or narrow the query with --root/--roots.',
      });
    }
    // ANX-E12: `--no-truncate` is only wired for context in 1.0; other
    // commands reject it instead of accepting a flag that changes nothing.
    if (context.noTruncate && !NO_TRUNCATE_COMMANDS.has(command.name())) {
      throw nexusError('E00', `--no-truncate is not supported by ${command.name()}`, {
        reason: 'only `nex context` can request complete output in this release',
        suggestion: 'Use --no-truncate with `nex context`, or narrow the query.',
      });
    }
    // ANX-E22: `mcp` owns stdio for the protocol; reject --output-file before
    // the server starts instead of after the handler returns.
    if (command.name() === 'mcp' && context.outputFile !== null) {
      throw nexusError('E00', 'mcp does not support --output-file', {
        reason: 'the MCP server owns the stdio channels',
        suggestion: 'Omit --output-file; MCP output is the JSON-RPC stream.',
      });
    }
    const outcome = await handler(context, command);
    if (context.compact && context.format === 'pretty' && !context.quiet) {
      writeStderr('--compact is ignored with --format pretty');
    }
    if (context.verbose && !context.quiet) {
      writeStderr(`format=${context.format} root=${context.root ?? context.roots ?? 'activeRoot'}`);
    }
    if (outcome.skipRender === true) {
      // ANX-E22: schema/Vue-map modes return raw text so --output-file works;
      // modes without text (mcp) reject the flag rather than ignoring it.
      if (outcome.rawOutput === undefined) {
        if (context.outputFile !== null) {
          throw nexusError('E00', `${command.name()} does not support --output-file`, {
            reason: 'this mode owns the stdout channel and has no renderable payload',
            suggestion: 'Redirect stdout yourself, or omit --output-file.',
          });
        }
      } else if (context.outputFile !== null) {
        writeOutputFile(context, outcome.rawOutput);
      } else {
        writeStdout(outcome.rawOutput);
      }
      process.exitCode = outcome.exitCode;
      return;
    }
    const renderCommand =
      typeof outcome.data.command === 'string' ? outcome.data.command : command.name();
    const text = renderOutput(
      { command: renderCommand, data: outcome.data },
      outcome.format ?? context.format,
      {
        color: context.color,
        width: context.width,
        wrap: context.widthExplicit,
        explain: context.explain,
      },
    );
    if (context.outputFile !== null) {
      writeOutputFile(context, text);
    } else {
      writeStdout(text);
    }
    process.exitCode = outcome.exitCode;
  } catch (error) {
    process.exitCode = reportError(error, context.format, context.color);
  }
}

/** Global `--root` / `--roots` for lifecycle commands; undefined means all. */
function selectedRootIds(opts: Record<string, unknown>): string[] | undefined {
  const roots = typeof opts.roots === 'string' ? opts.roots.trim() : '';
  if (roots !== '' && roots !== 'all') {
    return roots
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry !== '');
  }
  const root = typeof opts.root === 'string' ? opts.root.trim() : '';
  if (root !== '') return [root];
  return undefined;
}

/**
 * ANX-E18: path targets must be echoed project-relative with `/` separators,
 * never as the absolute or backslashed string the user typed.
 */
function normalizeFileTarget(target: string, projectRoot: string, cwd: string): string {
  const absolute = path.resolve(cwd, target);
  const relative = path.relative(projectRoot, absolute).replaceAll('\\', '/');
  if (relative === '') return '.';
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    return path.basename(absolute);
  }
  return relative;
}

/**
 * ANX-E19: discovery reasons may embed host absolute paths and TypeScript's
 * internal assertion text. Rewrite them to project-relative, actionable text
 * before they reach any output format.
 */
function sanitizeInitReason(reason: string, projectRoot: string): string {
  let text = reason;
  for (const base of new Set([projectRoot, process.cwd()])) {
    const posix = base.replaceAll('\\', '/');
    if (posix !== '') {
      text = text.split(posix).join('.');
      text = text.split(base).join('.');
    }
  }
  text = text.replaceAll('\\\\', '/').replaceAll('\\', '/');
  if (/debug failure/i.test(text) || /expected\s.*===\s/i.test(text)) {
    return 'tsconfig could not be parsed (TypeScript internal assertion); check its JSON syntax and "extends" chain';
  }
  return text.replace(/\s+/g, ' ').trim();
}

type RootStatusView = StatusReport['roots'][number];

/**
 * ANX-E02: a 0-byte index.db can be opened by SQLite but has no committed
 * build, so core status still reported ready/fresh. Detect it in the CLI layer
 * (no core edit allowed here) and downgrade the root to failed/db-empty.
 */
function markEmptyIndexDatabases(projectRoot: string, roots: RootStatusView[]): string[] {
  const warnings: string[] = [];
  for (const root of roots) {
    const dbPath = path.join(projectRoot, '.nexus', 'roots', root.rootId, 'index.db');
    let empty = false;
    try {
      const stat = fs.statSync(dbPath);
      empty = stat.isFile() && stat.size === 0;
    } catch {
      // Missing/unreadable databases are already reported by core status.
    }
    if (!empty) continue;
    if (root.state !== 'failed' || root.staleness !== 'failed') {
      root.state = 'failed';
      root.staleness = 'failed';
    }
    if (!root.staleReason.includes('db-empty')) {
      root.staleReason = ['db-empty', ...root.staleReason];
    }
    if (root.error === null) root.error = 'index.db is empty';
    warnings.push(`root ${root.rootId}: index.db is empty; run \`nex build --rebuild\``);
  }
  return warnings;
}

function worstStaleness(roots: RootStatusView[]): StatusReport['staleness'] {
  const values = roots.map((root) => root.staleness);
  if (values.includes('failed')) return 'failed';
  if (values.includes('stale')) return 'stale';
  if (values.includes('dirty')) return 'dirty';
  if (values.includes('indexing')) return 'indexing';
  return 'fresh';
}

function sumCoverage(roots: RootStatusView[]): StatusReport['coverage'] {
  const coverage: StatusReport['coverage'] = { ...emptyCoverage() };
  for (const root of roots) {
    coverage.filesCovered += root.coverage.filesCovered;
    coverage.filesSkipped += root.coverage.filesSkipped;
    coverage.filesIgnored += root.coverage.filesIgnored;
    coverage.filesFailed += root.coverage.filesFailed;
    coverage.resolved += root.coverage.resolved;
    coverage.unresolved += root.coverage.unresolved;
    coverage.unmapped += root.coverage.unmapped;
    coverage.filteredInternal += root.coverage.filteredInternal ?? 0;
    coverage.styleFiles = (coverage.styleFiles ?? 0) + (root.coverage.styleFiles ?? 0);
    coverage.styleEdges = (coverage.styleEdges ?? 0) + (root.coverage.styleEdges ?? 0);
    coverage.styleResolved = (coverage.styleResolved ?? 0) + (root.coverage.styleResolved ?? 0);
    coverage.styleUnresolved =
      (coverage.styleUnresolved ?? 0) + (root.coverage.styleUnresolved ?? 0);
    coverage.dependencies = (coverage.dependencies ?? 0) + (root.coverage.dependencies ?? 0);
    coverage.calls = (coverage.calls ?? 0) + (root.coverage.calls ?? 0);
    coverage.crossRootEdges = (coverage.crossRootEdges ?? 0) + (root.coverage.crossRootEdges ?? 0);
    coverage.architectureViolations =
      (coverage.architectureViolations ?? 0) + (root.coverage.architectureViolations ?? 0);
  }
  return coverage;
}

/**
 * ANX-E07 + ANX-E02: apply the global `--root`/`--roots` selection to status,
 * report E16 for explicitly unknown roots, then downgrade 0-byte databases.
 */
function refineStatusReport(
  report: StatusReport,
  projectRoot: string,
  opts: Record<string, unknown>,
): StatusReport {
  const selected = selectedRootIds(opts);
  let roots = report.roots;
  if (selected !== undefined) {
    const known = new Set(report.roots.map((root) => root.rootId));
    const unknown = selected.filter((rootId) => !known.has(rootId));
    if (unknown.length > 0) {
      throw nexusError('E16', 'root not found', {
        reason: `unknown root selector: ${unknown.join(', ')}`,
        suggestion: `Use one of: ${[...known].sort().join(', ') || '(no roots discovered)'}.`,
        evidence: { requested: unknown, known: [...known].sort() },
      });
    }
    const wanted = new Set(selected);
    roots = report.roots.filter((root) => wanted.has(root.rootId));
  }
  const dbWarnings = markEmptyIndexDatabases(projectRoot, roots);
  const staleness = worstStaleness(roots);
  const activeRoot =
    roots.find((root) => root.rootId === report.activeRoot)?.rootId ?? roots[0]?.rootId ?? null;
  const coverage = sumCoverage(roots);
  return {
    ...report,
    roots,
    staleness: report.state === 'uninitialized' ? report.staleness : staleness,
    activeRoot,
    coverage,
    counts: {
      ...report.counts,
      total: roots.length,
      returned: roots.length,
      partial: staleness === 'fresh' ? 0 : roots.length,
    },
    warnings:
      dbWarnings.length === 0
        ? report.warnings
        : [
            ...report.warnings,
            ...dbWarnings.map((message) => ({
              code: 'E19',
              message,
              severity: 'warning' as const,
            })),
          ],
  };
}

function emptyCoverage(): Coverage {
  return {
    filesCovered: 0,
    filesSkipped: 0,
    filesIgnored: 0,
    filesFailed: 0,
    resolved: 0,
    unresolved: 0,
    unmapped: 0,
    filteredInternal: 0,
  };
}

/** Symbol kinds accepted by `search --type` (core SymbolKind union). */
const SEARCH_KINDS: readonly string[] = [
  'fn',
  'class',
  'var',
  'interface',
  'type',
  'enum',
  'ns',
  'component',
  'composable',
];

interface SearchFilters {
  kind?: string;
  pathPrefix?: string;
  publicOnly?: boolean;
}

/** ANX-E17: an unknown `--type` used to return 0 hits as if the symbol was absent. */
function searchFiltersOf(opts: Record<string, unknown>): SearchFilters {
  if (opts.public === true && opts.internal === true) {
    throw nexusError('E00', '--public and --internal are mutually exclusive', {
      reason: 'both filters were provided',
      suggestion: 'Pass either --public or --internal.',
    });
  }
  const kind = typeof opts.type === 'string' ? opts.type.trim() : undefined;
  if (kind !== undefined && kind !== '' && !SEARCH_KINDS.includes(kind)) {
    throw nexusError('E00', 'invalid --type value', {
      reason: `expected one of ${SEARCH_KINDS.join(', ')}, received ${JSON.stringify(kind)}`,
      suggestion: `Use --type ${SEARCH_KINDS.join('|')}.`,
      evidence: { validValues: [...SEARCH_KINDS] },
    });
  }
  return {
    kind: kind === '' ? undefined : kind,
    pathPrefix: typeof opts.path === 'string' ? opts.path : undefined,
    publicOnly: opts.public === true ? true : opts.internal === true ? false : undefined,
  };
}

function emptyCounts(total: number): Record<string, number> {
  return { total, returned: total, certain: 0, heuristic: 0, dynamicUnresolved: 0, partial: 0 };
}

function envelopeFields(envelope: QueryEnvelope<unknown>): Record<string, unknown> {
  return {
    counts: envelope.counts,
    coverage: envelope.coverage,
    truncated: envelope.truncated,
    nextCursor: envelope.nextCursor,
    staleness: envelope.staleness,
    buildFingerprint: envelope.buildFingerprint,
    identityAmbiguous: envelope.identityAmbiguous,
    degraded: envelope.degraded,
    scope: envelope.scope,
    byRoot: envelope.byRoot,
    globalAmbiguous: envelope.globalAmbiguous,
    staleRoots: envelope.staleRoots,
    failedRoots: envelope.failedRoots,
    completeness: envelope.completeness,
    items: envelope.items,
    warnings: envelope.warnings,
    budget: envelope.budget,
    mode: envelope.mode,
    notes: envelope.notes,
  };
}

function selfInfo(context: CliContext): StatusReport['self'] {
  const invoked = process.argv[1] ?? '';
  const relative = path.relative(context.projectRoot, invoked).replaceAll('\\', '/');
  const binaryPath =
    relative === '' || relative.startsWith('..') ? path.basename(invoked) : relative;
  return {
    serverVersion: PACKAGE_VERSION,
    packageName: PACKAGE_NAME,
    binaryPath,
    projectRoot: '.',
    nodeVersion: process.versions.node,
  };
}

/**
 * Absolute path of the script an MCP client should launch. In the built dist the
 * single bundled entry is `dist/main.js` (matches `import.meta.url`); from
 * source (tsx/vitest) `import.meta.url` is the internal `cli.ts`, so prefer the
 * real entry (`main.ts`) from argv instead of pointing clients at a module that
 * is not the executable entry (ANX-E23).
 */
function entryScriptPath(): string {
  const modulePath = fileURLToPath(import.meta.url);
  if (/[\\/]main\.[cm]?js$/.test(modulePath)) return modulePath;
  const invoked = process.argv[1] ?? '';
  if (invoked !== '' && /[\\/]main\.[cm]?[jt]s$/.test(invoked) && fs.existsSync(invoked)) {
    return path.resolve(invoked);
  }
  // Source mode: this module is `cli.ts`, so the executable entry is its
  // sibling `main.ts`/`main.js` rather than the internal command module.
  const sibling = path.join(path.dirname(modulePath), `main${path.extname(modulePath)}`);
  if (sibling !== modulePath && fs.existsSync(sibling)) return sibling;
  return fileURLToPath(new URL('./main.js', import.meta.url));
}

/** Command prefix that can execute a `.ts` entry (source/tsx mode). */
function sourceRunner(entry: string): { command: string; args: string[] } {
  if (!/\.[cm]?ts$/.test(entry)) return { command: process.execPath, args: [entry] };
  try {
    const require = createRequire(import.meta.url);
    const tsxRoot = path.dirname(require.resolve('tsx/package.json'));
    const tsxCli = path.join(tsxRoot, 'dist', 'cli.mjs');
    if (fs.existsSync(tsxCli)) {
      return { command: process.execPath, args: [tsxCli, entry] };
    }
  } catch {
    // tsx is not installed; fall through to a plain node launch.
  }
  return { command: process.execPath, args: [entry] };
}

function addExamples(command: Command, examples: readonly string[]): Command {
  return command.addHelpText(
    'after',
    `\nExamples:\n${examples.map((example) => `  ${example}`).join('\n')}\n`,
  );
}

function confirmRepair(): Promise<boolean> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    rl.question('Repair .nexus/ derived data only? [y/N] ', (answer) => {
      rl.close();
      resolve(/^y(es)?$/i.test(answer.trim()));
    });
  });
}

function versionString(context: { projectRoot: string }): string {
  let suffix = '';
  try {
    const rootsDir = path.join(context.projectRoot, '.nexus', 'roots');
    if (fs.existsSync(rootsDir)) {
      for (const entry of fs.readdirSync(rootsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const manifestPath = path.join(rootsDir, entry.name, 'manifest.json');
        if (!fs.existsSync(manifestPath)) continue;
        const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as unknown;
        if (typeof raw === 'object' && raw !== null) {
          const fingerprint = (raw as Record<string, unknown>).buildFingerprint;
          if (typeof fingerprint === 'string' && fingerprint.length > 3) {
            suffix = `\nbuild ${fingerprint.slice(0, 12)}`;
            break;
          }
        }
      }
    }
  } catch {
    // version output must not fail
  }
  return `${versionText()}${suffix}`;
}

export function buildProgram(): Command {
  const program = new Command();
  program
    .name('nex')
    .description(
      `Anemia Nexus — deterministic index for change audit and API governance (${PACKAGE_VERSION})`,
    )
    .version(
      // ANX-E14: discover the enclosing project so `-v` reports the build
      // fingerprint from a monorepo sub-directory too.
      versionString({ projectRoot: findProjectRoot(process.cwd()) }),
      '-v, --version',
      'print package, Node and build fingerprint',
    )
    .option('--format <fmt>', 'output format: pretty | lines | json | markdown')
    .option('--color <mode>', 'color mode for pretty: auto | always | never')
    .option('--no-color', 'disable color (same as --color never)')
    .option('--width <n>', 'pretty width (integer; default: min(COLUMNS, 120))')
    .option('--pager <mode>', 'pretty pager: only off is implemented')
    .option('--compact', 'compact output (ignored with pretty)')
    .option('--verbose', 'write diagnostics to stderr')
    .option('--quiet', 'suppress progress and hints')
    .option('--explain', 'include relation evidence')
    .option('--no-truncate', 'request complete output (supported by context)')
    .option('--budget-hint <tokens>', 'reserved; not implemented (use defaults.budgets)')
    .option('--cursor <token>', 'continue from a cursor token')
    .option('--output-file <path>', 'write the result to an explicit file')
    .option('--root <rootId>', 'select one root')
    .option('--roots <sel>', 'select roots: all or comma-separated ids')
    .option('--yes', 'answer yes to confirmations')
    .option('--non-interactive', 'never wait for input')
    .option('--trust-config', 'trust the TypeScript config for this process only')
    .enablePositionalOptions(false);

  program.configureHelp({ sortSubcommands: false, sortOptions: false });
  program.showSuggestionAfterError(true);

  const emitPrint = (
    context: CliContext,
    asset: PrintAsset,
    clientValue: unknown,
  ): ActionOutcome => {
    if (context.outputFile !== null) {
      throw nexusError('E00', 'print never writes files', {
        reason: '--output-file was provided, but integration assets are stdout-only',
        suggestion: 'Redirect stdout yourself if you need a file.',
      });
    }
    const clientRaw = clientValue === undefined ? 'dsh' : clientValue;
    if (asset === 'mcp-config') {
      if (typeof clientRaw !== 'string' || !isPrintClient(clientRaw)) {
        throw nexusError('E00', 'invalid --client value', {
          reason: `expected dsh, claude or cursor, received ${JSON.stringify(clientRaw)}`,
          suggestion: 'Use --client dsh|claude|cursor.',
        });
      }
      process.stdout.write(
        mcpConfigAsset(clientRaw, {
          entryPath: entryScriptPath(),
          projectRoot: context.projectRoot,
        }),
      );
      if (!context.quiet) {
        writeStderr(
          `Merge this JSON into ${clientTarget(clientRaw)}; replace --project if the MCP client must index another checkout. Nothing was written.`,
        );
      }
    } else {
      if (clientValue !== undefined) {
        throw nexusError('E00', '--client is only valid with mcp-config', {
          reason: `received --client ${JSON.stringify(clientValue)} for ${asset}`,
          suggestion: `Run \`nex print ${asset}\` without --client.`,
        });
      }
      process.stdout.write(asset === 'agents' ? agentsAsset() : skillAsset());
      if (!context.quiet) writeStderr('Printed to stdout only; nothing was written.');
    }
    return { data: {}, exitCode: 0, skipRender: true };
  };

  const init = addExamples(
    program
      .command('init')
      .description('discover roots and write .nexus/ configuration (default: all roots)')
      .helpGroup('Lifecycle')
      .option('--roots <sel>', 'select roots: all (default) or comma-separated ids')
      .option('--no-write-config', 'print the plan without writing .nexus/ configuration')
      .addOption(
        new Option('--write-config', 'compatibility alias; writing is the default').hideHelp(),
      )
      .option('--force', 'overwrite an existing configuration')
      .option('--no-typecheck', 'skip independent tsc verification (not recommended)'),
    ['nex init', 'nex init --roots ui,docs --yes', 'nex init --no-write-config'],
  );
  init.action(async (_options, command: Command) => {
    await execute(command, async (context) => {
      const opts = command.optsWithGlobals() as Record<string, unknown>;
      // ANX-E13: no default on init's own --roots. The global selector is
      // `--root`/`--roots`; treating a commander default as user input made
      // `init --root ui` look like both selectors were passed.
      const selected = selectedRootIds(opts);
      const rootsSelection =
        selected === undefined || selected.length === 0
          ? 'all'
          : typeof opts.roots === 'string' && opts.roots.trim() !== ''
            ? opts.roots
            : selected.join(',');
      const result = await runInit({
        projectRoot: context.projectRoot,
        roots: rootsSelection,
        writeConfig: opts.writeConfig !== false,
        yes: context.yes,
        force: opts.force === true,
        nonInteractive: context.nonInteractive || process.stdin.isTTY !== true,
        skipTypecheck: opts.typecheck === false,
      });
      // Guard against the nested `.nexus/` trap: if an enclosing project already
      // exists, tell the user instead of silently initialising a second one.
      const enclosing = findProjectRoot(context.cwd);
      const enclosingLabel = path.relative(context.projectRoot, enclosing).replaceAll('\\', '/');
      const nestedNotes =
        enclosing !== context.projectRoot &&
        fs.existsSync(path.join(enclosing, '.nexus', 'nexus.config.json'))
          ? [
              `an existing Nexus project was found at ${enclosingLabel === '' ? '.' : enclosingLabel}; running init here creates a nested workspace (run \`nex status\` from there instead)`,
            ]
          : [];
      const messages = [...result.messages, ...nestedNotes];
      // ANX-E19: no absolute host paths (or TS internal assertion text) in the
      // candidates; the lines renderer prints the first reason for excluded
      // candidates so users know why a package was not selected.
      const candidates = result.candidates.map((candidate) => ({
        ...candidate,
        reasons: candidate.reasons.map((reason) => sanitizeInitReason(reason, context.projectRoot)),
      }));
      return {
        data: {
          command: 'init',
          written: result.written,
          wouldWrite: result.wouldWrite,
          existingConfig: result.existingConfig,
          selected: result.selected,
          candidates,
          messages,
          counts: emptyCounts(result.candidates.length),
          coverage: emptyCoverage(),
          truncated: false,
          nextCursor: null,
          staleness: 'uninitialized',
          buildFingerprint: null,
          degraded: [],
          notes: messages,
          guidance: result.written
            ? ['nex build', 'nex status']
            : ['nex init --yes', 'nex init --no-write-config'],
        },
        exitCode: 0,
      };
    });
  });

  const build = addExamples(
    program
      .command('build')
      .description('run a full build for every selected root')
      .helpGroup('Lifecycle')
      .option('--serial', 'build roots serially (concurrency 1)')
      .option('--concurrency <n>', 'cap concurrent roots (1..32)')
      .option('--rebuild', 'force a full rebuild')
      .option('--budget-mb <n>', 'per-root memory budget hint'),
    ['nex build', 'nex build --serial --format json'],
  );
  build.action(async (_options, command: Command) => {
    await execute(command, async (context) => {
      const opts = command.optsWithGlobals() as Record<string, unknown>;
      // ANX-E15: --budget-mb must reach buildWorkspace (it used to be parsed
      // and discarded); --rebuild is read and forwarded as forceFull.
      const budgetMB = parseStrictInteger(opts.budgetMb, '--budget-mb', { min: 1 }) ?? undefined;
      const concurrency = parseConcurrency(opts.concurrency);
      // Config load is explicit here so a missing/unsafe config fails before scanning.
      const loadedConfig = await loadConfig({
        projectRoot: context.projectRoot,
        trustConfig: context.trustConfig,
      });
      const progress = createProgressReporter(context);
      const result = await buildWorkspace({
        projectRoot: context.projectRoot,
        loadedConfig,
        onProgress: progress.onProgress,
        onExecution: executionReporter(context),
        serial: opts.serial === true,
        concurrency,
        selectedRootIds: selectedRootIds(opts),
        budgetMB,
        forceFull: opts.rebuild === true,
      }).finally(() => progress.finish());
      const failedRoots = result.failedRoots;
      const coverage = emptyCoverage();
      let symbols = 0;
      let certain = 0;
      let unresolved = 0;
      const degraded = new Set<string>();
      for (const root of result.roots) {
        if (!root.ok || root.coverage === null) continue;
        coverage.filesCovered += root.coverage.filesCovered;
        coverage.filesSkipped += root.coverage.filesSkipped;
        coverage.filesIgnored += root.coverage.filesIgnored;
        coverage.filesFailed += root.coverage.filesFailed;
        coverage.resolved += root.coverage.resolved;
        coverage.unresolved += root.coverage.unresolved;
        coverage.unmapped += root.coverage.unmapped;
        coverage.filteredInternal += root.coverage.filteredInternal ?? 0;
        symbols += root.symbols;
        certain += root.coverage.resolved;
        unresolved += root.coverage.unresolved;
        for (const entry of root.degraded) degraded.add(entry);
      }
      return {
        data: {
          command: 'build',
          roots: result.roots,
          failedRoots,
          totalMs: result.totalMs,
          resources: result.resources ?? null,
          execution: result.execution ?? null,
          // ANX-E15: surface the options actually handed to buildWorkspace; the
          // scheduler summary reports its own derived budget, not the hint.
          budgetHintMB: budgetMB ?? null,
          fullRebuild: opts.rebuild === true,
          // ANX-E26 (Info): the build/update envelope reuses `counts`, but its
          // units differ from query envelopes: total = symbols, certain =
          // resolved references, partial = unresolved references.
          counts: {
            total: symbols,
            returned: symbols,
            certain,
            heuristic: 0,
            dynamicUnresolved: 0,
            partial: unresolved,
          },
          coverage,
          truncated: false,
          nextCursor: null,
          staleness: failedRoots.length > 0 ? 'stale' : 'fresh',
          buildFingerprint: result.roots.find((root) => root.ok)?.buildFingerprint ?? null,
          degraded: [...degraded].sort(),
          notes: failedRoots.length > 0 ? [`failed roots: ${failedRoots.join(', ')}`] : [],
        },
        exitCode: failedRoots.length > 0 ? 1 : 0,
      };
    });
  });

  const update = addExamples(
    program
      .command('update')
      .description('incremental update: content-hash change detection per root')
      .helpGroup('Lifecycle')
      .option('--rebuild-affected', 'force a full rebuild for every changed root')
      .option('--files <glob>', 'treat matching project files as changed')
      .option('--serial', 'build roots serially (concurrency 1)')
      .option('--concurrency <n>', 'cap concurrent roots (1..32)')
      .option('--budget-mb <n>', 'per-root memory budget hint'),
    ['nex update', 'nex update --files src/api.ts --format json'],
  );
  update.action(async (_options, command: Command) => {
    await execute(command, async (context) => {
      const opts = command.optsWithGlobals() as Record<string, unknown>;
      const budgetMB = parseStrictInteger(opts.budgetMb, '--budget-mb', { min: 1 }) ?? undefined;
      const loadedConfig = await loadConfig({
        projectRoot: context.projectRoot,
        trustConfig: context.trustConfig,
      });
      const progress = createProgressReporter(context);
      const result = await buildWorkspace({
        projectRoot: context.projectRoot,
        loadedConfig,
        onProgress: progress.onProgress,
        onExecution: executionReporter(context),
        serial: opts.serial === true,
        concurrency: parseConcurrency(opts.concurrency),
        mode: 'update',
        selectedRootIds: selectedRootIds(opts),
        forceFull: opts.rebuildAffected === true,
        forcedGlobs: typeof opts.files === 'string' ? [opts.files] : undefined,
        budgetMB,
      }).finally(() => progress.finish());
      const coverage = emptyCoverage();
      let symbols = 0;
      let certain = 0;
      let unresolved = 0;
      const degraded = new Set<string>();
      for (const root of result.roots) {
        if (!root.ok || root.coverage === null) continue;
        coverage.filesCovered += root.coverage.filesCovered;
        coverage.filesSkipped += root.coverage.filesSkipped;
        coverage.filesIgnored += root.coverage.filesIgnored;
        coverage.filesFailed += root.coverage.filesFailed;
        coverage.resolved += root.coverage.resolved;
        coverage.unresolved += root.coverage.unresolved;
        coverage.unmapped += root.coverage.unmapped;
        coverage.filteredInternal += root.coverage.filteredInternal ?? 0;
        symbols += root.symbols;
        certain += root.coverage.resolved;
        unresolved += root.coverage.unresolved;
        for (const entry of root.degraded) degraded.add(entry);
      }
      const invalid = result.recovery?.invalid ?? [];
      const notes: string[] = [];
      if (result.failedRoots.length > 0)
        notes.push(`failed roots: ${result.failedRoots.join(', ')}`);
      if (invalid.length > 0) notes.push(`invalid roots: ${invalid.join(', ')} (run nex doctor)`);
      if (result.roots.every((root) => root.mode === 'fresh'))
        notes.push('all roots fresh; no files written');
      for (const root of result.roots) {
        if (root.changed !== undefined && root.changed.reasons.length > 0) {
          notes.push(`${root.rootId}: ${root.changed.reasons.join(', ')}`);
        }
      }
      return {
        data: {
          command: 'update',
          roots: result.roots,
          failedRoots: result.failedRoots,
          totalMs: result.totalMs,
          resources: result.resources ?? null,
          execution: result.execution ?? null,
          recovery: result.recovery ?? null,
          // ANX-E26 (Info): same envelope note as build; see above.
          counts: {
            total: symbols,
            returned: symbols,
            certain,
            heuristic: 0,
            dynamicUnresolved: 0,
            partial: unresolved,
          },
          coverage,
          truncated: false,
          nextCursor: null,
          staleness: result.failedRoots.length > 0 || invalid.length > 0 ? 'stale' : 'fresh',
          buildFingerprint: result.roots.find((root) => root.ok)?.buildFingerprint ?? null,
          degraded: [...degraded].sort(),
          notes,
        },
        exitCode: result.failedRoots.length > 0 || invalid.length > 0 ? 1 : 0,
      };
    });
  });

  const status = addExamples(
    program
      .command('status')
      .description('index state, coverage, capabilities (never fails)')
      .helpGroup('Lifecycle')
      .option('--json-schema', 'print the versioned status output JSON Schema'),
    ['nex status', 'nex status --format json'],
  );
  status.action(async (_options, command: Command) => {
    await execute(command, async (context) => {
      const opts = command.optsWithGlobals() as Record<string, unknown>;
      if (opts.jsonSchema === true) {
        return {
          data: {},
          exitCode: 0,
          skipRender: true,
          rawOutput: JSON.stringify(statusJsonSchema(), null, 2),
        };
      }
      const report = refineStatusReport(
        await statusReport({
          projectRoot: context.projectRoot,
          cwd: context.cwd,
          trustConfig: context.trustConfig,
          self: selfInfo(context),
        }),
        context.projectRoot,
        opts,
      );
      // ANX-G05: status used to hardcode buildFingerprint:null. Use the active
      // root's fingerprint (12-char prefix), matching the MCP status view.
      const activeRoot =
        report.roots.find((root) => root.rootId === report.activeRoot) ?? report.roots[0] ?? null;
      return {
        data: {
          command: 'status',
          state: report.state,
          staleness: report.staleness,
          activeRoot: report.activeRoot,
          roots: report.roots,
          coverage: report.coverage,
          counts: report.counts,
          capabilities: report.capabilities,
          self: report.self,
          config: report.config,
          guidance: report.guidance,
          onboarding: report.onboarding,
          warnings: report.warnings,
          projectRoot: report.projectRoot,
          truncated: false,
          nextCursor: null,
          buildFingerprint:
            activeRoot === null || activeRoot.buildFingerprint === null
              ? null
              : activeRoot.buildFingerprint.slice(0, 12),
          degraded: [...new Set(report.roots.flatMap((root) => root.degraded))].sort(),
          notes: [],
        },
        exitCode: 0,
      };
    });
  });

  const doctor = addExamples(
    program
      .command('doctor')
      .description('diagnose environment, configuration, database and consistency')
      .helpGroup('Lifecycle')
      .option('--schema', 'print the configuration JSON Schema')
      .option('--mcp', 'probe the real MCP server handshake and tools/list')
      .option('--dump-vue-map <file>', 'print the Vue projection and offset mapping')
      .option('--repair', 'repair .nexus/ derived data (requires --yes in non-TTY)'),
    ['nex doctor', 'nex doctor --schema', 'nex doctor --repair --yes', 'nex doctor --mcp'],
  );
  doctor.action(async (_options, command: Command) => {
    await execute(command, async (context) => {
      const opts = command.optsWithGlobals() as Record<string, unknown>;
      const modeCount = [
        opts.schema === true,
        opts.mcp === true,
        opts.repair === true,
        typeof opts.dumpVueMap === 'string',
      ].filter(Boolean).length;
      if (modeCount > 1) {
        throw nexusError('E00', 'doctor modes are mutually exclusive', {
          reason: '--schema, --mcp, --repair and --dump-vue-map cannot be combined',
          suggestion: 'Run one doctor mode at a time.',
        });
      }
      if (opts.mcp === true) {
        const entry = entryScriptPath();
        const launch = sourceRunner(entry);
        const probe = await withProbeDirectory((cwd) =>
          probeMcpServer({
            entry,
            cwd,
            command: launch.command,
            args: [...launch.args, 'mcp'],
            timeoutMs: 20_000,
          }),
        );
        const check = {
          id: 'mcp',
          title: 'MCP server handshake',
          status: probe.ok ? ('pass' as const) : ('fail' as const),
          detail: `protocol=${probe.protocolVersion ?? 'unknown'} tools=${probe.tools.length} durationMs=${probe.durationMs}`,
          suggestion: probe.ok
            ? null
            : 'Run `nex mcp` manually and inspect stderr; the probe uses an isolated temporary project.',
          evidence: {
            protocolVersion: probe.protocolVersion,
            tools: probe.tools,
            durationMs: probe.durationMs,
            stderr: probe.stderr.slice(0, 2000),
          },
        };
        const summary = {
          pass: probe.ok ? 1 : 0,
          warn: 0,
          fail: probe.ok ? 0 : 1,
        };
        return {
          data: {
            command: 'doctor',
            checks: [check],
            summary,
            roots: [],
            schema: null,
            counts: emptyCounts(1),
            coverage: emptyCoverage(),
            truncated: false,
            nextCursor: null,
            staleness: probe.ok ? 'fresh' : 'stale',
            buildFingerprint: null,
            degraded: [],
            notes: ['MCP probe only performs initialize + tools/list; it never calls refresh'],
          },
          exitCode: probe.ok ? 0 : 1,
        };
      }
      if (typeof opts.dumpVueMap === 'string') {
        const dump = dumpVueMap({
          projectRoot: context.projectRoot,
          file: opts.dumpVueMap,
        });
        return {
          data: {},
          exitCode: 0,
          skipRender: true,
          rawOutput: JSON.stringify(dump, null, 2),
        };
      }
      if (opts.repair === true) {
        if (!context.yes) {
          // ANX-E09: interactivity is a property of stdin, not stdout. A TTY
          // stdout with a redirected stdin must fail fast instead of blocking.
          if (process.stdin.isTTY !== true || context.nonInteractive) {
            throw nexusError('E00', 'doctor --repair requires --yes in non-interactive mode', {
              reason: 'repair is destructive and no confirmation was possible (stdin is not a TTY)',
              suggestion: 'Re-run with `nex doctor --repair --yes`.',
            });
          }
          const confirmed = await confirmRepair();
          if (!confirmed) {
            return {
              data: {
                command: 'doctor',
                checks: [],
                summary: { pass: 0, warn: 0, fail: 0 },
                roots: [],
                schema: null,
                repair: { skipped: true, actions: [] },
                counts: emptyCounts(0),
                coverage: emptyCoverage(),
                truncated: false,
                nextCursor: null,
                staleness: 'fresh',
                buildFingerprint: null,
                degraded: [],
                notes: ['repair was not confirmed; nothing was written'],
              },
              exitCode: 0,
            };
          }
        }
        const repair = await runDoctorRepair({
          projectRoot: context.projectRoot,
          trustConfig: context.trustConfig,
        });
        return {
          data: {
            command: 'doctor',
            checks: repair.doctor.checks,
            summary: repair.doctor.summary,
            roots: repair.doctor.roots,
            schema: null,
            repair: {
              actions: repair.actions,
              recovery: repair.recovery,
              workspace: repair.workspace,
              removedOrphans: repair.removedOrphans,
            },
            counts: emptyCounts(repair.doctor.checks.length),
            coverage: emptyCoverage(),
            truncated: false,
            nextCursor: null,
            staleness: repair.exitCode === 0 ? 'fresh' : 'stale',
            buildFingerprint: null,
            degraded: [],
            notes: [
              'repair only touches .nexus/ derived data; source and configuration are unchanged',
            ],
          },
          exitCode: repair.exitCode,
        };
      }
      if (opts.schema === true) {
        const report = await runDoctor({ projectRoot: context.projectRoot, schemaOnly: true });
        return {
          data: {},
          exitCode: 0,
          skipRender: true,
          rawOutput: JSON.stringify(report.schema ?? {}, null, 2),
        };
      }
      const report = await runDoctor({
        projectRoot: context.projectRoot,
        trustConfig: context.trustConfig,
      });
      return {
        data: {
          command: 'doctor',
          checks: report.checks,
          summary: report.summary,
          roots: report.roots,
          schema: null,
          counts: emptyCounts(report.checks.length),
          coverage: emptyCoverage(),
          truncated: false,
          nextCursor: null,
          staleness: report.exitCode === 0 ? 'fresh' : 'stale',
          buildFingerprint: null,
          degraded: [],
          notes: [],
        },
        exitCode: report.exitCode,
      };
    });
  });

  const symbol = addExamples(
    program
      .command('symbol <identifier>')
      .description('symbol details by name or symbolId')
      .helpGroup('Query')
      .option('--history', 'include identity history')
      .option('--expand', 'include a source excerpt'),
    ['nex symbol useButton', 'nex symbol s_7f3k9m2q1x8b4c6d --history'],
  );
  symbol.action(async (identifier: string, _options, command: Command) => {
    await execute(command, async (context) => {
      const opts = command.optsWithGlobals() as Record<string, unknown>;
      const result = await querySymbol(
        {
          projectRoot: context.projectRoot,
          cwd: context.cwd,
          rootId: context.root,
          roots: context.roots,
          trustConfig: context.trustConfig,
        },
        identifier,
        opts.history === true,
      );
      let source: string[] | null = null;
      if (opts.expand === true) {
        const absolute = path.resolve(context.projectRoot, result.symbol.path);
        const relative = path.relative(context.projectRoot, absolute);
        if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
          try {
            const lines = fs.readFileSync(absolute, 'utf8').split(/\r?\n/);
            const start = Math.max(0, result.symbol.declarationLocator.startLine - 1);
            source = lines.slice(start, start + 60);
          } catch {
            source = null;
          }
        }
      }
      const data = {
        command: 'symbol',
        ...envelopeFields(result.envelope),
        counts:
          result.envelope.counts.total <= 1
            ? { ...result.envelope.counts, total: 1, returned: 1, certain: 1 }
            : result.envelope.counts,
        symbol: result.envelope.items[0] ?? null,
        source,
      };
      return { data, exitCode: 0 };
    });
  });

  const references = addExamples(
    program
      .command('references <identifier>')
      .description('complete reference set for one symbol')
      .helpGroup('Query')
      .option('--no-template', 'exclude Vue template edges')
      .option('--include-heuristic', 'include heuristic edges'),
    ['nex references useButton', 'nex references s_7f3k9m2q1x8b4c6d --format json'],
  );
  references.action(async (identifier: string, _options, command: Command) => {
    await execute(command, async (context) => {
      const opts = command.optsWithGlobals() as Record<string, unknown>;
      const result = await queryReferences(
        {
          projectRoot: context.projectRoot,
          cwd: context.cwd,
          rootId: context.root,
          roots: context.roots,
          trustConfig: context.trustConfig,
        },
        identifier,
        opts.includeHeuristic === true,
        opts.template !== false,
      );
      return {
        data: {
          command: 'references',
          ...envelopeFields(result.envelope),
          symbol: result.envelope.items[0]?.symbolName ?? null,
        },
        exitCode: 0,
      };
    });
  });

  const applySearchOptions = (target: Command): Command =>
    target
      .option('--type <kind>', `symbol kind (${SEARCH_KINDS.join('|')})`)
      .option('--path <glob>', 'restrict to a path prefix or glob')
      .option('--public', 'public symbols only')
      .option('--internal', 'internal symbols only');

  const search = addExamples(
    applySearchOptions(
      program
        .command('search [term]')
        .description('fuzzy search: symbols, paths and filenames (globs allowed)')
        .helpGroup('Query'),
    ),
    [
      'nex search useOver',
      'nex search "useOver*"',
      'nex search "src/**/*.ts"',
      'nex search "*.vue"',
      'nex search Button.vue',
      'nex search --type fn --path "src/components/**"',
    ],
  );
  const runSearch = async (
    context: CliContext,
    command: Command,
    term: string | undefined,
  ): Promise<ActionOutcome> => {
    const opts = command.optsWithGlobals() as Record<string, unknown>;
    const filters = searchFiltersOf(opts);
    const result = await querySearch(
      {
        projectRoot: context.projectRoot,
        cwd: context.cwd,
        rootId: context.root,
        roots: context.roots,
        trustConfig: context.trustConfig,
      },
      term ?? '',
      filters,
    );
    return {
      data: {
        command: 'search',
        ...envelopeFields(result.envelope),
        files: result.files,
        query: result.query,
      },
      exitCode: 0,
    };
  };
  search.action(async (term: string | undefined, _options, command: Command) => {
    await execute(command, async (context) => runSearch(context, command, term));
  });

  const queryAlias = applySearchOptions(
    program.command('query [term]', { hidden: true }).description('compatibility alias for search'),
  );
  queryAlias.action(async (term: string | undefined, _options, command: Command) => {
    await execute(command, async (context) => runSearch(context, command, term));
  });

  const apiSnapshot = addExamples(
    program
      .command('api-snapshot')
      .description('write nexus.baseline.json from the current API Surface')
      .helpGroup('Governance')
      .option('--yes', 'overwrite an existing baseline without prompting'),
    ['nex api-snapshot --yes', 'nex api-snapshot --root ui'],
  );
  apiSnapshot.action(async (_options, command: Command) => {
    await execute(command, async (context) => {
      const loaded = await loadConfig({
        projectRoot: context.projectRoot,
        trustConfig: context.trustConfig,
      });
      const result = writeBaselineSnapshot({
        projectRoot: context.projectRoot,
        loadedConfig: loaded,
        rootId: context.root,
        yes: context.yes,
      });
      const roots = Object.keys(result.baseline.roots)
        .sort()
        .map((rootId) => {
          const root = result.baseline.roots[rootId];
          return {
            rootId,
            entries: root?.entries.length ?? 0,
            internal: root?.internal.length ?? 0,
            opaque: root?.opaque.length ?? 0,
            deprecated: root?.deprecated.length ?? 0,
            surfaceHash: root?.surfaceHash ?? null,
          };
        });
      return {
        data: {
          command: 'api-snapshot',
          path: result.path,
          overwritten: result.overwritten,
          surfaceHash: result.surfaceHash,
          counts: {
            total: roots.reduce((sum, root) => sum + root.entries, 0),
            roots: roots.length,
            entries: roots.reduce((sum, root) => sum + root.entries, 0),
            internal: roots.reduce((sum, root) => sum + root.internal, 0),
            deprecated: roots.reduce((sum, root) => sum + root.deprecated, 0),
          },
          roots,
        },
        exitCode: 0,
      };
    });
  });

  const apiDiff = addExamples(
    program
      .command('api-diff')
      .description('semantic diff of the current API Surface against a baseline')
      .helpGroup('Governance')
      .option('--base <ref|file>', 'baseline file or git ref')
      .option('--fail-on <level>', 'breaking|additive|ambiguous', 'breaking'),
    ['nex api-diff', 'nex api-diff --base HEAD~1 --fail-on breaking'],
  );
  apiDiff.action(async (_options, command: Command) => {
    await execute(command, async (context) => {
      const opts = command.optsWithGlobals() as Record<string, unknown>;
      const failOn = typeof opts.failOn === 'string' ? opts.failOn : 'breaking';
      if (!['breaking', 'additive', 'ambiguous'].includes(failOn)) {
        throw nexusError('E00', 'invalid --fail-on value', {
          reason: `expected breaking, additive or ambiguous, received ${JSON.stringify(failOn)}`,
          suggestion: 'Use --fail-on breaking|additive|ambiguous.',
        });
      }
      const loaded = await loadConfig({
        projectRoot: context.projectRoot,
        trustConfig: context.trustConfig,
      });
      const result = diffCurrentSurface({
        projectRoot: context.projectRoot,
        loadedConfig: loaded,
        rootId: context.root,
        base: typeof opts.base === 'string' ? opts.base : null,
      });
      const rank: Record<string, number> = { breaking: 3, additive: 2, ambiguous: 1 };
      const threshold = rank[failOn] ?? 3;
      const blocking = result.diff.items.filter(
        (entry) => entry.severity !== 'internal' && (rank[entry.severity] ?? 0) >= threshold,
      );
      const warningsOnly =
        blocking.length === 0 && result.diff.items.some((entry) => entry.severity === 'ambiguous');
      const exitCode = blocking.length > 0 ? 1 : warningsOnly ? 2 : 0;
      return {
        data: {
          command: 'api-diff',
          base: result.baseLabel,
          surfaceHash: result.diff.surfaceHash,
          baselineSurfaceHash: result.diff.baselineSurfaceHash,
          failOn,
          exitCode,
          counts: result.diff.counts,
          items: result.diff.items,
          warnings: result.diff.warnings,
          notes: result.diff.notes,
        },
        exitCode,
      };
    });
  });

  const deps = addExamples(
    program
      .command('deps [target]')
      .description('dependency, module, style or static call relations')
      .helpGroup('Query')
      .option('--reverse', 'show incoming edges')
      .option('--type <type>', 'file|module|style|call', 'file'),
    [
      'nex deps src/core/useOverlay.ts',
      'nex deps src/styles/theme.scss --type style --reverse',
      'nex deps --type module core',
      'nex deps --type call useOverlay --reverse --explain',
    ],
  );
  deps.action(async (target: string | undefined, _options, command: Command) => {
    await execute(command, async (context) => {
      const opts = command.optsWithGlobals() as Record<string, unknown>;
      const type = typeof opts.type === 'string' ? opts.type : 'file';
      if (!['file', 'module', 'style', 'call'].includes(type)) {
        throw nexusError('E00', 'invalid --type value', {
          reason: `expected file, module, style or call, received ${JSON.stringify(type)}`,
          suggestion: 'Use --type file|module|style|call.',
        });
      }
      const result = await queryDependencies(
        {
          projectRoot: context.projectRoot,
          cwd: context.cwd,
          rootId: context.root,
          roots: context.roots,
          trustConfig: context.trustConfig,
        },
        target ?? '',
        type as DependencyQueryType,
        opts.reverse === true,
      );
      // ANX-E10: a target that is not in the index must fail like
      // impact/context/preflight instead of returning exit 0 with a note.
      const notes = Array.isArray(result.envelope.notes) ? result.envelope.notes.map(String) : [];
      const notCovered = notes.find((note) => note.startsWith('not-covered:'));
      if (result.envelope.items.length === 0 && notCovered !== undefined) {
        throw nexusError('E05', 'deps target does not exist', {
          reason: `${notCovered} (target is not covered by the selected roots)`,
          suggestion:
            'Check the path, run `nex build`, or pass a target that belongs to the index.',
          evidence: {
            target: typeof target === 'string' ? target : '',
            basis: notes.filter((note) => note.startsWith('path-basis:')),
          },
        });
      }
      // ANX-E18: echo the resolved project-relative path, not the raw input.
      const displayTarget =
        (result.type === 'file' || result.type === 'style') && typeof target === 'string'
          ? normalizeFileTarget(target, context.projectRoot, context.cwd)
          : result.target;
      return {
        data: {
          command: 'deps',
          type: result.type,
          target: displayTarget,
          reverse: result.reverse,
          ...envelopeFields(result.envelope),
          architecture: {
            modules: result.data.modules,
            violations: result.data.violations,
          },
          blindSpots: result.data.blindSpots,
          crossRootEdges: result.data.crossRootEdges,
        },
        exitCode: 0,
      };
    });
  });

  const impact = addExamples(
    program
      .command('impact [target]')
      .description('change impact, risk and affected surface for a file or symbol')
      .helpGroup('Query')
      .option('--symbol <name>', 'analyze a symbol instead of a file path')
      .option('--depth <n>', 'indirect expansion depth (default 3, max 10)')
      .option('--no-template', 'exclude Vue template edges from consumers'),
    [
      'nex impact src/core/useOverlay.ts',
      'nex impact --symbol useOverlay --depth 2 --explain',
      'nex impact src/styles/theme.scss --format json',
    ],
  );
  impact.action(async (target: string | undefined, _options, command: Command) => {
    await execute(command, async (context) => {
      const opts = command.optsWithGlobals() as Record<string, unknown>;
      const result = await analyzeImpact({
        projectRoot: context.projectRoot,
        cwd: context.cwd,
        rootId: context.root,
        roots: context.roots,
        trustConfig: context.trustConfig,
        target: target ?? '',
        symbol: typeof opts.symbol === 'string' ? opts.symbol : null,
        // ANX-E17/E24: `--depth abc` used to yield NaN -> depth:null; strict
        // integer validation keeps the output type stable.
        depth: parseStrictInteger(opts.depth, '--depth', { min: 0, max: 10 }) ?? undefined,
        includeTemplate: opts.template !== false,
      });
      const data = impactData(result);
      const counts = data.counts as { heuristic: number; dynamicUnresolved: number };
      const exitCode =
        counts.heuristic > 0 ||
        counts.dynamicUnresolved > 0 ||
        data.completeness !== 'complete' ||
        data.staleness !== 'fresh'
          ? 2
          : 0;
      return { data, exitCode };
    });
  });

  const reportFormatOf = (opts: Record<string, unknown>): OutputFormat | undefined => {
    const value = opts.report;
    if (value === undefined) return undefined;
    if (value === 'json') return 'json';
    if (value === 'md' || value === 'markdown') return 'markdown';
    throw nexusError('E00', 'invalid --report value', {
      reason: `expected md or json, received ${JSON.stringify(value)}`,
      suggestion: 'Use --report md|json.',
    });
  };

  const preflight = addExamples(
    program
      .command('preflight [target]')
      .description('pre-change audit: existing APIs, similar code, dependencies, impact, tests')
      .helpGroup('Audit')
      .option('--task <text>', 'task description used for API and similarity search')
      .option('--symbol <name>', 'analyze a symbol instead of a file path')
      .option('--base <ref>', 'baseline ref for the Surface diff')
      .option('--fail-on <level>', 'accepted for symmetry; preflight is read-only')
      .option('--report <fmt>', 'md|json report format')
      .option('--depth <n>', 'impact depth (default 3)'),
    [
      'nex preflight src/core/useOverlay.ts',
      'nex preflight --task "add a close button to the overlay"',
      'nex preflight --symbol useOverlay --report md',
    ],
  );
  preflight.action(async (target: string | undefined, _options, command: Command) => {
    await execute(command, async (context) => {
      const opts = command.optsWithGlobals() as Record<string, unknown>;
      // ANX-E17: preflight is read-only, but --fail-on is still documented and
      // must reject unknown levels instead of silently ignoring them.
      if (opts.failOn !== undefined) {
        const failOn = String(opts.failOn);
        if (!['breaking', 'additive', 'ambiguous', 'warning', 'none'].includes(failOn)) {
          throw nexusError('E00', 'invalid --fail-on value', {
            reason: `expected breaking|additive|ambiguous|warning|none, received ${JSON.stringify(failOn)}`,
            suggestion: 'Use --fail-on breaking|additive|ambiguous|warning|none.',
          });
        }
      }
      const result = await runPreflight({
        projectRoot: context.projectRoot,
        cwd: context.cwd,
        rootId: context.root,
        roots: context.roots,
        trustConfig: context.trustConfig,
        target: target ?? null,
        symbol: typeof opts.symbol === 'string' ? opts.symbol : null,
        task: typeof opts.task === 'string' ? opts.task : null,
        base: typeof opts.base === 'string' ? opts.base : null,
        depth: parseStrictInteger(opts.depth, '--depth', { min: 0, max: 10 }) ?? undefined,
      });
      const { exitCode, ...data } = result;
      return {
        data: { ...data, command: 'preflight' },
        exitCode,
        format: reportFormatOf(opts),
      };
    });
  });

  const postflight = addExamples(
    program
      .command('postflight')
      .description('post-change audit: Git diff, changed symbols, Surface/deps/architecture/tests')
      .helpGroup('Audit')
      .option('--base <ref>', 'Git base ref (default HEAD)')
      .option('--fail-on <level>', 'breaking|additive|ambiguous|warning|none', 'breaking')
      .option('--report <fmt>', 'md|json report format')
      .option('--only <ids>', 'verify command ids (comma-separated)'),
    [
      'nex postflight',
      'nex postflight --base origin/main --fail-on breaking --format json',
      'nex postflight --base HEAD~1 --report markdown',
    ],
  );
  postflight.action(async (_options, command: Command) => {
    await execute(command, async (context) => {
      const opts = command.optsWithGlobals() as Record<string, unknown>;
      const failOn = typeof opts.failOn === 'string' ? opts.failOn : 'breaking';
      if (!['breaking', 'additive', 'ambiguous', 'warning', 'none'].includes(failOn)) {
        throw nexusError('E00', 'invalid --fail-on value', {
          reason: `expected breaking|additive|ambiguous|warning|none, received ${JSON.stringify(failOn)}`,
          suggestion: 'Use --fail-on breaking|additive|ambiguous|warning|none.',
        });
      }
      const result = await runPostflight({
        projectRoot: context.projectRoot,
        cwd: context.cwd,
        rootId: context.root,
        roots: context.roots,
        trustConfig: context.trustConfig,
        base: typeof opts.base === 'string' ? opts.base : null,
        failOn: failOn as 'breaking' | 'additive' | 'ambiguous' | 'warning' | 'none',
        yes: opts.yes === true,
        only:
          typeof opts.only === 'string'
            ? opts.only
                .split(',')
                .map((entry) => entry.trim())
                .filter((entry) => entry !== '')
            : null,
      });
      return {
        data: { ...result, command: 'postflight' },
        exitCode: result.exit.code,
        format: reportFormatOf(opts),
      };
    });
  });

  const verify = addExamples(
    program
      .command('verify')
      .description('run commands from the authorized commands.allow whitelist')
      .helpGroup('Audit')
      .option('--only <ids>', 'run only these command ids (comma-separated)')
      .option('--dry-run', 'list authorization state without executing')
      .option('--purpose <text>', 'purpose echoed with every command'),
    ['nex verify --dry-run', 'nex verify --yes', 'nex verify --only typecheck --yes'],
  );
  verify.action(async (_options, command: Command) => {
    await execute(command, async (context) => {
      const opts = command.optsWithGlobals() as Record<string, unknown>;
      const loaded = await loadConfig({
        projectRoot: context.projectRoot,
        trustConfig: context.trustConfig,
      });
      if (loaded.config === null) {
        throw nexusError('E17', 'configuration is not available', {
          reason: 'no valid .nexus/nexus.config.json',
          suggestion: 'Run `nex init --yes` first.',
        });
      }
      const result = await runVerify({
        projectRoot: context.projectRoot,
        config: loaded.config,
        only:
          typeof opts.only === 'string'
            ? opts.only
                .split(',')
                .map((entry) => entry.trim())
                .filter((entry) => entry !== '')
            : null,
        dryRun: opts.dryRun === true,
        yes: opts.yes === true,
        explicit: true,
        purpose: typeof opts.purpose === 'string' ? opts.purpose : 'verify',
        onEcho: (line) => {
          if (!context.quiet) writeStderr(line);
        },
      });
      const failed = result.commands.filter(
        (entry) => entry.status === 'failed' || entry.status === 'timedOut',
      ).length;
      const counts = {
        total: result.commands.length,
        returned: result.commands.length,
        certain: result.commands.filter((entry) => entry.status === 'passed').length,
        heuristic: 0,
        dynamicUnresolved: 0,
        partial: 0,
      };
      return {
        data: {
          command: 'verify',
          commands: result.commands,
          skipped: result.skipped,
          counts,
          failed,
          notes: [
            'commands are complete cmd+args entries from commands.allow; no shell is used',
            '.nexus/trust.json records authorization by command signature',
          ],
        },
        exitCode: failed > 0 ? 1 : 0,
      };
    });
  });

  const contextCommand = addExamples(
    program
      .command('context [target]')
      .description('layered task context: summary, relations and source excerpt')
      .helpGroup('Query')
      .option('--task <text>', 'task description used to extract a target')
      .option('--symbol <name>', 'analyze a symbol instead of a file path')
      .option('--depth <n>', 'relation depth (default 3)')
      .option('--context-lines <n>', 'include a source excerpt of the target (0-400)'),
    [
      'nex context src/core/useOverlay.ts --context-lines 20',
      'nex context --task "add a close button" --depth 2',
      'nex context --symbol useOverlay --format json',
    ],
  );
  contextCommand.action(async (target: string | undefined, _options, command: Command) => {
    await execute(command, async (context) => {
      const opts = command.optsWithGlobals() as Record<string, unknown>;
      const parsed = await runContext({
        projectRoot: context.projectRoot,
        cwd: context.cwd,
        rootId: context.root,
        roots: context.roots,
        trustConfig: context.trustConfig,
        task: typeof opts.task === 'string' ? opts.task : null,
        target: target ?? null,
        symbol: typeof opts.symbol === 'string' ? opts.symbol : null,
        depth: parseStrictInteger(opts.depth, '--depth', { min: 0, max: 10 }) ?? undefined,
        contextLines:
          parseStrictInteger(opts.contextLines, '--context-lines', { min: 0, max: 400 }) ??
          undefined,
        cursor: context.cursor,
        noTruncate: context.noTruncate,
      });
      const degraded = Array.isArray(parsed.degraded) ? parsed.degraded : [];
      return {
        data: {
          ...parsed,
          command: 'context',
          degraded,
          notes: parsed.notes,
        },
        exitCode: parsed.staleness === 'fresh' ? 0 : 2,
      };
    });
  });

  const similar = addExamples(
    program
      .command('similar <query>')
      .description('deterministic similar-API search (heuristic, explainable rules)')
      .helpGroup('Governance')
      .option('--top <n>', 'maximum candidates (1-50, default 10)')
      .option('--scope <scope>', 'public|all (default all)'),
    [
      'nex similar useOverlay',
      'nex similar "load user profile" --top 5',
      'nex similar s_7f3k9m2q1x8b4c6d --scope public --explain',
    ],
  );
  similar.action(async (query: string, _options, command: Command) => {
    await execute(command, async (context) => {
      const opts = command.optsWithGlobals() as Record<string, unknown>;
      const top = parseStrictInteger(opts.top, '--top', { min: 1, max: 50 }) ?? undefined;
      const scope = typeof opts.scope === 'string' ? opts.scope : 'all';
      if (scope !== 'public' && scope !== 'all') {
        throw nexusError('E00', 'invalid --scope value', {
          reason: `expected public or all, received ${JSON.stringify(scope)}`,
          suggestion: 'Use --scope public|all.',
        });
      }
      const data = await runSimilar(
        {
          projectRoot: context.projectRoot,
          cwd: context.cwd,
          rootId: context.root,
          roots: context.roots,
          trustConfig: context.trustConfig,
          top,
          scope,
          explain: context.explain,
        },
        query,
      );
      return { data: { ...data, command: 'similar' }, exitCode: 0 };
    });
  });

  const auditDuplicates = addExamples(
    program
      .command('audit-duplicates')
      .description('report duplicate and near-duplicate implementations (heuristic only)')
      .helpGroup('Governance')
      .option('--threshold <n>', 'similarity threshold 0..1 (default 0.8)')
      .option('--scope <scope>', 'public|all (default all)'),
    [
      'nex audit-duplicates',
      'nex audit-duplicates --threshold 0.9 --scope public',
      'nex audit-duplicates --threshold 0.55 --format json',
    ],
  );
  auditDuplicates.action(async (_options, command: Command) => {
    await execute(command, async (context) => {
      const opts = command.optsWithGlobals() as Record<string, unknown>;
      const threshold =
        parseStrictNumber(opts.threshold, '--threshold', { min: 0, max: 1 }) ?? undefined;
      const scope = typeof opts.scope === 'string' ? opts.scope : 'all';
      if (scope !== 'public' && scope !== 'all') {
        throw nexusError('E00', 'invalid --scope value', {
          reason: `expected public or all, received ${JSON.stringify(scope)}`,
          suggestion: 'Use --scope public|all.',
        });
      }
      const data = await runAuditDuplicates({
        projectRoot: context.projectRoot,
        cwd: context.cwd,
        rootId: context.root,
        roots: context.roots,
        trustConfig: context.trustConfig,
        threshold,
        scope,
      });
      const lowThreshold = data.warnings.some((warning) => warning.message.includes('below 0.6'));
      return {
        data: { ...data, command: 'audit-duplicates' },
        exitCode: data.groups.length > 0 || lowThreshold ? 2 : 0,
      };
    });
  });

  const mcp = addExamples(
    program
      .command('mcp')
      .description('start the MCP server over stdio (8 tools; refresh is the only writer)')
      .helpGroup('Access')
      .option('--watch', 'watch files and refresh the index incrementally')
      .option('--read-only', 'never write the index; refresh is not registered')
      .option('--auto-bootstrap', 'build the index in the background when it is missing')
      .option('--project <path>', 'project root the server indexes (default: current directory)'),
    ['nex mcp', 'nex mcp --watch', 'nex mcp --read-only', 'nex mcp --project D:/work/frontend'],
  );
  mcp.action(async (_options, command: Command) => {
    await execute(command, async (context) => {
      const opts = command.optsWithGlobals() as Record<string, unknown>;
      const watch = opts.watch === true;
      const readOnly = opts.readOnly === true;
      const autoBootstrap = opts.autoBootstrap === true;
      const projectOption = typeof opts.project === 'string' ? opts.project.trim() : '';
      const projectRoot =
        projectOption === '' ? context.projectRoot : path.resolve(context.cwd, projectOption);
      if (readOnly && watch) {
        throw nexusError('E00', '--read-only cannot be combined with --watch', {
          reason: 'watch refreshes the index and is a write path',
          suggestion: 'Use either --read-only or --watch.',
        });
      }
      if (readOnly && autoBootstrap) {
        throw nexusError('E00', '--read-only cannot be combined with --auto-bootstrap', {
          reason: 'auto-bootstrap writes an index',
          suggestion: 'Use either --read-only or --auto-bootstrap.',
        });
      }
      const self = selfInfo(context);
      const started = await startMcpServer({
        projectRoot,
        cwd: projectRoot,
        trustConfig: context.trustConfig,
        readOnly,
        watch,
        autoBootstrap,
        binaryPath: self.binaryPath,
        serverVersion: PACKAGE_VERSION,
        packageName: PACKAGE_NAME,
      });
      let closing = false;
      const shutdown = async (): Promise<void> => {
        if (closing) return;
        closing = true;
        try {
          await started.close();
        } finally {
          process.exit(0);
        }
      };
      process.once('SIGINT', () => void shutdown());
      process.once('SIGTERM', () => void shutdown());
      return { data: {}, exitCode: 0, skipRender: true };
    });
  });

  const print = addExamples(
    program
      .command('print <asset>')
      .description(
        'print integration assets to stdout (mcp-config | agents | skill; never writes files)',
      )
      .helpGroup('Access')
      .option('--client <client>', 'mcp-config target: dsh | claude | cursor'),
    ['nex print mcp-config --client dsh', 'nex print agents', 'nex print skill'],
  );
  print.action(async (asset: string, _options, command: Command) => {
    await execute(command, async (context) => {
      if (!isPrintAsset(asset)) {
        throw nexusError('E00', 'unknown print asset', {
          reason: `expected mcp-config, agents or skill, received ${JSON.stringify(asset)}`,
          suggestion: 'Use `nex print mcp-config|agents|skill`.',
        });
      }
      const opts = command.optsWithGlobals() as Record<string, unknown>;
      return emitPrint(context, asset, opts.client);
    });
  });

  const stubs: Array<[string, string, string]> = [
    ['test', 'fixture and consistency tests (not provided)', 'Test'],
  ];
  for (const [name, description, group] of stubs) {
    const stub = program
      .command(name)
      .description(`${description} [not implemented]`)
      .helpGroup(group)
      .allowUnknownOption(true)
      .allowExcessArguments(true);
    stub.action(async (_options, command: Command) => {
      await execute(command, async () => {
        throw nexusError('E24', `${name} is not provided`, {
          reason: 'this capability belongs to a later phase',
          suggestion:
            '1.0 does not provide `nex test`; use `npm test` for the repository test suite, or `nex doctor` for diagnosis.',
        });
      });
    });
  }

  for (const [name, asset] of [
    ['mcp-config', 'mcp-config'],
    ['agents', 'agents'],
    ['skill', 'skill'],
  ] as const) {
    const alias = program
      .command(`${name} [args...]`, { hidden: true })
      .description(`compatibility alias for print ${asset}`)
      .option('--client <client>', 'mcp-config target: dsh | claude | cursor')
      .allowExcessArguments(true);
    alias.action(async (_args: string[], _options, command: Command) => {
      await execute(command, async (context) => {
        const opts = command.optsWithGlobals() as Record<string, unknown>;
        return emitPrint(context, asset, opts.client);
      });
    });
  }

  program.addHelpText(
    'after',
    `
Compatibility aliases (not shown above):
  query        -> search
  mcp-config   -> print mcp-config
  agents       -> print agents
  skill        -> print skill

${PACKAGE_VERSION} provides: init, build, update, status, doctor, symbol, references, search, deps, api-snapshot, api-diff, impact, preflight, postflight, verify, context, similar, audit-duplicates, print, mcp.
Other commands return E24 "not provided"; they never return fake data.
`,
  );

  applyCommandOverrides(program);
  return program;
}

/**
 * `program.exitOverride()` only covers the root command; a subcommand that hits
 * a usage error otherwise calls `process.exit(1)` directly, which bypassed the
 * documented exit code 64. Apply the override (and suppress commander's own
 * stderr copy, since `reportError` renders the canonical error) to every node.
 */
function applyCommandOverrides(command: Command): void {
  command.exitOverride();
  command.configureOutput({ writeErr: () => {} });
  for (const child of command.commands) applyCommandOverrides(child);
}

function nodeVersionSatisfied(): boolean {
  const [majorRaw, minorRaw] = process.versions.node.split('.');
  const major = Number.parseInt(majorRaw ?? '0', 10);
  const minor = Number.parseInt(minorRaw ?? '0', 10);
  return major > 22 || (major === 22 && minor >= 16);
}

function prevalidateArgv(argv: readonly string[]): void {
  for (let index = 2; index < argv.length; index += 1) {
    const argument = argv[index] as string;
    if (!argument.startsWith('--')) continue;
    const equals = argument.indexOf('=');
    if (equals === -1) continue;
    const flag = argument.slice(0, equals);
    if (BOOLEAN_FLAGS.has(flag)) {
      throw nexusError('E00', `${flag} does not accept a value`, {
        reason: 'boolean flags use --flag / --no-flag, not --flag=value',
        suggestion: `Use ${flag} without =value.`,
      });
    }
  }
}

export async function run(argv: readonly string[]): Promise<number> {
  earlyFormatHint = formatFromArgv(argv);
  const earlyFormat = earlyFormatHint ?? fallbackFormat();
  const earlyColor = colorFromArgv(argv);
  if (!nodeVersionSatisfied()) {
    const error = nexusError('E14', 'Node.js version is below the supported minimum', {
      reason: `current ${process.versions.node}, required >= 22.16.0`,
      suggestion: 'Upgrade Node.js to 22.16.0 or newer (nvm install 22.16.0).',
    });
    writeStdout(renderError(error, earlyFormat, 1, earlyColor));
    return 1;
  }
  try {
    prevalidateArgv(argv);
  } catch (error) {
    return reportError(error, earlyFormat, earlyColor);
  }
  const program = buildProgram();
  try {
    await program.parseAsync([...argv], { from: 'node' });
    return typeof process.exitCode === 'number' ? process.exitCode : 0;
  } catch (error) {
    if (error instanceof CommanderError) {
      if (error.code === 'commander.helpDisplayed' || error.code === 'commander.version') {
        return 0;
      }
      if (error.code === 'commander.help') {
        // ANX-E08: bare `nex` and `nex help <unknown>` used to print nothing and
        // exit 0 because every node had writeErr disabled. Commander routes
        // these help requests to stderr; re-emit the help on stdout and return
        // a consistent usage exit code.
        if (error.exitCode === 0) return 0;
        program.outputHelp();
        return 64;
      }
      const usage = nexusError('E00', 'invalid command line', {
        reason: error.message,
        suggestion: 'Run `nex --help` or `nex <command> --help` for valid arguments.',
      });
      return reportError(usage, earlyFormat, earlyColor);
    }
    if (isNexusError(error)) return reportError(error, earlyFormat, earlyColor);
    return reportError(error, earlyFormat, earlyColor);
  } finally {
    earlyFormatHint = null;
  }
}
