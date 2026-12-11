import path from 'node:path';

import type { NexusError } from 'anemia-core';

export type McpFormat = 'lines' | 'json';

export interface FormatDecision {
  format: McpFormat;
  fallback: boolean;
  reason: string | null;
}

/**
 * 14.1.5: only lines/json exist. The SDK validates input before the handler,
 * so `format` is declared as a plain string and coerced here. Unknown values
 * never throw and never become isError — they fall back to lines.
 */
export function resolveFormat(value: unknown): FormatDecision {
  if (value === undefined || value === null || value === '') {
    return {
      format: 'lines',
      fallback: true,
      reason: 'missing-format: server default is lines',
    };
  }
  if (value === 'lines' || value === 'json') {
    return { format: value, fallback: false, reason: null };
  }
  return {
    format: 'lines',
    fallback: true,
    reason: `unknown-format: ${String(value)}`,
  };
}

type Row = Record<string, unknown>;

export interface SanitizeOptions {
  /**
   * Escape newlines as the two characters `\n`. Used for every field that is
   * rendered on one compact line so untrusted input cannot forge extra
   * envelope/evidence lines (ANX-F02).
   */
  singleLine?: boolean;
}

// eslint-disable-next-line no-control-regex -- ANSI SGR/OSC stripping requires matching ESC/BEL bytes
const OSC_SEQUENCE = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
// eslint-disable-next-line no-control-regex -- ANSI CSI stripping requires matching ESC bytes
const CSI_SEQUENCE = /\u001b\[[0-?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex -- stray ESC stripping
const OTHER_ESC_SEQUENCE = /\u001b(?:[ -/]*[@-~])?/g;
/** C0 controls except LF, plus DEL and C1 controls. */
// eslint-disable-next-line no-control-regex -- C0/C1 control stripping is the point of the sanitizer
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

/**
 * ANX-F02: every string that reaches `content[].text` goes through this
 * filter. It removes ANSI/ESC sequences (CSI, OSC and other ESC forms) and
 * remaining C0/C1 controls, normalizes CRLF/CR to LF, and can escape newlines
 * for single-line fields. The compact text track must never contain a raw
 * 0x1B (docs/15 §15 header, docs/20 #35) and must never let an untrusted
 * string open a new evidence line.
 */
export function sanitizeText(value: string, options: SanitizeOptions = {}): string {
  let cleaned = value.replace(/\r\n?/g, '\n');
  cleaned = cleaned.replace(OSC_SEQUENCE, '');
  cleaned = cleaned.replace(CSI_SEQUENCE, '');
  cleaned = cleaned.replace(OTHER_ESC_SEQUENCE, '');
  cleaned = cleaned.replace(CONTROL_CHARS, '');
  cleaned = cleaned.replace(/\t/g, ' ');
  if (options.singleLine === true) cleaned = cleaned.replace(/\n/g, '\\n');
  return cleaned;
}

function record(value: unknown): Row | null {
  return typeof value === 'object' && value !== null ? (value as Row) : null;
}

function text(value: unknown, fallback = '-'): string {
  if (typeof value === 'string') return sanitizeText(value, { singleLine: true });
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null || value === undefined) {
    return sanitizeText(fallback, { singleLine: true });
  }
  return sanitizeText(JSON.stringify(value), { singleLine: true });
}

function textList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const entries = value.map((entry) => sanitizeText(String(entry), { singleLine: true }));
  return [...new Set(entries)].filter((entry) => entry !== '');
}

/**
 * 22.2 #5: every response starts with the current mode and the degraded list
 * so a syntax-only/scoped degradation is never hidden (ANX-F09).
 */
function modeLine(data: Row): string {
  return `mode ${text(data.mode, 'normal')} degraded=[${textList(data.degraded).join(',')}]`;
}

function itemsOf(data: Row, key = 'items'): Row[] {
  const value = data[key];
  if (!Array.isArray(value)) return [];
  return value.map((entry) => record(entry)).filter((entry): entry is Row => entry !== null);
}

function countsLine(data: Row): string {
  const counts = record(data.counts) ?? {};
  const parts = [
    'total',
    'returned',
    'certain',
    'heuristic',
    'dynamicUnresolved',
    'partial',
    'symbols',
    'files',
  ]
    .filter((key) => typeof counts[key] === 'number')
    .map((key) => `${key}=${String(counts[key])}`);
  return parts.length === 0 ? '' : `counts ${parts.join(' ')}`;
}

function coverageLine(data: Row): string {
  const coverage = record(data.coverage);
  if (coverage === null) return '';
  const parts = [
    'filesCovered',
    'filesIgnored',
    'filesFailed',
    'resolved',
    'unresolved',
    'unmapped',
  ]
    .filter((key) => typeof coverage[key] === 'number')
    .map((key) => `${key}=${String(coverage[key])}`);
  return parts.length === 0 ? '' : `coverage ${parts.join(' ')}`;
}

