/**
 * Versioned JSON Schema for `nex status --json-schema` (docs/11-cli.md 11.2 /
 * 11.4). It describes the JSON envelope that `nex status --format json`
 * emits; nested objects stay open so additive fields do not break consumers.
 */
const stringOrNull = { type: ['string', 'null'] } as const;

const counts = {
  type: 'object',
  required: ['total', 'returned', 'certain', 'heuristic', 'dynamicUnresolved', 'partial'],
  properties: {
    total: { type: 'integer', minimum: 0 },
    returned: { type: 'integer', minimum: 0 },
    certain: { type: 'integer', minimum: 0 },
    heuristic: { type: 'integer', minimum: 0 },
    dynamicUnresolved: { type: 'integer', minimum: 0 },
    partial: { type: 'integer', minimum: 0 },
  },
  additionalProperties: true,
} as const;

const coverage = {
  type: 'object',
  required: [
    'filesCovered',
    'filesSkipped',
    'filesIgnored',
    'filesFailed',
    'resolved',
    'unresolved',
    'unmapped',
    'filteredInternal',
  ],
  properties: {
    filesCovered: { type: 'integer', minimum: 0 },
    filesSkipped: { type: 'integer', minimum: 0 },
    filesIgnored: { type: 'integer', minimum: 0 },
    filesFailed: { type: 'integer', minimum: 0 },
    resolved: { type: 'integer', minimum: 0 },
    unresolved: { type: 'integer', minimum: 0 },
    unmapped: { type: 'integer', minimum: 0 },
    filteredInternal: { type: 'integer', minimum: 0 },
  },
  additionalProperties: true,
} as const;

export function statusJsonSchema(): Record<string, unknown> {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://anemia-nexus.dev/schema/status-v1.json',
    title: 'nex status output',
    description:
      'JSON envelope returned by `nex status --format json`. Additive fields are allowed; consumers must not reject unknown properties.',
    type: 'object',
    required: ['command', 'state', 'staleness', 'roots', 'counts', 'coverage', 'warnings'],
    properties: {
      command: { const: 'status' },
      state: { enum: ['ready', 'uninitialized'] },
      staleness: {
        enum: ['fresh', 'dirty', 'indexing', 'stale', 'failed', 'uninitialized'],
      },
      activeRoot: stringOrNull,
      projectRoot: { type: 'string' },
      roots: {
        type: 'array',
        items: {
          type: 'object',
          required: ['rootId', 'rootPath', 'state', 'staleness'],
          properties: {
            rootId: { type: 'string' },
            rootPath: { type: 'string' },
            packageName: stringOrNull,
            state: { enum: ['ready', 'stale', 'failed'] },
            staleness: {
              enum: ['fresh', 'dirty', 'indexing', 'stale', 'failed'],
            },
            files: { type: 'integer', minimum: 0 },
            symbols: { type: 'integer', minimum: 0 },
            references: { type: 'integer', minimum: 0 },
            dependencies: { type: 'integer', minimum: 0 },
            calls: { type: 'integer', minimum: 0 },
            tests: { type: 'integer', minimum: 0 },
            surfaceEntries: { type: 'integer', minimum: 0 },
            surfaceWarnings: { type: 'array', items: { type: 'string' } },
            surfaceOpaque: { type: 'integer', minimum: 0 },
            degraded: { type: 'array', items: { type: 'string' } },
            coverage,
          },
          additionalProperties: true,
        },
      },
      counts,
      coverage,
      capabilities: { type: 'object', additionalProperties: true },
      self: {
        type: 'object',
        required: ['serverVersion', 'packageName', 'binaryPath', 'projectRoot', 'nodeVersion'],
        properties: {
          serverVersion: { type: 'string' },
          packageName: { type: 'string' },
          binaryPath: { type: 'string' },
          projectRoot: { type: 'string' },
          nodeVersion: { type: 'string' },
        },
        additionalProperties: true,
      },
      config: { type: 'object', additionalProperties: true },
      guidance: { type: 'array', items: { type: 'string' } },
      onboarding: { type: ['object', 'null'], additionalProperties: true },
      warnings: {
        type: 'array',
        items: {
          type: 'object',
          required: ['code', 'message', 'severity'],
          properties: {
            code: { type: 'string' },
            message: { type: 'string' },
            severity: { enum: ['warning', 'error'] },
          },
          additionalProperties: true,
        },
      },
      truncated: { type: 'boolean' },
      nextCursor: stringOrNull,
      buildFingerprint: stringOrNull,
      degraded: { type: 'array', items: { type: 'string' } },
    },
    additionalProperties: true,
  };
}
