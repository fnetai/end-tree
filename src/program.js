/**
 * How the commands of a program end: one place for all that starts commands in it, so that they end together
 * and the program ends once, when the last of them is done (fnetai/cli#515).
 */
import { SPEC } from './constants.js';
import { GRACE, endTree, endTreeNow, endings } from './end-trees.js';
import { closeUnitPipe, closeUnitPipeRead, createUnitPipe, currentWindowsFiletime, followOnWindows, hasLiveWindowsJobs, hasPipeSupport, ignores, isForeground, knowsOrigins, readTable, releaseOnWindows, startOf, unitPipeHasReader, verifyPipeFd } from './machine.js';
import { Tree } from './tree.js';

const builtin = (name) => process.getBuiltinModule(`node:${name}`);
const SIGNALS = SPEC.SIGNALS;
const ERRORS = ['uncaughtException', 'unhandledRejection'];
const isWin = () => process.platform === 'win32';
const WIN_CTRL_EXIT = 3221225786; // 0xC000013A (unhandled Ctrl+C / CTRL_CLOSE on Windows)
const signalCodeOf = (name) => SIGNALS[name] ?? (name === 'SIGBREAK' ? 130 : 1);
const isSignalExit = (code, sig) => sig in SIGNALS || sig === 'SIGBREAK' || Object.values(SIGNALS).includes(code) || (isWin() && code === WIN_CTRL_EXIT);
const allSignals = () => (isWin() ? [...Object.keys(SIGNALS), 'SIGBREAK'] : Object.keys(SIGNALS));
/** A second Ctrl+C sooner than this is still the first one: a flow in a flow hears one press more than once. */
const TWICE = SPEC.TWICE;
const MAX_STARTS = 10_000;

/**
 * What the copies of this package in one program share:
 * - `ending`: a promise of each, from when it begins to end. The program does not leave before all are kept.
 * - `listeners`: their listeners for signals. Any other listener belongs to the program.
 * - `id`: the mark of this program. Everything it starts inherits it, below those of the programs above.
 * - `told`: which processes were told to end, by number and start.
 * - `groups`: every group that was made for a command.
 * - `starts`: which processes the commands were, for what they left behind.
 * - `hurry`: becomes true when the grace is over at once (shared so a second SIGINT reaches active endChildren).
 * - `maxGrace`: longest grace seen in this program, so settle() does not cut gracefulTimeout > 5 s short.
 * - `rootArmed`: whether armRoot() has armed this program as the root owner of its children.
 * - `rootLeaves`: whether armRoot({ leaves: true }) requires leaving on signals even if others listen.
 * - `exiting`: true once `leave(code)` has begun exiting the program (seen by every copy of this package).
 */
const shared = (globalThis[Symbol.for('@fnet/ending')] ??= { ending: new Set(), listeners: new Set(), id: null });
shared.told ??= new Set(); // Older copies do not know these
shared.groups ??= new Set();
shared.starts ??= new Set();
shared.hurry ??= { now: false };
shared.maxGrace ??= SPEC.GRACE;
shared.rootArmed ??= false;
shared.rootLeaves ??= false;
shared.exiting ??= false;
shared.unitPipes ??= new Map(); // unitMark -> { rfd, wfd, handle }
shared.unitChildren ??= new Map(); // parentMark -> Set<childMark>

const managers = new Set();
const running = new Map(); // child process -> { grace, mark, blind, root, seen, starts }
const ownChildren = new Set(); // non-detached node:child_process children seen via diagnostics_channel when armed
const spawnMeta = new WeakMap(); // child process -> { detached }
let lastGrace = GRACE; // for what the last command left behind
let struck = 0; // when a command was last ended by a signal, and not by us
let first = null; // the signal or error that ends the commands, while they end
let leaving = false; // and the program with them
let over = null; // a promise: they have ended
let ends = 0; // how often commands were told to end: a run that began before the last time is over
let last = null; // by what
let pressed = 0; // the last SIGINT
let since = 0; // when the end began that is going on
let asked = null; // a signal that came while the program was ending by itself
let watchingSpawns = false;
const cleanups = new Set();

const recordGrace = (grace) => {
  const n = Number(grace);
  if (Number.isFinite(n) && n > shared.maxGrace) shared.maxGrace = n;
};

const report = (error) => {
  try {
    console.error(error instanceof Error ? (error.stack || error.message) : error);
  } catch {
    // Standard error may be gone; the exit code still says it.
  }
};

/** A new mark. */
export const newMark = () => builtin('crypto').randomBytes(12).toString('hex');

/** The mark of this program. Only what its commands start gets it, not what the program starts itself. */
const mark = () => (shared.id ??= newMark());

/**
 * FNET_RUNS as a command inherits it: a mark for each program above, ours, and those of the enclosing steps,
 * deduplicated in order so `meeting()`'s topmost id stays stable even after `armRoot()` stamps FNET_RUNS.
 */
