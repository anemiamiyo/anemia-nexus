import {
  analyzeImpact,
  impactData,
  mapUnknownError,
  nexusError,
  queryDependencies,
  queryReferences,
  querySearch,
  querySymbol,
  runContext,
  type DependencyQueryType,
  type StatusReport,
} from 'anemia-core';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import {
  applyContentBudget,
  MAX_CONTENT_CHARS,
  renderCompact,
  renderErrorText,
  resolveFormat,
  type McpFormat,
} from './format.js';
import { refreshIndex } from './refresh.js';
import {
  currentStatus,
  noteQuery,
  resolveScope,
  runtimeStatusView,
  validateScopeRoots,
  type RuntimeState,
} from './runtime.js';

export interface RegisterToolOptions {
  readOnly: boolean;
}

type Row = Record<string, unknown>;
type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Row;
  isError?: boolean;
};

/** ANX-F16: runtime bounds for untrusted string inputs (schema mirror below). */
const INPUT_LIMITS: Record<string, number> = {
  term: 4096,
  identifier: 4096,
  path: 4096,
  target: 4096,
  symbol: 4096,
  task: 8192,
  cursor: 16384,
  root: 256,
  mode: 32,
  type: 32,
};
const MAX_SCOPE_ROOTS = 64;

/**
 * 14.1.5 #1: the advertised schema is an enum with default lines. The runtime
 * deliberately accepts a superset (the plain string schema still parses) so a
 * client that bypasses schema validation gets the documented lines fallback
 * instead of a protocol error (14.1.5 #2). resolveFormat() records the
 * fallback in structuredContent.
 */
const formatSchema = z
  .string()
  .optional()
  .meta({ enum: ['lines', 'json'], default: 'lines' })
  .describe('compact text (lines) or structured JSON text');

/** Wire-level maxLength with a tolerant runtime check that returns E00. */
function boundedString(maxLength: number): z.ZodString {
  return z.string().meta({ maxLength });
}

const rootSchema = boundedString(INPUT_LIMITS.root ?? 256)
  .optional()
  .describe('root id; defaults to activeRoot or the only root');
const rootsSchema = z
  .union([boundedString(256), z.array(boundedString(256)).max(MAX_SCOPE_ROOTS)])
  .optional()
  .describe('root selection: "all" or an array of root ids');

function assertInputLimits(args: Record<string, unknown>): void {
  for (const [key, maxLength] of Object.entries(INPUT_LIMITS)) {
    const value = args[key];
    if (typeof value === 'string' && value.length > maxLength) {
      throw nexusError('E00', `${key} is too long`, {
        reason: `${key} exceeds the ${maxLength} character limit`,
        suggestion: 'Pass a shorter value.',
        evidence: { field: key, limit: maxLength },
      });
    }
  }
  if (Array.isArray(args.roots) && args.roots.length > MAX_SCOPE_ROOTS) {
    throw nexusError('E00', 'too many roots selected', {
      reason: `roots contains more than ${MAX_SCOPE_ROOTS} entries`,
      suggestion: 'Select fewer roots or omit roots to query all indexed roots.',
    });
  }
}

const countsSchema = z.looseObject({
  total: z.number(),
  returned: z.number(),
  certain: z.number(),
  heuristic: z.number(),
  dynamicUnresolved: z.number(),
  partial: z.number(),
});

const coverageSchema = z.looseObject({
  filesCovered: z.number(),
  filesSkipped: z.number(),
  filesIgnored: z.number(),
  filesFailed: z.number(),
  resolved: z.number(),
  unresolved: z.number(),
  unmapped: z.number(),
});

const modeSchema = z.enum(['normal', 'syntax-only', 'scoped']);
const formatOutput = {
  formatApplied: z.enum(['lines', 'json']),
  formatFallback: z.boolean(),
  formatReason: z.string().optional(),
  contentTruncated: z.boolean().optional(),
  contentBudget: z.looseObject({}).optional(),
};

