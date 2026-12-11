import { nexusError } from '../errors.js';

/**
 * Shared keyset cursor token for list-producing core commands (docs/15 §15.2).
 *
 * The token is an opaque base64url JSON payload `{ "o": <non-negative offset> }`.
 * Both `nex context` and the similar/reuse pagination use this one encoding so a
 * `nextCursor` produced by one code path can be consumed by the matching
 * `--cursor` option (ANX-D06/D07). The payload is validated defensively: it is
 * untrusted input from the CLI, MCP or an Agent.
 */
export function encodeOffsetCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ o: offset }), 'utf8').toString('base64url');
}

export function decodeOffsetCursor(
  token: string | null | undefined,
  options: { command?: string } = {},
): number {
  if (token === null || token === undefined || token === '') return 0;
  const command = options.command ?? 'context';
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8')) as unknown;
  } catch {
    throw nexusError('E00', 'invalid --cursor token', {
      reason: 'cursor is not a valid base64url offset token',
      suggestion: `Use the nextCursor value returned by a previous ${command} call.`,
    });
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw nexusError('E00', 'invalid --cursor token', {
      reason: 'cursor payload is not an object',
      suggestion: `Use the nextCursor value returned by a previous ${command} call.`,
    });
  }
  const offset = (parsed as Record<string, unknown>).o;
  if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) {
    throw nexusError('E00', 'invalid --cursor offset', {
      reason: `expected a non-negative integer, received ${JSON.stringify(offset)}`,
      suggestion: `Use the nextCursor value returned by a previous ${command} call.`,
    });
  }
  return offset;
}