export function marks(step) {
  // Something is about to be started: from here on, and not only when it is followed, a signal finds us listening.
  listen();
  if (running.size === 0 && ownChildren.size === 0) listenNoMore();
  return line(step);
}
const line = (step) => {
  const existing = (process.env[SPEC.FNET_RUNS_ENV] || '').split(SPEC.FNET_RUNS_SEP).filter(Boolean);
  const out = [...existing];
  const mine = mark();
  if (!out.includes(mine)) out.push(mine);
  for (const one of Array.isArray(step) ? step : [step]) {
    if (one && !out.includes(one)) out.push(one);
  }
  return out.join(SPEC.FNET_RUNS_SEP);
};

/** Normalize a step mark (string or array of enclosing marks) into an ordered non-empty array. */
const stepList = (step) => (Array.isArray(step) ? step : [step]).filter(Boolean);

/** Innermost unit mark for a command: last entry in `step`, or this program's own mark. */
const innerUnitMark = (step) => {
  const list = stepList(step);
  return list.length > 0 ? list[list.length - 1] : mark();
};

/** Record ancestor -> child unit mark relationships so outer steps match inner unit pipes. */
function recordUnitHierarchy(step) {
  const chain = [mark()];
  for (const one of stepList(step)) {
    if (!chain.includes(one)) chain.push(one);
  }
  for (let i = 0; i < chain.length - 1; i++) {
    let children = shared.unitChildren.get(chain[i]);
    if (!children) {
      children = new Set();
      shared.unitChildren.set(chain[i], children);
    }
    children.add(chain[i + 1]);
  }
}

/** Collect `unitMark` and all descendant unit marks recorded under it. */
function collectUnitMarks(rootMark) {
  const seen = new Set();
  const stack = [rootMark];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || seen.has(cur)) continue;
    seen.add(cur);
    const children = shared.unitChildren.get(cur);
    if (children) for (const next of children) if (!seen.has(next)) stack.push(next);
  }
  return seen;
}

/** Pipe handles belonging to `step` (including its inner units), or all of this program's pipes when `whole`. */
function handlesFor(step, whole = false) {
  const out = new Set();
  if (!hasPipeSupport() || shared.unitPipes.size === 0) return out;
  if (whole) {
    for (const entry of shared.unitPipes.values()) out.add(entry.handle);
    return out;
  }
  if (!step) return out;
  for (const unit of collectUnitMarks(step)) {
    const entry = shared.unitPipes.get(unit);
    if (entry) out.add(entry.handle);
  }
  return out;
}

/** Ensure a unit pipe exists for `unitMark` on macOS (returns null elsewhere). */
function ensureUnitPipe(unitMark) {
  if (!hasPipeSupport()) return null;
  let entry = shared.unitPipes.get(unitMark);
  if (entry && !entry.released) return entry;
  if (entry && entry.released && !unitPipeHasReader(entry)) {
    closeUnitPipe(entry);
    shared.unitPipes.delete(unitMark);
    pruneUnitFromHierarchy(unitMark);
  }
  entry = createUnitPipe();
  if (entry) {
    entry.released = false;
    shared.unitPipes.set(unitMark, entry);
  }
  return entry;
}

/** Remove `unit` from `shared.unitChildren` both as a key and as a member of every parent set. */
function pruneUnitFromHierarchy(unit) {
  shared.unitChildren.delete(unit);
  for (const [parent, children] of shared.unitChildren) {
    children.delete(unit);
    if (children.size === 0) shared.unitChildren.delete(parent);
  }
}

/** Close write ends of released unit pipes once no process holds their read end anymore. */
function pruneReleasedPipes() {
  if (!hasPipeSupport() || shared.unitPipes.size === 0) return;
  for (const [unit, entry] of shared.unitPipes) {
    if (!entry.released || entry.rfd >= 0) continue;
    if (!unitPipeHasReader(entry)) {
      closeUnitPipe(entry);
      shared.unitPipes.delete(unit);
      pruneUnitFromHierarchy(unit);
    }
  }
}

/** Close and drop finished unit pipes that are no longer referenced by any live child. */
function closeUnitPipesFor(rootMark, { all = false } = {}) {
  if (!hasPipeSupport() || shared.unitPipes.size === 0) return;
  pruneReleasedPipes();
  if (all) {
    for (const entry of shared.unitPipes.values()) closeUnitPipe(entry);
    shared.unitPipes.clear();
    shared.unitChildren.clear();
    return;
  }
  if (!rootMark || rootMark === shared.id) return;
  const targets = collectUnitMarks(rootMark);
  // Keep pipes alive if any remaining live child still runs inside one of these marks.
  for (const info of running.values()) {
    if (info.mark && targets.has(info.mark)) return;
  }
  for (const unit of targets) {
    if (unit === shared.id) continue;
    const entry = shared.unitPipes.get(unit);
    if (entry) {
      closeUnitPipe(entry);
      shared.unitPipes.delete(unit);
    }
    pruneUnitFromHierarchy(unit);
  }
}

