import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

interface PackageInfo {
  name: string;
  version: string;
}

/**
 * ANX-G08: the version is owned by `packages/cli/package.json`; the CLI must not
 * hardcode a release number (the old fallback also contained the typo
 * "unknow"). The fallback is only reachable if package.json is missing from an
 * installed bundle, in which case a neutral `0.0.0` is safer than a stale one.
 */
function readPackage(): PackageInfo {
  try {
    const value = require('../package.json') as unknown;
    if (typeof value === 'object' && value !== null) {
      const record = value as Record<string, unknown>;
      if (typeof record.name === 'string' && typeof record.version === 'string') {
        return { name: record.name, version: record.version };
      }
    }
  } catch {
    // fall through to defaults
  }
  return { name: 'anemia-cli', version: '0.0.0' };
}

const packageInfo = readPackage();

export const PACKAGE_NAME = packageInfo.name;
export const PACKAGE_VERSION = packageInfo.version;

export function versionText(): string {
  return `${PACKAGE_NAME} ${PACKAGE_VERSION}\nnode ${process.versions.node}`;
}