/**
 * 15.2 / ANX-F10: successful query responses declare the mandatory
 * completeness fields as required, so a regression that drops one fails the
 * SDK output validation instead of passing silently.
 */
const envelopeOutput = z.looseObject({
  command: z.string().optional(),
  counts: countsSchema,
  coverage: coverageSchema.nullable(),
  truncated: z.boolean(),
  nextCursor: z.string().nullable(),
  staleness: z.string(),
  buildFingerprint: z.string().nullable(),
  identityAmbiguous: z.boolean(),
  degraded: z.array(z.string()),
  mode: modeSchema,
  notes: z.array(z.string()),
  ...formatOutput,
});

const refreshOutput = z.looseObject({
  changed: z.number(),
  filesUpdated: z.number(),
  buildFingerprint: z.string().nullable(),
  staleness: z.string(),
  degraded: z.array(z.string()),
  noop: z.boolean(),
  indexMutation: z.boolean(),
  rootId: z.string().nullable(),
  roots: z.array(z.looseObject({})),
  notes: z.array(z.string()),
  ...formatOutput,
});

const statusOutput = z.looseObject({
  state: z.enum(['uninitialized', 'ready']),
  staleness: z.string(),
  buildFingerprint: z.string().nullable(),
  rootId: z.string().nullable(),
  activeRoot: z.string().nullable(),
  mode: modeSchema,
  roots: z.array(z.looseObject({})),
  coverage: z.looseObject({}).nullable(),
  capabilities: z.looseObject({}),
  self: z.looseObject({}),
  lastIntegrityCheck: z.looseObject({}).nullable(),
  degraded: z.array(z.string()),
  guidance: z.array(z.string()),
  warnings: z.array(z.looseObject({})),
  onboarding: z.unknown().optional(),
  bootstrap: z.unknown().optional(),
  watch: z.looseObject({ enabled: z.boolean(), error: z.string().nullable() }),
  readOnly: z
    .looseObject({ enabled: z.boolean(), indexMutation: z.boolean(), sqliteSideFiles: z.string() })
    .nullable(),
  ...formatOutput,
});

function notReady(runtime: RuntimeState, decision: ReturnType<typeof resolveFormat>): ToolResult {
  // ANX-F09: the in-flight bootstrap payload still carries the 15.2
  // completeness fields (zero counts, null coverage/fingerprint) so consumers
  // that validate envelopes do not reject a non-error "indexing" response.
  const payload: Row = {
    state: 'uninitialized',
    staleness: 'indexing',
    counts: {
      total: 0,
      returned: 0,
      certain: 0,
      heuristic: 0,
      dynamicUnresolved: 0,
      partial: 0,
    },
    coverage: null,
    truncated: false,
    nextCursor: null,
    buildFingerprint: null,
    identityAmbiguous: false,
    degraded: [],
    mode: 'normal',
    notes: ['index is being built; call status for progress and retry when ready'],
    bootstrap: runtime.bootstrap,
    formatApplied: decision.format,
    formatFallback: decision.fallback,
    ...(decision.reason === null ? {} : { formatReason: decision.reason }),
  };
  return {
    content: [
      {
        type: 'text',
        text:
          decision.format === 'json'
            ? JSON.stringify(payload)
            : `mode normal degraded=[]\nindexing — index is being built; call status for progress, then retry`,
      },
    ],
    structuredContent: payload,
  };
}

function toolError(
  runtime: RuntimeState,
  error: unknown,
  decision: ReturnType<typeof resolveFormat>,
): ToolResult {
  const nexus = mapUnknownError(error);
  if (nexus.code === 'E01' && runtime.bootstrap.state === 'indexing') {
    return notReady(runtime, decision);
  }
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: renderErrorText(nexus, decision.format, runtime.projectRoot),
      },
    ],
  };
}

function rowOf(value: unknown): Row | null {
  return typeof value === 'object' && value !== null ? (value as Row) : null;
}