/**
 * Releases a unit's pipe descriptors when a step ends normally without calling `endChildren()`.
 * Closes the parent's read end immediately; closes the write end too if no child/orphan still holds
 * the read end, otherwise keeps the write end alive until the reader exits so the kernel handle
 * cannot be reused.
 */
export function releaseMark(step) {
  if (!hasPipeSupport() || !step || step === shared.id) return;
  pruneReleasedPipes();
  const targets = collectUnitMarks(step);
  for (const unit of targets) {
    if (unit === shared.id) continue;
    const entry = shared.unitPipes.get(unit);
    if (!entry) continue;
    let stillRunning = false;
    for (const info of running.values()) {
      if (info.mark === unit) {
        stillRunning = true;
        break;
      }
    }
    if (stillRunning) continue;
    entry.released = true;
    closeUnitPipeRead(entry);
    if (!unitPipeHasReader(entry)) {
      closeUnitPipe(entry);
      shared.unitPipes.delete(unit);
      pruneUnitFromHierarchy(unit);
    }
  }
}

const VALID_HANDLE_RE = /^[0-9a-f]{1,16}$/;

/** Parse and verify inherited `FNET_RUN_FDS` entries against this process's own open pipe descriptors. */
function verifiedInheritedFds() {
  if (!hasPipeSupport()) return [];
  const raw = process.env[SPEC.FNET_RUN_FDS_ENV];
  if (!raw) return [];
  const ownHandles = new Set();
  for (const entry of shared.unitPipes.values()) ownHandles.add(entry.handle);
  const seenFds = new Set();
  const seenHandles = new Set();
  const out = [];
  for (const part of raw.split(SPEC.FNET_RUN_FDS_SEP)) {
    const eq = part.indexOf(SPEC.FNET_RUN_FD_KV);
    if (eq <= 0) continue;
    const fdStr = part.slice(0, eq);
    const handle = part.slice(eq + 1);
    if (!/^\d+$/.test(fdStr) || !VALID_HANDLE_RE.test(handle)) continue;
    const fd = Number(fdStr);
    if (!Number.isInteger(fd) || fd < 3 || fd > 65535 || seenFds.has(fd)) continue;
    if (ownHandles.has(handle) || seenHandles.has(handle)) continue;
    if (!verifyPipeFd(fd, handle)) continue;
    seenFds.add(fd);
    seenHandles.add(handle);
    out.push({ fd, handle });
  }
  return out;
}

function normalizeStdio(stdio) {
  if (Array.isArray(stdio)) return [...stdio];
  if (stdio === 'inherit' || stdio === 'ignore' || stdio === 'pipe') return [stdio, stdio, stdio];
  return ['pipe', 'pipe', 'pipe'];
}

function allocateChildFd(inherited, baseStdio) {
  const used = new Set(inherited.map((item) => item.fd));
  for (let i = 3; i < baseStdio.length; i++) {
    if (baseStdio[i] !== undefined) used.add(i);
  }
  let fd = 3;
  while (used.has(fd)) fd++;
  return fd;
}

/**
 * The environment for a command. Whoever starts a process and gives it to `follow` starts it with this.
 * On macOS, also sets `FNET_RUN_FDS` with verified inherited mark pipes plus this unit's read-end descriptor.
 */
export function childEnv(env, step, options) {
  const out = { ...process.env, ...env, [SPEC.FNET_RUNS_ENV]: marks(step) };
  if (hasPipeSupport()) {
    recordUnitHierarchy(step);
    const inherited = verifiedInheritedFds();
    const unit = ensureUnitPipe(innerUnitMark(step));
    const pairs = inherited.map((item) => `${item.fd}${SPEC.FNET_RUN_FD_KV}${item.handle}`);
    if (unit) {
      const nextFd = allocateChildFd(inherited, normalizeStdio(options?.stdio));
      pairs.push(`${nextFd}${SPEC.FNET_RUN_FD_KV}${unit.handle}`);
    }
    if (pairs.length > 0) out[SPEC.FNET_RUN_FDS_ENV] = pairs.join(SPEC.FNET_RUN_FDS_SEP);
    else delete out[SPEC.FNET_RUN_FDS_ENV];
  }
  return out;
}

/**
 * Extends a `child_process.spawn` / `Bun.spawn` `stdio` option with verified inherited mark pipes and
 * this unit's read-end pipe on macOS. Returns `stdio` unchanged on other platforms or when FFI is unavailable.
 */
export function childStdio(stdio, step) {
  if (!hasPipeSupport()) return stdio;
  recordUnitHierarchy(step);
  const inherited = verifiedInheritedFds();
  const unit = ensureUnitPipe(innerUnitMark(step));
  if (inherited.length === 0 && !unit) return stdio;
  const out = normalizeStdio(stdio);
  for (const { fd } of inherited) {
    if (out[fd] === undefined) out[fd] = fd;
  }
  if (unit) {
    const nextFd = allocateChildFd(inherited, out);
    out[nextFd] = unit.rfd;
  }
  for (let i = 3; i < out.length; i++) {
    if (out[i] === undefined) out[i] = 'ignore';
  }
  return out;
}

