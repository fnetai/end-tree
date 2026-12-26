import { afterAll, describe, expect, test } from 'bun:test';
import { dlopen, ptr } from 'bun:ffi';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SPEC, childEnv, endChildren, follow, newMark, startIn } from '../src/index.js';
import { readTable } from '../src/machine.js';
import { closeAllPipes, holdHandlesFor, prunePipes } from '../src/pipes.js';

const IS_MAC = process.platform === 'darwin';
const END_TREE_ENTRY = path.resolve(import.meta.dir, '../src/index.js');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'end-tree-fd-'));

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const openFdCount = () => fs.readdirSync('/dev/fd').length;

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
      const nsh = spawn('/bin/sh', ['-c', '/bin/sleep 30 >/dev/null 2>&1 & echo $!'], {
        stdio: ['ignore', 'pipe', 'pipe', neighbourPipe.rfd],
      });
      neighbourPid = Number(await waitLine(nsh.stdout));
      await waitExit(nsh);
      await waitOrphan(neighbourPid);

      const osh = startIn(step, { stdio: ['ignore', 'pipe', 'pipe'] }, (o) =>
        spawn('/bin/sh', ['-c', '/bin/sleep 30 >/dev/null 2>&1 & echo $!'], o)
      );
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

  test('one pipe per command covers the full step chain so outer step matches inner orphan', async () => {
    const outer = newMark();
    const inner = newMark();
    let sleepPid = null;
    let seenFds = null;
    try {
      const sh = startIn([outer, inner], { stdio: ['ignore', 'pipe', 'pipe'] }, (o) => {
        seenFds = o.env[SPEC.FNET_RUN_FDS_ENV];
        return spawn('/bin/sh', ['-c', '/bin/sleep 30 >/dev/null 2>&1 & echo $!'], o);
      });
      const fdsList = (seenFds || '').split(SPEC.FNET_RUN_FDS_SEP).filter(Boolean);
      expect(fdsList.length).toBe(1);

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
      import { SPEC, newMark, startIn } from ${JSON.stringify(END_TREE_ENTRY)};
      const inner = newMark();
      let seenFds = '';
      const sh = startIn(inner, { stdio: ['ignore', 'pipe', 'pipe'] }, (o) => {
        seenFds = o.env[SPEC.FNET_RUN_FDS_ENV];
        return spawn('/bin/sh', ['-c', '/bin/sleep 30 >/dev/null 2>&1 & echo $!'], o);
      });
      let out = '';
      sh.stdout.on('data', (c) => { out += c; });
      sh.on('exit', () => {
        console.log(JSON.stringify({ sleepPid: Number(out.trim()), fds: seenFds }));
      });
      setTimeout(() => {}, 30000);
    `);

    let innerProc = null;
    let sleepPid = null;
    try {
      innerProc = startIn(outer, { stdio: ['ignore', 'pipe', 'pipe'] }, (o) =>
        spawn(process.execPath, [script], o)
      );
      follow(innerProc, { mark: outer });
      const info = JSON.parse(await waitLine(innerProc.stdout));
      sleepPid = info.sleepPid;

      const pairs = info.fds.split(',').filter(Boolean);
      expect(pairs.length).toBe(2);
      expect(pairs[0].startsWith('3=')).toBe(true);
      expect(pairs[1].startsWith('4=')).toBe(true);

      await waitOrphan(sleepPid);
      expect(isAlive(sleepPid)).toBe(true);

      innerProc.kill('SIGKILL');
      await waitExit(innerProc);
      await sleepMs(80);
      expect(isAlive(sleepPid)).toBe(true);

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
      import { SPEC, newMark, startIn } from ${JSON.stringify(END_TREE_ENTRY)};
      const m = newMark();
      startIn(m, { stdio: ['ignore', 'pipe', 'pipe'] }, (o) => {
        console.log(JSON.stringify({ fds: o.env[SPEC.FNET_RUN_FDS_ENV], stdio: o.stdio }));
        return { pid: undefined };
      });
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

  test('200 commands using childEnv only open zero extra descriptors', async () => {
    const warm = newMark();
    const w = spawn('/usr/bin/true', { stdio: 'ignore', env: childEnv({}, warm) });
    follow(w, { mark: warm });
    await new Promise((r) => w.on('close', r));

    const before = openFdCount();
    for (let i = 0; i < 200; i++) {
      const k = newMark();
      const c = spawn('/usr/bin/true', { stdio: 'ignore', env: childEnv({}, k) });
      follow(c, { mark: k });
      await new Promise((r) => c.on('close', r));
    }
    const after = openFdCount();
    expect(after).toBe(before);
  });

  test('200 commands using startIn return open descriptors to start count', async () => {
    const warm = newMark();
    const w = startIn(warm, { stdio: 'ignore' }, (o) => spawn('/usr/bin/true', o));
    follow(w, { mark: warm });
    await new Promise((r) => w.on('close', r));

    const before = openFdCount();
    for (let i = 0; i < 200; i++) {
      const k = newMark();
      const c = startIn(k, { stdio: 'ignore' }, (o) => spawn('/usr/bin/true', o));
      follow(c, { mark: k });
      await new Promise((r) => c.on('close', r));
    }
    await sleepMs(20);
    const after = openFdCount();
    expect(after).toBe(before);
  });

  test('failed spawn (ENOENT and thrown error) closes both pipe ends immediately', async () => {
    const before = openFdCount();
    for (let i = 0; i < 20; i++) {
      const k = newMark();
      const c = startIn(k, { stdio: 'ignore' }, (o) => spawn('/definitely-not-a-real-binary-xyz', o));
      await new Promise((resolve) => {
        c.once('error', () => resolve());
        c.once('exit', () => resolve());
      });
    }
    for (let i = 0; i < 20; i++) {
      const k = newMark();
      expect(() => startIn(k, { stdio: 'ignore' }, () => { throw new Error('boom'); })).toThrow('boom');
    }
    for (let i = 0; i < 20; i++) {
      const k = newMark();
      const fake = startIn(k, { stdio: 'ignore' }, () => ({ pid: undefined }));
      expect(fake.pid).toBeUndefined();
    }
    expect(openFdCount()).toBe(before);
  });

  test('reusing a mark keeps earlier command orphan tracked until both end', async () => {
    const step = newMark();
    const before = openFdCount();
    let pid1 = null;
    let pid2 = null;
    try {
      const sh1 = startIn(step, { stdio: ['ignore', 'pipe', 'pipe'] }, (o) =>
        spawn('/bin/sh', ['-c', '/bin/sleep 30 >/dev/null 2>&1 & echo $!'], o)
      );
      follow(sh1, { mark: step });
      pid1 = Number(await waitLine(sh1.stdout));
      await waitExit(sh1);
      await waitOrphan(pid1);

      // Second command reuses the exact same mark while pid1 is still alive.
      const sh2 = startIn(step, { stdio: ['ignore', 'pipe', 'pipe'] }, (o) =>
        spawn('/bin/sh', ['-c', '/bin/sleep 30 >/dev/null 2>&1 & echo $!'], o)
      );
      follow(sh2, { mark: step });
      pid2 = Number(await waitLine(sh2.stdout));
      await waitExit(sh2);
      await waitOrphan(pid2);

      expect(isAlive(pid1)).toBe(true);
      expect(isAlive(pid2)).toBe(true);
      expect(openFdCount()).toBeGreaterThanOrEqual(before + 2);

      await endChildren([], { mark: step, grace: 500 });
      expect(isAlive(pid1)).toBe(false);
      expect(isAlive(pid2)).toBe(false);
      expect(openFdCount()).toBe(before);
    } finally {
      killSafe(pid1);
      killSafe(pid2);
    }
  });

  test('50 concurrent commands via startIn all end with their mark and leak no descriptors', async () => {
    const step = newMark();
    const before = openFdCount();
    const sleepPids = [];
    try {
      const procs = [];
      for (let i = 0; i < 50; i++) {
        const sh = startIn(step, { stdio: ['ignore', 'pipe', 'pipe'] }, (o) =>
          spawn('/bin/sh', ['-c', '/bin/sleep 30 >/dev/null 2>&1 & echo $!'], o)
        );
        follow(sh, { mark: step });
        procs.push(sh);
      }
      const pids = await Promise.all(procs.map((p) => waitLine(p.stdout).then(Number)));
      sleepPids.push(...pids);
      await Promise.all(procs.map(waitExit));
      await sleepMs(100);
      expect(sleepPids.every(isAlive)).toBe(true);

      await endChildren([], { mark: step, grace: 500 });
      expect(sleepPids.some(isAlive)).toBe(false);
      expect(openFdCount()).toBe(before);
    } finally {
      for (const pid of sleepPids) killSafe(pid);
    }
  });

  test('interoperates cleanly between old (0.3.0-style) and new end-tree both ways', async () => {
    const outer = newMark();
    const innerIgnoresScript = path.join(tmpDir, 'old-inner.mjs');
    fs.writeFileSync(innerIgnoresScript, `
      import { spawn } from 'node:child_process';
      const sh = spawn('/usr/bin/true', [], { stdio: 'ignore' });
      sh.on('exit', (code) => process.exit(code ?? 0));
    `);
    {
      const proc = startIn(outer, { stdio: ['ignore', 'pipe', 'pipe'] }, (o) =>
        spawn(process.execPath, [innerIgnoresScript], o)
      );
      follow(proc, { mark: outer });
      await waitExit(proc);
      expect(proc.exitCode).toBe(0);
      await endChildren([proc], { mark: outer, grace: 500 });
    }

    const newInnerScript = path.join(tmpDir, 'new-inner.mjs');
    fs.writeFileSync(newInnerScript, `
      import { spawn } from 'node:child_process';
      import { endChildren, newMark, startIn } from ${JSON.stringify(END_TREE_ENTRY)};
      const m = newMark();
      const sh = startIn(m, { stdio: ['ignore', 'pipe', 'pipe'] }, (o) =>
        spawn('/bin/sh', ['-c', '/bin/sleep 30 >/dev/null 2>&1 & echo $!'], o)
      );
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

  test('startIn produces dense stdio arrays for inherit and sparse inherited fd gaps', async () => {
    const m = newMark();
    let seenInherit = null;
    startIn(m, { stdio: 'inherit' }, (o) => {
      seenInherit = o.stdio;
      return { pid: undefined };
    });
    expect(Array.isArray(seenInherit)).toBe(true);
    expect(seenInherit.slice(0, 3)).toEqual(['inherit', 'inherit', 'inherit']);
    expect(seenInherit.length).toBe(4);
    expect(seenInherit[3]).toBeGreaterThanOrEqual(10);
    for (let i = 0; i < seenInherit.length; i++) {
      expect(i in seenInherit).toBe(true);
      expect(seenInherit[i]).not.toBeUndefined();
    }

    const gapPipe = makeRawMacPipe();
    const gapScript = path.join(tmpDir, 'dense-gap.mjs');
    fs.writeFileSync(gapScript, `
      import { newMark, startIn } from ${JSON.stringify(END_TREE_ENTRY)};
      const m = newMark();
      startIn(m, { stdio: 'pipe' }, (o) => {
        console.log(JSON.stringify({ len: o.stdio.length, s: o.stdio, hasHoles: o.stdio.some((v) => v === undefined) }));
        return { pid: undefined };
      });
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

  test('startIn preserves deleted env keys when options.env omits a key from process.env', async () => {
    const key = 'END_TREE_DELETED_TEST_KEY';
    const prev = process.env[key];
    process.env[key] = 'should-be-gone';
    try {
      const customEnv = { ...process.env };
      delete customEnv[key];
      let sawKey = true;
      startIn(newMark(), { env: customEnv, stdio: 'ignore' }, (o) => {
        sawKey = key in o.env;
        return { pid: undefined };
      });
      expect(sawKey).toBe(false);
    } finally {
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
  });
});

describe('startIn cross-platform behavior', () => {
  test('runs child with FNET_RUNS containing step and matches childEnv on non-macOS', async () => {
    const step = newMark();
    const baseStdio = ['ignore', 'pipe', 'pipe'];
    let seenOpts = null;
    const child = startIn(step, { stdio: baseStdio }, (o) => {
      seenOpts = o;
      return spawn(
        process.execPath,
        [
          '-e',
          `console.log(JSON.stringify({ runs: process.env[${JSON.stringify(SPEC.FNET_RUNS_ENV)}] || '', fds: process.env[${JSON.stringify(SPEC.FNET_RUN_FDS_ENV)}] ?? null }))`,
        ],
        o
      );
    });
    const out = JSON.parse(await waitLine(child.stdout));
    await waitExit(child);
    expect(child.exitCode).toBe(0);
    expect(out.runs.split(SPEC.FNET_RUNS_SEP)).toContain(step);
    if (process.platform === 'darwin') {
      expect(typeof out.fds).toBe('string');
      expect(out.fds.length).toBeGreaterThan(0);
    } else {
      expect(out.fds).toBeNull();
      expect(seenOpts.stdio).toEqual(baseStdio);
    }
  });

  test('preserves deleted env keys when options.env omits a key from process.env', () => {
    const key = 'END_TREE_XPLAT_DELETED_KEY';
    const prev = process.env[key];
    process.env[key] = 'should-be-gone';
    try {
      const customEnv = { ...process.env };
      delete customEnv[key];
      let sawKey = true;
      startIn(newMark(), { env: customEnv, stdio: 'ignore' }, (o) => {
        sawKey = key in o.env;
        return { pid: undefined };
      });
      expect(sawKey).toBe(false);
    } finally {
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
  });

  test('propagates synchronous throws from spawnFn cleanly', () => {
    expect(() =>
      startIn(newMark(), { stdio: 'ignore' }, () => {
        throw new Error('xplat-spawn-boom');
      })
    ).toThrow('xplat-spawn-boom');
  });
});

describe.skipIf(!IS_MAC)('pipe handle reuse prevention while a tree is ending', () => {
  test('held pipe entries stay open across prunePipes and closeAllPipes until release', async () => {
    const shared = globalThis[Symbol.for('@fnet/ending')];
    const mark = newMark();
    const child = startIn(mark, { stdio: ['ignore', 'ignore', 'ignore'] }, (o) => spawn('sh', ['-c', 'exit 0'], o));
    const held = holdHandlesFor(shared, mark);
    expect(held.handles.size).toBe(1);
    const [handle] = held.handles;
    await waitExit(child);
    prunePipes(shared);
    expect([...shared.pipes].some((e) => e.handle === handle)).toBe(true);
    closeAllPipes(shared);
    expect([...shared.pipes].some((e) => e.handle === handle)).toBe(true);
    held.release();
    held.release(); // idempotent
    expect([...shared.pipes].some((e) => e.handle === handle)).toBe(false);
  });

  test('ending one run never kills a SIP-hidden orphan of another run via reused pipe handle', async () => {
    const baseFds = openFdCount();
    const lost = [];
    const orphans = [];
    try {
      for (let i = 0; i < 60; i++) {
        const markA = newMark();
        const childA = startIn(markA, { stdio: ['ignore', 'ignore', 'ignore'] }, (o) =>
          spawn('/bin/sh', ['-c', 'exit 0'], o)
        );
        follow(childA, { mark: markA });
        // Start ending run A WITHOUT awaiting so its tree holds markA's pipe handle across run B's spawn.
        const endA = endChildren([childA], { mark: markA });
        await waitExit(childA);

        const markB = newMark();
        const childB = startIn(markB, { stdio: ['ignore', 'pipe', 'ignore'] }, (o) =>
          spawn('/bin/sh', ['-c', '/bin/sleep 30 & echo $!'], o)
        );
        const orphanPid = Number(await waitLine(childB.stdout));
        orphans.push({ markB, orphanPid });
        await waitExit(childB);
        await waitOrphan(orphanPid);
        await endA;

        if (!isAlive(orphanPid)) lost.push(i);
        await endChildren([], { mark: markB });
        killSafe(orphanPid);
      }
      expect(lost).toEqual([]);
      // Wait briefly for kernel to observe closed read ends and prune cleanly.
      await sleepMs(100);
      prunePipes(globalThis[Symbol.for('@fnet/ending')]);
      expect(openFdCount()).toBeLessThanOrEqual(baseFds + 2);
    } finally {
      for (const { orphanPid } of orphans) killSafe(orphanPid);
    }
  }, 60_000);
});
