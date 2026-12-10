// Raw JSON-RPC stdio probe for Anemia Nexus MCP audit (Agent F).
// Usage: node mcpProbe.mjs <projectRoot> <scenarioJsonPath> [--extra-arg=...]
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const projectRoot = process.argv[2];
const scenarioPath = process.argv[3];
const extraArgs = process.argv.slice(4);
const scenario = JSON.parse(fs.readFileSync(scenarioPath, 'utf8'));

const args = ['D:/anemia-nexus/packages/cli/dist/main.js', 'mcp', '--project', projectRoot];
for (const a of extraArgs) args.push(a);

const child = spawn(process.execPath, args, {
  cwd: projectRoot,
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
});

const rawStdout = [];
const stdoutLines = [];
const stderrChunks = [];
let buf = '';
let pollution = [];
const pending = new Map();
let seq = 0;

child.stdout.on('data', (chunk) => {
  rawStdout.push(chunk);
  buf += chunk.toString('utf8');
  let idx;
  while ((idx = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    const trimmed = line.trim();
    if (trimmed === '') continue;
    stdoutLines.push(trimmed);
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      pollution.push(trimmed.slice(0, 300));
      continue;
    }
    const key = String(msg.id);
    const waiter = pending.get(key);
    if (waiter) {
      pending.delete(key);
      waiter(msg);
    }
  }
});
child.stderr.on('data', (c) => stderrChunks.push(c.toString('utf8')));
child.on('exit', (code, signal) => {
  for (const [id, resolve] of pending) {
    pending.delete(id);
    resolve({ __exit: true, code, signal });
  }
});

function request(method, params, timeoutMs = 120000) {
  const id = ++seq;
  const msg = { jsonrpc: '2.0', id, method };
  if (params !== undefined) msg.params = params;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(String(id));
      resolve({ __timeout: true, method });
    }, timeoutMs);
    pending.set(String(id), (response) => {
      clearTimeout(timer);
      resolve(response);
    });
    child.stdin.write(JSON.stringify(msg) + '\n');
  });
}

const journal = [];
function record(label, req, res) {
  journal.push({ label, request: req, response: res });
  console.log('### ' + label);
  console.log('REQ  ' + JSON.stringify(req));
  console.log('RES  ' + JSON.stringify(res).slice(0, 12000));
  console.log('');
}

async function main() {
  const results = {};
  for (const step of scenario.steps) {
    if (step.kind === 'request') {
      const res = await request(step.method, step.params, step.timeoutMs);
      record(step.label ?? step.method, { method: step.method, params: step.params }, res);
    } else if (step.kind === 'notification') {
      const msg = { jsonrpc: '2.0', method: step.method, params: step.params ?? {} };
      child.stdin.write(JSON.stringify(msg) + '\n');
      record(step.label ?? step.method, msg, { notificationSent: true });
    } else if (step.kind === 'raw') {
      child.stdin.write(step.line + '\n');
      record(step.label ?? 'raw', { raw: step.line }, { rawSent: true });
    } else if (step.kind === 'appendFile') {
      fs.appendFileSync(step.path, step.content, 'utf8');
      record('appendFile', { path: step.path }, { appendedBytes: step.content.length });
    } else if (step.kind === 'readDirStat') {
      const fsmod = fs;
      const out = {};
      const walk = (dir) => {
        for (const entry of fsmod.readdirSync(dir, { withFileTypes: true })) {
          const full = dir + '/' + entry.name;
          if (entry.isDirectory()) walk(full);
          else {
            const st = fsmod.statSync(full);
            out[full] = st.size + ':' + st.mtimeMs;
          }
        }
      };
      walk(step.path);
      record('readDirStat', { path: step.path }, out);
    } else if (step.kind === 'hashFile') {
      const crypto = await import('node:crypto');
      const data = fs.readFileSync(step.path);
      record('hashFile', { path: step.path }, {
        sha256: crypto.createHash('sha256').update(data).digest('hex'),
        size: data.length,
        mtimeMs: fs.statSync(step.path).mtimeMs,
      });
    } else if (step.kind === 'exec') {
      const { execFileSync } = await import('node:child_process');
      const out = execFileSync(step.command, step.args, { encoding: 'utf8', timeout: 120000 });
      record(step.label ?? 'exec', { command: step.command, args: step.args }, { out: out.slice(0, 500) });
    } else if (step.kind === 'sleep') {
      await new Promise((r) => setTimeout(r, step.ms));
    } else if (step.kind === 'waitExit') {
      const started = Date.now();
      const outcome = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ __stillRunning: true }), step.ms ?? 5000);
        child.once('exit', (code, signal) => {
          clearTimeout(timer);
          resolve({ code, signal });
        });
      });
      record('waitExit', { waitMs: step.ms ?? 5000 }, { ...outcome, elapsedMs: Date.now() - started });
    } else if (step.kind === 'closeStdin') {
      child.stdin.end();
      record('closeStdin', null, { closed: true });
    } else if (step.kind === 'signal') {
      child.kill(step.signal);
      record('signal', { signal: step.signal }, { sent: true });
    }
  }
  results.journal = journal;
  results.stdioPollution = pollution;
  results.stdoutLineCount = stdoutLines.length;
  results.toolsList = journal.find((j) => j.label === 'tools/list')?.response ?? null;
  results.lifecycle = { exitCode: child.exitCode, signalCode: child.signalCode };
  results.stderrHead = stderrChunks.join('').slice(0, 3000);
  results.stderrTail = stderrChunks.join('').slice(-3000);
  fs.writeFileSync(process.env.PROBE_OUT ?? '/tmp/probe-result.json', JSON.stringify(results, null, 2));
  try { child.kill('SIGKILL'); } catch {}
  process.exit(0);
}
main();
