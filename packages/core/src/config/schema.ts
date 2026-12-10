import { z } from 'zod';

import { commandSafetyReason } from './command-safety.js';

const safeRelativePattern = z
  .string()
  .min(1)
  .refine((value) => !value.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(value), {
    message: 'must be a project-relative pattern, not an absolute path',
  })
  .refine((value) => !value.split(/[\\/]/).includes('..'), {
    message: 'must not contain ".." path segments',
  });

export const ignoreSchema = z.strictObject({
  dirs: z.array(safeRelativePattern).default([]),
  files: z.array(safeRelativePattern).default([]),
  globs: z.array(safeRelativePattern).default([]),
  include: z.array(safeRelativePattern).default([]),
  modes: z.array(z.enum(['build', 'update', 'watch'])).default(['build', 'update', 'watch']),
  pruneWatcher: z.boolean().default(true),
});

export const budgetsSchema = z.strictObject({
  maxTokens: z.number().int().positive().default(8000),
  maxFiles: z.number().int().positive().default(200),
});

/**
 * `auto` (the default) lets the global scheduler derive parallelism from
 * currently available memory, CPU and the root count. A number is a
 * backward-compatible explicit upper bound; `1` therefore still means "build
 * roots serially", while `--serial` always wins over both forms.
 */
export const concurrencySchema = z
  .union([z.literal('auto'), z.number().int().positive().max(32)])
  .default('auto');

/**
 * Global Resource Coordinator limits (docs/05-data-model.md 5.10.3).
 * `maxMemoryMB` is optional: when absent the budget is derived from currently
 * available memory (Phase 07 decision D3). An explicit value still caps it.
 * `concurrency` is an upper bound, further capped by memory, CPU and root count.
 */
export const resourcesSchema = z.strictObject({
  maxMemoryMB: z.number().int().positive().max(32768).optional(),
  concurrency: concurrencySchema,
});

export const outputSchema = z.strictObject({
  format: z.enum(['auto', 'pretty', 'lines', 'json', 'markdown']).default('auto'),
  color: z.enum(['auto', 'always', 'never']).default('auto'),
  width: z.number().int().positive().default(120),
  pager: z.enum(['auto', 'off']).default('auto'),
});

export const defaultsSchema = z.strictObject({
  ignore: ignoreSchema.default(() => ignoreSchema.parse({})),
  budgets: budgetsSchema.default(() => budgetsSchema.parse({})),
  resources: resourcesSchema.default(() => resourcesSchema.parse({})),
  output: outputSchema.default(() => outputSchema.parse({})),
});

export const workspacesSchema = z.strictObject({
  mode: z.enum(['prompt', 'all']).default('prompt'),
  roots: z.array(z.string().min(1)).default([]),
  exclude: z.array(safeRelativePattern).default([]),
  followTsReferences: z.boolean().default(false),
});

export const surfaceManualSchema = z
  .strictObject({
    symbolId: z.string().min(1).optional(),
    nameChain: z.string().min(1).optional(),
    name: z.string().min(1).optional(),
    exposure: z.enum(['public', 'internal']),
    reason: z.string().max(500).optional(),
  })
  .refine(
    (value) =>
      value.symbolId !== undefined || value.nameChain !== undefined || value.name !== undefined,
    { message: 'manual override requires symbolId, nameChain or name' },
  );

export const surfaceSchema = z.strictObject({
  entries: z.array(safeRelativePattern).default([]),
  manual: z.array(surfaceManualSchema).default([]),
  baselinePath: safeRelativePattern.default('nexus.baseline.json'),
});

export const rootOverrideSchema = z.strictObject({
  ignore: ignoreSchema.partial().optional(),
  budgets: budgetsSchema.partial().optional(),
  resources: resourcesSchema.partial().optional(),
  output: outputSchema.partial().optional(),
  include: z.array(safeRelativePattern).optional(),
  surface: surfaceSchema.partial().optional(),
});