/**
 * The folder of a whole tree of programs, named by the mark of the topmost. It exists only while they end: each
 * writes its number in it, and those above leave what is below that number to it.
 */
function meeting() {
  const [topmost] = line().split(SPEC.FNET_RUNS_SEP);
  return { folder: builtin('path').join(builtin('os').tmpdir(), `${SPEC.MEETING_PREFIX}${topmost}`), ours: topmost === shared.id };
}

function speak() {
  const fs = builtin('fs');
  const { folder, ours } = meeting();
  const file = builtin('path').join(folder, String(process.pid));
  try {
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, '');
  } catch {
    // Nobody knows then, and those above tell everybody
  }
  return () => {
    try {
      // One below us may have been killed before it could take its own number back.
      if (ours) fs.rmSync(folder, { recursive: true, force: true });
      else {
        fs.unlinkSync(file);
        fs.rmdirSync(folder); // the last one, when nobody above us is ending
      }
    } catch {
      // Others are still in it, or it is gone
    }
  };
}

function speakers() {
  try {
    return builtin('fs').readdirSync(meeting().folder).map(Number).filter((pid) => pid !== process.pid);
  } catch {
    return [];
  }
}

const hasEnded = (child) => (child.exitCode ?? child.signalCode ?? null) !== null;

/** What a tree has to know about a command. */
const rootOf = (child, group = false) => ({ pid: child.pid, started: hasEnded(child) ? null : startOf(child.pid), group, get ended() { return hasEnded(child); } });
const treeOf = (children, { starts: before = [], mark: one = null, handles = null, others = [], whole = false, own = whole } = {}) => new Tree({
  roots: [...children.map((child) => running.get(child)?.root ?? rootOf(child)), ...others],
  starts: [...before, ...children.flatMap((child) => [...(running.get(child)?.seen?.starts ?? [])])],
  mark: one,
  handles: handles ?? handlesFor(one, whole),
  allGroups: shared.groups,
  whole,
  own,
});
const graceOf = (children) => (children.length > 0 ? Math.max(...children.map((child) => running.get(child).grace)) : lastGrace);
const blind = (children) => () => children.forEach((child) => running.get(child)?.blind?.());

async function endAll({ heard, signalled, signalName = null }) {
  const children = [...running.keys()];
  // A listener of whoever started a process itself would end the program while others are still ending.
  for (const child of children) if (!child[OURS]) child.removeAllListeners();
  const endedBySignal = (pid) => {
    const { exitCode, signalCode } = children.find((child) => child.pid === pid);
    return isSignalExit(exitCode, signalCode);
  };
  const whole = leaving && isProgram();
  await endTree(treeOf(children, { starts: shared.starts, mark: mark(), whole }), { grace: graceOf(children), heard, told: shared.told, signalled, signalName, endedBySignal, speakers, hurry: shared.hurry, blind: blind(children), whole });
  // removeAllListeners() above strips exit listeners too; clean up running, seen/starts, and ownChildren
  // the same way endChildren() does so a staying program (leaves: false) releases signal listeners.
  for (const child of children) {
    const entry = running.get(child);
    if (entry?.seen) {
      remember(entry.seen.living);
      if (entry.starts) rememberInto(entry.starts, entry.seen.starts);
    }
    running.delete(child);
    ownChildren.delete(child);
    if (child.pid) releaseOnWindows(child.pid);
  }
  if (running.size === 0 && ownChildren.size === 0) closeUnitPipesFor(null, { all: true });
}
const OURS = Symbol('a command that asks whether it may go on');

/**
 * The `pipeline:` and `call: bin:` steps of a flow that the Flownet CLI built up to 1.71.0. They end their own
 * processes and know nothing of `shared`; a second signal means "kill now" to them. They stop listening when they
 * are done.
 */
const isPipeline = (listener) => listener.name === 'onSigInt' || listener.name === 'onSigTerm';
const pipelinesEnd = async () => {
  while (Object.keys(SIGNALS).some((name) => process.listeners(name).some(isPipeline))) await new Promise((resolve) => setTimeout(resolve, 25));
};

/**
 * Does the program listen itself? Then it decides whether it ends, and only the commands do. `signal-exit`, which
 * many packages bring along, does not count: it cleans up and ends the program when nobody else listens any more.
 */
function othersListen(name) {
  const others = process.listeners(name).filter((one) => !shared.listeners.has(one) && !isPipeline(one)).length;
  const signalExit = globalThis[Symbol.for('signal-exit emitter')] ?? process.__signal_exit_emitter__;
  return others > (signalExit && name in SIGNALS ? signalExit.count ?? 1 : 0);
}