function numeric(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function normalizeCounts(value: unknown): Row {
  const counts = rowOf(value) ?? {};
  return {
    ...counts,
    total: numeric(counts.total),
    returned: numeric(counts.returned),
    certain: numeric(counts.certain),
    heuristic: numeric(counts.heuristic),
    dynamicUnresolved: numeric(counts.dynamicUnresolved),
    partial: numeric(counts.partial),
  };
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

/**
 * 15.2 / ANX-F10: normalize every successful query payload so the mandatory
 * completeness fields are present before both rendering and output-schema
 * validation. Core envelopes already carry them; context/impact add the two
 * fields they historically omitted (identityAmbiguous, mode).
 */
function completeEnvelope(tool: string, data: Row): Row {
  const degraded = stringArray(data.degraded);
  const mode =
    typeof data.mode === 'string' && data.mode !== ''
      ? data.mode
      : degraded.includes('syntax-only')
        ? 'syntax-only'
        : 'normal';
  return {
    ...data,
    command: typeof data.command === 'string' ? data.command : tool,
    counts: normalizeCounts(data.counts),
    coverage: data.coverage ?? null,
    truncated: data.truncated === true,
    nextCursor:
      typeof data.nextCursor === 'string' && data.nextCursor !== '' ? data.nextCursor : null,
    staleness: typeof data.staleness === 'string' ? data.staleness : 'uninitialized',
    buildFingerprint: typeof data.buildFingerprint === 'string' ? data.buildFingerprint : null,
    identityAmbiguous: data.identityAmbiguous === true,
    degraded,
    mode,
    notes: stringArray(data.notes),
  };
}

function renderResult(
  tool: string,
  decision: ReturnType<typeof resolveFormat>,
  payload: Row,
): ToolResult {
  const base: Row = {
    ...payload,
    formatApplied: decision.format,
    formatFallback: decision.fallback,
    ...(decision.reason === null ? {} : { formatReason: decision.reason }),
  };
  if (decision.format === 'json') {
    let text = JSON.stringify(base);
    let structured = base;
    if (text.length > MAX_CONTENT_CHARS) {
      structured = {
        ...base,
        contentTruncated: true,
        contentBudget: { maxChars: MAX_CONTENT_CHARS, originalChars: text.length },
      };
      text = JSON.stringify(structured);
    }
    return { content: [{ type: 'text', text }], structuredContent: structured };
  }
  const budgeted = applyContentBudget(renderCompact(tool, base));
  let structured = base;
  if (budgeted.truncated) {
    structured = {
      ...base,
      contentTruncated: true,
      contentBudget: {
        maxChars: MAX_CONTENT_CHARS,
        originalChars: budgeted.originalChars,
        returnedChars: budgeted.returnedChars,
      },
    };
  }
  return {
    content: [{ type: 'text', text: budgeted.text }],
    structuredContent: structured,
  };
}

async function invoke(
  runtime: RuntimeState,
  tool: string,
  args: Record<string, unknown>,
  handler: (args: Record<string, unknown>) => Promise<Row>,
): Promise<ToolResult> {
  const decision = resolveFormat(args.format);
  noteQuery(runtime);
  try {
    assertInputLimits(args);
    const data = await handler(args);
    const payload = tool === 'refresh' ? data : completeEnvelope(tool, data);
    return renderResult(tool, decision, payload);
  } catch (error) {
    return toolError(runtime, error, decision);
  }
}

function asRow(args: unknown): Record<string, unknown> {
  return typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : {};
}

function scopeOf(selection: { rootId: string | null; roots: string | null }): {
  rootId: string | null;
  roots: string | null;
} {
  return selection;
}

/**
 * ANX-F13: refresh accepts the same root/roots selectors as the query tools.
 * An explicitly empty selection is rejected later by resolveScope (E00) rather
 * than silently widening to every root.
 */
function refreshRootsInput(value: unknown): string | string[] | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === 'string');
  }
  return undefined;
}

function statusMode(status: StatusReport): 'normal' | 'syntax-only' {
  return status.roots.some((root) => root.degraded.includes('syntax-only'))
    ? 'syntax-only'
    : 'normal';
}

