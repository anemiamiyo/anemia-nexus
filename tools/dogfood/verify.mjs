#!/usr/bin/env node
/**
 * Dogfood gate (docs/24 §24.5): index `fixtures/local/anemia-ui` and assert the
 * release-blocking behaviours that unit fixtures cannot reproduce:
 *
 *   1. `exports` -> dist/ yields 0 Surface entries until `surface.entries` is set;
 *      once configured to `src/index.ts` the Surface recovers (>= 200 entries).
 *   2. Vue `<script>` dependencies under a nested root resolve (no not-found).
 *   3. A component library root reports sibling-root consumers as a blind spot and
 *      raises the impact risk above Low (docs/10 §10.1).
 *   4. Same-name symbols across roots are labelled as distinct identities.
 *
 * Usage: node tools/dogfood/verify.mjs [--keep]
 * Exit codes: 0 pass, 1 failed assertion, 2 setup error.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  analyzeImpact,
  buildWorkspace,
  loadConfig,
  queryReferences,
} from '../../packages/core/dist/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SOURCE = path.join(REPO_ROOT, 'fixtures', 'local', 'anemia-ui');
const TARGET = path.join(REPO_ROOT, '.nexus', 'test-tmp', 'dogfood-verify');
const keep = process.argv.includes('--keep');

const checks = [];
function check(name, condition, detail) {
  checks.push({ name, ok: Boolean(condition), detail });
  const mark = condition ? 'PASS' : 'FAIL';
  process.stdout.write(`${mark} ${name}${detail ? ` — ${detail}` : ''}\n`);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function surface(file) {
  return readJson(file);
}

async function main() {
  if (!fs.existsSync(path.join(SOURCE, '.nexus', 'nexus.config.json'))) {
    process.stderr.write(`dogfood fixture is missing: ${SOURCE}\n`);
    process.exit(2);
  }
  fs.rmSync(TARGET, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(TARGET), { recursive: true });
  fs.cpSync(SOURCE, TARGET, {
    recursive: true,
    dereference: true,
    filter: (source) => {
      const segments = path.relative(SOURCE, source).split(path.sep);
      if (segments.includes('node_modules')) return false;
      if (segments[0] === '.nexus' && (segments[1] === 'roots' || segments[1] === 'cache')) {
        return false;
      }
      return true;
    },
  });

  const configPath = path.join(TARGET, '.nexus', 'nexus.config.json');
  const config = readJson(configPath);
  config.roots = { 'anemia-ui': { surface: { entries: ['src/index.ts'] } } };
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);

  const first = await loadConfig({ projectRoot: TARGET });
  const build = await buildWorkspace({ projectRoot: TARGET, loadedConfig: first });
  check('build succeeds', build.failedRoots.length === 0, `failed=${build.failedRoots.join(',')}`);

  const libSurface = surface(path.join(TARGET, '.nexus', 'roots', 'anemia-ui', 'surface.json'));
  check(
    'Surface recovers with surface.entries',
    libSurface.entries.length >= 200,
    `entries=${libSurface.entries.length}`,
  );
  check(
    'every public entry carries an evidence source',
    libSurface.entries.every((entry) => entry.primaryEvidenceSource !== 'none'),
    `sample=${libSurface.entries[0]?.primaryEvidenceSource ?? '-'}`,
  );
  check(
    'empty-Surface guidance is gone after configuration',
    !libSurface.warnings.some((warning) => warning.startsWith('API Surface is empty')),
  );

  const db = new DatabaseSync(path.join(TARGET, '.nexus', 'roots', 'anemia-ui', 'index.db'), {
    readOnly: true,
  });
  const vueScript = db
    .prepare(
      "select confidence, count(*) as count from dependencies where analysis_engine = 'vue-script' group by confidence",
    )
    .all()
    .reduce((total, row) => ({ ...total, [row.confidence]: Number(row.count) }), {});
  db.close();
  check(
    'Vue <script> dependencies resolve under a nested root',
    (vueScript.typed ?? 0) > 0 && (vueScript.unresolved ?? 0) === 0,
    `typed=${vueScript.typed ?? 0} unresolved=${vueScript.unresolved ?? 0}`,
  );

  const impact = await analyzeImpact({
    projectRoot: TARGET,
    cwd: TARGET,
    rootId: 'anemia-ui',
    target: 'packages/ui/src/components/button/Button.vue',
  });
  const report = impact.reports[0];
  check(
    'impact risk is raised above Low for a consumed library component',
    report !== undefined && report.risk.level !== 'Low',
    `level=${report?.risk.level ?? '-'}`,
  );
  const consumerBlindSpot = report?.blindSpots.find(
    (spot) => spot.missReason === 'package-boundary-consumer',
  );
  check(
    'sibling-root consumers are reported as a blind spot',
    consumerBlindSpot !== undefined && consumerBlindSpot.affectedFiles > 0,
    `files=${consumerBlindSpot?.affectedFiles ?? 0}`,
  );

  const refs = await queryReferences(
    { projectRoot: TARGET, cwd: TARGET, roots: 'all' },
    'MButton',
    true,
  );
  check(
    'same-name symbols across roots are labelled as distinct identities',
    refs.envelope.notes.some((note) => note.includes('distinct Symbol identities')),
  );

  const failed = checks.filter((entry) => !entry.ok);
  if (!keep) fs.rmSync(TARGET, { recursive: true, force: true });
  if (failed.length > 0) {
    process.stderr.write(`\n${failed.length} dogfood check(s) failed\n`);
    process.exit(1);
  }
  process.stdout.write(`\nall ${checks.length} dogfood checks passed\n`);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(2);
});