function begin(name, { heard = false, signalled = name in SIGNALS || name === 'SIGBREAK', leaves, end }) {
  first = name;
  last = name;
  since = Date.now();
  leaving = leaves;
  if (name !== 'end') ends += 1; // Its runs came to their own end
  shared.hurry.now = false;
  const silent = speak();
  const ended = endAll({ heard, signalled, signalName: signalled ? name : null }).catch(() => {});
  shared.ending.add(ended);
  over = settle(ended).then(() => {
    silent();
    if (leaving) {
      for (const clean of cleanups) clean();
      end();
      return;
    }
    // The program goes on, and may start new commands.
    first = null;
    pressed = 0;
    listenNoMore({ at: 'once' });
  });
}

/** Waits for everybody in this program that ends processes; at most a while longer than any of them should take. */
async function settle(ours) {
  await ours;
  if (leaving) {
    let late;
    const enough = new Promise((resolve) => { late = setTimeout(resolve, Math.max(SPEC.GRACE, shared.maxGrace) + 2000, true); });
    if (first in SIGNALS || first === 'SIGBREAK') await Promise.race([pipelinesEnd(), enough]);
    while (shared.ending.size > 0) {
      const all = [...shared.ending];
      if (await Promise.race([Promise.all(all), enough]) === true) break;
      for (const one of all) shared.ending.delete(one);
    }
    clearTimeout(late);
  }
  shared.ending.delete(ours);
  // What the commands wrote last
  await new Promise((resolve) => setTimeout(resolve, SPEC.SETTLE_WAIT));
}

function onSignal(name) {
  if (first !== null) {
    if (first === 'end' || first === 'exit') asked ??= name;
    // M3b: CTRL_BREAK after Ctrl+C means "hurry now" on Windows (GitHub Actions sends Ctrl+C then Ctrl+Break).
    // For a duplicate standalone SIGBREAK, apply TWICE so a nested echo within 500 ms does not hurry.
    if (isWin() && name === 'SIGBREAK') {
      const now = Date.now();
      if (first !== 'SIGBREAK' || (pressed > 0 && now - pressed >= TWICE)) {
        shared.hurry.now = true;
      }
      pressed ||= now;
      return;
    }
    if (name !== 'SIGINT') return;
    const now = Date.now();
    if (pressed > 0 && now - pressed >= TWICE) shared.hurry.now = true;
    pressed ||= now;
    return;
  }
  // To a program that listens to it, it says something else, as a rule to read its settings again.
  if (name === 'SIGHUP' && othersListen(name)) return;
  if (name === 'SIGINT' || (isWin() && name === 'SIGBREAK')) pressed = Date.now();
  // Read foreground once at the moment of the signal (not mid-end: shell may reclaim tty).
  // Single-PID SIGINT without a terminal (isForeground() === false) must fall through to HEARD_TRIES/tell().
  const fg = name === 'SIGINT' ? isForeground() : null;
  const winConsoleSig = isWin() && (name === 'SIGBREAK' || name === 'SIGHUP');
  begin(name, {
    // A command that the same signal has just ended: it went to the whole group, and everybody has heard it.
    heard: (name === 'SIGINT' && fg !== false) || winConsoleSig || Date.now() - struck < SPEC.HEARD_WINDOW ? name : false,
    leaves: shared.rootLeaves || [...managers].some((manager) => manager.leaves) || !othersListen(name),
    end: () => leaveBy(name),
  });
}

/** By the signal itself, so that whoever started this program sees how it ended. */
function leaveBy(name) {
  done = true;
  for (const one of allSignals()) process.off(one, listeners[one]);
  if (isWin()) {
    // On Windows `process.kill(pid, 'SIGINT')` yields 0xC000013A; heard signals exit 130 (SPEC / #527).
    process.exit(signalCodeOf(name));
  }
  setTimeout(() => process.exit(SIGNALS[name]), 500);
  process.kill(process.pid, name);
}

function onError(kind, error) {
  // Who listens to this kind beside us has its own way with it.
  if (othersListen(kind)) return;
  report(error);
  if (first !== null) return;
  begin('error', { leaves: true, end: () => process.exit(1) });
}

const listeners = Object.fromEntries([...Object.keys(SIGNALS), 'SIGBREAK'].map((name) => [name, () => onSignal(name)]));
const errorListeners = Object.fromEntries(ERRORS.map((kind) => [kind, (error) => onError(kind, error)]));
for (const one of Object.values({ ...listeners, ...errorListeners })) shared.listeners.add(one);
let listening = false;
let notYet = null;
const AGAIN = 2000; // how often it is asked whether what a command left behind is still there

/** Who was started with `nohup` is not to hear that the terminal is gone; and to listen would undo it. */
const heardHere = () => (isWin() ? allSignals() : Object.keys(SIGNALS).filter((name) => name !== 'SIGHUP' || ignores(process.pid, 1) === false));