/**
 * ANX-F03: `status` is the mandatory first tool, so a bad scope must not turn
 * into a fabricated activeRoot. Unknown roots become E16 warnings/guidance, a
 * root+roots conflict becomes an E00 warning, and a valid selection filters
 * roots[] and marks mode=scoped. status itself never errors (22.2 #1).
 */
async function applyStatusScope(
  runtime: RuntimeState,
  status: StatusReport,
  view: Row,
  args: Record<string, unknown>,
): Promise<Row> {
  const warnings = Array.isArray(view.warnings) ? [...view.warnings] : [];
  let guidance = stringArray(view.guidance);
  try {
    const scope = await resolveScope(runtime, args);
    const { selected, unknown } = validateScopeRoots(status, scope);
    if (selected === null) {
      return { ...view, mode: statusMode(status), warnings, guidance };
    }
    for (const rootId of unknown) {
      warnings.push({
        code: 'E16',
        message: `root "${rootId}" is not part of this workspace`,
        severity: 'warning',
      });
    }
    if (unknown.length > 0) {
      guidance = [
        ...guidance,
        'Call status without root/roots, or pass a rootId listed in roots[].',
      ];
    }
    const knownSelected = selected.filter((rootId) => !unknown.includes(rootId));
    if (knownSelected.length === 0) {
      return { ...view, mode: statusMode(status), warnings, guidance };
    }
    const rootViews = Array.isArray(view.roots)
      ? view.roots.filter((entry) => {
          const root = rowOf(entry);
          return (
            root !== null && typeof root.rootId === 'string' && knownSelected.includes(root.rootId)
          );
        })
      : [];
    const single = knownSelected.length === 1 ? rowOf(rootViews[0]) : null;
    if (knownSelected.length > 1) {
      warnings.push({
        code: 'SCOPE',
        message:
          'status shows project-wide state/coverage; use search/symbol/references/deps/impact with roots to scope query results',
        severity: 'warning',
      });
    }
    return {
      ...view,
      roots: rootViews,
      rootId: single !== null && typeof single.rootId === 'string' ? single.rootId : null,
      activeRoot: single !== null && typeof single.rootId === 'string' ? single.rootId : null,
      buildFingerprint:
        single !== null && typeof single.buildFingerprintPrefix === 'string'
          ? single.buildFingerprintPrefix
          : null,
      mode: 'scoped',
      warnings,
      guidance,
    };
  } catch (error) {
    const nexus = mapUnknownError(error);
    warnings.push({ code: nexus.code, message: nexus.message, severity: 'warning' });
    guidance = [
      ...guidance,
      nexus.suggestion === ''
        ? 'Call status without root/roots, or pass a rootId listed in roots[].'
        : nexus.suggestion,
    ];
    return { ...view, mode: statusMode(status), warnings, guidance };
  }
}

function filterHeuristicItems(value: unknown): { items: unknown[]; omitted: number } {
  const raw = Array.isArray(value) ? value : [];
  const items = raw.filter((entry) => {
    const item = rowOf(entry);
    return item === null || item.relationClass !== 'heuristic';
  });
  return { items, omitted: raw.length - items.length };
}

/**
 * ANX-F07: heuristic references are visible in counts/notes instead of being
 * silently dropped. The query always asks core for all classes; when the
 * caller did not opt in, heuristic items are filtered here and reported in
 * counts.heuristic + a note + heuristicOmitted.
 */
function withoutHeuristicReferences(data: Row): { data: Row; omitted: number } {
  const top = filterHeuristicItems(data.items);
  const counts = rowOf(data.counts) ?? {};
  const byRoot = Array.isArray(data.byRoot)
    ? data.byRoot.map((entry) => {
        const group = rowOf(entry);
        if (group === null) return entry;
        const filtered = filterHeuristicItems(group.items);
        const groupCounts = rowOf(group.counts) ?? {};
        return {
          ...group,
          items: filtered.items,
          counts: {
            ...groupCounts,
            total: numeric(groupCounts.total),
            returned: filtered.items.length,
            heuristic: filtered.omitted,
          },
        };
      })
    : undefined;
  const total = numeric(counts.total);
  return {
    data: {
      ...data,
      items: top.items,
      counts: {
        ...counts,
        total: total > 0 ? total : top.items.length + top.omitted,
        returned: top.items.length,
        heuristic: top.omitted,
      },
      ...(byRoot === undefined ? {} : { byRoot }),
    },
    omitted: top.omitted,
  };
}

