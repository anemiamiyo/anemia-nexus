import { defineConfig } from 'tsup';

/**
 * anemia-cli build: an executable entry (`main.ts`, shebang + bin) and a
 * side-effect-free library entry (`index.ts`) so `import('anemia-cli')` never
 * runs the CLI (ANX-G01). The core libraries stay external so the CLI and the
 * MCP server share one implementation.
 */
export default defineConfig({
  entry: ['src/index.ts', 'src/main.ts'],
  format: ['esm'],
  target: 'node20',
  platform: 'node',
  dts: true,
  clean: true,
  sourcemap: false,
  // Splitting keeps `./cli.js` in a separate chunk so the entry body can
  // install the SQLite warning filter and EPIPE guard before the chunk (and
  // therefore anemia-core / node:sqlite) is evaluated (ANX-E20/G07).
  splitting: true,
  treeshake: true,
  banner: { js: '#!/usr/bin/env node' },
  removeNodeProtocol: false,
  external: [
    'node:child_process',
    'node:crypto',
    'node:fs',
    'node:module',
    'node:path',
    'node:readline/promises',
    'node:sqlite',
    'node:url',
    'node:util',
    'anemia-core',
    'anemia-mcp',
    'commander',
  ],
});
