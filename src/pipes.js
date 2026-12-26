/**
 * macOS inherited-pipe tracking (fnetai/end-tree#7): one pipe per command started via `startIn`.
 *
 * The parent closes its read end immediately after spawning and holds only the write end
 * (with `FD_CLOEXEC`) until the kernel reports `pipe_peerhandle == 0` (no reader remains),
 * so the kernel `pipe_handle` cannot be reused while any child or orphan still holds the read end.
 */
import { SPEC } from './constants.js';
import { closeUnitPipe, closeUnitPipeRead, createUnitPipe, hasPipeSupport, unitPipeHasReader, verifyPipeFd } from './machine.js';

const VALID_HANDLE_RE = /^[0-9a-f]{1,16}$/;

/** Normalize a step mark (string or array of enclosing marks) into an ordered non-empty array. */
const stepList = (step) => (Array.isArray(step) ? step : [step]).filter(Boolean);

/** Parse and verify inherited `FNET_RUN_FDS` entries against this process's own open pipe descriptors. */
function verifiedInheritedFds(shared) {
  if (!hasPipeSupport()) return [];
  const raw = process.env[SPEC.FNET_RUN_FDS_ENV];
  if (!raw) return [];
  const ownHandles = new Set();
  if (shared.pipes) {
    for (const entry of shared.pipes) ownHandles.add(entry.handle);
  }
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

/** Close and remove every unheld tracked pipe whose read end is no longer held by any process. */
export function prunePipes(shared) {
  if (!hasPipeSupport() || !shared.pipes || shared.pipes.size === 0) return;
  for (const entry of [...shared.pipes]) {
    if ((entry.held ?? 0) > 0) continue;
    if (!unitPipeHasReader(entry)) {
      closeUnitPipe(entry);
      shared.pipes.delete(entry);
    }
  }
}

/** Return the set of live pipe handles belonging to `step` (or all handles when `whole`). */
export function handlesFor(shared, step, whole = false) {
  const out = new Set();
  if (!hasPipeSupport() || !shared.pipes || shared.pipes.size === 0) return out;
  if (whole) {
    for (const entry of shared.pipes) out.add(entry.handle);
    return out;
  }
  if (!step) return out;
  for (const entry of shared.pipes) {
    if (entry.marks.has(step)) out.add(entry.handle);
  }
  return out;
}

/**
 * Return the set of live pipe handles belonging to `step` (or all handles when `whole`),
 * incrementing each matched entry's `held` count so `prunePipes` and `closeAllPipes` keep
 * its write end open (preventing macOS kernel handle reuse) until the idempotent `release()`
 * function is called.
 */
export function holdHandlesFor(shared, step, whole = false) {
  const handles = new Set();
  const taken = [];
  if (hasPipeSupport() && shared.pipes && shared.pipes.size > 0 && (whole || step)) {
    for (const entry of shared.pipes) {
      if (whole || entry.marks.has(step)) {
        entry.held = (entry.held ?? 0) + 1;
        handles.add(entry.handle);
        taken.push(entry);
      }
    }
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (taken.length === 0) return;
    for (const entry of taken) {
      entry.held = Math.max(0, (entry.held ?? 1) - 1);
    }
    prunePipes(shared);
  };
  return { handles, release };
}

/** Close all unheld tracked pipes and remove them from the book. */
export function closeAllPipes(shared) {
  if (!shared.pipes || shared.pipes.size === 0) return;
  for (const entry of [...shared.pipes]) {
    if ((entry.held ?? 0) > 0) continue;
    closeUnitPipe(entry);
    shared.pipes.delete(entry);
  }
}

/**
 * Starts one command with a fresh macOS inherited-pipe mark (when supported).
 * Builds `env` (`options.env ?? process.env` + `FNET_RUNS` + `FNET_RUN_FDS`) and dense `stdio`
 * together so descriptor numbers always agree, closes the parent's read end in `finally`, and
 * closes the write end too if `spawnFn` throws or returns no `pid`.
 */
export function startWithPipe(shared, { step, programMark, marksFn, options = {}, spawnFn }) {
  prunePipes(shared);
  const env = { ...(options.env ?? process.env), [SPEC.FNET_RUNS_ENV]: marksFn(step) };
  if (!hasPipeSupport()) {
    return spawnFn({ ...options, env });
  }
  const inherited = verifiedInheritedFds(shared);
  const pipe = createUnitPipe();
  const stdio = normalizeStdio(options.stdio);
  for (const { fd } of inherited) {
    if (stdio[fd] === undefined) stdio[fd] = fd;
  }
  const pairs = inherited.map((item) => `${item.fd}${SPEC.FNET_RUN_FD_KV}${item.handle}`);
  if (pipe) {
    const nextFd = allocateChildFd(inherited, stdio);
    stdio[nextFd] = pipe.rfd;
    pairs.push(`${nextFd}${SPEC.FNET_RUN_FD_KV}${pipe.handle}`);
  }
  for (let i = 3; i < stdio.length; i++) {
    if (stdio[i] === undefined) stdio[i] = 'ignore';
  }
  if (pairs.length > 0) env[SPEC.FNET_RUN_FDS_ENV] = pairs.join(SPEC.FNET_RUN_FDS_SEP);
  else delete env[SPEC.FNET_RUN_FDS_ENV];

  let child;
  let threw = false;
  try {
    child = spawnFn({ ...options, env, stdio });
    return child;
  } catch (error) {
    threw = true;
    throw error;
  } finally {
    if (pipe) {
      closeUnitPipeRead(pipe);
      if (threw || !child || !child.pid) {
        closeUnitPipe(pipe);
      } else {
        const entry = {
          handle: pipe.handle,
          wfd: pipe.wfd,
          rfd: -1,
          marks: new Set([programMark, ...stepList(step)]),
          held: 0,
        };
        shared.pipes.add(entry);
        // Never attach an 'error' listener so unhandled spawn errors still surface normally.
        if (typeof child.once === 'function') {
          child.once('exit', () => prunePipes(shared));
        } else if (typeof child.exited?.then === 'function') {
          child.exited.then(() => prunePipes(shared), () => prunePipes(shared));
        }
      }
    }
  }
}
