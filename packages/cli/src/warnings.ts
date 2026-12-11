/**
 * `node:sqlite` emits an ExperimentalWarning on first import. The CLI treats
 * that warning as noise (docs/16-nfr-and-errors.md 16.4), so it is filtered.
 *
 * Install this *before* anemia-core is imported. The executable entry
 * (`main.ts`) runs this synchronously before its dynamic import of the CLI;
 * `tsup.config.ts` keeps `./cli.js` in a separate chunk (splitting) so the
 * bundled `dist/main.js` preserves that order (ANX-E20/G07).
 *
 * Node always registers an internal `warning` listener that prints to stderr,
 * so simply adding another listener does not suppress anything and the old
 * `listenerCount > 0` early-return made the filter a no-op. We capture the
 * existing listeners, replace them with a filter that forwards every
 * non-SQLite warning to the captured listeners, and never drop them: embedders
 * that imported the package keep their warning handling.
 */

export function isSqliteExperimentalWarning(warning: unknown): boolean {
  if (typeof warning !== 'object' || warning === null) return false;
  const record = warning as { name?: unknown; message?: unknown };
  return (
    record.name === 'ExperimentalWarning' &&
    typeof record.message === 'string' &&
    record.message.includes('SQLite')
  );
}

let installed = false;

export function installSqliteWarningFilter(): void {
  if (installed) return;
  installed = true;
  const existing = process.listeners('warning') as Array<(warning: Error) => void>;
  process.removeAllListeners('warning');
  process.on('warning', (warning: Error) => {
    if (isSqliteExperimentalWarning(warning)) return;
    if (existing.length === 0) {
      process.stderr.write(`${warning.name}: ${warning.message}\n`);
      return;
    }
    for (const listener of existing) {
      try {
        listener.call(process, warning);
      } catch {
        // a broken host listener must not break the CLI
      }
    }
  });
}
