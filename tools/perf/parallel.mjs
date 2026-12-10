import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * P5 multi-root parallel build collector (docs/16-nfr-and-errors.md 16.2).
 *
 * usage: node tools/perf/parallel.mjs [--roots 2,4,8] [--repetitions 3] [--output file]
 *
 * Measures the same generated workspace in three execution modes:
 *   serial           concurrency 1, in-process
 *   process-parallel child workers (default strategy)
 *   process-fallback in-process bounded pool (simulated worker-unavailable)
 *
 * It imports the built anemia-core package, so run `npm run build` first.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const WORK = path.join(REPO, '.nexus', 'test-tmp', 'perf', 'parallel');

const args = process.argv.slice(2);
function arg(name, fallback) {
  const index = args.indexOf(name);
  return index === -1 ? fallback : args[index + 1];
}
const rootCounts = String(arg('--roots', '2,4,8'))
  .split(',')
  .map((value) => Number.parseInt(value, 10))
  .filter((value) => Number.isInteger(value) && value >= 2 && value <= 16);
const repetitions = Math.max(1, Number(arg('--repetitions', '3')));
const output = arg('--output', null);

const core = await import(
  pathToFileURL(path.join(REPO, 'packages', 'core', 'dist', 'index.js')).href
);

function rm(target) {
  fs.rmSync(target, { recursive: true, force: true });
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  if (sorted.length === 0) return 0;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? Math.round((sorted[middle - 1] + sorted[middle]) / 2)
    : Math.round(sorted[middle]);
}

function packageSource(name) {
  const upper = name.charAt(0).toUpperCase() + name.slice(1);
  return `export interface ${upper}Record {
  id: string;
  value: number;
}

export function make${upper}(id: string): ${upper}Record {
  return { id, value: id.length };
}

export function read${upper}(record: ${upper}Record): string {
  return record.id + String(record.value);
}
`;
}

function generateProject(count) {
  const project = path.join(WORK, `roots-${count}`);
  rm(project);
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(
    path.join(project, 'package.json'),
    `${JSON.stringify(
      {
        name: `perf-parallel-${count}`,
        version: '0.0.0',
        private: true,
        type: 'module',
        workspaces: ['packages/*'],
      },
      null,
      2,
    )}\n`,
  );
  for (let index = 0; index < count; index += 1) {
    const name = `root${index}`;
    const dir = path.join(project, 'packages', name);
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      `${JSON.stringify(
        {
          name: `@perf/${name}`,
          version: '0.0.0',
          private: true,
          type: 'module',
          main: 'src/index.ts',
        },
        null,
        2,
      )}\n`,
    );
    fs.writeFileSync(
      path.join(dir, 'tsconfig.json'),
      `${JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            strict: true,
            noEmit: true,
          },
          include: ['src'],
        },
        null,
        2,
      )}\n`,
    );
    fs.writeFileSync(path.join(dir, 'src', 'index.ts'), packageSource(name));
  }
  return project;
}

async function prepare(project) {
  rm(path.join(project, '.nexus'));
  const init = await core.runInit({
    projectRoot: project,
    roots: 'all',
    writeConfig: true,
    yes: true,
    nonInteractive: true,
    skipTypecheck: true,
  });
  if (!init.written) throw new Error(`init did not write configuration for ${project}`);
  return core.loadConfig({ projectRoot: project });
}

const modes = [
  { label: 'serial', executionMode: 'serial' },
  { label: 'process-parallel', executionMode: 'process' },
  { label: 'process-fallback', executionMode: 'in-process' },
];

const machine = {
  platform: process.platform,
  arch: process.arch,
  node: process.versions.node,
  cpus: (await import('node:os')).cpus().length,
  totalMemMB: Math.round((await import('node:os')).totalmem() / (1024 * 1024)),
  availableMemMB: Math.round((await import('node:os')).freemem() / (1024 * 1024)),
};

const results = [];
for (const count of rootCounts) {
  const project = generateProject(count);
  const loaded = await prepare(project);
  for (const mode of modes) {
    const durations = [];
    let last = null;
    for (let run = 0; run < repetitions; run += 1) {
      rm(path.join(project, '.nexus', 'roots'));
      fs.rmSync(path.join(project, '.nexus', 'workspace.json'), { force: true });
      const started = performance.now();
      const result = await core.buildWorkspace({
        projectRoot: project,
        loadedConfig: loaded,
        executionMode: mode.executionMode,
      });
      durations.push(performance.now() - started);
      if (result.failedRoots.length > 0) {
        const detail = result.roots
          .filter((root) => !root.ok)
          .map((root) => `${root.rootId}:${root.errorCode}:${root.errorMessage ?? ''}`)
          .join(' | ');
        throw new Error(`${mode.label} failed for ${count} roots: ${detail}`);
      }
      last = result;
    }
    const peaks = (last?.roots ?? []).map((root) => root.peakRssMB ?? 0);
    results.push({
      scenario: 'P5',
      roots: count,
      mode: mode.label,
      executionMode: last?.execution?.mode ?? null,
      workers: last?.execution?.concurrency ?? null,
      processWorkers: last?.execution?.processWorkers ?? null,
      inProcessRoots: last?.execution?.inProcessRoots ?? null,
      spawnFailures: last?.execution?.spawnFailures ?? null,
      durationMs: median(durations),
      maxDurationMs: Math.round(Math.max(...durations)),
      rootPeakRssMB: peaks,
      maxRootPeakRssMB: peaks.length === 0 ? null : Math.max(...peaks),
      parentPeakRssMB: last?.resources?.parentPeakRssMB ?? null,
      estimatedTotalPeakMB: last?.resources?.estimatedTotalPeakMB ?? null,
      budgetMB: last?.resources?.budgetMB ?? null,
      admissionRejections: last?.resources?.admissionRejections ?? null,
      forcedSerialAdmissions: last?.resources?.forcedSerialAdmissions ?? null,
      degraded: last?.resources?.degradedStages ?? [],
      repetitions,
    });
  }
  // A same-mode repeated build is an update; P5 measures cold full builds, so
  // every repetition above removed the per-root indexes first.
  rm(project);
}

const payload = {
  generatedAt: new Date().toISOString(),
  machine,
  results,
  notes: [
    'Every repetition deletes .nexus/roots and workspace.json; durations are cold full builds.',
    'process-parallel uses one one-shot child worker per root; process-fallback uses the same buildRoot in a bounded in-process pool.',
    'parentPeakRssMB and rootPeakRssMB are measured separately; estimatedTotalPeakMB is a conservative sum, not a shared RSS reading.',
    'Generated roots have no node_modules, so dependency resolution inside the fixture is trivial.',
    'Scale is measured up to the requested root count on this machine only; do not extrapolate to 300k/1M LOC.',
  ],
};
const text = `${JSON.stringify(payload, null, 2)}\n`;
if (output === null) process.stdout.write(text);
else {
  const target = path.resolve(output);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
  process.stdout.write(`${target}\n`);
}
