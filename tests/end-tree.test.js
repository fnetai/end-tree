// That nothing is left, and nobody else is touched. Run with: bun test tests/end-tree.test.js
// The rules are those of fnetai/cli#515, "ending on a signal"; how whole runs end is tested in fnetai/shell-flow.
import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { Tree } from '../src/tree.js';

const END_TREE = path.resolve(import.meta.dir, '..', 'src', 'index.js');
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'end-tree-')));
const started = new Set();
const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
afterAll(() => {
  for (const pid of started) if (alive(pid)) process.kill(pid, 'SIGKILL');
  fs.rmSync(dir, { recursive: true, force: true });
});

// Writes its number, each signal it hears, and "tidy" when it has ended in order.
// `ignores`: goes on after a signal; <ms>: needs so long; `helper`: runs a command of half a second to clean up.
fs.writeFileSync(path.join(dir, 'program.mjs'), `
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const [said, how] = process.argv.slice(2);
const say = (text) => fs.appendFileSync(said, text + ' ');
let heard = 0;
const end = (name) => {
  say(name);
  if (how === 'ignores') return;
  if (heard++) process.exit(1);
  if (how === 'helper') spawn('sleep', ['0.5']).on('exit', (code) => { if (code === 0) say('tidy'); process.exit(0); });
  else setTimeout(() => { say('tidy'); process.exit(0); }, Number(how));
};
process.on('SIGTERM', () => end('TERM'));
process.on('SIGINT', () => end('INT'));
say(process.pid);
setTimeout(() => process.exit(0), 25000);
`);

let n = 0;
function program(how) {
  const said = path.join(dir, `said-${++n}`);
  const words = () => (fs.existsSync(said) ? fs.readFileSync(said, 'utf8').trim().split(' ') : []);
  return {
    said,
    command: `"${process.execPath}" "${path.join(dir, 'program.mjs')}" "${said}" ${how}`,
    pid: () => Number(words()[0]),
    heard: () => words().slice(1),
    async up() {
      for (let i = 0; i < 200 && words().length === 0; i++) await Bun.sleep(25);
      expect(Number(words()[0])).toBeGreaterThan(1);
      started.add(Number(words()[0]));
    },
  };
}
/** The system's own `sleep`, which on macOS does not show its environment. Its number is written to a file. */
function systemSleep() {
  const file = path.join(dir, `sleep-${++n}`);
  return {
    said: file,
    command: `/bin/sleep 25 & echo $! > "${file}"`,
    pid: () => Number(fs.readFileSync(file, 'utf8')),
    async up() {
      for (let i = 0; i < 200 && !(fs.existsSync(file) && fs.readFileSync(file, 'utf8')); i++) await Bun.sleep(25);
      started.add(this.pid());
    },
  };
}

// `; true` keeps the shell and the program two processes, as dash (Debian, Ubuntu) always has them.
const inAShell = (command) => `${command}; true`;
const PRELUDE = `import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import endTree, { Run, childEnv, endChildren, follow, marks, newMark } from ${JSON.stringify(END_TREE)};
const sh = (command, { step, ...options } = {}) => spawn('/bin/sh', ['-c', command], { stdio: 'ignore', env: childEnv({}, step), ...options });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const there = (file) => { try { process.kill(Number(readFileSync(file, 'utf8').split(' ')[0]), 0); console.error('there'); } catch { console.error('gone'); } };
`;

/** Runs a script, waits for its programs, does something to it, and says how it ended. */
async function ends(script, programs, act = () => {}, { before } = {}) {
  if (before) {
    spawn('/bin/sh', ['-c', before.command], { stdio: 'ignore', detached: true });
    await before.up();
  }
  const file = path.join(dir, `script-${++n}.mjs`);
  fs.writeFileSync(file, PRELUDE + script);
  const child = spawn(process.execPath, [file], { stdio: ['ignore', 'ignore', 'pipe'], detached: true });
  let err = '';
  child.stderr.on('data', (data) => { err += data; });
  const over = new Promise((resolve) => child.once('exit', (code, signal) => resolve(signal ?? code)));
  for (const one of programs) await one.up();
  const began = Date.now();
  await act(child);
  const by = await over;
  const ms = Date.now() - began;
  await Bun.sleep(150);
  return { by, ms, err: err.trim(), left: programs.filter((one) => alive(one.pid())).length };
}
const q = JSON.stringify;
const posix = describe.skipIf(process.platform === 'win32');

posix('endTree', () => {
  test('ends a process and what is below it, in order, and resolves when it is gone', async () => {
    const one = program(700);
    const { by, left, err } = await ends(`const child = sh(${q(inAShell(one.command))}); child.on('exit', () => console.error('heard'));
      await sleep(900); await endTree(child); console.error('ended'); process.exit(0);`, [one]);
    expect({ by, left, err, heard: one.heard() }).toEqual({ by: 0, left: 0, err: 'heard\nended', heard: ['TERM', 'tidy'] });
  }, 30_000);

  test('kills what does not listen, after `grace`; also several at once', async () => {
    const [one, two] = [program('ignores'), program('ignores')];
    const { left, ms } = await ends(`const all = [sh(${q(inAShell(one.command))}), sh(${q(inAShell(two.command))})];
      await sleep(900); await endTree(all, { grace: 800 }); process.exit(0);`, [one, two]);
    expect(left).toBe(0);
    expect(ms).toBeLessThan(5000);
  }, 30_000);

  test('takes a number alone, too', async () => {
    const one = program(200);
    const { left } = await ends(`const child = sh(${q(inAShell(one.command))}); await sleep(900); await endTree({ pid: child.pid }); process.exit(0);`, [one]);
    expect({ left, heard: one.heard() }).toEqual({ left: 0, heard: ['TERM', 'tidy'] });
  }, 30_000);

  test('does not touch a program that was given the number of one that has ended', async () => {
    const other = program('ignores');
    const { by } = await ends(`const child = sh('true'); await sleep(300); Object.defineProperty(child, 'pid', { value: ${'Number((await import("node:fs")).readFileSync(process.env.OTHER, "utf8").split(" ")[0])'} });
      await endTree(child); follow(child, { hold: true, group: true }); await endChildren([child]); process.exit(4);`.replace('process.env.OTHER', q(other.said)), [], () => {}, { before: other });
    expect({ by, other: alive(other.pid()), heard: other.heard() }).toEqual({ by: 4, other: true, heard: [] });
  }, 30_000);

  test('of a process that has ended is nothing to do', async () => {
    const { by, ms } = await ends(`const child = sh('true'); await sleep(300); await endTree(child); await endTree([]); process.exit(4);`, []);
    expect(by).toBe(4);
    expect(ms).toBeLessThan(3000);
  }, 30_000);
});