function envelopeLines(data: Row): string[] {
  const lines: string[] = [modeLine(data)];
  const counts = countsLine(data);
  if (counts !== '') lines.push(counts);
  const coverage = coverageLine(data);
  if (coverage !== '') lines.push(coverage);
  lines.push(
    `staleness=${text(data.staleness, 'unknown')} buildFingerprint=${text(
      typeof data.buildFingerprint === 'string' ? data.buildFingerprint.slice(0, 12) : null,
      '-',
    )} truncated=${text(data.truncated, 'false')} nextCursor=${text(data.nextCursor, 'null')}`,
  );
  const notes = Array.isArray(data.notes) ? data.notes : [];
  for (const note of notes) lines.push(`note ${text(note, '')}`);
  return lines;
}

function statusLines(data: Row): string[] {
  const lines: string[] = [];
  lines.push(`state ${text(data.state, 'uninitialized')} staleness ${text(data.staleness)}`);
  lines.push(
    `rootId ${text(data.rootId, '-')} activeRoot ${text(data.activeRoot, '-')} buildFingerprint ${text(data.buildFingerprint, '-')}`,
  );
  const capabilities = record(data.capabilities) ?? {};
  lines.push(
    `capabilities styleDependency=${text(capabilities.styleDependency)} mcpFormats=${text(capabilities.mcpFormats)} relationClasses=${text(capabilities.relationClasses)}`,
  );
  const self = record(data.self) ?? {};
  lines.push(
    `self package=${text(self.packageName)} version=${text(self.serverVersion)} node=${text(self.nodeVersion)} projectRoot=${text(self.projectRoot)} binary=${text(self.binaryPath)}`,
  );
  for (const root of itemsOf(data, 'roots')) {
    lines.push(
      `root ${text(root.rootId)} ${text(root.rootPath)} ${text(root.state)}/${text(root.staleness)} files=${text(root.files)} symbols=${text(root.symbols)} refs=${text(root.references)} build=${text(root.buildFingerprintPrefix)}`,
    );
  }
  const integrity = record(data.lastIntegrityCheck);
  if (integrity !== null) {
    lines.push(`lastIntegrityCheck result=${text(integrity.result)} at=${text(integrity.at)}`);
  }
  const bootstrap = record(data.bootstrap);
  if (bootstrap !== null) {
    lines.push(
      `bootstrap state=${text(bootstrap.state)} message=${text(bootstrap.message)} percent=${text(bootstrap.percent, 'null')}`,
    );
  }
  const guidance = Array.isArray(data.guidance) ? data.guidance : [];
  for (const step of guidance) lines.push(`next ${String(step)}`);
  return lines;
}

function symbolLines(data: Row): string[] {
  const lines: string[] = [];
  const symbols = itemsOf(data, 'items');
  const single = record(data.symbol);
  const all = single !== null && symbols.length === 0 ? [single] : symbols;
  for (const item of all) {
    lines.push(
      `${text(item.path)}:${text(item.startLine)}:${text(item.startCol)}  ${text(item.kind)}  ${text(item.symbolId)}  ${text(item.nameChain)}  ${text(item.identityConfidence)}  ${text(item.surface)}`,
    );
  }
  return lines;
}

function fileLines(data: Row): string[] {
  return itemsOf(data, 'files').map(
    (item) =>
      `file ${text(item.path)}  ${text(item.language)}  ${text(item.match)}  score=${text(item.score)}`,
  );
}

function referenceLines(data: Row): string[] {
  return itemsOf(data).map((item) => {
    const relationClass = text(item.relationClass, 'certain');
    const prefix =
      relationClass === 'dynamic-unresolved' ? '!' : relationClass === 'heuristic' ? '?' : ' ';
    return `${prefix}${text(item.path)}:${text(item.line)}:${text(item.col)}  ${text(item.kind)}  ${text(item.symbolId)}  ${text(item.reason)}  ${relationClass}  ${text(item.confidence)}`;
  });
}

function depsLines(data: Row): string[] {
  const lines: string[] = [];
  for (const item of itemsOf(data)) {
    const kind = text(item.kind, 'dependency');
    if (kind === 'call') {
      lines.push(
        `call ${text(item.sourceFile)}:${text(item.line)}:${text(item.col)} ${text(item.callerName)} -> ${text(item.calleeName, text(item.calleeSymbolId, '<unresolved>'))} ${text(item.relationClass)} ${text(item.confidence)}`,
      );
      continue;
    }
    lines.push(
      `${kind} ${text(item.sourceFile)}:${text(item.line)}:${text(item.col)} -> ${text(item.targetFile, text(item.specifier))} ${text(item.depType)} ${text(item.relationClass)} ${text(item.confidence)}`,
    );
  }
  const architecture = record(data.architecture);
  if (architecture !== null) {
    lines.push(
      `architecture modules=${Array.isArray(architecture.modules) ? architecture.modules.length : 0} violations=${Array.isArray(architecture.violations) ? architecture.violations.length : 0}`,
    );
  }
  const blindSpots = Array.isArray(data.blindSpots) ? data.blindSpots : [];
  for (const entry of blindSpots) {
    const spot = record(entry);
    if (spot === null) continue;
    lines.push(
      `blindSpot ${text(spot.category)}/${text(spot.missReason)} files=${text(spot.affectedFiles)} hint=${text(spot.manualCheckHint)}`,
    );
  }
  return lines;
}

