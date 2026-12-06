/**
 * Semantic terminal styling for the pretty track.
 *
 * The `lines` / `json` / `markdown` tracks must stay byte-stable and free of
 * ANSI, so every helper here is a no-op until a color-enabled `Style` is built.
 * We emit ANSI directly instead of `util.styleText` so that an explicit
 * `--color always` keeps working in terminals whose environment sets
 * `NO_COLOR`; the decision itself is still made once in `context.ts`.
 */

const CODES = {
  reset: 0,
  bold: 1,
  dim: 2,
  red: 31,
  green: 32,
  yellow: 33,
  blue: 34,
  magenta: 35,
  cyan: 36,
  gray: 90,
} as const;

type ColorName = keyof typeof CODES;

export interface Style {
  readonly enabled: boolean;
  paint(text: string, ...formats: ColorName[]): string;
  bold(text: string): string;
  dim(text: string): string;
  path(text: string): string;
  location(pathValue: string, line: unknown, col: unknown): string;
  num(value: unknown): string;
  kind(value: string): string;
  symbol(value: string): string;
  relation(value: string): string;
  confidence(value: string): string;
  status(value: string): string;
  risk(value: string): string;
  severity(value: string): string;
  surface(value: string): string;
  fingerprint(value: string): string;
  label(value: string): string;
  value(value: string): string;
  evidence(value: string): string;
  warn(text: string): string;
  error(text: string): string;
  ok(text: string): string;
  prefix(relationClass: string): string;
}

function wrap(text: string, codes: readonly number[]): string {
  if (text === '') return text;
  return `\u001b[${codes.join(';')}m${text}\u001b[${CODES.reset}m`;
}

function disabled(): Style {
  const raw = (text: string): string => text;
  return {
    enabled: false,
    paint: raw,
    bold: raw,
    dim: raw,
    path: raw,
    location: (pathValue, line, col) => `${pathValue}:${String(line)}:${String(col)}`,
    num: (value) => String(value),
    kind: raw,
    symbol: raw,
    relation: raw,
    confidence: raw,
    status: raw,
    risk: raw,
    severity: raw,
    surface: raw,
    fingerprint: raw,
    label: raw,
    value: raw,
    evidence: raw,
    warn: raw,
    error: raw,
    ok: raw,
    prefix: (relationClass) =>
      relationClass === 'dynamic-unresolved' ? '!' : relationClass === 'heuristic' ? '?' : ' ',
  };
}

const RELATION_COLORS: Record<string, ColorName> = {
  certain: 'green',
  heuristic: 'yellow',
  'dynamic-unresolved': 'red',
};

const CONFIDENCE_COLORS: Record<string, ColorName> = {
  direct: 'green',
  typed: 'cyan',
  heuristic: 'yellow',
  unresolved: 'red',
};

const STATUS_COLORS: Record<string, ColorName> = {
  pass: 'green',
  ok: 'green',
  fresh: 'green',
  ready: 'green',
  succeeded: 'green',
  completed: 'green',
  warn: 'yellow',
  warning: 'yellow',
  dirty: 'yellow',
  indexing: 'yellow',
  skipped: 'yellow',
  partial: 'yellow',
  fail: 'red',
  failed: 'red',
  stale: 'red',
  invalid: 'red',
  timedout: 'red',
  blocked: 'red',
  uninitialized: 'gray',
  unknown: 'gray',
  internal: 'gray',
};

const RISK_COLORS: Record<string, ColorName> = {
  low: 'green',
  medium: 'yellow',
  high: 'red',
  critical: 'red',
};

const SEVERITY_COLORS: Record<string, ColorName> = {
  breaking: 'red',
  additive: 'green',
  ambiguous: 'yellow',
  internal: 'gray',
  warning: 'yellow',
};

const SURFACE_COLORS: Record<string, ColorName> = {
  public: 'green',
  internal: 'gray',
  opaque: 'yellow',
  unknown: 'gray',
};

const KIND_COLORS: Record<string, ColorName> = {
  component: 'magenta',
  class: 'blue',
  interface: 'cyan',
  type: 'cyan',
  enum: 'cyan',
  namespace: 'cyan',
  module: 'cyan',
  fn: 'blue',
  function: 'blue',
  method: 'blue',
  const: 'blue',
  var: 'blue',
  let: 'blue',
};

export function createStyle(enabled: boolean): Style {
  if (!enabled) return disabled();
  const paint = (text: string, ...formats: ColorName[]): string =>
    wrap(
      text,
      formats.map((name) => CODES[name]),
    );
  const colored = (text: string, name: ColorName | undefined): string =>
    name === undefined ? text : wrap(text, [CODES[name]]);
  return {
    enabled: true,
    paint,
    bold: (text) => paint(text, 'bold'),
    dim: (text) => paint(text, 'dim'),
    path: (text) => paint(text, 'cyan'),
    location: (pathValue, line, col) =>
      `${paint(pathValue, 'cyan')}${paint(':', 'dim')}${paint(String(line), 'yellow')}${paint(':', 'dim')}${paint(String(col), 'yellow')}`,
    num: (value) => paint(String(value), 'bold', 'yellow'),
    kind: (value) => colored(value, KIND_COLORS[value.toLowerCase()] ?? 'blue'),
    symbol: (value) => paint(value, 'gray'),
    relation: (value) => colored(value, RELATION_COLORS[value] ?? 'gray'),
    confidence: (value) => colored(value, CONFIDENCE_COLORS[value] ?? 'gray'),
    status: (value) => colored(value, STATUS_COLORS[value.toLowerCase()] ?? 'gray'),
    risk: (value) => colored(value, RISK_COLORS[value.toLowerCase()]),
    severity: (value) => colored(value, SEVERITY_COLORS[value.toLowerCase()] ?? 'gray'),
    surface: (value) => colored(value, SURFACE_COLORS[value.toLowerCase()] ?? 'gray'),
    fingerprint: (value) => paint(value, 'gray'),
    label: (value) => paint(value, 'dim'),
    value: (value) => paint(value, 'bold'),
    evidence: (value) => paint(value, 'dim'),
    warn: (text) => paint(text, 'yellow'),
    error: (text) => paint(text, 'red'),
    ok: (text) => paint(text, 'green'),
    prefix: (relationClass) => {
      if (relationClass === 'dynamic-unresolved') return paint('!', 'red', 'bold');
      if (relationClass === 'heuristic') return paint('?', 'yellow', 'bold');
      return ' ';
    },
  };
}