posix('a command that leads a group of its own', () => {
  const alone = (command, more = '') => `const run = new Run(); const child = sh(${q(command)}, { detached: true });
    follow(child, { ours: true, group: true${more} });
    child.on('exit', async (code, signal) => { await run.mayGoOn({ code, signal }); console.error('went on'); });`;

  test('has not heard the Ctrl+C of the terminal, and is told at once', async () => {
    const one = program(500);
    const { by, ms, left, err } = await ends(alone(inAShell(one.command)), [one], (child) => process.kill(-child.pid, 'SIGINT'));
    expect({ by, left, err, heard: one.heard() }).toEqual({ by: 'SIGINT', left: 0, err: '', heard: ['TERM', 'tidy'] });
    expect(ms).toBeLessThan(2400);
  }, 30_000);

  test('its background programs end with it, and a command it runs to clean up is not cut off', async () => {
    const [back, one] = [program('ignores'), program('helper')];
    const { by, left } = await ends(alone(`${back.command} & ${inAShell(one.command)}`, ', grace: 2500'), [back, one], (child) => child.kill('SIGTERM'));
    expect({ by, left, heard: one.heard() }).toEqual({ by: 'SIGTERM', left: 0, heard: ['TERM', 'tidy'] });
  }, 30_000);
});

posix('one step beside others', () => {
  const steps = (first, second, then) => `const [a, b] = [newMark(), newMark()];
    const one = sh(${q(first)}, { step: a }); const two = sh(${q(second)}, { step: b });
    const release = follow(one, { ours: true, hold: true, mark: a }); follow(two, { ours: true });
    ${then}`;

  test('what it left behind ends with it, and what another left does not', async () => {
    const [mine, other] = [program(200), program('ignores')];
    const { by, err } = await ends(steps(`${mine.command} & true`, `${other.command} & true`, `await sleep(1500);
      await endChildren([one], { mark: a, silent: false, grace: 1500 }); release(); there(OTHER); process.exit(0);`.replace('OTHER', q(other.said))), [mine, other]);
    // What the other step left lives on for the steps after it, and ends with the program.
    expect({ by, err, mine: alive(mine.pid()), other: alive(other.pid()) }).toEqual({ by: 0, err: 'there', mine: false, other: false });
  }, 30_000);

  test("the system's own programs, too, and those of another step stay", async () => {
    // Detached: the script leads its group. That does not make everything in it ours.
    const [mine, below, other] = [systemSleep(), program(200), systemSleep()];
    const { err } = await ends(steps(`${mine.command}; (${inAShell(below.command)}) & true`, `${other.command}; true`, `await sleep(1500);
      await endChildren([one], { mark: a, silent: false, grace: 1500 }); release(); there(OTHER); process.exit(0);`.replace('OTHER', q(other.said))), [mine, below, other]);
    expect({ err, mine: alive(mine.pid()), below: below.heard(), other: alive(other.pid()) }).toEqual({ err: 'there', mine: false, below: ['TERM', 'tidy'], other: false });
  }, 30_000);
});

posix("the system's own programs, which on macOS hide their environment", () => {
  const leaves = (command) => `const child = sh(${q(command)}); follow(child, {}); child.on('exit', () => {}); setTimeout(() => {}, 20000);`;

  test('left behind by a command: they end', async () => {
    const [one, held] = [systemSleep(), program(100)];
    const { by, left } = await ends(leaves(`${one.command}; ${inAShell(held.command)}`), [one, held], (child) => child.kill('SIGTERM'));
    expect({ by, left }).toEqual({ by: 'SIGTERM', left: 0 });
  }, 30_000);

  test('that ignore Ctrl+C, as what a script puts into the background does: they are told at once', async () => {
    const [one, held] = [systemSleep(), program(100)];
    const { by, left, ms } = await ends(leaves(`${one.command}; ${inAShell(held.command)}`), [one, held], (child) => process.kill(-child.pid, 'SIGINT'));
    expect({ by, left, heard: held.heard() }).toEqual({ by: 'SIGINT', left: 0, heard: ['INT', 'tidy'] });
    expect(ms).toBeLessThan(2000);
  }, 30_000);

  test('two shells below the command, when Ctrl+C or SIGTERM ends both at once', async () => {
    for (const name of ['SIGINT', 'SIGTERM']) {
      const [one, held] = [systemSleep(), program(100)];
      // It ignores both, so it only ends when it is found.
      const inner = `trap "" INT TERM; ${one.command.replaceAll('"', '')}; trap - INT TERM; ${held.command.replaceAll('"', '')}; true`;
      const { by, left } = await ends(`const child = sh(${q(`/bin/sh -c '${inner}'; true`)}); follow(child, { grace: 1500 }); child.on('exit', () => {}); setTimeout(() => {}, 20000);`, [one, held], async (child) => {
        await Bun.sleep(200);
        process.kill(-child.pid, name);
      });
      expect({ by, left }).toEqual({ by: name, left: 0 });
    }
  }, 40_000);

  test('of others are left alone: of the script beside us, and of the script that became us', async () => {
    const [beside, before, held] = [systemSleep(), systemSleep(), program(100)];
    const [file, number] = [path.join(dir, `beside-${++n}.mjs`), path.join(dir, `number-${n}`)];
    fs.writeFileSync(file, `${PRELUDE}${leaves(inAShell(held.command))} (await import('node:fs')).writeFileSync(${q(number)}, String(process.pid));`);
    const script = spawn('/bin/sh', ['-c', `(${before.command}); /bin/sh -c '${beside.command.replaceAll('"', '')}'; sleep 0.3; exec "${process.execPath}" "${file}"`], { stdio: 'ignore', detached: true });
    const over = new Promise((resolve) => script.once('exit', resolve));
    for (const one of [beside, before, held]) await one.up();
    process.kill(Number(fs.readFileSync(number, 'utf8')), 'SIGTERM');
    await over;
    expect({ held: alive(held.pid()), others: [beside, before].map((one) => alive(one.pid())) }).toEqual({ held: false, others: [true, true] });
  }, 30_000);
});