/** Signals are listened to while a command runs, or something that one left behind. Else the program just ends, as any other. */
function listen() {
  clearTimeout(notYet);
  if (listening) return;
  listening = true;
  for (const name of heardHere()) process.on(name, listeners[name]);
}

function listenNoMore({ at } = {}) {
  clearTimeout(notYet);
  const stop = () => {
    if (running.size > 0 || ownChildren.size > 0 || endings.size > 0 || first !== null || !listening) return;
    if (!nobodyIsLeft({ own: shared.rootArmed })) {
      stopIn(AGAIN);
      return;
    }
    listening = false;
    for (const name of allSignals()) process.off(name, listeners[name]);
  };
  const stopIn = (ms) => {
    notYet = setTimeout(stop, ms);
    notYet.unref?.();
  };
  if (at === 'once') return stop();
  // A moment later: at Ctrl+C the command may have ended before we hear it, and left something behind.
  return stopIn(150);
}

/**
 * Who comes from a command is known by who started it, but only while that chain is known: `sh -c 'sleep 60 & x'`
 * below another shell is lost when both end at once, as at Ctrl+C, and a `sleep` of macOS hides its mark. So the
 * trees are looked at while commands run: soon after one starts, and more and more seldom. A look takes half a
 * millisecond.
 */
let look = null;
let wait = 0;
function lookIn(ms) {
  const at = Date.now() + ms;
  if (look && look.at <= at) return; // Sooner, but never later: commands may start all the time
  clearTimeout(look?.timer);
  look = { at, timer: setTimeout(lookAround, ms) };
  look.timer.unref?.();
}

function lookAround() {
  look = null;
  pruneReleasedPipes();
  const table = readTable();
  for (const { seen } of running.values()) if (table) seen?.update(table);
  if (running.size === 0) return;
  wait = Math.min(wait * 2, 1000);
  lookIn(wait);
}

function rememberInto(set, some) {
  for (const started of some) set.add(started);
  for (const oldest of set) {
    if (set.size <= MAX_STARTS) return;
    set.delete(oldest);
  }
}

/** Commands of which only what they left behind may still be there. */
function remember(some) {
  rememberInto(shared.starts, some);
}

let watchingExit = false;

/**
 * The program is the root of all that its commands started: when it ends, however it ends, that ends with it, in
 * the same order as at a signal. A worker thread is not the program: only its own commands end with it.
 */
const isProgram = () => builtin('worker_threads').isMainThread;

function watchSpawns() {
  if (watchingSpawns) return;
  watchingSpawns = true;
  try {
    const dc = builtin('diagnostics_channel');
    if (typeof dc?.tracingChannel !== 'function') return;
    const errorMonitor = builtin('events')?.errorMonitor;
    dc.tracingChannel('child_process.spawn').subscribe({
      start(message) {
        if (message?.process) {
          const rawEnv = message.options?.env;
          const envRuns = rawEnv?.[SPEC.FNET_RUNS_ENV] ?? process.env[SPEC.FNET_RUNS_ENV] ?? '';
          const envMarks = envRuns ? String(envRuns).split(SPEC.FNET_RUNS_SEP).filter(Boolean) : [];
          spawnMeta.set(message.process, {
            detached: message.options?.detached === true,
            marks: envMarks,
            spawnedAt: isWin() ? currentWindowsFiletime() : null,
          });
        }
      },
      end(message) {
        const child = message?.process;
        const meta = child ? spawnMeta.get(child) : null;
        if (!child || meta?.detached === true) return;
        ownChildren.add(child);
        done = false;
        if (child.pid) followOnWindows(child.pid, meta?.marks, meta?.spawnedAt ?? null);
        listen();
        const doneOne = () => {
          child.off?.('exit', doneOne);
          if (errorMonitor) child.off?.(errorMonitor, doneOne);
          ownChildren.delete(child);
          if (!running.has(child) && child.pid) releaseOnWindows(child.pid);
          if (ownChildren.size === 0) listenNoMore();
        };
        child.once('exit', doneOne);
        // Observe spawn errors (e.g. ENOENT) without suppressing Node/Bun's unhandled 'error' throw.
        if (errorMonitor) child.once(errorMonitor, doneOne);
      },
    });
  } catch {
    // Runtime has no diagnostics_channel support
  }
}

/**
 * Arms this program as the root owner of everything it starts (G2).
 * - Stamps `FNET_RUNS` idempotently so even bare children carry our mark.
 * - Watches `exit` and `beforeExit` without installing signal handlers eagerly (so CPU-bound loops keep default Ctrl+C).
 * - Subscribes to `node:diagnostics_channel` `tracingChannel('child_process.spawn')` so non-detached
 *   `node:child_process` spawns turn signal listening on immediately and turn it off again once gone.
 *   (`Bun.spawn`, `Bun.$`, and sync calls are caught on exit, not on an unheard signal.)
 * - `leaves: true` is ONLY for `frun` and the CLIs; generated programs pass `leaves: false` so own code keeps its handlers.
 */
