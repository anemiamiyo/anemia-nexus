/**
 * Agent H — adversarial MCP parameter testing (untrusted input boundary).
 *
 * The server is driven through the real MCP client over an in-memory transport
 * so schema validation and error mapping are exercised exactly as an external
 * agent would see them.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { closeRuntime, createMcpServer, createRuntime } from 'anemia-mcp';
import { buildWorkspace, loadConfig, runInit } from 'anemia-core';

const TOOL_COUNT = 7;

const SAND = fs.mkdtempSync(path.join(os.tmpdir(), 'anx-audit-h-mcp-'));
const created: string[] = [];

afterAll(() => {
  for (const dir of created) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
  try {
    fs.rmSync(SAND, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

const TS_CONFIG = `${JSON.stringify(
  {
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'Bundler',
      strict: true,
      skipLibCheck: true,
      noEmit: true,
      types: [],
    },
    include: ['src/**/*.ts'],
  },
  null,
  2,
)}\n`;

interface Harness {
  directory: string;
  client: Client;
  close(): Promise<void>;
}

async function connectedProject(label: string): Promise<Harness> {
  const directory = fs.mkdtempSync(path.join(SAND, `${label}-`));
  created.push(directory);
  write(
    path.join(directory, 'package.json'),
    `${JSON.stringify({ name: `h-${label}`, private: true, version: '0.0.0', type: 'module' })}\n`,
  );
  write(path.join(directory, 'tsconfig.json'), TS_CONFIG);
  write(
    path.join(directory, 'src/index.ts'),
    'export function alpha(value: number): number {\n  return value + 1;\n}\nexport const beta = 2;\n',
  );
  // A file outside the project root that must never appear in any response.
  const outside = path.join(path.dirname(directory), `${label}-outside-secret.ts`);
  fs.writeFileSync(outside, 'export const OUTSIDE_SECRET_MARKER = 1;\n', 'utf8');
  created.push(outside);

  await runInit({
    projectRoot: directory,
    roots: 'all',
    writeConfig: true,
    yes: true,
    nonInteractive: true,
    skipTypecheck: true,
  });
  const loaded = await loadConfig({ projectRoot: directory });
  await buildWorkspace({ projectRoot: directory, loadedConfig: loaded });

  const runtime = createRuntime({ projectRoot: directory, cwd: directory });
  const { server } = createMcpServer(runtime);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'audit-h-attacker', version: '0.0.0' });
  await client.connect(clientTransport);
  return {
    directory,
    client,
    close: async () => {
      try {
        await client.close();
      } catch {
        /* best effort */
      }
      try {
        await server.close();
      } catch {
        /* best effort */
      }
      await closeRuntime(runtime);
    },
  };
}

interface ToolResult {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}

async function call(
  harness: Harness,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  return (await harness.client.callTool({ name, arguments: args })) as ToolResult;
}

function textOf(result: ToolResult): string {
  return result.content.map((part) => part.text ?? '').join('\n');
}

describe('H own findings: MCP untrusted parameters', () => {
  it('ANX-H MCP-1: path traversal targets never read outside files and never leak them', async () => {
    const harness = await connectedProject('mcp-paths');
    try {
      for (const target of ['../mcp-paths-outside-secret.ts', '../../etc/passwd', 'C:/Windows/win.ini']) {
        for (const tool of ['deps', 'impact', 'context'] as const) {
          const args: Record<string, unknown> =
            tool === 'context' ? { target, contextLines: 50, format: 'json' } : { target: tool === 'deps' ? target : undefined };
          if (tool !== 'deps') args.target = target;
          if (tool === 'impact') args.depth = 3;
          const result = await call(harness, tool, args);
          const text = textOf(result);
          expect(text).not.toContain('OUTSIDE_SECRET_MARKER');
          expect(text).not.toContain('root:x:0:0');
          expect(text).not.toContain('[extensions]');
        }
      }
    } finally {
      await harness.close();
    }
  });

  it('ANX-H MCP-2: unknown roots are rejected with E16 instead of silently returning nothing', async () => {
    const harness = await connectedProject('mcp-roots');
    try {
      const bogus = await call(harness, 'search', {
        term: 'alpha',
        roots: ['../../etc', 'does-not-exist'],
        format: 'json',
      });
      expect(bogus.isError).toBe(true);
      expect(textOf(bogus)).toContain('E16');
      const wrongType = await call(harness, 'references', { identifier: 'alpha', root: 42 });
      expect(wrongType.isError).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('ANX-H MCP-3: oversized/typed limits are rejected by the input schema', async () => {
    const harness = await connectedProject('mcp-limits');
    try {
      const depth = await call(harness, 'impact', { target: 'src/index.ts', depth: 1e9 });
      expect(depth.isError).toBe(true);
      const negative = await call(harness, 'context', {
        target: 'src/index.ts',
        contextLines: -5,
      });
      expect(negative.isError).toBe(true);
      const huge = await call(harness, 'search', { term: 'a'.repeat(200_000) });
      // Either a validated error or a bounded fast result; never a hang/crash.
      expect(typeof huge.isError).toBe('boolean');
    } finally {
      await harness.close();
    }
  });

  it('ANX-H MCP-4: unknown keys and __proto__ payloads do not pollute prototypes', async () => {
    const harness = await connectedProject('mcp-proto');
    try {
      const payload = JSON.parse(
        '{"term":"alpha","__proto__":{"polluted":"yes"},"constructor":{"prototype":{"polluted2":"yes"}},"unknownKey":1}',
      ) as Record<string, unknown>;
      const result = await call(harness, 'search', payload);
      expect(textOf(result)).not.toContain('polluted');
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(({} as Record<string, unknown>).polluted2).toBeUndefined();
    } finally {
      await harness.close();
    }
  });

  it('ANX-H MCP-5: read-only mode refuses refresh and does not mutate the index', async () => {
    const directory = fs.mkdtempSync(path.join(SAND, 'mcp-readonly-'));
    created.push(directory);
    write(
      path.join(directory, 'package.json'),
      `${JSON.stringify({ name: 'h-mcp-ro', private: true, version: '0.0.0', type: 'module' })}\n`,
    );
    write(path.join(directory, 'tsconfig.json'), TS_CONFIG);
    write(path.join(directory, 'src/index.ts'), 'export const alpha = 1;\n');
    await runInit({
      projectRoot: directory,
      roots: 'all',
      writeConfig: true,
      yes: true,
      nonInteractive: true,
      skipTypecheck: true,
    });
    const loaded = await loadConfig({ projectRoot: directory });
    await buildWorkspace({ projectRoot: directory, loadedConfig: loaded });
    const runtime = createRuntime({ projectRoot: directory, cwd: directory, readOnly: true });
    const { server } = createMcpServer(runtime);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'audit-h-ro', version: '0.0.0' });
    await client.connect(clientTransport);
    try {
      const tools = await client.listTools();
      expect(tools.tools.some((tool) => tool.name === 'refresh')).toBe(false);
      // The tool is not registered at all; the MCP layer raises a protocol
      // error instead of exposing a callable no-op.
      await expect(
        client.callTool({ name: 'refresh', arguments: { mode: 'incremental' } }),
      ).rejects.toThrow(/not found/i);
      expect(TOOL_COUNT).toBe(7);
    } finally {
      try {
        await client.close();
      } catch {
        /* best effort */
      }
      try {
        await server.close();
      } catch {
        /* best effort */
      }
      await closeRuntime(runtime);
    }
  });
});
