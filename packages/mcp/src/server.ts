import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

import { mcpPackageInfo } from './package-info.js';
import {
  closeRuntime,
  createRuntime,
  startBootstrap,
  startWatch,
  type McpServerOptions,
  type RuntimeState,
} from './runtime.js';
import { registerTools } from './tools.js';

export type { McpServerOptions, RuntimeState } from './runtime.js';

export interface CreatedMcpServer {
  server: McpServer;
  runtime: RuntimeState;
}

export interface StartedMcpServer {
  runtime: RuntimeState;
  close(): Promise<void>;
}

export interface StdinCloseOptions {
  /** Override for tests; production uses process.stdin. */
  stdin?: NodeJS.ReadableStream;
  /** Override for tests; production exits the process. */
  exit?: (code: number) => void;
}

/**
 * ANX-F04: the MCP stdio spec expects the server to exit when the client
 * closes stdin. serveStdio only closes the MCP Server; the RuntimeState owns
 * the fs watcher and timers, so without this hook `nex mcp --watch` would keep
 * watching and writing after the client is gone.
 */
export function attachStdinClose(
  close: () => Promise<void>,
  options: StdinCloseOptions = {},
): () => void {
  const stdin = options.stdin ?? process.stdin;
  const exit = options.exit ?? ((code: number): void => process.exit(code));
  let finished = false;
  const finish = (): void => {
    if (finished) return;
    finished = true;
    void (async () => {
      try {
        await close();
      } catch {
        // best effort: the process is leaving either way
      } finally {
        exit(0);
      }
    })();
  };
  stdin.once('end', finish);
  stdin.once('close', finish);
  return () => {
    stdin.removeListener('end', finish);
    stdin.removeListener('close', finish);
  };
}

export function createMcpServer(
  runtime: RuntimeState,
  options: { readOnly?: boolean } = {},
): CreatedMcpServer {
  const info = mcpPackageInfo();
  const server = new McpServer(
    { name: info.name, version: info.version },
    { capabilities: { tools: {} } },
  );
  registerTools(server, runtime, {
    readOnly: options.readOnly === true || runtime.options.readOnly === true,
  });
  return { server, runtime };
}

/**
 * Start the stdio MCP server. The transport is owned by serveStdio; the
 * process stays alive through stdin, so this returns once the server is
 * wired. stdout is reserved for JSON-RPC from this point on.
 */
export async function startMcpServer(options: McpServerOptions): Promise<StartedMcpServer> {
  const runtime = createRuntime(options);
  let handle: ReturnType<typeof serveStdio>;
  try {
    handle = serveStdio(() => createMcpServer(runtime).server, {
      onerror: (error) => {
        process.stderr.write(`[nex mcp] ${error.message}\n`);
      },
    });
  } catch (error) {
    await closeRuntime(runtime);
    throw error;
  }
  startBootstrap(runtime);
  startWatch(runtime);
  if (runtime.options.readOnly === true) {
    // ANX-F06: be explicit about the WAL side-file limitation at startup.
    process.stderr.write(
      '[nex mcp] read-only: refresh/bootstrap/watch disabled; SQLite may create or touch .nexus/roots/<id>/index.db-shm and -wal (index content is never written)\n',
    );
  }
  const close = async (): Promise<void> => {
    await handle.close();
    await closeRuntime(runtime);
  };
  const detachStdinClose = attachStdinClose(close);
  return {
    runtime,
    close: async () => {
      detachStdinClose();
      await close();
    },
  };
}