/**
 * ANX-F14: the counts relation classes must describe the returned items.
 * Core keeps certain=0 for the synthetic source-excerpt entry, so the MCP
 * layer recomputes the three classes from the returned layers.
 */
function contextCounts(packet: Row): Row {
  const counts = rowOf(packet.counts) ?? {};
  const layers = rowOf(packet.layers) ?? {};
  const items = ['summary', 'relations', 'source'].flatMap((layer) => {
    const value = layers[layer];
    return Array.isArray(value) ? value : [];
  });
  const countsOf = (relationClass: string): number =>
    items.filter((entry) => rowOf(entry)?.relationClass === relationClass).length;
  return {
    ...counts,
    certain: countsOf('certain'),
    heuristic: countsOf('heuristic'),
    dynamicUnresolved: countsOf('dynamic-unresolved'),
  };
}

export function registerTools(
  server: McpServer,
  runtime: RuntimeState,
  options: RegisterToolOptions,
): void {
  server.registerTool(
    'status',
    {
      title: 'Index status',
      description:
        'Project overview, index state/staleness, coverage, guidance, capabilities and binary self-check. Never errors.',
      inputSchema: z.object({ root: rootSchema, roots: rootsSchema, format: formatSchema }),
      outputSchema: statusOutput,
    },
    async (raw) => {
      const args = asRow(raw);
      const decision = resolveFormat(args.format);
      noteQuery(runtime);
      try {
        assertInputLimits(args);
        const status = await currentStatus(runtime);
        let view = runtimeStatusView(runtime, status);
        if (args.root !== undefined || args.roots !== undefined) {
          // ANX-F03: never echo an unchecked external root as activeRoot.
          view = await applyStatusScope(runtime, status, view, args);
        }
        return renderResult('status', decision, view);
      } catch (error) {
        // 22.2: status never fails; degrade to a diagnosable uninitialized view.
        const nexus = mapUnknownError(error);
        const fallback: Row = {
          state: 'uninitialized',
          staleness: 'failed',
          buildFingerprint: null,
          rootId: null,
          activeRoot: null,
          mode: 'normal',
          roots: [],
          coverage: null,
          capabilities: { mcpFormats: ['lines', 'json'] },
          self: {
            serverVersion: 'unknown',
            packageName: 'anemia-mcp',
            binaryPath: 'nex',
            projectRoot: '.',
            nodeVersion: process.versions.node,
          },
          lastIntegrityCheck: null,
          degraded: [],
          guidance: ['nex doctor', 'nex init --yes', 'nex build'],
          warnings: [{ code: nexus.code, message: nexus.message, severity: 'error' }],
          watch: { enabled: false, error: null },
          readOnly: null,
        };
        return renderResult('status', decision, fallback);
      }
    },
  );

  server.registerTool(
    'search',
    {
      title: 'Search symbols, files and paths',
      description:
        'Fuzzy search over symbols, project paths and filenames. Globs such as src/**/*.ts and *.vue are supported; symbol names may be partial.',
      inputSchema: z.object({
        term: boundedString(INPUT_LIMITS.term ?? 4096).describe(
          'symbol fragment, path or glob (e.g. useOver, src/**/*.ts, *.vue)',
        ),
        type: z.string().optional().describe('symbol kind'),
        path: boundedString(INPUT_LIMITS.path ?? 4096)
          .optional()
          .describe('project-relative path prefix or glob'),
        public: z.boolean().optional(),
        internal: z.boolean().optional(),
        root: rootSchema,
        roots: rootsSchema,
        format: formatSchema,
      }),
      outputSchema: envelopeOutput,
    },
    async (raw) => {
      const args = asRow(raw);
      return invoke(runtime, 'search', args, async (input) => {
        const term = typeof input.term === 'string' ? input.term : '';
        if (term.trim() === '') {
          throw nexusError('E00', 'search requires a term', {
            reason: 'the term argument is empty',
            suggestion: 'Pass a symbol fragment, a path or a glob such as src/**/*.ts or *.vue.',
          });
        }
        if (input.public === true && input.internal === true) {
          throw nexusError('E00', 'public and internal are mutually exclusive', {
            reason: 'both filters were provided',
            suggestion: 'Pass either public or internal.',
          });
        }
        const scope = scopeOf(await resolveScope(runtime, input));
        const result = await querySearch(
          {
            projectRoot: runtime.projectRoot,
            cwd: runtime.cwd,
            rootId: scope.rootId,
            roots: scope.roots,
            trustConfig: runtime.options.trustConfig === true,
          },
          term,
          {
            kind: typeof input.type === 'string' ? input.type : undefined,
            pathPrefix: typeof input.path === 'string' ? input.path : undefined,
            publicOnly: input.public === true ? true : input.internal === true ? false : undefined,
          },
        );
        return {
          ...result.envelope,
          command: 'search',
          files: result.files,
          query: result.query,
          notes: result.notes,
        };
      });
    },
  );

  server.registerTool(
    'symbol',
    {
      title: 'Symbol details',
      description:
        'Signature, visibility, Surface membership, identity confidence and component props/emits/slots for one symbol.',
      inputSchema: z.object({
        identifier: boundedString(INPUT_LIMITS.identifier ?? 4096),
        history: z.boolean().optional(),
        root: rootSchema,
        roots: rootsSchema,
        format: formatSchema,
      }),
      outputSchema: envelopeOutput,
    },
    async (raw) => {
      const args = asRow(raw);
      return invoke(runtime, 'symbol', args, async (input) => {
        const identifier = typeof input.identifier === 'string' ? input.identifier : '';
        if (identifier.trim() === '') {
          throw nexusError('E00', 'symbol requires an identifier', {
            reason: 'the identifier argument is empty',
            suggestion: 'Pass a symbol name, name chain or symbolId.',
          });
        }
        const scope = scopeOf(await resolveScope(runtime, input));
        const result = await querySymbol(
          {
            projectRoot: runtime.projectRoot,
            cwd: runtime.cwd,
            rootId: scope.rootId,
            roots: scope.roots,
            trustConfig: runtime.options.trustConfig === true,
          },
          identifier,
          input.history === true,
        );
        return {
          ...result.envelope,
          command: 'symbol',
          symbol: result.envelope.items[0] ?? null,
        };
      });
    },
  );

  server.registerTool(
    'references',
    {
      title: 'References',
      description:
        'References for one symbol. certain and dynamic-unresolved are returned by default; heuristic edges are opt-in via includeHeuristic and are always reported in counts.heuristic/notes.',
      inputSchema: z.object({
        identifier: boundedString(INPUT_LIMITS.identifier ?? 4096),
        includeHeuristic: z
          .boolean()
          .optional()
          .describe(
            'include heuristic references (default false; omitted ones stay visible in counts)',
          ),
        noTemplate: z.boolean().optional(),
        root: rootSchema,
        roots: rootsSchema,
        format: formatSchema,
      }),
      outputSchema: envelopeOutput,
    },
    async (raw) => {
      const args = asRow(raw);
      return invoke(runtime, 'references', args, async (input) => {
        const identifier = typeof input.identifier === 'string' ? input.identifier : '';
        if (identifier.trim() === '') {
          throw nexusError('E00', 'references requires an identifier', {
            reason: 'the identifier argument is empty',
            suggestion: 'Pass a symbol name, name chain or symbolId.',
          });
        }
        const scope = scopeOf(await resolveScope(runtime, input));
        // Always query the full class set, then decide visibility locally so
        // counts can report the omitted heuristic references (ANX-F07).
        const result = await queryReferences(
          {
            projectRoot: runtime.projectRoot,
            cwd: runtime.cwd,
            rootId: scope.rootId,
            roots: scope.roots,
            trustConfig: runtime.options.trustConfig === true,
          },
          identifier,
          true,
          input.noTemplate !== true,
        );
        const includeHeuristic = input.includeHeuristic === true;
        const filtered = includeHeuristic
          ? { data: { ...result.envelope }, omitted: 0 }
          : withoutHeuristicReferences({ ...result.envelope });
        const notes = stringArray(filtered.data.notes);
        if (!includeHeuristic && filtered.omitted > 0) {
          notes.push(
            `${filtered.omitted} heuristic reference(s) are hidden by default; pass includeHeuristic:true to include them (relationClass=heuristic)`,
          );
        }
        return {
          ...filtered.data,
          command: 'references',
          symbol: result.envelope.items[0]?.symbolName ?? null,
          includeHeuristic,
          heuristicOmitted: filtered.omitted,
          notes,
        };
      });
    },
  );

  server.registerTool(
    'deps',
    {
      title: 'Dependencies',
      description:
        'File, module, style and static call relations, architecture modules and blind spots.',
      inputSchema: z.object({
        target: boundedString(INPUT_LIMITS.target ?? 4096).optional(),
        type: z.enum(['file', 'module', 'style', 'call']).optional(),
        reverse: z.boolean().optional(),
        root: rootSchema,
        roots: rootsSchema,
        format: formatSchema,
      }),
      outputSchema: envelopeOutput,
    },
    async (raw) => {
      const args = asRow(raw);
      return invoke(runtime, 'deps', args, async (input) => {
        const scope = scopeOf(await resolveScope(runtime, input));
        const type = (typeof input.type === 'string' ? input.type : 'file') as DependencyQueryType;
        const result = await queryDependencies(
          {
            projectRoot: runtime.projectRoot,
            cwd: runtime.cwd,
            rootId: scope.rootId,
            roots: scope.roots,
            trustConfig: runtime.options.trustConfig === true,
          },
          typeof input.target === 'string' ? input.target : '',
          type,
          input.reverse === true,
        );
        const styleDependents = [
          ...new Set(
            result.envelope.items
              .filter((item) => item.depType.startsWith('style'))
              .map((item) => item.targetFile)
              .filter((file): file is string => typeof file === 'string'),
          ),
        ].sort();
        const coverage = result.envelope.coverage;
        return {
          ...result.envelope,
          command: 'deps',
          type: result.type,
          target: result.target,
          reverse: result.reverse,
          architecture: result.data.modules,
          violations: result.data.violations,
          blindSpots: result.data.blindSpots,
          crossRootEdges: result.data.crossRootEdges,
          styleDependents,
          styleCoverage: {
            filesDiscovered: coverage.styleFiles ?? 0,
            edgesResolved: coverage.styleResolved ?? 0,
            edgesUnresolved: coverage.styleUnresolved ?? 0,
          },
        };
      });
    },
  );

  server.registerTool(
    'impact',
    {
      title: 'Change impact',
      description:
        'Change impact, risk level, affected tests and blind spots for a file or a symbol.',
      inputSchema: z.object({
        target: boundedString(INPUT_LIMITS.target ?? 4096).optional(),
        symbol: boundedString(INPUT_LIMITS.symbol ?? 4096).optional(),
        depth: z.number().int().min(1).max(10).optional(),
        root: rootSchema,
        roots: rootsSchema,
        format: formatSchema,
      }),
      outputSchema: envelopeOutput,
    },
    async (raw) => {
      const args = asRow(raw);
      return invoke(runtime, 'impact', args, async (input) => {
        const target = typeof input.target === 'string' ? input.target : '';
        const symbol = typeof input.symbol === 'string' ? input.symbol : '';
        if (target.trim() === '' && symbol.trim() === '') {
          throw nexusError('E00', 'impact requires a target or a symbol', {
            reason: 'neither target nor symbol was provided',
            suggestion: 'Pass target "<file>" or symbol "<name>".',
          });
        }
        const scope = scopeOf(await resolveScope(runtime, input));
        const result = await analyzeImpact({
          projectRoot: runtime.projectRoot,
          cwd: runtime.cwd,
          rootId: scope.rootId,
          roots: scope.roots,
          trustConfig: runtime.options.trustConfig === true,
          target,
          symbol: symbol === '' ? null : symbol,
          depth: typeof input.depth === 'number' ? input.depth : undefined,
        });
        const data = impactData(result);
        const coverage = data.coverage as
          | { styleFiles?: number; styleResolved?: number; styleUnresolved?: number }
          | null
          | undefined;
        return {
          ...data,
          command: 'impact',
          styleCoverage: {
            filesDiscovered: coverage?.styleFiles ?? 0,
            edgesResolved: coverage?.styleResolved ?? 0,
            edgesUnresolved: coverage?.styleUnresolved ?? 0,
          },
        };
      });
    },
  );

  server.registerTool(
    'context',
    {
      title: 'Task context',
      description:
        'Layered context for a task or target: summary, relations and an optional source excerpt. Supports cursor paging.',
      inputSchema: z.object({
        task: boundedString(INPUT_LIMITS.task ?? 8192).optional(),
        target: boundedString(INPUT_LIMITS.target ?? 4096).optional(),
        symbol: boundedString(INPUT_LIMITS.symbol ?? 4096).optional(),
        depth: z.number().int().min(1).max(10).optional(),
        cursor: boundedString(INPUT_LIMITS.cursor ?? 16384).optional(),
        contextLines: z.number().int().min(0).max(400).optional(),
        root: rootSchema,
        roots: rootsSchema,
        format: formatSchema,
      }),
      outputSchema: envelopeOutput,
    },
    async (raw) => {
      const args = asRow(raw);
      return invoke(runtime, 'context', args, async (input) => {
        const scope = scopeOf(await resolveScope(runtime, input));
        const packet = await runContext({
          projectRoot: runtime.projectRoot,
          cwd: runtime.cwd,
          rootId: scope.rootId,
          roots: scope.roots,
          trustConfig: runtime.options.trustConfig === true,
          task: typeof input.task === 'string' ? input.task : null,
          target: typeof input.target === 'string' ? input.target : null,
          symbol: typeof input.symbol === 'string' ? input.symbol : null,
          depth: typeof input.depth === 'number' ? input.depth : undefined,
          cursor: typeof input.cursor === 'string' ? input.cursor : null,
          contextLines: typeof input.contextLines === 'number' ? input.contextLines : undefined,
        });
        return { ...packet, command: 'context', counts: contextCounts({ ...packet }) };
      });
    },
  );

  if (!options.readOnly) {
    server.registerTool(
      'refresh',
      {
        title: 'Incremental refresh',
        description:
          'Incrementally refresh the index. The only writable tool; writes only .nexus/. Refuses full rebuilds and more than 200 changed files.',
        inputSchema: z.object({
          mode: boundedString(INPUT_LIMITS.mode ?? 32)
            .optional()
            .describe('incremental only; other values are rejected'),
          timeoutMs: z.number().int().min(1000).max(120_000).optional(),
          root: rootSchema,
          roots: rootsSchema,
          format: formatSchema,
        }),
        outputSchema: refreshOutput,
      },
      async (raw) => {
        const args = asRow(raw);
        return invoke(runtime, 'refresh', args, async (input) => {
          const result = await refreshIndex(runtime, {
            root: typeof input.root === 'string' ? input.root : undefined,
            roots: refreshRootsInput(input.roots),
            mode: typeof input.mode === 'string' ? input.mode : undefined,
            timeoutMs: typeof input.timeoutMs === 'number' ? input.timeoutMs : undefined,
            onProgress: (event) => {
              // Progress goes to stderr only; stdout is the protocol channel.
              process.stderr.write(`[refresh] ${event.message}\n`);
            },
          });
          return {
            ...result,
            command: 'refresh',
            notes: result.notes,
          };
        });
      },
    );
  }
}

export type { McpFormat };