function impactLines(data: Row): string[] {
  const lines: string[] = [];
  const risk = record(data.risk) ?? {};
  const target = record(data.target) ?? {};
  lines.push(
    `risk ${text(risk.level, 'Low')} target ${text(target.kind, 'file')} ${text(target.filePath, text(target.name, '-'))} fanout=${text(data.impactFanout)}`,
  );
  const direct = record(data.direct) ?? {};
  const indirect = record(data.indirect) ?? {};
  lines.push(
    `direct=${text(direct.count)} indirect=${text(indirect.count)} depth=${text(indirect.depth)}`,
  );
  for (const item of itemsOf(direct, 'items')) {
    lines.push(
      `direct ${text(item.path)}:${text(item.line)}:${text(item.col)} ${text(item.name, text(item.symbolId))} ${text(item.reason)} ${text(item.relationClass)}`,
    );
  }
  for (const item of itemsOf(indirect, 'items')) {
    lines.push(
      `indirect ${text(item.path)}:${text(item.line)}:${text(item.col)} ${text(item.name, text(item.symbolId))} ${text(item.reason)} ${text(item.relationClass)}`,
    );
  }
  const tests = record(data.tests) ?? {};
  const related = Array.isArray(tests.related) ? tests.related : [];
  for (const entry of related) {
    const item = record(entry);
    if (item === null) continue;
    lines.push(`test ${text(item.testFile)}:${text(item.line)}`);
  }
  const blindSpots = Array.isArray(data.blindSpots) ? data.blindSpots : [];
  for (const entry of blindSpots) {
    const spot = record(entry);
    if (spot === null) continue;
    lines.push(
      `blindSpot ${text(spot.category)}/${text(spot.missReason)} files=${text(spot.affectedFiles)}`,
    );
  }
  return lines;
}

function contextLines(data: Row): string[] {
  const lines: string[] = [];
  const layers = record(data.layers) ?? {};
  for (const layer of ['summary', 'relations', 'source'] as const) {
    const items = Array.isArray(layers[layer]) ? (layers[layer] as unknown[]) : [];
    if (items.length === 0) continue;
    lines.push(`layer ${layer} items=${items.length}`);
    for (const entry of items) {
      const item = record(entry);
      if (item === null) continue;
      lines.push(
        `  ${text(item.kind)} ${text(item.path)}:${text(item.line)} ${text(item.symbolId)} ${text(item.name)} ${text(item.reason)} ${text(item.relationClass)}`,
      );
      if (typeof item.excerpt === 'string') {
        // Source text comes from the analysed repository and is untrusted:
        // normalize CRLF, strip ANSI/controls, then keep one evidence line per
        // excerpt line with a fixed `    | ` prefix (ANX-F02).
        for (const excerptLine of sanitizeText(item.excerpt).split('\n')) {
          lines.push(`    | ${sanitizeText(excerptLine, { singleLine: true })}`);
        }
      }
    }
  }
  return lines;
}

function similarLines(data: Row): string[] {
  const lines: string[] = [];
  const target = record(data.target);
  if (target !== null) {
    lines.push(
      `target ${text(target.path)}:${text(target.line)}:${text(target.col)} ${text(target.symbolId)} ${text(target.nameChain)}`,
    );
  }
  lines.push(
    `rules=${text(data.rulesVersion)} noSimilarFound=${text(data.noSimilarFound)} scope=${text(data.scope)}`,
  );
  const candidates = Array.isArray(data.candidates) ? data.candidates : [];
  for (const entry of candidates) {
    const candidate = record(entry);
    if (candidate === null) continue;
    const symbol = record(candidate.candidate) ?? {};
    const location = record(candidate.location) ?? {};
    lines.push(
      `${text(location.path)}:${text(location.line)}:${text(location.col)} ${text(symbol.symbolId)} ${text(symbol.name)} score=${text(candidate.score)} ${text(candidate.suggestion)}`,
    );
  }
  return lines;
}

function refreshLines(data: Row): string[] {
  return [
    `refresh changed=${text(data.changed)} filesUpdated=${text(data.filesUpdated)} noop=${text(data.noop, 'false')} indexMutation=${text(data.indexMutation, 'true')} buildFingerprint=${text(data.buildFingerprint)} staleness=${text(data.staleness)} degraded=${text(data.degraded)}`,
  ];
}