export const styleSchema = z.strictObject({
  aliases: z.record(z.string(), z.string()).default({}),
  extensions: z.array(z.enum(['.css', '.scss', '.less'])).default(['.css', '.scss', '.less']),
  html: z.boolean().default(false),
});

export const vueSchema = z.strictObject({
  typeResolver: z.string().min(1).nullable().default(null),
});

/**
 * Explicit architecture modules (docs/24-implementation-status.md 24.2).
 * No directory-name inference: a file belongs to a module only when an
 * explicit include pattern matches it.
 */
export const architectureModuleSchema = z.strictObject({
  name: z.string().min(1).max(120),
  include: z.array(safeRelativePattern).min(1),
  allow: z.array(z.string().min(1)).optional(),
});

export const architectureSchema = z.strictObject({
  modules: z.array(architectureModuleSchema).default([]),
});

export const commandSchema = z.strictObject({
  id: z.string().min(1),
  cmd: z.string().min(1),
  args: z.array(z.string()).default([]),
  cwd: safeRelativePattern.default('.'),
  timeoutMs: z.number().int().positive().max(600_000).default(60_000),
});

/**
 * Experimental switches (all default off). `experimental.fileFastPath` is the
 * supported opt-in for the narrow file fast path; the internal
 * `NEXUS_FILE_FASTPATH=1` environment variable keeps working for probes and
 * tests. Enabling it changes the root `configHash`, so the first `update` after
 * the change does one full rebuild before the fast path can apply.
 */
export const experimentalSchema = z.strictObject({
  fileFastPath: z.boolean().default(false),
});

export const commandsSchema = z
  .strictObject({
    allow: z.array(commandSchema).default([]),
  })
  .superRefine((value, context) => {
    for (const [index, command] of value.allow.entries()) {
      const reason = commandSafetyReason(command);
      if (reason !== null) {
        context.addIssue({
          code: 'custom',
          path: ['allow', index],
          message: `commands.allow[${index}]: ${reason}`,
        });
      }
    }
  });

export const configSchema = z.strictObject({
  configVersion: z.literal(1),
  defaults: defaultsSchema.default(() => defaultsSchema.parse({})),
  workspaces: workspacesSchema.default(() => workspacesSchema.parse({})),
  roots: z.record(z.string(), rootOverrideSchema).default({}),
  style: styleSchema.default(() => styleSchema.parse({})),
  architecture: architectureSchema.default(() => architectureSchema.parse({})),
  surface: surfaceSchema.default(() => surfaceSchema.parse({})),
  vue: vueSchema.default(() => vueSchema.parse({})),
  experimental: experimentalSchema.default(() => experimentalSchema.parse({})),
  commands: commandsSchema.default(() => commandsSchema.parse({})),
});

export type NexusConfig = z.infer<typeof configSchema>;
export type IgnoreConfig = z.infer<typeof ignoreSchema>;
export type BudgetsConfig = z.infer<typeof budgetsSchema>;
export type ResourcesConfig = z.infer<typeof resourcesSchema>;
export type ConcurrencyConfig = z.infer<typeof concurrencySchema>;
export type OutputConfig = z.infer<typeof outputSchema>;
export type SurfaceConfig = z.infer<typeof surfaceSchema>;
export type SurfaceManualConfig = z.infer<typeof surfaceManualSchema>;
export type ArchitectureConfig = z.infer<typeof architectureSchema>;
export type ArchitectureModuleConfig = z.infer<typeof architectureModuleSchema>;
export type WorkspacesConfig = z.infer<typeof workspacesSchema>;
export type CommandConfig = z.infer<typeof commandSchema>;
export type ExperimentalConfig = z.infer<typeof experimentalSchema>;
export type RootOverride = z.infer<typeof rootOverrideSchema>;

export const DEFAULT_CONFIG: NexusConfig = configSchema.parse({ configVersion: 1 });