posix('a program that leaves by process.exit', () => {
  test('ends what runs, what is still ending, and what a held step left behind', async () => {
    const [runs, ending, behind] = [program('ignores'), program('ignores'), program('ignores')];
    const { by, left, ms } = await ends(`const [one, two] = [sh(${q(inAShell(runs.command))}), sh(${q(inAShell(ending.command))})];
      const step = newMark(); follow(sh(${q(`${behind.command} & true`)}, { step }), { ours: true, hold: true, mark: step });
      follow(one, { ours: true });
      await sleep(1200); endTree(two); await sleep(500); process.exit(3);`, [runs, ending, behind]);
    expect({ by, left }).toEqual({ by: 3, left: 0 });
    expect(ms).toBeLessThan(8000);
  }, 30_000);
});

posix('the program is the root: what its commands started ends with it, however it ends', () => {
  const ways = {
    'there is nothing left to do': ['', 0],
    'process.exit': ['process.exit(3);', 3],
    'an error that nobody caught': ["throw new Error('x');", 1],
  };
  for (const [way, [last, code]] of Object.entries(ways)) {
    test(`${way}: in order, and with its own exit code`, async () => {
      const [back, hidden] = [program(700), systemSleep()];
      const { by, left } = await ends(`const child = sh(${q(`${back.command} & ${hidden.command}; true`)}); follow(child, {}); await sleep(1200); ${last}`, [back, hidden]);
      expect({ by, left, heard: back.heard() }).toEqual({ by: code, left: 0, heard: ['TERM', 'tidy'] });
    }, 30_000);
  }

  test('also what the program started itself', async () => {
    const own = program(200);
    const { by, left } = await ends(`follow(sh('true'), {}); spawn('/bin/sh', ['-c', ${q(`exec ${own.command}`)}], { stdio: 'ignore' }); await sleep(900); process.exit(2);`, [own]);
    expect({ by, left, heard: own.heard() }).toEqual({ by: 2, left: 0, heard: ['TERM', 'tidy'] });
  }, 30_000);

  test('also by a signal while no command runs', async () => {
    const back1 = program(200);
    const sigterm = await ends(`follow(sh(${q(`${back1.command} & true`)}), {}); await sleep(4000);`, [back1], async (child) => { await Bun.sleep(600); child.kill('SIGTERM'); });
    expect({ by: sigterm.by, left: sigterm.left, inTime: sigterm.ms < 3000, tidy: back1.heard().at(-1) }).toEqual({ by: 'SIGTERM', left: 0, inTime: true, tidy: 'tidy' });

    // Real PTY Ctrl+C (0x03) so the process and its background child are in the terminal foreground group.
    const back2 = program(200);
    const file = path.join(dir, `script-pty-${++n}.mjs`);
    fs.writeFileSync(file, `${PRELUDE}follow(sh(${q(`${back2.command} & true`)}), {}); await sleep(4000);`);
    const rcFile = path.join(dir, `pty-rc-${n}`);
    const ptyPy = path.join(dir, `pty-ctrlc-${n}.py`);
    fs.writeFileSync(ptyPy, `
import errno, fcntl, os, pty, select, shlex, subprocess, sys, termios, time
cmd, ready, rc_file = sys.argv[1], sys.argv[2], sys.argv[3]
master, slave = pty.openpty()
env = dict(os.environ)
env["PS1"] = "__READY__\\n"
env["HISTFILE"] = "/dev/null"
proc = subprocess.Popen(["bash", "--norc", "--noprofile", "-i"], stdin=slave, stdout=slave, stderr=slave, env=env, start_new_session=True, close_fds=True)
os.close(slave)
fcntl.fcntl(master, fcntl.F_SETFL, fcntl.fcntl(master, fcntl.F_GETFL) | os.O_NONBLOCK)
buf = b""
def drain(dur=0.1):
    global buf
    end = time.monotonic() + dur
    while time.monotonic() < end:
        r, _, _ = select.select([master], [], [], 0.02)
        if not r: continue
        try:
            d = os.read(master, 65536)
            if not d: break
            buf += d
        except OSError as e:
            if e.errno in (errno.EAGAIN, errno.EWOULDBLOCK): continue
            break
t0 = time.monotonic()
while b"__READY__" not in buf and time.monotonic() - t0 < 5.0:
    drain(0.05)
os.write(master, f"set -m; PROMPT_COMMAND='__rc=$?; if [ -f {shlex.quote(rc_file)}.go ]; then printf %d $__rc > {shlex.quote(rc_file)}; fi'\\n".encode())
drain(0.15)
os.write(master, f"touch {shlex.quote(rc_file)}.go; {cmd}\\n".encode())
t_ready = time.monotonic()
while not (os.path.exists(ready) and os.path.getsize(ready) > 0) and time.monotonic() - t_ready < 5.0:
    drain(0.05)
time.sleep(0.6)
t_sig = time.monotonic()
os.write(master, b"\\x03")
while not os.path.exists(rc_file) and time.monotonic() - t_sig < 5.0:
    drain(0.05)
elapsed = int((time.monotonic() - t_sig) * 1000)
rc = int(open(rc_file).read().strip()) if os.path.exists(rc_file) else -1
os.write(master, b"exit\\n")
try: proc.wait(timeout=2)
except subprocess.TimeoutExpired: proc.kill()
os.close(master)
print(f"{rc} {elapsed}")
`);
    const ptyRun = Bun.spawnSync(['python3', ptyPy, `${q(process.execPath)} ${q(file)}`, back2.said, rcFile], { stdout: 'pipe', stderr: 'pipe' });
    expect(ptyRun.exitCode, ptyRun.stderr.toString()).toBe(0);
    const [rcStr, msStr] = ptyRun.stdout.toString().trim().split(/\s+/);
    const by = Number(rcStr) === 130 ? 'SIGINT' : Number(rcStr);
    const ms = Number(msStr);
    await Bun.sleep(200);
    const left = alive(back2.pid()) ? 1 : 0;
    if (left) try { process.kill(back2.pid(), 'SIGKILL'); } catch {}
    expect({ by, left, inTime: ms < 3000, tidy: back2.heard().at(-1) }).toEqual({ by: 'SIGINT', left: 0, inTime: true, tidy: 'tidy' });
  }, 30_000);

  test('and when that has ended by itself, or is not from a command, the program is an ordinary one again', async () => {
    const listening = `process.stderr.write(process.listenerCount('SIGTERM') + ' ');`;
    const { err } = await ends(`follow(sh('sleep 1.2 & true'), {}); await sleep(600); ${listening} await sleep(2800); ${listening}
      const own = spawn('/bin/sleep', ['20'], { stdio: 'ignore' }); follow(sh('true'), {}); await sleep(500); ${listening} own.kill();`, []);
    expect(err.trim()).toBe('1 0 0');
  }, 30_000);

  test('at its natural end a signal is heard, and a second Ctrl+C is now', async () => {
    const [told, twice] = [program('ignores'), program('ignores')];
    const script = (one) => `follow(sh(${q(`${one.command} & true`)}), {}); setTimeout(() => {}, 700);`;
    const [a, b] = await Promise.all([
      ends(script(told), [told], async (child) => { await Bun.sleep(1500); child.kill('SIGTERM'); }),
      ends(script(twice), [twice], async (child) => { await Bun.sleep(1500); child.kill('SIGINT'); await Bun.sleep(700); child.kill('SIGINT'); }),
    ]);
    expect([a.by, a.left, b.by, b.left]).toEqual(['SIGTERM', 0, 'SIGINT', 0]);
    expect(b.ms).toBeLessThan(3500);
  }, 30_000);

  test('a closed terminal (SIGHUP) is an end as well, but not for who was started with nohup', async () => {
    const [one, two] = [program(300), program(300)];
    const hup = await ends(`follow(sh(${q(inAShell(one.command))}), {});`, [one], (child) => child.kill('SIGHUP'));
    expect({ by: hup.by, left: hup.left, heard: one.heard() }).toEqual({ by: 'SIGHUP', left: 0, heard: ['TERM', 'tidy'] });
    const file = path.join(dir, `nohup-${++n}.mjs`);
    fs.writeFileSync(file, `${PRELUDE}follow(sh(${q(inAShell(two.command))}), {});`);
    const child = spawn('/bin/sh', ['-c', `trap '' HUP; exec "${process.execPath}" "${file}"`], { stdio: 'ignore', detached: true });
    await two.up();
    child.kill('SIGHUP');
    await Bun.sleep(600);
    expect({ up: alive(child.pid), heard: two.heard() }).toEqual({ up: true, heard: [] });
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
  }, 30_000);

  test('a program that starts something in its own `beforeExit` has it done, also more than once', async () => {
    const back = program(600);
    const { by, err, left } = await ends(`let n = 0; process.on('beforeExit', () => { if (n++ >= 3) return; const run = new Run(); (async () => { if (run.isHeld) await run.mayGoOn();
        const child = sh('sleep 0.3; exit 5'); follow(child, { ours: true }); child.on('exit', async (code) => { await run.mayGoOn({ code }); console.error(n + ':' + code); }); })(); });
      follow(sh(${q(`${back.command} & true`)}), {}); await sleep(700);`, [back]);
    expect({ by, err, left, heard: back.heard() }).toEqual({ by: 0, err: '1:5\n2:5\n3:5', left: 0, heard: ['TERM', 'tidy'] });
  }, 30_000);

  test('SIGHUP to a program that listens to it is not an end', async () => {
    const one = program(100);
    const { by, err } = await ends(`process.on('SIGHUP', () => console.error('reload')); follow(sh(${q(inAShell(one.command))}), {}); await sleep(1500); there(${q(one.said)}); process.exit(0);`, [one], (child) => child.kill('SIGHUP'));
    expect({ by, err }).toEqual({ by: 0, err: 'reload\nthere' });
  }, 30_000);

  test('a run that leaves nothing behind does not pay for it', async () => {
    const { by, err } = await ends(`const from = performance.now(); process.on('exit', () => console.error(Math.round(performance.now() - from) < 120)); follow(sh('true'), {});`, []);
    expect({ by, err }).toEqual({ by: 0, err: 'true' });
  }, 30_000);

  test('a worker thread that ends takes only what is its own', async () => {
    const [ours, theirs] = [program(100), program(100)];
    const worker = path.join(dir, `worker-${++n}.mjs`);
    fs.writeFileSync(worker, `${PRELUDE}follow(sh(${q(`${theirs.command} & true`)}), {}); await sleep(900);`);
    const { err } = await ends(`const child = sh(${q(`exec ${ours.command}`)}); follow(child, {}); await sleep(600); const { Worker } = await import('node:worker_threads');
      await new Promise((r) => new Worker(${q(worker)}).once('exit', r)); await sleep(200); there(${q(ours.said)}); there(${q(theirs.said)}); process.exit(0);`, [ours, theirs]);
    expect(err).toBe('there\ngone');
  }, 30_000);

  test('but not a service that has detached itself', async () => {
    const service = program(100);
    const detach = `import { spawn } from 'node:child_process'; spawn('/bin/sh', ['-c', ${q(service.command)}], { stdio: 'ignore', detached: true }).unref();`;
    const file = path.join(dir, `detach-${++n}.mjs`);
    fs.writeFileSync(file, detach);
    const { by } = await ends(`const child = sh(${q(`"${process.execPath}" "${file}"`)}); follow(child, {}); await sleep(1500);`, [service]);
    expect({ by, there: alive(service.pid()), heard: service.heard() }).toEqual({ by: 0, there: true, heard: [] });
  }, 30_000);
});