/** Compact text track for the MCP `content` field. No ANSI, no absolute paths. */
export function renderCompact(tool: string, data: Row): string {
  // 22.2 #5: the mode/degraded line is the first line of every response.
  const envelope = envelopeLines(data);
  const header = envelope[0] ?? modeLine({});
  const envelopeTail = envelope.slice(1);
  const body: string[] = [];
  switch (tool) {
    case 'status':
      body.push(...statusLines(data));
      break;
    case 'symbol':
      body.push(...symbolLines(data));
      break;
    case 'references':
      body.push(...referenceLines(data));
      break;
    case 'search':
      body.push(...symbolLines(data));
      body.push(...fileLines(data));
      break;
    case 'deps':
      body.push(...depsLines(data));
      break;
    case 'impact':
      body.push(...impactLines(data));
      break;
    case 'context':
      body.push(...contextLines(data));
      break;
    case 'similar':
      body.push(...similarLines(data));
      break;
    case 'refresh':
      body.push(...refreshLines(data));
      break;
    default:
      body.push(JSON.stringify(data));
      break;
  }
  return [header, ...body, ...envelopeTail].join('\n');
}

/**
 * ANX-F16: the compact text track has a soft budget. Oversized responses are
 * never silently cut: the remaining marker states how many characters were
 * omitted and that `structuredContent` remains complete (docs/15 §15.3).
 */
export const MAX_CONTENT_CHARS = 256 * 1024;

export interface ContentBudgetResult {
  text: string;
  truncated: boolean;
  originalChars: number;
  returnedChars: number;
}

export function applyContentBudget(
  value: string,
  maxChars: number = MAX_CONTENT_CHARS,
): ContentBudgetResult {
  if (value.length <= maxChars) {
    return {
      text: value,
      truncated: false,
      originalChars: value.length,
      returnedChars: value.length,
    };
  }
  const marker = `\nnote content budget: ${value.length - maxChars} character(s) omitted from the compact text track; structuredContent remains complete`;
  const hardLimit = Math.max(0, maxChars - marker.length - 8);
  const head = value.slice(0, hardLimit);
  const lastNewline = head.lastIndexOf('\n');
  const body = lastNewline > 0 ? head.slice(0, lastNewline) : head;
  const budgeted = `${body}${marker}`;
  return {
    text: budgeted,
    truncated: true,
    originalChars: value.length,
    returnedChars: budgeted.length,
  };
}

function relativeFile(projectRoot: string, file: string | null): string | null {
  if (file === null || file === '') return null;
  const absolute = path.resolve(projectRoot, file);
  const relative = path.relative(projectRoot, absolute);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return path.basename(file);
  return relative.replaceAll('\\', '/');
}

/**
 * 16.4: four-line human layer, machine layer on the JSON track. Errors are
 * returned as `isError: true` content, never thrown into the protocol.
 * Untrusted values (identifier/root/reason) are sanitized before they are
 * concatenated so a newline cannot forge another error/evidence line (ANX-F02).
 */
export function renderErrorText(error: NexusError, format: McpFormat, projectRoot: string): string {
  const file = relativeFile(projectRoot, error.file);
  if (format === 'json') {
    return JSON.stringify({
      code: error.code,
      category: error.category,
      severity: error.severity,
      message: error.message,
      reason: error.reason,
      file,
      suggestion: error.suggestion,
      evidence: error.evidence,
      coverage: null,
    });
  }
  // 14.0 channel discipline: MCP clients must never be told to run the CLI.
  // Route every `nex ...` remedy to the human/CI operator instead.
  const suggestion =
    error.suggestion === ''
      ? 'Ask the human/CI operator to run `nex doctor` for diagnostics before retrying.'
      : error.suggestion;
  const safeSuggestion = sanitizeText(suggestion, { singleLine: true });
  const command = safeSuggestion.includes('nex ')
    ? `Ask the human/CI operator to run: ${safeSuggestion} (terminal only; MCP clients must not execute CLI commands).`
    : `Stop and report this to the human/CI operator: ${safeSuggestion}`;
  const prerequisites = `Node ${process.versions.node} (requires >=22.16.0); configuration: .nexus/nexus.config.json; git and tsconfig are checked by \`nex init\`.`;
  const pitfalls =
    'If a command name collides with another package, use the fallback command `anex`; an unapproved TypeScript config is never executed.';
  const conclusion = `${sanitizeText(error.message, { singleLine: true })} — ${sanitizeText(
    error.reason,
    { singleLine: true },
  )} (${sanitizeText(error.code, { singleLine: true })})`;
  return [conclusion, command, prerequisites, pitfalls].join('\n');
}
