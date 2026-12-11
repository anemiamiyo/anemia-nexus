/**
 * Stream guards for the executable entry. Kept free of anemia-core imports so
 * `main.ts` can install them before the CLI (and therefore `node:sqlite`) is
 * loaded.
 */

/**
 * ANX-E04: a closed downstream pipe (`nex ... | head`) must end quietly instead
 * of printing an unhandled EPIPE stack trace and exiting 1. Exported for tests.
 */
export function installBrokenPipeGuard(
  stream: NodeJS.WriteStream,
  exit: (code: number) => void = (code) => process.exit(code),
): void {
  stream.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EPIPE') {
      exit(0);
      return;
    }
    throw error;
  });
}
