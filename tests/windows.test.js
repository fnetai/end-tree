// Windows Job Object process-tree tests (fnetai/cli#527).
import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const isWin = process.platform === 'win32';
const END_TREE = path.resolve(import.meta.dir, '..', 'src', 'index.js');
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'end-tree-win-')));
const q = JSON.stringify;
const started = new Set();

const alive = (pid) => {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
};

afterAll(() => {
  for (const pid of started) {
    if (alive(pid)) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

async function waitForFile(file, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) {
      const txt = fs.readFileSync(file, 'utf8').trim();
      if (txt) return txt;
    }
    await Bun.sleep(25);
  }
  throw new Error(`Timed out waiting for ${file}`);
}

describe.skipIf(!isWin)('end-tree Windows Job Objects (#527)', () => {
  test('10 000 quick commands release job handles without leaking', async () => {
    const { follow, windowsJobStats } = await import(END_TREE);
    const { dlopen, FFIType } = await import('bun:ffi');
    const k32 = dlopen('kernel32.dll', {
      GetCurrentProcess: { args: [], returns: FFIType.u64 },
      GetProcessHandleCount: { args: [FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
    }).symbols;
    const handleCount = () => {
      const out = new Uint32Array(1);
      k32.GetProcessHandleCount(k32.GetCurrentProcess(), out);
      return out[0];
    };
    let fastBin = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe');
    let fastArgs = [];
    const rsFile = path.join(dir, 'noop.rs');
    const exeFile = path.join(dir, 'noop.exe');
    fs.writeFileSync(rsFile, 'fn main() {}\n');
    const rc = spawnSync('rustc', ['-O', rsFile, '-o', exeFile], { stdio: 'ignore' });
    if (rc.status === 0 && fs.existsSync(exeFile)) {
      fastBin = exeFile;
      fastArgs = [];
    }
    const BATCH = 16;
    const TOTAL = 10_000;
    const beforeHandles = handleCount();
    for (let done = 0; done < TOTAL; done += BATCH) {
      const count = Math.min(BATCH, TOTAL - done);
      const waiters = [];
      for (let i = 0; i < count; i++) {
        const child = spawn(fastBin, fastArgs, { stdio: 'ignore', windowsHide: true });
        follow(child, {});
        waiters.push(new Promise((r) => child.once('exit', r).once('error', r)));
      }
      await Promise.all(waiters);
    }
    const afterHandles = handleCount();
    const pruneDeadline = Date.now() + 1000;
    while (windowsJobStats().kept > 0 && Date.now() < pruneDeadline) {
      await Bun.sleep(25);
    }
    expect(windowsJobStats()).toEqual({ active: 0, kept: 0 });
    expect(afterHandles - beforeHandles).toBeLessThan(64);
  }, 180_000);

  test('keptJobs entry is pruned once its orphan exits after parent release', async () => {
    const { follow, windowsJobStats } = await import(END_TREE);
    const ready = path.join(dir, 'prune.ready');
    const worker = path.join(dir, 'prune-worker.mjs');
    fs.writeFileSync(worker, `
      import fs from 'node:fs';
      fs.writeFileSync(${q(ready)}, String(process.pid));
      setTimeout(() => process.exit(0), 600);
    `);
    const c = spawn('cmd.exe', ['/c', 'start', '""', '/B', process.execPath, worker], { stdio: 'ignore', windowsHide: true });
    // Register exit listener BEFORE awaiting ready so a fast cmd.exe exit is never missed.
    const cExit = new Promise((r) => c.once('exit', r));
    follow(c, {});
    const wPid = Number(await waitForFile(ready));
    started.add(wPid);
    await cExit;
    await Bun.sleep(100);
    expect(windowsJobStats().kept).toBeGreaterThanOrEqual(1);
    const deadline = Date.now() + 5000;
    while (alive(wPid) && Date.now() < deadline) await Bun.sleep(50);
    await Bun.sleep(100);
    expect(windowsJobStats()).toEqual({ active: 0, kept: 0 });
  }, 20_000);

  test('armRoot + detached: true child stays alive after root ends normally and when killed', async () => {
    for (const mode of ['normal', 'killed']) {
      const fReady = path.join(dir, `det-f-${mode}.ready`);
      const dReady = path.join(dir, `det-d-${mode}.ready`);
      const worker = path.join(dir, `det-worker-${mode}.mjs`);
      const rootScript = path.join(dir, `det-root-${mode}.mjs`);
      fs.writeFileSync(worker, `
        import fs from 'node:fs';
        fs.writeFileSync(process.argv[2], String(process.pid));
        setTimeout(() => {}, 30000);
      `);
      fs.writeFileSync(rootScript, `
        import { spawn } from 'node:child_process';
        import { armRoot, follow } from ${q(END_TREE)};
        armRoot({ leaves: false });
        const f = spawn(${q(process.execPath)}, [${q(worker)}, ${q(fReady)}], { stdio: 'ignore' });
        follow(f, {});
        const d = spawn(${q(process.execPath)}, [${q(worker)}, ${q(dReady)}], { stdio: 'ignore', detached: true });
        d.unref();
        setTimeout(() => { ${mode === 'normal' ? 'process.exit(0);' : 'setTimeout(() => {}, 20000);'} }, 600);
      `);
      const root = spawn(process.execPath, [rootScript], { stdio: 'ignore' });
      const fPid = Number(await waitForFile(fReady));
      const dPid = Number(await waitForFile(dReady));
      started.add(fPid);
      started.add(dPid);
      if (mode === 'killed') {
        await Bun.sleep(200);
        spawnSync('taskkill', ['/PID', String(root.pid), '/F'], { stdio: 'ignore' });
      }
      await new Promise((r) => root.once('exit', r));
      await Bun.sleep(300);
      expect(alive(fPid)).toBe(false);
      expect(alive(dPid)).toBe(true);
      try { process.kill(dPid, 'SIGKILL'); } catch {}
    }
  }, 30_000);

  test('cmd /c start /B worker stays alive while flow runs and ends when root ends', async () => {
    for (const mode of ['normal', 'killed']) {
      const ready = path.join(dir, `orphan-${mode}.ready`);
      const flowDone = path.join(dir, `orphan-${mode}.mid`);
      const goExit = path.join(dir, `orphan-${mode}.go`);
      const worker = path.join(dir, `orphan-worker-${mode}.mjs`);
      const rootScript = path.join(dir, `orphan-root-${mode}.mjs`);
      fs.writeFileSync(worker, `
        import fs from 'node:fs';
        fs.writeFileSync(${q(ready)}, String(process.pid));
        setTimeout(() => {}, 30000);
      `);
      fs.writeFileSync(rootScript, `
        import fs from 'node:fs';
        import { spawn } from 'node:child_process';
        import { armRoot, follow } from ${q(END_TREE)};
        armRoot({ leaves: false });
        const c = spawn('cmd.exe', ['/c', 'start', '""', '/B', ${q(process.execPath)}, ${q(worker)}], { stdio: 'ignore', windowsHide: true });
        const cExit = new Promise((r) => c.once('exit', r));
        follow(c, {});
        await cExit;
        await Bun.sleep(500);
        fs.writeFileSync(${q(flowDone)}, 'mid');
        ${mode === 'normal'
          ? `while (!fs.existsSync(${q(goExit)})) await Bun.sleep(25); process.exit(0);`
          : 'await Bun.sleep(20000);'}
      `);
      const root = spawn(process.execPath, [rootScript], { stdio: 'ignore' });
      const rootExit = new Promise((r) => root.once('exit', r));
      const wPid = Number(await waitForFile(ready));
      started.add(wPid);
      await waitForFile(flowDone);
      // Still alive while root runs!
      expect(alive(wPid)).toBe(true);
      if (mode === 'normal') {
        fs.writeFileSync(goExit, 'go');
      } else {
        spawnSync('taskkill', ['/PID', String(root.pid), '/F'], { stdio: 'ignore' });
      }
      await rootExit;
      await Bun.sleep(300);
      expect(alive(wPid)).toBe(false);
    }
  }, 30_000);

  test('endChildren terminates job immediately without waiting for grace', async () => {
    const { follow, endChildren } = await import(END_TREE);
    const ready = path.join(dir, 'imm.ready');
    const worker = path.join(dir, 'imm-worker.mjs');
    fs.writeFileSync(worker, `
      import fs from 'node:fs';
      fs.writeFileSync(${q(ready)}, String(process.pid));
      setTimeout(() => {}, 30000);
    `);
    const child = spawn(process.execPath, [worker], { stdio: 'ignore' });
    follow(child, { grace: 5000 });
    const wPid = Number(await waitForFile(ready));
    started.add(wPid);
    const t0 = Date.now();
    await endChildren([child], { grace: 5000, silent: false });
    const ms = Date.now() - t0;
    await Bun.sleep(100);
    expect(alive(wPid)).toBe(false);
    expect(ms).toBeLessThan(1500);
  }, 15_000);

  test('hasWindowsConsole() is true under CREATE_NO_WINDOW and false under DETACHED_PROCESS', async () => {
    const outNoWin = path.join(dir, 'nowin.txt');
    const outDet = path.join(dir, 'det.txt');
    const probe = path.join(dir, 'console-probe.mjs');
    fs.writeFileSync(probe, `
      import fs from 'node:fs';
      import { hasWindowsConsole } from ${q(END_TREE)};
      fs.writeFileSync(process.argv[2], String(hasWindowsConsole()));
    `);
    const c1 = spawn(process.execPath, [probe, outNoWin], { stdio: 'ignore', windowsHide: true });
    await new Promise((r) => c1.once('exit', r));
    expect(fs.readFileSync(outNoWin, 'utf8').trim()).toBe('true');

    // DETACHED_PROCESS = 0x00000008 via tiny Rust helper (node:child_process has no DETACHED_PROCESS-only flag).
    const rs = path.join(dir, 'det_spawn.rs');
    const exe = path.join(dir, 'det_spawn.exe');
    fs.writeFileSync(rs, `
      use std::os::windows::process::CommandExt;
      fn main() {
        let a: Vec<String> = std::env::args().collect();
        let mut c = std::process::Command::new(&a[1]).args(&a[2..]).creation_flags(0x0000_0008).spawn().unwrap();
        let _ = c.wait();
      }
    `);
    const rc = spawnSync('rustc', [rs, '-o', exe], { encoding: 'utf8' });
    expect(rc.status, rc.stderr).toBe(0);
    const r2 = spawnSync(exe, [process.execPath, probe, outDet], { encoding: 'utf8' });
    expect(r2.status, r2.stderr).toBe(0);
    expect(fs.readFileSync(outDet, 'utf8').trim()).toBe('false');
  }, 30_000);

  test('endChildren with mark sweeps keptJobs of an ended command in that scope while preserving outside scopes', async () => {
    const { follow, endChildren, newMark } = await import(END_TREE);
    const outReady = path.join(dir, 'scope-out.ready');
    const inReady = path.join(dir, 'scope-in.ready');
    const worker = path.join(dir, 'scope-worker.mjs');
    fs.writeFileSync(worker, `
      import fs from 'node:fs';
      fs.writeFileSync(process.argv[2], String(process.pid));
      setTimeout(() => {}, 30000);
    `);
    const outMark = newMark();
    const inMark = newMark();
    const cOut = spawn('cmd.exe', ['/c', 'start', '""', '/B', process.execPath, worker, outReady], { stdio: 'ignore', windowsHide: true });
    const cOutExit = new Promise((r) => cOut.once('exit', r));
    follow(cOut, { mark: outMark, marks: [outMark] });
    const outPid = Number(await waitForFile(outReady));
    started.add(outPid);
    await cOutExit;

    const cIn = spawn('cmd.exe', ['/c', 'start', '""', '/B', process.execPath, worker, inReady], { stdio: 'ignore', windowsHide: true });
    const cInExit = new Promise((r) => cIn.once('exit', r));
    follow(cIn, { mark: inMark, marks: [inMark] });
    const inPid = Number(await waitForFile(inReady));
    started.add(inPid);
    await cInExit;

    expect(alive(outPid)).toBe(true);
    expect(alive(inPid)).toBe(true);

    // Timeout on inner scope ends inPid (even though cIn already exited!) while outPid lives on.
    await endChildren([], { mark: inMark, silent: false });
    expect(alive(inPid)).toBe(false);
    expect(alive(outPid)).toBe(true);

    await endChildren([], { mark: outMark, silent: false });
    expect(alive(outPid)).toBe(false);
  }, 20_000);
});
