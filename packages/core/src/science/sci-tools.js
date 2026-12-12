import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';

const TASKKILL = process.platform === 'win32'
  ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
  : 'taskkill';
import { readSafeText } from '../tools/fs-tools.js';
import { parseCsv, parseNumericCell } from './csv-parser.js';
import { describeNumbers } from './numeric-stats.js';
import { sandboxEnabled, sandboxOutput } from '../sandbox/local.js';
import { resolvePython } from './pybridge.js';

/** Scientific tool pack: model-agnostic, locally running computation tools. */

function clampTimeoutMs(timeoutMs) {
  const t = typeof timeoutMs === 'number' ? timeoutMs : NaN;
  return Number.isFinite(t) && t > 0 ? Math.min(t, 600_000) : 120_000;
}

export const python_eval = {
  name: 'python_eval',
  description:
    'Runs a short Python snippet and returns its output (scientific computing; usable when numpy/pandas are installed). Requires approval.',
  parameters: {
    type: 'object',
    properties: {
      code: { type: 'string', description: 'Python code to run' },
      timeoutMs: { type: 'number', description: 'Timeout in ms (default 120000, max 600000)' },
    },
    required: ['code'],
  },
  needsApproval: true,
  async execute({ code, timeoutMs = 120_000 }, { workspaceRoot, cfg, signal }) {
    if(sandboxEnabled(cfg))return sandboxOutput({workspaceRoot,kind:'python',code,timeoutMs,signal});
    if(signal?.aborted)return 'exit code: ?\n(aborted)\n(no output)';
    const timeout = clampTimeoutMs(timeoutMs);
    const exe = resolvePython();
    if (!exe) return 'Error: Python not found. Install it or provide the path via SCI_AGENT_PYTHON.';
    return await new Promise((resolve) => {
      // -I: isolated mode; -X utf8: force UTF-8 standard streams on Windows.
      // Timeout is handled here (not via spawn's `timeout` option): when a spawn fails
      // (ENOENT/EACCES) the stdio pipes would otherwise keep the event loop alive.
      // stdin is closed: the tool is non-interactive, and an open pipe makes
      // scripts reading stdin block until the timeout.
      const child = spawn(exe, ['-I', '-X', 'utf8', '-c', code], { cwd: workspaceRoot, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
      let out = '';
      let done = false;
      let timedOut = false;
      // Killing only the interpreter leaves descendant processes running, and
      // their open stdio pipes keep this promise pending until they exit.
      const killTree = () => {
        try {
          if (process.platform === 'win32') {
            if (child.pid) spawnSync(TASKKILL, ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
          } else {
            try {
              process.kill(-child.pid, 'SIGKILL');
            } catch {
              child.kill('SIGKILL');
            }
          }
        } catch {}
      };
      const finish = (text) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearTimeout(settleTimer);
        signal?.removeEventListener('abort', onAbort);
        try {
          child.stdin?.destroy();
          child.stdout?.destroy();
          child.stderr?.destroy();
        } catch {}
        resolve(text);
      };
      let settleTimer;
      const timer = setTimeout(() => {
        timedOut = true;
        killTree();
        settleTimer = setTimeout(() => finish(`exit code: ?\n(timeout: ${timeout} ms)\n${out || '(no output)'}`), 1000);
      }, timeout);
      const onAbort = () => {
        killTree();
        finish(`exit code: ?\n(aborted)\n${out || '(no output)'}`);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const grab = (d) => {
        if (out.length < 50_000) out += d.toString('utf8');
      };
      child.stdout.on('data', grab);
      child.stderr.on('data', grab);
      child.on('error', (e) => finish(`Error: could not run Python (${e.message}). Is it installed?`));
      child.on('close', (c, sig) => {
        const tail = timedOut || sig === 'SIGTERM' ? `\n(timeout: ${timeout} ms)` : '';
        finish(`exit code: ${c ?? '?'}${tail}\n${out || '(no output)'}`);
      });
    });
  },
};

export const csv_stats = {
  name: 'csv_stats',
  description:
    'Computes basic statistics for the numeric columns of a CSV file (n, mean, sample standard deviation (undefined for one value), min, max). Supports quoted fields, escaped quotes and multiline records.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'CSV file relative to the workspace' },
      columns: {
        type: 'array',
        items: { type: 'string' },
        description: 'Only these columns (default: all)',
      },
    },
    required: ['path'],
  },
  needsApproval: false,
  async execute({ path: p, columns }, { workspaceRoot }) {
    const text = await readSafeText(workspaceRoot,p);
    if (text.includes('\0')) throw new Error(`binary file cannot be read: ${p}`);
    const { header, rows } = parseCsv(text);
    const wanted = Array.isArray(columns) && columns.length ? columns : header;
    const out = [];
    for (const name of wanted) {
      const i = header.indexOf(String(name).trim());
      if (i === -1) {
        out.push(`${name}: column not found`);
        continue;
      }
      const nums = rows.map((r) => parseNumericCell(r[i])).filter((v) => v !== null);
      if (!nums.length) {
        out.push(`${name}: no numeric data`);
        continue;
      }
      const { n, mean, sd, min, max } = describeNumbers(nums, { includeVariance: false, includeMedian: false });
      out.push(
        `${name}: n=${n}, mean=${mean.toPrecision(6)}, sd=${sd === null ? 'undefined (requires at least 2 values)' : sd.toPrecision(6)}, min=${min}, max=${max}`,
      );
    }
    return `file: ${p} (${rows.length} rows)\n${out.join('\n')}`;
  },
};