posix('SIGTERM to the whole group, as timeout(1) and a service manager send it', () => {
  test('is heard once, though the shell is gone at once', async () => {
    const one = program(600);
    const { by, left } = await ends(`follow(sh(${q(inAShell(one.command))}), {});`, [one], (child) => process.kill(-child.pid, 'SIGTERM'));
    expect({ by, left, heard: one.heard() }).toEqual({ by: 'SIGTERM', left: 0, heard: ['TERM', 'tidy'] });
  }, 30_000);
});

posix('a signal between the start of a command and `follow`', () => {
  test('is heard, and the command ends', async () => {
    const one = program(200);
    const { by, left } = await ends(`const child = sh(${q(inAShell(one.command))}); process.kill(process.pid, 'SIGTERM'); follow(child, {});`, [], () => {});
    await Bun.sleep(300);
    expect({ by, left, there: one.heard().length > 0 || Number.isNaN(one.pid()) || !alive(one.pid()) }).toEqual({ by: 'SIGTERM', left: 0, there: true });
  }, 30_000);
});

posix('told to end while something is ending', () => {
  for (const [what, begin] of Object.entries({ endTree: 'endTree(child)', 'endChildren of a followed one': 'follow(child, { ours: true }); endChildren([child], { silent: false })' })) {
    test(`${what}: the program waits, and nothing is left`, async () => {
      const one = program('ignores');
      const { by, left } = await ends(`const child = sh(${q(inAShell(one.command))}); await sleep(900); ${begin}; console.error('ending'); await sleep(20000);`, [one], async (child) => {
        await Bun.sleep(1600);
        child.kill('SIGINT');
      });
      expect({ by, left }).toEqual({ by: 'SIGINT', left: 0 });
    }, 30_000);
  }
});

