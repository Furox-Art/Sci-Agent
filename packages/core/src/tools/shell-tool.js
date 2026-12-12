import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';

const TASKKILL = process.platform === 'win32'
  ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
  : 'taskkill';
import { sandboxEnabled, sandboxOutput } from '../sandbox/local.js';
import { resolveSafe } from './fs-tools.js';

const OUT_CAP = 50_000;

function clampTimeoutMs(timeoutMs) {
  const t = typeof timeoutMs === 'number' ? timeoutMs : NaN;
  return Number.isFinite(t) && t > 0 ? Math.min(t, 600_000) : 120_000;
}

export const run_command = {
  name: 'run_command',
  description: 'Runs a shell command in the workspace and returns its output. Requires approval.',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'Command to run' },
      cwd: { type: 'string', description: 'Directory the command runs in (default root)' },
      timeoutMs: { type: 'number', description: 'Timeout in ms (default 120000, max 600000)' },
    },
    required: ['command'],
  },
  needsApproval: true,
  async execute({ command, cwd = '.', timeoutMs = 120_000 }, { workspaceRoot, cfg, signal }) {
    if(sandboxEnabled(cfg))return sandboxOutput({workspaceRoot,cwd,kind:'shell',code:command,timeoutMs,signal});
    if(signal?.aborted)return 'exit code: ?\n(aborted)\n(no output)';
    const absCwd = resolveSafe(workspaceRoot, cwd);
    const timeout = clampTimeoutMs(timeoutMs);
    return await new Promise((resolve) => {
      // Timeout is handled here (not via spawn's `timeout` option): when a spawn fails
      // the stdio pipes would otherwise keep the event loop alive until the timer fires.
      // stdin is closed: the tool is non-interactive, and an open pipe makes
      // stdin-reading commands hang until the timeout.
      const child = spawn(command, { shell: true, cwd: absCwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
      let out = '';
      let done = false;
      let timedOut = false;
      let aborted = false;
      const abortText = () => `exit code: ?\n(aborted)\n${out || '(no output)'}`;
      // Killing only the shell leaves descendants running, and their open stdio
      // pipes keep this promise pending until they exit.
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
        // If the tree kill fails and no close arrives, settle anyway so the
        // REPL never wedges in busy state on a zombie promise.
        settleTimer = setTimeout(() => finish(`exit code: ?\n(timeout: ${timeout} ms)\n${out || '(no output)'}`), 1000);
      }, timeout);
      const onAbort = () => {
        aborted = true;
        killTree();
        // A resolved run_command means the command has stopped, so wait for the
        // killed tree to actually vanish: SIGKILL delivery and zombie reaping
        // lag the signal, and callers immediately observe the process table.
        if (process.platform === 'win32' || !child.pid) {
          finish(abortText());
          return;
        }
        const deadline = Date.now() + 5000;
        const poll = () => {
          if (done) return;
          let gone = false;
          try {
            process.kill(-child.pid, 0);
          } catch {
            gone = true;
          }
          if (gone || Date.now() > deadline) finish(abortText());
          else setTimeout(poll, 10);
        };
        poll();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const grab = (d) => {
        if (out.length < OUT_CAP) out += d.toString('utf8');
      };
      child.stdout.on('data', grab);
      child.stderr.on('data', grab);
      child.on('error', (e) => finish(`Error: ${e.message}`));
      child.on('close', (code, sig) => {
        if (out.length >= OUT_CAP) out += '\n...(output truncated)';
        if (aborted) {
          finish(abortText());
          return;
        }
        const tail = timedOut || sig === 'SIGTERM' ? `\n(timeout: ${timeout} ms)` : '';
        finish(`exit code: ${code ?? '?'}${tail}\n${out || '(no output)'}`);
      });
    });
  },
};