export function armRoot({ leaves = false } = {}) {
  process.env[SPEC.FNET_RUNS_ENV] = line();
  shared.rootArmed = true;
  if (leaves) shared.rootLeaves = true;
  watchExit();
  watchSpawns();
}

let done = false; // it has ended, and nothing was started since

/** There is nothing left to do: the end can be waited for, and a signal is heard meanwhile. */
function onNothingLeft() {
  if (first !== null || done) return;
  if (running.size > 0 || ownChildren.size > 0) return; // Somebody has just started something: we are asked again when that is over
  if (nobodyIsLeft()) {
    done = true;
    return;
  }
  listen();
  begin('end', {
    leaves: true,
    end() {
      if (asked) return leaveBy(asked);
      done = true;
      first = null;
      listenNoMore({ at: 'once' });
      return undefined;
    },
  });
}

/** Most runs leave nothing behind, and are not to pay for it. `own`: does what the program started itself count, too? */
function nobodyIsLeft({ own = isProgram() } = {}) {
  const tree = wholeTree([], own);
  for (let looks = 0; looks < 2; looks++) {
    const table = readTable();
    if (!table) return running.size === 0 && (!isWin() || !hasLiveWindowsJobs());
    tree.update(table);
    if (tree.pids.length > 0) return false;
  }
  return true;
}

const wholeTree = (others = [], own = isProgram()) => treeOf([...running.keys()], { starts: shared.starts, mark: mark(), others, whole: isProgram(), own });

/** `process.exit`: nothing can be waited for by a promise, so the program blocks until it is done. */
function onExit() {
  if (done) return;
  try {
    const children = [...running.keys()];
    const tree = wholeTree([...endings].flatMap((one) => one.roots));
    // Its time began with the signal, if there was one.
    const grace = first === null ? graceOf(children) : Math.max(0, graceOf(children) - (Date.now() - since));
    endTreeNow(tree, { grace, told: shared.told, speakers, blind: blind(children), whole: isProgram() });
  } catch (error) {
    report(error); // and the exit code stays what it is
  }
}

function watchExit() {
  if (watchingExit) return;
  watchingExit = true;
  process.on('exit', onExit);
  process.on('beforeExit', onNothingLeft);
}

/** Something to undo when the program ends while commands run. Returns how to take it back. */
export function atEnd(clean) {
  cleanups.add(clean);
  return () => cleanups.delete(clean);
}

/**
 * Follows a child process until it ends, so that it ends with the program, however that ends: at Ctrl+C and SIGTERM,
 * at `process.exit`, by an error, or because there is nothing left to do.
 *
 * - `grace`: how long it has to end, in milliseconds.
 * - `mark`: that of the step which starts it, as given to `childEnv` or `marks`.
 * - `group`: it was started `detached`, and leads a group of its own.
 * - `ours`: whoever started it asks `mayGoOn` when it has ended, and keeps its listeners.
 * - `hold`: it counts as running until the function that this returns is called, also when it has ended: what it
 *   left behind may still hold its output, and whoever reads that waits for it.
 * - `blind`: called when it has to end and the machine does not say what is below it.
 */
export function follow(child, { grace = GRACE, mark: step = null, marks: extraMarks = null, group = false, ours = false, hold = false, blind: onBlind, starts = null } = {}) {
  const release = () => forget(child);
  if (!child.pid) return release; // It did not start, and says so itself
  child[OURS] = ours;
  lastGrace = grace;
  recordGrace(grace);
  done = false;
  const meta = spawnMeta.get(child);
  const mergedMarks = new Set();
  if (step) mergedMarks.add(step);
  if (extraMarks) for (const m of extraMarks) if (m) mergedMarks.add(m);
  if (meta?.marks) for (const m of meta.marks) if (m) mergedMarks.add(m);
  followOnWindows(child.pid, mergedMarks, meta?.spawnedAt ?? null);
  const root = rootOf(child, group);
  if (extraMarks) recordUnitHierarchy(extraMarks);
  else if (step) recordUnitHierarchy(step);
  const unitHandles = handlesFor(step || mark(), false);
  running.set(child, { grace, mark: step, blind: onBlind, root, starts, seen: knowsOrigins() ? new Tree({ roots: [root], handles: unitHandles, allGroups: shared.groups }) : null });
  if (group) shared.groups.add(child.pid);
  if (root.started) {
    remember([root.started]);
    if (starts) rememberInto(starts, [root.started]);
  }
  if (knowsOrigins()) {
    wait = 20;
    lookIn(wait);
  }
  watchExit();
  listen();
  child.once('exit', (code, signal) => {
    if (isSignalExit(code, signal)) {
      struck = Date.now();
      setTimeout(() => {}, SPEC.SETTLE_WAIT); // The same signal may be on its way to us: a program with nothing left to do stays for it
    }
    if (!hold) release();
  });
  return release;
}