posix('a command that ends by itself while the program is told to end', () => {
  test('does not count as a signal that everybody has heard', async () => {
    const one = program(100);
    const { by, ms, left } = await ends(`follow(sh(${q(inAShell(one.command))}), {}); const short = sh('/bin/sleep 20 & wait'); follow(short, {});
      process.on('newListener', () => {}); setInterval(() => {}, 1000); await sleep(700);
      const quick = sh('/bin/sleep 0.4'); follow(quick, {}); await sleep(370); process.kill(process.pid, 'SIGTERM');`, [one]);
    expect({ by, left, heard: one.heard() }).toEqual({ by: 'SIGTERM', left: 0, heard: ['TERM', 'tidy'] });
    expect(ms).toBeLessThan(3000);
  }, 30_000);
});

posix('two copies of this in one program', () => {
  test('tell nobody twice', async () => {
    const [one, two] = [program(500), program(500)];
    const copy = path.join(dir, `copy-${++n}`);
    fs.cpSync(path.dirname(END_TREE), copy, { recursive: true });
    const { by, left } = await ends(`const other = await import(${q(path.join(copy, 'index.js'))});
      follow(sh(${q(inAShell(one.command))}), {}); other.follow(spawn('/bin/sh', ['-c', ${q(inAShell(two.command))}], { stdio: 'ignore', env: other.childEnv() }), {});`, [one, two], (child) => child.kill('SIGTERM'));
    expect({ by, left, one: one.heard(), two: two.heard() }).toEqual({ by: 'SIGTERM', left: 0, one: ['TERM', 'tidy'], two: ['TERM', 'tidy'] });
  }, 30_000);
});

posix('a machine that says less', () => {
  const without = (what) => `const real = process.getBuiltinModule.bind(process); const cut = (name, some) => ({ ...real(name), ...some });
    const fail = () => { throw new Error('not here'); };
    process.getBuiltinModule = (name) => name === 'bun:ffi' ? undefined : name === 'node:fs' ? cut(name, { readdirSync: (at, ...rest) => at === '/proc' ? fail() : real(name).readdirSync(at, ...rest) })
      : ${what === 'ps' ? "name === 'node:child_process' ? cut(name, { spawnSync: () => ({ status: null, stdout: '' }) }) : real(name)" : 'real(name)'};`;

  test.skipIf(!Bun.which('ps'))('no kernel to ask: `ps` is enough for the tree and what carries the mark', async () => {
    const [one, two] = [program(300), program(300)];
    const { by, left } = await ends(`${without('kernel')} follow(sh(${q(`${two.command} & ${inAShell(one.command)}`)}), {});`, [one, two], (child) => child.kill('SIGTERM'));
    expect({ by, left, one: one.heard(), two: two.heard() }).toEqual({ by: 'SIGTERM', left: 0, one: ['TERM', 'tidy'], two: ['TERM', 'tidy'] });
  }, 30_000);

  test('nothing at all: the command itself ends, a group as a whole, and that is said', async () => {
    const [one, two] = [program(300), program(300)];
    const { by, left, err } = await ends(`${without('ps')} follow(sh(${q(`exec ${one.command}`)}), { blind: () => console.error('blind') });
      follow(sh(${q(inAShell(two.command))}, { detached: true }), { group: true });`, [one, two], (child) => child.kill('SIGTERM'));
    if (process.platform === 'darwin') {
      expect(err).toContain('falling back to ps');
      expect(err.trim().endsWith('blind')).toBe(true);
    } else {
      expect(err).toBe('blind');
    }
    expect({ by, left, one: one.heard(), two: two.heard() }).toEqual({ by: 'SIGTERM', left: 0, one: ['TERM', 'tidy'], two: ['TERM', 'tidy'] });
  }, 30_000);
});

posix('a run', () => {
  test('says by which signal it was ended, when the program stays', async () => {
    const one = program(200);
    const { by, err, left } = await ends(`process.on('SIGTERM', () => {}); const run = new Run((message, code) => new Error(message + ' ' + code));
      const child = sh(${q(inAShell(one.command))}); follow(child, { ours: true });
      child.on('exit', (code, signal) => run.mayGoOn({ code, signal }).catch((error) => { console.error(error.message); process.exit(0); }));`, [one], (child) => child.kill('SIGTERM'));
    expect({ by, err, left }).toEqual({ by: 0, err: 'The run was ended by SIGTERM. 143', left: 0 });
  }, 30_000);
});

describe('a tree', () => {
  const me = { parent: 1, group: 50, started: 'me', origin: '0' };
  const table = (rows) => new Map([[process.pid, me], ...Object.entries(rows).map(([pid, [parent, started, origin, group = 50]]) => [Number(pid), { parent, started, origin, group }])]);
  const command = { pid: 1001, started: 'c' };

  test('does not take a later process that was given the same number', () => {
    const tree = new Tree({ roots: [command] });
    tree.update(table({ 1001: [process.pid, 'c', 'me'], 1002: [1001, 'x', 'c'] }));
    expect(tree.pids).toEqual([1001, 1002]);
    tree.update(table({ 1001: [1, 'other', '1'], 1002: [1001, 'theirs', 'other'] }));
    expect(tree.pids).toEqual([]);
    expect(new Tree({ roots: [command] }).update(table({ 1001: [1, 'other', '1'] }))).toBeUndefined();
  });

  test('forgets who has ended, but not at once: who it started may be seen only now', () => {
    const tree = new Tree({ roots: [command] });
    tree.update(table({ 1001: [process.pid, 'c', 'me'], 1002: [1001, 'x', 'c'] }));
    tree.update(table({ 1001: [process.pid, 'c', 'me'] }));
    expect([...tree.starts].sort()).toEqual(['c', 'x']);
    tree.update(table({ 1001: [process.pid, 'c', 'me'], 1003: [1, 'y', 'x'] }));
    expect([...tree.starts].sort()).toEqual(['c', 'y']);
    expect(tree.pids.sort()).toEqual([1001, 1003]);
    // 1002 has ended, but it is still between the two.
    expect([tree.isBelow(1003, new Set([1001])), tree.isBelow(1001, new Set([1003]))]).toEqual([false, false]);
  });

  test('knows who was above one whose parent has ended', () => {
    const tree = new Tree({ roots: [command] });
    tree.update(table({ 1001: [process.pid, 'c', 'me'], 1002: [1001, 'x', 'c'], 1003: [1002, 'y', 'x'] }));
    for (let i = 0; i < 3; i++) tree.update(table({ 1001: [process.pid, 'c', 'me'], 1003: [1, 'y', 'x'] }));
    expect(tree.isBelow(1003, new Set([1001]))).toBe(true);
  });

  test('takes who was started by one that has ended, but not who has left our groups', () => {
    const tree = new Tree({ roots: [command] });
    tree.update(table({ 1003: [1, 'y', 'c'], 1004: [1, 'z', 'c', 1004], 1005: [1003, 'w', 'y', 1005] }));
    expect(tree.pids.sort()).toEqual([1003, 1005]);
  });
});

