import { installBrokenPipeGuard } from './io.js';
import { installSqliteWarningFilter } from './warnings.js';

/**
 * Warning filter must be installed before anemia-core imports `node:sqlite`,
 * otherwise Node prints ExperimentalWarning to stderr on every invocation.
 */
installSqliteWarningFilter();
// Install the EPIPE guard before the first write; a closed downstream pipe is
// normal shell behaviour, not an internal error.
installBrokenPipeGuard(process.stdout);

const { run } = await import('./cli.js');
const exitCode = await run(process.argv);
process.exitCode = exitCode;
