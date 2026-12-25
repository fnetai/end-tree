import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const isWin = process.platform === 'win32';
const DIST_BUN = path.resolve(import.meta.dir, '..', '.workspace', 'bun', 'dist', 'default', 'esm', 'index.js');
const DIST_LEGACY = path.resolve(import.meta.dir, '..', '.workspace', 'dist', 'default', 'esm', 'index.js');
const DIST_ESM = fs.existsSync(DIST_BUN) ? DIST_BUN : DIST_LEGACY;

function runScript(code, { timeoutMs = 15_000, onSpawn } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', code], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`timed out after ${timeoutMs}ms\nstdout=${stdout}\nstderr=${stderr}`));
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const started = Date.now();
    if (onSpawn) onSpawn(child, { getStdout: () => stdout, getStderr: () => stderr });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, ms: Date.now() - started });
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

describe('end-tree leave(code)', () => {
  test('first leave() wins and parks concurrent callers', async () => {
    const res = await runScript(`
      import { leave } from ${JSON.stringify(DIST_ESM)};
      leave(4);
      setTimeout(() => leave(7), 20);
    `);
    expect(res.code).toBe(4);
    expect(res.signal).toBeNull();
  }, 20_000);

  test.skipIf(isWin)('signal arriving during the 200ms flush window upgrades exit to signal', async () => {
    let childRef;
    const res = await runScript(`
      import { leave } from ${JSON.stringify(DIST_ESM)};
      console.log('LEAVING');
      await leave(4);
    `, {
      onSpawn(child) {
        childRef = child;
        child.stdout.on('data', (d) => {
          if (String(d).includes('LEAVING')) {
            setTimeout(() => childRef.kill('SIGTERM'), 50);
          }
        });
      },
    });
    expect(res.signal).toBe('SIGTERM');
  }, 20_000);

  test.skipIf(isWin)('staying program with own SIGTERM listener rejects leave() instead of hanging', async () => {
    let childRef;
    const res = await runScript(`
      import { follow, leave } from ${JSON.stringify(DIST_ESM)};
      import { spawn } from 'node:child_process';
      process.on('SIGTERM', () => { console.log('OWN_TERM'); });
      const p = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 5000)']);
      follow(p, { grace: 500 });
      console.log('READY');
      setTimeout(async () => {
        try {
          await leave(4);
          console.log('NEVER');
        } catch (err) {
          console.log('CAUGHT:' + err.message);
          process.exit(9);
        }
      }, 150);
    `, {
      onSpawn(child) {
        childRef = child;
        child.stdout.on('data', (d) => {
          if (String(d).includes('READY')) {
            setTimeout(() => childRef.kill('SIGTERM'), 40);
          }
        });
      },
    });
    expect(res.stdout).toContain('OWN_TERM');
    expect(res.stdout).toContain('CAUGHT:The run was ended by SIGTERM.');
    expect(res.code).toBe(9);
  }, 20_000);

  test('uncaught error during leave(code) is reported and exit code stays code', async () => {
    const res = await runScript(`
      import { guard, leave } from ${JSON.stringify(DIST_ESM)};
      guard({});
      leave(4);
      setTimeout(() => { throw new Error('BOOM_DURING_EXIT'); }, 30);
    `);
    expect(res.stderr).toContain('BOOM_DURING_EXIT');
    expect(res.code).toBe(4);
    expect(res.signal).toBeNull();
  }, 20_000);

  test.skipIf(isWin)('stubborn child ignoring SIGTERM finishes in ONE grace, not two', async () => {
    const grace = 600;
    const res = await runScript(`
      import { follow, leave } from ${JSON.stringify(DIST_ESM)};
      import { spawn } from 'node:child_process';
      const p = spawn('sh', ['-c', "trap '' TERM; echo STUBBORN; sleep 30"], { stdio: ['ignore', 'pipe', 'ignore'] });
      follow(p, { grace: ${grace} });
      p.stdout.once('data', () => {
        console.log('BEGIN:' + Date.now());
        leave(4);
      });
    `, { timeoutMs: 10_000 });
    expect(res.code).toBe(4);
    // One grace (~600ms) + 200ms flush + settle wait (~150ms) + small overhead; definitely well under 2 * grace + 1000ms.
    const match = res.stdout.match(/BEGIN:(\d+)/);
    expect(match).not.toBeNull();
    expect(res.ms).toBeLessThan(grace + 1400);
  }, 20_000);

  test.skipIf(!isWin)('leave(code) terminates a followed child and its orphan grandchild via Windows Job Object', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'et-leave-win-'));
    const ready = path.join(tmpDir, 'ready.pid');
    const worker = path.join(tmpDir, 'worker.mjs');
    fs.writeFileSync(worker, `
      import fs from 'node:fs';
      fs.writeFileSync(${JSON.stringify(ready)}, String(process.pid));
      setTimeout(() => {}, 30000);
    `);
    try {
      const res = await runScript(`
        import fs from 'node:fs';
        import { spawn } from 'node:child_process';
        import { follow, leave } from ${JSON.stringify(DIST_ESM)};
        const c = spawn('cmd.exe', ['/c', 'start', '""', '/B', process.execPath, ${JSON.stringify(worker)}], {
          stdio: 'ignore',
          windowsHide: true,
        });
        follow(c, {});
        const deadline = Date.now() + 5000;
        while (!fs.existsSync(${JSON.stringify(ready)}) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 25));
        }
        leave(4);
      `, { timeoutMs: 15_000 });
      expect(res.code).toBe(4);
      expect(fs.existsSync(ready)).toBe(true);
      const wPid = Number(fs.readFileSync(ready, 'utf8').trim());
      expect(wPid).toBeGreaterThan(0);
      let alive = true;
      for (let i = 0; i < 40; i++) {
        try {
          process.kill(wPid, 0);
          await new Promise((r) => setTimeout(r, 50));
        } catch (e) {
          if (e?.code === 'EPERM') {
            await new Promise((r) => setTimeout(r, 50));
          } else {
            alive = false;
            break;
          }
        }
      }
      expect(alive).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 25_000);

  test('second copy of end-tree sees shared.exiting immediately and parks in mayGoOn()', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'et-two-copies-'));
    try {
      const copy2 = path.join(tmpDir, 'end-tree-copy2.js');
      fs.copyFileSync(DIST_ESM, copy2);
      const res = await runScript(`
        import { leave } from ${JSON.stringify(DIST_ESM)};
        leave(4);
        const mod2 = await import(${JSON.stringify(copy2)});
        const run2 = new mod2.Run();
        console.log('HELD:' + run2.isHeld);
        let settled = false;
        run2.mayGoOn().then(() => { settled = true; }, () => { settled = true; });
        setTimeout(() => console.log('SETTLED:' + settled), 100);
      `);
      expect(res.stdout).toContain('HELD:true');
      expect(res.stdout).toContain('SETTLED:false');
      expect(res.code).toBe(4);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 20_000);
});
