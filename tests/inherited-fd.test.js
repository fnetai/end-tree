import { afterAll, describe, expect, test } from 'bun:test';
import { dlopen, ptr } from 'bun:ffi';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SPEC, childEnv, childStdio, endChildren, follow, newMark, releaseMark } from '../src/index.js';
import { readTable } from '../src/machine.js';

const IS_MAC = process.platform === 'darwin';
const END_TREE_ENTRY = path.resolve(import.meta.dir, '../src/index.js');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'end-tree-fd-'));

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isAlive = (pid) => {
  if (!pid || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
};

const killSafe = (pid) => {
  if (!pid || pid <= 1) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // already gone
  }
};

async function waitLine(stream, timeoutMs = 5000) {
  let buf = '';
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timeout waiting for line, got=${JSON.stringify(buf)}`));
    }, timeoutMs);
    const onData = (chunk) => {
      buf += chunk.toString('utf8');
      const idx = buf.indexOf('\n');
      if (idx !== -1) {
        cleanup();
        resolve(buf.slice(0, idx).trim());
      }
    };
    const cleanup = () => {
      clearTimeout(timer);
      stream.off('data', onData);
    };
    stream.on('data', onData);
  });
}

async function waitExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => child.once('exit', resolve));
}

async function waitOrphan(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = readTable()?.get(pid);
    if (row && row.parent === 1) return row;
    await sleepMs(15);
  }
  return readTable()?.get(pid) ?? null;
}

function makeRawMacPipe() {
  const isArm64 = process.arch === 'arm64';
  const { symbols } = dlopen('/usr/lib/libSystem.B.dylib', {
    pipe: { args: ['ptr'], returns: 'i32' },
    close: { args: ['i32'], returns: 'i32' },
    proc_pidinfo: { args: ['i32', 'i32', 'u64', 'ptr', 'i32'], returns: 'i32' },
    proc_pidfdinfo: { args: ['i32', 'i32', 'i32', 'ptr', 'i32'], returns: 'i32' },
    fcntl: isArm64
      ? { args: ['i32', 'i32', 'u64', 'u64', 'u64', 'u64', 'u64', 'u64', 'i32'], returns: 'i32' }
      : { args: ['i32', 'i32', 'i32'], returns: 'i32' },
  });
  const fcntlInt = isArm64
    ? (fd, cmd, arg) => symbols.fcntl(fd, cmd, 0n, 0n, 0n, 0n, 0n, 0n, arg)
    : (fd, cmd, arg) => symbols.fcntl(fd, cmd, arg);
  const fds = new Int32Array(2);
  if (symbols.pipe(ptr(fds)) !== 0) throw new Error('pipe failed');
  fcntlInt(fds[1], 2, 1);
  return {
    rfd: fds[0],
    wfd: fds[1],
    close: () => {
      symbols.close(fds[0]);
      symbols.close(fds[1]);
    },
    countMyPipes: () => {
      const needed = symbols.proc_pidinfo(process.pid, 1, 0, null, 0);
      if (needed <= 0) return 0;
      const cap = needed + 64 * 8;
      const buf = new ArrayBuffer(cap);
      const got = symbols.proc_pidinfo(process.pid, 1, 0, ptr(new Uint8Array(buf)), cap);
      const view = new DataView(buf);
      let count = 0;
      for (let i = 0; i < Math.floor(got / 8); i++) {
        if (view.getUint32(i * 8 + 4, true) === 6) count++;
      }
      return count;
    },
    pipeHandlesOf: (pid) => {
      const needed = symbols.proc_pidinfo(pid, 1, 0, null, 0);
      if (needed <= 0) return [];
      const cap = needed + 64 * 8;
      const buf = new ArrayBuffer(cap);
      const got = symbols.proc_pidinfo(pid, 1, 0, ptr(new Uint8Array(buf)), cap);
      const view = new DataView(buf);
      const pbuf = new ArrayBuffer(184);
      const pview = new DataView(pbuf);
      const out = [];
      for (let i = 0; i < Math.floor(got / 8); i++) {
        if (view.getUint32(i * 8 + 4, true) !== 6) continue;
        const fd = view.getInt32(i * 8, true);
        if (symbols.proc_pidfdinfo(pid, fd, 6, ptr(new Uint8Array(pbuf)), 184) === 184) {
          out.push({ fd, handle: pview.getBigUint64(160, true).toString(16) });
        }
      }
      return out;
    },
  };
}

describe.skipIf(!IS_MAC)('macOS inherited pipe mark (fnetai/end-tree#7)', () => {
  test('kills a hidden-env orphan while sparing a neighbour with its own fd 3 in the same group', async () => {
    const neighbourPipe = makeRawMacPipe();
    const step = newMark();
    let oursPid = null;
    let neighbourPid = null;
    try {
      // Neighbour in the SAME process group with its own unrelated pipe on fd 3.
      const nsh = spawn('/bin/sh', ['-c', '/bin/sleep 30 >/dev/null 2>&1 & echo $!'], {
        stdio: ['ignore', 'pipe', 'pipe', neighbourPipe.rfd],
      });
      neighbourPid = Number(await waitLine(nsh.stdout));
      await waitExit(nsh);
      await waitOrphan(neighbourPid);

      // Our unit spawns a hidden-env /bin/sleep 30 whose shell exits immediately.
      const env = childEnv({}, step);
      const stdio = childStdio(['ignore', 'pipe', 'pipe'], step);
      const osh = spawn('/bin/sh', ['-c', '/bin/sleep 30 >/dev/null 2>&1 & echo $!'], { env, stdio });
      oursPid = Number(await waitLine(osh.stdout));
      await waitExit(osh);
      await waitOrphan(oursPid);

      expect(isAlive(oursPid)).toBe(true);
      expect(isAlive(neighbourPid)).toBe(true);

      await endChildren([], { mark: step, grace: 500 });

      expect(isAlive(oursPid)).toBe(false);
      expect(isAlive(neighbourPid)).toBe(true);
    } finally {
      killSafe(oursPid);
      killSafe(neighbourPid);
      neighbourPipe.close();
    }
  });

  test('creates one pipe for the innermost unit and outer step matches the union', async () => {
    const outer = newMark();
    const inner = newMark();
    let sleepPid = null;
    try {
      const env = childEnv({}, [outer, inner]);
      const stdio = childStdio(['ignore', 'pipe', 'pipe'], [outer, inner]);
      const fdsList = (env[SPEC.FNET_RUN_FDS_ENV] || '').split(SPEC.FNET_RUN_FDS_SEP).filter(Boolean);
      expect(fdsList.length).toBe(1);

      const sh = spawn('/bin/sh', ['-c', '/bin/sleep 30 >/dev/null 2>&1 & echo $!'], { env, stdio });
      sleepPid = Number(await waitLine(sh.stdout));
      await waitExit(sh);
      await waitOrphan(sleepPid);

      expect(isAlive(sleepPid)).toBe(true);
      await endChildren([], { mark: outer, grace: 500 });
      expect(isAlive(sleepPid)).toBe(false);
    } finally {
      killSafe(sleepPid);
    }
  });

  test('nested flow preserves outer fd across SIGKILL of inner flow', async () => {
    const outer = newMark();
    const script = path.join(tmpDir, 'nested-inner.mjs');
    fs.writeFileSync(script, `
      import { spawn } from 'node:child_process';
      import { SPEC, childEnv, childStdio, newMark } from ${JSON.stringify(END_TREE_ENTRY)};
      const inner = newMark();
      const env = childEnv({}, inner);
      const stdio = childStdio(['ignore', 'pipe', 'pipe'], inner);
      const sh = spawn('/bin/sh', ['-c', '/bin/sleep 30 >/dev/null 2>&1 & echo $!'], { env, stdio });
      let out = '';
      sh.stdout.on('data', (c) => { out += c; });
      sh.on('exit', () => {
        console.log(JSON.stringify({ sleepPid: Number(out.trim()), fds: env[SPEC.FNET_RUN_FDS_ENV] }));
      });
      setTimeout(() => {}, 30000);
    `);

    let innerProc = null;
    let sleepPid = null;
    try {
      const env = childEnv({}, outer);
      const stdio = childStdio(['ignore', 'pipe', 'pipe'], outer);
      innerProc = spawn(process.execPath, [script], { env, stdio });
      follow(innerProc, { mark: outer });
      const info = JSON.parse(await waitLine(innerProc.stdout));
      sleepPid = info.sleepPid;

      // Both outer (fd 3) and inner (fd 4) must be advertised and inherited.
      const pairs = info.fds.split(',').filter(Boolean);
      expect(pairs.length).toBe(2);
      expect(pairs[0].startsWith('3=')).toBe(true);
      expect(pairs[1].startsWith('4=')).toBe(true);

      await waitOrphan(sleepPid);
      expect(isAlive(sleepPid)).toBe(true);

      // SIGKILL the inner flow.
      innerProc.kill('SIGKILL');
      await waitExit(innerProc);
      await sleepMs(80);
      expect(isAlive(sleepPid)).toBe(true);

      // Outer still owns and kills the orphan via fd 3.
      await endChildren([], { mark: outer, grace: 500 });
      expect(isAlive(sleepPid)).toBe(false);
    } finally {
      killSafe(sleepPid);
      if (innerProc?.pid) killSafe(innerProc.pid);
    }
  });

  test('drops wrong, malformed, or non-pipe FNET_RUN_FDS entries without forwarding them', async () => {
    const dummyFile = path.join(tmpDir, 'not-a-pipe.txt');
    fs.writeFileSync(dummyFile, 'hello');
    const script = path.join(tmpDir, 'stale-fds.mjs');
    fs.writeFileSync(script, `
      import { SPEC, childEnv, childStdio, newMark } from ${JSON.stringify(END_TREE_ENTRY)};
      const m = newMark();
      const env = childEnv({}, m);
      const stdio = childStdio(['ignore', 'pipe', 'pipe'], m);
      console.log(JSON.stringify({ fds: env[SPEC.FNET_RUN_FDS_ENV], stdio }));
    `);

    const fileFd = fs.openSync(dummyFile, 'r');
    try {
      const proc = spawn(process.execPath, [script], {
        env: {
          ...process.env,
          [SPEC.FNET_RUN_FDS_ENV]: '3=deadbeef,4=nothex,2=abc,5=1234567890abcdef1,3=1111',
        },
        stdio: ['ignore', 'pipe', 'pipe', fileFd],
      });
      const out = JSON.parse(await waitLine(proc.stdout));
      await waitExit(proc);

      const pairs = out.fds.split(',').filter(Boolean);
      expect(pairs.length).toBe(1);
      expect(pairs[0].startsWith('3=')).toBe(true);
      expect(pairs[0]).not.toBe('3=deadbeef');
      expect(out.stdio.length).toBe(4);
      expect(out.stdio[3]).toBeGreaterThanOrEqual(10);
    } finally {
      fs.closeSync(fileFd);
    }
  });

  test('releases unit pipes in endChildren without leaking descriptors across 100 iterations', async () => {
    const probe = makeRawMacPipe();
    try {
      // Warm up one cycle so lazy globals settle.
      {
        const m = newMark();
        const c = spawn('/usr/bin/true', [], { env: childEnv({}, m), stdio: childStdio('ignore', m) });
        follow(c, { mark: m });
        await waitExit(c);
        await endChildren([c], { mark: m, grace: 500 });
      }
      const before = probe.countMyPipes();
      for (let i = 0; i < 100; i++) {
        const m = newMark();
        const c = spawn('/usr/bin/true', [], { env: childEnv({}, m), stdio: childStdio('ignore', m) });
        follow(c, { mark: m });
        await waitExit(c);
        await endChildren([c], { mark: m, grace: 500 });
      }
      const after = probe.countMyPipes();
      expect(after - before).toBeLessThanOrEqual(2);
    } finally {
      probe.close();
    }
  });

  test('releaseMark closes both ends immediately when no reader remains across 100 marks', async () => {
    const probe = makeRawMacPipe();
    try {
      // Warm up one cycle so lazy globals settle.
      {
        const m = newMark();
        const c = spawn('/usr/bin/true', [], { env: childEnv({}, m), stdio: childStdio('ignore', m) });
        await waitExit(c);
        releaseMark(m);
      }
      const before = probe.countMyPipes();
      for (let i = 0; i < 100; i++) {
        const m = newMark();
        const c = spawn('/usr/bin/true', [], { env: childEnv({}, m), stdio: childStdio('ignore', m) });
        await waitExit(c);
        releaseMark(m);
      }
      const after = probe.countMyPipes();
      expect(after - before).toBeLessThanOrEqual(2);
    } finally {
      probe.close();
    }
  });

  test('releaseMark keeps write end pinned while an orphan holds read end, then prunes after outer endChildren', async () => {
    const probe = makeRawMacPipe();
    const outer = newMark();
    const inner = newMark();
    let sleepPid = null;
    try {
      const basePipes = probe.countMyPipes();
      const env = childEnv({}, [outer, inner]);
      const stdio = childStdio(['ignore', 'pipe', 'pipe'], [outer, inner]);
      const sh = spawn('/bin/sh', ['-c', '/bin/sleep 30 >/dev/null 2>&1 & echo $!'], { env, stdio });
      sleepPid = Number(await waitLine(sh.stdout));
      await waitExit(sh);
      await waitOrphan(sleepPid);

      // Releasing inner closes our read end (rfd), leaving write end (wfd) pinned because orphan still reads.
      releaseMark(inner);
      const whileOrphanAlive = probe.countMyPipes();
      expect(whileOrphanAlive).toBeGreaterThanOrEqual(basePipes + 1);
      expect(isAlive(sleepPid)).toBe(true);

      // Outer matches the union handle, kills orphan, and prunes the pinned write end.
      await endChildren([], { mark: outer, grace: 500 });
      expect(isAlive(sleepPid)).toBe(false);
      releaseMark(outer);
      expect(probe.countMyPipes()).toBe(basePipes);
    } finally {
      killSafe(sleepPid);
      probe.close();
    }
  });

  test('interoperates cleanly between old (0.3.0-style) and new end-tree both ways', async () => {
    // 1. Outer new, inner ignores FNET_RUN_FDS and uses plain stdio: 'ignore'.
    const outer = newMark();
    const innerIgnoresScript = path.join(tmpDir, 'old-inner.mjs');
    fs.writeFileSync(innerIgnoresScript, `
      import { spawn } from 'node:child_process';
      const sh = spawn('/usr/bin/true', [], { stdio: 'ignore' });
      sh.on('exit', (code) => process.exit(code ?? 0));
    `);
    {
      const proc = spawn(process.execPath, [innerIgnoresScript], {
        env: childEnv({}, outer),
        stdio: childStdio(['ignore', 'pipe', 'pipe'], outer),
      });
      follow(proc, { mark: outer });
      await waitExit(proc);
      expect(proc.exitCode).toBe(0);
      await endChildren([proc], { mark: outer, grace: 500 });
    }

    // 2. Outer 0.3.0-style (FNET_RUNS only, no FNET_RUN_FDS), inner new kills its own orphan.
    const newInnerScript = path.join(tmpDir, 'new-inner.mjs');
    fs.writeFileSync(newInnerScript, `
      import { spawn } from 'node:child_process';
      import { childEnv, childStdio, endChildren, newMark } from ${JSON.stringify(END_TREE_ENTRY)};
      const m = newMark();
      const sh = spawn('/bin/sh', ['-c', '/bin/sleep 30 >/dev/null 2>&1 & echo $!'], {
        env: childEnv({}, m),
        stdio: childStdio(['ignore', 'pipe', 'pipe'], m),
      });
      let out = '';
      sh.stdout.on('data', (c) => { out += c; });
      sh.on('exit', async () => {
        const pid = Number(out.trim());
        await new Promise((r) => setTimeout(r, 100));
        await endChildren([], { mark: m, grace: 500 });
        let alive = true;
        try { process.kill(pid, 0); } catch { alive = false; }
        console.log(JSON.stringify({ pid, alive }));
      });
    `);
    {
      const cleanEnv = { ...process.env, [SPEC.FNET_RUNS_ENV]: 'legacy-outer' };
      delete cleanEnv[SPEC.FNET_RUN_FDS_ENV];
      const proc = spawn(process.execPath, [newInnerScript], {
        env: cleanEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const result = JSON.parse(await waitLine(proc.stdout));
      await waitExit(proc);
      expect(result.pid).toBeGreaterThan(0);
      expect(result.alive).toBe(false);
    }
  });

  test('childStdio returns dense arrays for inherit and sparse inherited fd gaps', async () => {
    const m = newMark();
    const inheritedStdio = childStdio('inherit', m);
    expect(Array.isArray(inheritedStdio)).toBe(true);
    expect(inheritedStdio.slice(0, 3)).toEqual(['inherit', 'inherit', 'inherit']);
    expect(inheritedStdio.length).toBe(4);
    expect(inheritedStdio[3]).toBeGreaterThanOrEqual(10);
    for (let i = 0; i < inheritedStdio.length; i++) {
      expect(i in inheritedStdio).toBe(true);
      expect(inheritedStdio[i]).not.toBeUndefined();
    }
    releaseMark(m);

    // Verified inherited pipe placed at fd 5 (leaving fd 3 and 4 unoccupied) yields a dense array.
    const gapPipe = makeRawMacPipe();
    const gapScript = path.join(tmpDir, 'dense-gap.mjs');
    fs.writeFileSync(gapScript, `
      import { childStdio, newMark, releaseMark } from ${JSON.stringify(END_TREE_ENTRY)};
      const m = newMark();
      const s = childStdio('pipe', m);
      console.log(JSON.stringify({ len: s.length, s, hasHoles: s.some((v) => v === undefined) }));
      releaseMark(m);
    `);
    try {
      const myPipes = gapPipe.pipeHandlesOf(process.pid);
      const rInfo = myPipes.find((p) => p.fd === gapPipe.rfd);
      expect(rInfo).toBeTruthy();
      const proc = spawn(process.execPath, [gapScript], {
        env: { ...process.env, [SPEC.FNET_RUN_FDS_ENV]: `5=${rInfo.handle}` },
        stdio: ['ignore', 'pipe', 'pipe', 'ignore', 'ignore', gapPipe.rfd],
      });
      const out = JSON.parse(await waitLine(proc.stdout));
      await waitExit(proc);
      expect(out.hasHoles).toBe(false);
      expect(out.len).toBe(6);
      expect(out.s[3]).toBeGreaterThanOrEqual(10);
      expect(out.s[4]).toBe('ignore');
      expect(out.s[5]).toBe(5);
    } finally {
      gapPipe.close();
    }
  });
});