function forget(child) {
  const entry = running.get(child);
  if (entry?.seen) {
    remember(entry.seen.living);
    if (entry.starts) rememberInto(entry.starts, entry.seen.starts);
  }
  ownChildren.delete(child);
  const removed = running.delete(child);
  if (child.pid) releaseOnWindows(child.pid);
  if (removed) listenNoMore();
}

/**
 * Ends these children and everything below them. The rest of the program goes on.
 *
 * - `mark`: that of the step which started them: what it left behind ends, too.
 * - `starts`: `started` timestamps of already-exited commands in this group (macOS SIP-hidden origins).
 * - `silent`: false keeps the listeners of the children, for whoever asks `mayGoOn` or handles scope cancellation.
 */
export async function endChildren(children, { grace = GRACE, mark: step = null, starts = [], silent = true } = {}) {
  recordGrace(grace);
  if (silent) for (const child of children) child.removeAllListeners();
  watchExit();
  listen();
  const ended = endTree(treeOf(children, { mark: step, starts: [...starts] }), { grace, mark: step, told: shared.told, speakers, hurry: shared.hurry, blind: blind(children) });
  // Told to end meanwhile, the program waits for these as well: their shells may be gone, and only this end
  // knows what was below them.
  const kept = ended.catch(() => {});
  shared.ending.add(kept);
  await ended.finally(() => {
    shared.ending.delete(kept);
    for (const child of children) {
      const entry = running.get(child);
      if (entry?.seen) {
        remember(entry.seen.living);
        if (entry.starts) rememberInto(entry.starts, entry.seen.starts);
      }
      running.delete(child);
      ownChildren.delete(child);
      if (child.pid) releaseOnWindows(child.pid);
    }
    closeUnitPipesFor(step);
    listenNoMore();
  });
}

/** While somebody guards, an error that nothing catches is said, the commands end, and the program with 1. */
export function guard(manager) {
  if (managers.size === 0) for (const kind of ERRORS) process.on(kind, errorListeners[kind]);
  managers.add(manager);
}

export function guardNoMore(manager) {
  if (!managers.delete(manager) || managers.size > 0) return;
  for (const kind of ERRORS) process.off(kind, errorListeners[kind]);
}

/**
 * Begins leaving the program with exit code `code` (e.g. `exit:` in a flow).
 * - The first caller wins; later `leave()` calls park (or fail if a staying signal won first).
 * - Sets `shared.exiting = true` so every copy of `@fnet/end-tree` in the program holds/parks.
 * - Ends all processes in order via `begin('exit', ...)`, waits 200 ms for output flushing, then
 *   exits by `asked` (if a signal arrived before or during the 200 ms) or by `code`.
 */
export async function leave(code = 0) {
  if (shared.exiting) {
    return new Promise(() => {});
  }
  if (first !== null) {
    if (leaving && first !== 'end') return new Promise(() => {});
    await over;
    if (shared.exiting) return new Promise(() => {});
    throw Object.assign(new Error(`The run was ended by ${last}.`), { code: signalCodeOf(last) });
  }
  listen();
  shared.exiting = true;
  process.exitCode = code;
  begin('exit', {
    heard: false,
    signalled: false,
    leaves: true,
    end: () => {
      setTimeout(() => {
        if (asked) leaveBy(asked);
        else process.exit(code);
      }, 200);
    },
  });
  return new Promise(() => {});
}

/** One run of something that starts commands, from its first to its last. `fail` makes the error of a run that was ended. */
export class Run {
  #began = ends;
  #fail;

  constructor(fail = (message, code) => Object.assign(new Error(message), { code })) {
    this.#fail = fail;
  }

  /** Was it told to end? */
  get isOver() {
    return this.#began < ends;
  }

  /** Is `mayGoOn` to be asked? Asking costs a turn, and what starts side by side would start in another order. */
  get isHeld() {
    return first !== null || this.isOver || shared.exiting;
  }

  /**
   * Asked before each step, and when a command has ended (`how`). Resolves when the run may go on. When it was told
   * to end: never, if the program ends as well, and with an error, if the program stays.
   */
  async mayGoOn(how) {
    if (shared.exiting) await new Promise(() => {});
    // A command that ended by the signal of a Ctrl+C is often heard before the Ctrl+C itself.
    const bySignal = how && isSignalExit(how.code, how.signal);
    if (bySignal && first === null) await new Promise((resolve) => setTimeout(resolve, 50));
    if (shared.exiting) await new Promise(() => {});
    if (first !== null) {
      // Nothing starts any more in a program that is leaving, also not a run that begins only now.
      if (leaving && first !== 'end') await new Promise(() => {});
      await over;
    }
    if (shared.exiting) await new Promise(() => {});
    if (this.isOver) throw this.#fail(`The run was ended by ${last}.`, signalCodeOf(last));
  }
}