test('it can be part of a page: no module of Bun or Node.js is asked for when it is loaded', async () => {
  const { success, outputs, logs } = await Bun.build({ entrypoints: [END_TREE], target: 'browser' });
  expect({ success, logs: logs.map(String) }).toEqual({ success: true, logs: [] });
  const code = await outputs[0].text();
  expect(code).not.toMatch(/\bfrom\s*["'](node:|bun)|\brequire\(/);
  const page = path.join(dir, 'page.mjs');
  fs.writeFileSync(page, `const kept = globalThis.process; Object.defineProperty(globalThis, 'process', { value: undefined, configurable: true });
    await import(${q(path.join(dir, 'built.mjs'))}); Object.defineProperty(globalThis, 'process', { value: kept }); console.log('loaded');`);
  fs.writeFileSync(path.join(dir, 'built.mjs'), code);
  expect(Bun.spawnSync([process.execPath, page]).stdout.toString().trim()).toBe('loaded');
});

test.skipIf(process.platform !== 'win32')('Windows: the tree ends at once', async () => {
  const { default: endTree } = await import('../src/index.js');
  const child = spawn(process.execPath, ['-e', 'require("child_process").spawn(process.execPath,["-e","setTimeout(()=>{},20000)"]); setTimeout(()=>{},20000)'], { stdio: 'ignore' });
  await Bun.sleep(1000);
  await endTree(child);
  await Bun.sleep(300);
  expect(alive(child.pid)).toBe(false);
}, 30_000);

// ---- Proof cases for Design I (fnetai/cli#531) ----

posix('Design I proofs (end-tree)', () => {
  test('Bug A: a second SIGINT >= 500 ms hurries an already-running endChildren()', async () => {
    const one = program('ignores');
    const { left, ms, by } = await ends(
      `const child = sh(${q(inAShell(one.command))});
       follow(child, { grace: 8000 });
       await sleep(900);
       const stopping = endChildren([child], { grace: 8000, silent: false });
       await sleep(100);
       process.kill(process.pid, 'SIGINT');
       await sleep(600);
       process.kill(process.pid, 'SIGINT');
       await stopping;`,
      [one]
    );
    expect(left).toBe(0);
    expect(by).toBe('SIGINT');
    expect(ms).toBeLessThan(3000);
  }, 30_000);

  test('Bug B: settle() honors gracefulTimeout > 5 s without truncating at 7 s', async () => {
    const one = program(7500);
    const { left, ms, by } = await ends(
      `const child = sh(${q(inAShell(one.command))});
       follow(child, { grace: 9000 });
       await sleep(900);
       await endChildren([child], { grace: 9000, silent: false });`,
      [one],
      async (proc) => {
        await Bun.sleep(100);
        proc.kill('SIGTERM');
      }
    );
    expect(left).toBe(0);
    expect(by).toBe('SIGTERM');
    expect(one.heard()).toContain('tidy');
    expect(ms).toBeGreaterThanOrEqual(7000);
  }, 30_000);

  test('armRoot({ leaves: false }): attaches listener on non-detached node:child_process spawn and releases it when child ends', async () => {
    const file = path.join(dir, `arm-root-release-${++n}.mjs`);
    fs.writeFileSync(file, `
      import { spawn } from 'node:child_process';
      import { armRoot, backend } from ${q(END_TREE)};
      armRoot({ leaves: false });
      const before = process.listenerCount('SIGINT');
      const child = spawn('/bin/sh', ['-c', 'sleep 0.1'], { stdio: 'ignore' });
      const during = process.listenerCount('SIGINT');
      await new Promise((r) => child.on('exit', r));
      await new Promise((r) => setTimeout(r, 350));
      const after = process.listenerCount('SIGINT');
      console.error(JSON.stringify({ before, during, after, backend: backend() }));
    `);
    const run = spawn(process.execPath, [file], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    run.stderr.on('data', (d) => { err += d; });
    const code = await new Promise((r) => run.once('exit', (c, s) => r(s ?? c)));
    expect(code).toBe(0);
    const info = JSON.parse(err.trim().split('\n').pop());
    expect(info.before).toBe(0);
    expect(info.during).toBeGreaterThan(0);
    expect(info.after).toBe(0);
    expect(info.backend).toBe(process.platform === 'darwin' ? 'kernel' : 'proc');
  }, 30_000);

  test('armRoot({ leaves: false }): ends bare non-detached node:child_process child on SIGTERM', async () => {
    const one = program(300);
    const file = path.join(dir, `arm-root-sigterm-${++n}.mjs`);
    fs.writeFileSync(file, `
      import { spawn } from 'node:child_process';
      import { armRoot } from ${q(END_TREE)};
      armRoot({ leaves: false });
      spawn('/bin/sh', ['-c', ${q(inAShell(one.command))}], { stdio: 'ignore' });
      setTimeout(() => {}, 25000);
    `);
    const run = spawn(process.execPath, [file], { stdio: 'ignore' });
    await one.up();
    run.kill('SIGTERM');
    const code = await new Promise((r) => run.once('exit', (c, s) => r(s ?? c)));
    await Bun.sleep(200);
    expect(code).toBe('SIGTERM');
    expect(alive(one.pid())).toBe(false);
    expect(one.heard()).toContain('TERM');
  }, 30_000);

  test('armRoot({ leaves: false }): bare node:child_process spawn with detached: true stays alive', async () => {
    const one = program(300);
    const file = path.join(dir, `arm-root-detached-${++n}.mjs`);
    fs.writeFileSync(file, `
      import { spawn } from 'node:child_process';
      import { armRoot } from ${q(END_TREE)};
      armRoot({ leaves: false });
      const c = spawn('/bin/sh', ['-c', ${q(inAShell(one.command))}], { stdio: 'ignore', detached: true });
      c.unref();
      setTimeout(() => process.exit(0), 600);
    `);
    const run = spawn(process.execPath, [file], { stdio: 'ignore' });
    await one.up();
    await new Promise((r) => run.once('exit', r));
    await Bun.sleep(200);
    expect(alive(one.pid())).toBe(true);
    try { process.kill(one.pid(), 'SIGKILL'); } catch {}
  }, 30_000);

  test('armRoot({ leaves: false }): preserves user SIGTERM handler', async () => {
    const file = path.join(dir, `arm-root-own-handler-${++n}.mjs`);
    fs.writeFileSync(file, `
      import { armRoot } from ${q(END_TREE)};
      armRoot({ leaves: false });
      process.on('SIGTERM', () => { console.error('own-sigterm'); process.exit(42); });
      setTimeout(() => process.exit(0), 5000);
    `);
    const run = spawn(process.execPath, [file], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    run.stderr.on('data', (d) => { err += d; });
    await Bun.sleep(200);
    run.kill('SIGTERM');
    const code = await new Promise((r) => run.once('exit', (c, s) => r(s ?? c)));
    expect(code).toBe(42);
    expect(err.trim()).toBe('own-sigterm');
  }, 30_000);

  test('endChildren `starts` sweeps macOS SIP-hidden /bin/sleep left by an exited command', async () => {
    const sleepCmd = systemSleep();
    const { left } = await ends(
      `const step = newMark();
       const starts = new Set();
       const c = sh(${q(sleepCmd.command)}, { step });
       follow(c, { mark: step, starts });
       await sleep(600);
       await endChildren([], { mark: step, starts, silent: false });
       there(${q(sleepCmd.said)});`,
      [sleepCmd]
    );
    expect(left).toBe(0);
  }, 30_000);

  test('SPEC and backend() are exported and compiled --trim binary keeps native backend', async () => {
    const out = path.join(dir, `trim-check-${++n}`);
    const entry = path.join(dir, `trim-entry-${n}.mjs`);
    fs.writeFileSync(entry, `
      import { spawn } from 'node:child_process';
      import { SPEC, backend, follow, endChildren } from ${q(END_TREE)};
      const c = spawn('sleep', ['5'], { stdio: 'ignore' });
      follow(c);
      await endChildren([c], { grace: 500 });
      console.log(JSON.stringify({ grace: SPEC.GRACE, backend: backend() }));
    `);
    const build = Bun.spawnSync([process.execPath, 'build', '--compile', '--trim', entry, '--outfile', out]);
    expect(build.exitCode).toBe(0);
    const run = Bun.spawnSync([out]);
    expect(run.exitCode).toBe(0);
    const parsed = JSON.parse(run.stdout.toString().trim());
    expect(parsed.grace).toBe(5000);
    expect(parsed.backend).toBe(process.platform === 'darwin' ? 'kernel' : 'proc');
  }, 60_000);

  test('armRoot watchSpawns uses errorMonitor so ENOENT in user code still throws loudly', async () => {
    const file = path.join(dir, `arm-enoent-${++n}.mjs`);
    fs.writeFileSync(file, `
      import { spawn } from 'node:child_process';
      import { armRoot } from ${q(END_TREE)};
      armRoot({ leaves: false });
      spawn('/nonexistent-fnet-binary-531', [], { stdio: 'ignore' });
      setTimeout(() => process.exit(0), 1000);
    `);
    const run = spawn(process.execPath, [file], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    run.stderr.on('data', (d) => { err += d; });
    const code = await new Promise((r) => run.once('exit', (c, s) => r(s ?? c)));
    expect(code).not.toBe(0);
    expect(err).toMatch(/ENOENT/);
  }, 30_000);

  test('armRoot releases signal listeners even after endAll strips child listeners on a staying program', async () => {
    const file = path.join(dir, `arm-endall-release-${++n}.mjs`);
    fs.writeFileSync(file, `
      import { spawn } from 'node:child_process';
      import { armRoot, follow } from ${q(END_TREE)};
      armRoot({ leaves: false });
      process.on('SIGTERM', () => {}); // keep program alive so endAll runs with leaving=false
      const c = spawn('/bin/sleep', ['20'], { stdio: 'ignore' });
      follow(c);
      setTimeout(() => process.kill(process.pid, 'SIGTERM'), 150);
      setTimeout(() => {
        console.log(JSON.stringify({ sigintListeners: process.listenerCount('SIGINT') }));
        process.exit(0);
      }, 900);
    `);
    const run = spawn(process.execPath, [file], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    run.stdout.on('data', (d) => { out += d; });
    const code = await new Promise((r) => run.once('exit', (c, s) => r(s ?? c)));
    expect(code).toBe(0);
    expect(JSON.parse(out.trim()).sigintListeners).toBe(0);
  }, 30_000);

  test('armRoot with no child running leaves a Bun CPU loop on default SIGINT', async () => {
    const file = path.join(dir, `arm-cpu-loop-${++n}.mjs`);
    fs.writeFileSync(file, `
      import { armRoot } from ${q(END_TREE)};
      armRoot({ leaves: false });
      while (true) {}
    `);
    const run = spawn(process.execPath, [file], { stdio: ['ignore', 'ignore', 'ignore'] });
    await Bun.sleep(200);
    run.kill('SIGINT');
    const code = await new Promise((r) => run.once('exit', (c, s) => r(s ?? c)));
    expect(code).toBe('SIGINT');
  }, 15_000);

  test('mixed-version end-tree 0.2.0 shared state shape + 0.3.0 tell each child once', async () => {
    const [one, two] = [program(500), program(500)];
    const copy = path.join(dir, `copy-030-${++n}`);
    fs.cpSync(path.dirname(END_TREE), copy, { recursive: true });
    // Seed the 0.2.0 shape BEFORE loading either copy so both bind to the same shared object.
    const file = path.join(dir, `mix-020-030-${++n}.mjs`);
    fs.writeFileSync(file, `
      import { spawn } from 'node:child_process';
      globalThis[Symbol.for('@fnet/ending')] = { ending: new Set(), listeners: new Set(), id: null };
      const first = await import(${q(END_TREE)});
      const second = await import(${q(path.join(copy, 'index.js'))});
      const sh = (cmd, env) => spawn('/bin/sh', ['-c', cmd], { stdio: 'ignore', env });
      first.follow(sh(${q(inAShell(one.command))}, first.childEnv()), {});
      second.follow(sh(${q(inAShell(two.command))}, second.childEnv()), {});
      setTimeout(() => {}, 20000);
    `);
    const child = spawn(process.execPath, [file], { stdio: 'ignore' });
    await Bun.sleep(400);
    child.kill('SIGTERM');
    const by = await new Promise((r) => child.once('exit', (c, s) => r(s ?? c)));
    await Bun.sleep(200);
    expect({ by, left: [one, two].filter((p) => alive(p.pid())).length, one: one.heard(), two: two.heard() }).toEqual({
      by: 'SIGTERM',
      left: 0,
      one: ['TERM', 'tidy'],
      two: ['TERM', 'tidy'],
    });
  }, 30_000);

  test('SIGINT to our pid without a terminal sends SIGTERM to children cleanly and exits SIGINT', async () => {
    const one = program(200);
    const { by, ms, left } = await ends(
      `follow(sh(${q(inAShell(one.command))}), {});`,
      [one],
      (child) => child.kill('SIGINT')
    );
    expect({ by, left, heard: one.heard() }).toEqual({ by: 'SIGINT', left: 0, heard: ['TERM', 'tidy'] });
    expect(ms).toBeLessThan(2000);
  }, 15_000);

  test('SIGINT to our group without a terminal (timeout -s INT): child treating a second signal as immediate exit is ended with nothing left', async () => {
    const one = program(200);
    const { by, left } = await ends(
      `follow(sh(${q(inAShell(one.command))}), {});`,
      [one],
      (child) => process.kill(-child.pid, 'SIGINT')
    );
    expect({ by, left }).toEqual({ by: 'SIGINT', left: 0 });
  }, 15_000);

  test('SIGINT to our group without a terminal (timeout -s INT) lets a leaf catching only SIGINT that tolerates a second SIGINT end clean', async () => {
    const script = path.join(dir, `catch-int-twice-${++n}.mjs`);
    const outFile = path.join(dir, `catch-int-twice-${n}.out`);
    const readyFile = path.join(dir, `catch-int-twice-${n}.ready`);
    fs.writeFileSync(script, `
import fs from 'node:fs';
let handling = false;
process.on('SIGINT', () => {
  if (handling) return;
  handling = true;
  setTimeout(() => {
    fs.writeFileSync(${JSON.stringify(outFile)}, 'tidy\\n');
    process.exit(0);
  }, 250);
});
fs.writeFileSync(${JSON.stringify(readyFile)}, String(process.pid));
setInterval(() => {}, 1000);
`);
    const leaf = {
      pid: () => Number(fs.readFileSync(readyFile, 'utf8').trim()),
      async up() {
        for (let i = 0; i < 200 && !(fs.existsSync(readyFile) && fs.readFileSync(readyFile, 'utf8').trim()); i++) await Bun.sleep(25);
        expect(this.pid()).toBeGreaterThan(1);
        started.add(this.pid());
      },
    };
    const { by, ms, left } = await ends(
      `follow(spawn(${q(process.execPath)}, [${q(script)}], { stdio: 'ignore' }), {});`,
      [leaf],
      (child) => process.kill(-child.pid, 'SIGINT')
    );
    expect({ by, left }).toEqual({ by: 'SIGINT', left: 0 });
    expect(ms).toBeLessThan(2000);
    expect(fs.existsSync(outFile)).toBe(true);
    expect(fs.readFileSync(outFile, 'utf8')).toBe('tidy\n');
  }, 15_000);

  test('SIGINT to our pid without a terminal sends SIGINT to a leaf child catching only SIGINT', async () => {
    const pyScript = path.join(dir, `catch-int-only-${++n}.py`);
    const outFile = path.join(dir, `catch-int-only-${n}.out`);
    const readyFile = path.join(dir, `catch-int-only-${n}.ready`);
    fs.writeFileSync(pyScript, `
import os, time
try:
    open(${JSON.stringify(readyFile)}, "w").write(str(os.getpid()))
    time.sleep(20)
finally:
    open(${JSON.stringify(outFile)}, "w").write("finally\\n")
`);
    const leaf = {
      pid: () => Number(fs.readFileSync(readyFile, 'utf8').trim()),
      async up() {
        for (let i = 0; i < 200 && !(fs.existsSync(readyFile) && fs.readFileSync(readyFile, 'utf8').trim()); i++) await Bun.sleep(25);
        expect(this.pid()).toBeGreaterThan(1);
        started.add(this.pid());
      },
    };
    const { by, ms, left } = await ends(
      `follow(spawn('python3', [${q(pyScript)}], { stdio: 'ignore' }), {});`,
      [leaf],
      (child) => child.kill('SIGINT')
    );
    expect({ by, left }).toEqual({ by: 'SIGINT', left: 0 });
    expect(ms).toBeLessThan(2000);
    expect(fs.existsSync(outFile)).toBe(true);
    expect(fs.readFileSync(outFile, 'utf8')).toBe('finally\n');
  }, 15_000);
});

describe('Windows descendant filter (#527)', () => {
  test('selectDescendants rejects PID-reused strangers and unreadable creation times across all BFS levels', async () => {
    const { selectDescendants } = await import(END_TREE);
    const entries = [
      // Root 100 created at t=1000, snapshot taken at t=2000
      { pid: 200, ppid: 100, createdAt: 1001n }, // real child
      { pid: 201, ppid: 100, createdAt: 999n },  // PID-reused stranger (older than root!)
      { pid: 202, ppid: 100, createdAt: null },  // unreadable creation time -> skip
      { pid: 203, ppid: 100, createdAt: 2001n }, // younger stranger created after snapshot -> skip
      { pid: 300, ppid: 200, createdAt: 1005n }, // real grandchild
      { pid: 301, ppid: 200, createdAt: 1000n }, // older than parent 200 (1001n) -> skip
      { pid: 302, ppid: 201, createdAt: 5000n }, // below rejected stranger 201 -> MUST NOT be taken
      { pid: 303, ppid: 202, createdAt: 5000n }, // below unreadable 202 -> MUST NOT be taken
      { pid: 304, ppid: 203, createdAt: 2002n }, // below post-snapshot stranger 203 -> MUST NOT be taken
      { pid: 400, ppid: 300, createdAt: 1005n }, // equal to parent (>=) allowed
      { pid: 401, ppid: 300, createdAt: 2000n }, // equal to snapshot (<=) allowed
    ];
    expect(selectDescendants(100, 1000n, entries, 2000n)).toEqual([200, 300, 400, 401]);
    expect(selectDescendants(100, null, entries, 2000n)).toEqual([]);
  });
});
