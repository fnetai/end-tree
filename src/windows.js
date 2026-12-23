/**
 * Windows process-tree control using Job Objects via `kernel32.dll` (`bun:ffi`).
 *
 * One Job Object per followed child — NEVER on ourselves (the root process).
 * Putting the root in a job would break G2 ("give it detached: true if it is to stay"),
 * because on Windows a child spawned with `detached: true` stays inside its parent's
 * Job Object unless it asks for `CREATE_BREAKAWAY_FROM_JOB`. With one job per followed
 * child, detached children are never assigned and live on after the root ends.
 *
 * Falls back to `taskkill /PID <pid> /T /F` when `bun:ffi` is unavailable (e.g. Node.js)
 * or when assigning a child to its job fails.
 */
const builtin = (name) => process.getBuiltinModule(name);

const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9;
const JOB_OBJECT_BASIC_PROCESS_ID_LIST = 3;
const JOB_OBJECT_LIMIT_BREAKAWAY_OK = 0x00000800;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;

const PROCESS_TERMINATE = 0x0001;
const PROCESS_SET_QUOTA = 0x0100;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

const TH32CS_SNAPPROCESS = 0x00000002;
const ERROR_MORE_DATA = 234;
const INVALID_HANDLE_VALUE = 0xffffffffffffffffn;

/** Windows ends a console process ~5 s after `CTRL_CLOSE_EVENT` (measured 5009–5040 ms). */
export const WIN_CLOSE_GRACE_CAP = 4000;
const WIN_POLL = 50;
const WIN_EXIT_CTRL = 130;

const TASKKILL = (pid) => ['/PID', String(pid), '/T', '/F'];

let k32;
function win() {
  if (k32 !== undefined) return k32;
  if (process.platform !== 'win32') {
    k32 = null;
    return null;
  }
  try {
    const { dlopen, FFIType } = builtin('bun:ffi');
    k32 = dlopen('kernel32.dll', {
      CreateJobObjectW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.u64 },
      SetInformationJobObject: { args: [FFIType.u64, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
      QueryInformationJobObject: { args: [FFIType.u64, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
      AssignProcessToJobObject: { args: [FFIType.u64, FFIType.u64], returns: FFIType.i32 },
      TerminateJobObject: { args: [FFIType.u64, FFIType.u32], returns: FFIType.i32 },
      OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.u64 },
      CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
      CreateToolhelp32Snapshot: { args: [FFIType.u32, FFIType.u32], returns: FFIType.u64 },
      Process32FirstW: { args: [FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
      Process32NextW: { args: [FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
      QueryFullProcessImageNameW: { args: [FFIType.u64, FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      GetConsoleWindow: { args: [], returns: FFIType.u64 },
      GetLastError: { args: [], returns: FFIType.u32 },
    }).symbols;
  } catch {
    k32 = null; // Not Bun, or FFI unavailable
  }
  return k32;
}

/** Active jobs indexed by the followed child's PID. */
const jobs = new Map();
/**
 * Released children whose jobs were not empty at release. With `KILL_ON_JOB_CLOSE`, closing
 * the handle early would kill what a finished step left behind (e.g. `cmd /c start /B worker`);
 * keep it until the job empties or the root ends.
 */
const keptJobs = new Set();

function isValidHandle(h) {
  return h !== 0n && h !== INVALID_HANDLE_VALUE;
}

/** Does this process currently have a console window (true in terminals & ConPTY, false with CREATE_NO_WINDOW)? */
export function hasWindowsConsole() {
  const api = win();
  if (!api) return false;
  return api.GetConsoleWindow() !== 0n;
}

function queryJobPids(api, job) {
  let cap = 64;
  while (cap <= 65536) {
    const bytes = 8 + cap * 8;
    const buf = new Uint8Array(bytes);
    const outLen = new Uint32Array(1);
    const ok = api.QueryInformationJobObject(job, JOB_OBJECT_BASIC_PROCESS_ID_LIST, buf, bytes, outLen);
    const view = new DataView(buf.buffer);
    const assigned = view.getUint32(0, true);
    const count = view.getUint32(4, true);
    if (ok !== 0) {
      if (assigned > count && cap < 65536) {
        cap = Math.min(65536, Math.max(cap * 2, assigned + 16));
        continue;
      }
      const pids = [];
      for (let i = 0; i < count; i++) {
        const pid = Number(view.getBigUint64(8 + i * 8, true));
        if (pid > 0) pids.push(pid);
      }
      return pids;
    }
    if (api.GetLastError() === ERROR_MORE_DATA && cap < 65536) {
      cap = Math.min(65536, Math.max(cap * 2, assigned + 16));
      continue;
    }
    return null;
  }
  return null;
}

function isCmdExe(api, pid) {
  const h = api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!isValidHandle(h)) return false;
  try {
    const buf = new Uint16Array(512);
    const size = new Uint32Array([buf.length]);
    if (api.QueryFullProcessImageNameW(h, 0, buf, size) === 0) return false;
    const path = new TextDecoder('utf-16le').decode(buf.subarray(0, size[0]));
    const slash = Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'));
    const base = (slash >= 0 ? path.slice(slash + 1) : path).toLowerCase();
    return base === 'cmd.exe';
  } finally {
    api.CloseHandle(h);
  }
}

function onlyCmdLeft(api, pids) {
  if (pids.length === 0) return false;
  return pids.every((pid) => isCmdExe(api, pid));
}

function assignDescendantsViaToolhelp(api, job, rootPid) {
  const snap = api.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (!isValidHandle(snap)) return;
  try {
    // PROCESSENTRY32W on 64-bit Windows (ARM64 and x64): 568 bytes,
    // th32ProcessID @ 8, th32ParentProcessID @ 32.
    const entry = new Uint8Array(568);
    const view = new DataView(entry.buffer);
    view.setUint32(0, 568, true);
    const children = new Map();
    let ok = api.Process32FirstW(snap, entry);
    while (ok !== 0) {
      const pid = view.getUint32(8, true);
      const ppid = view.getUint32(32, true);
      if (pid > 0 && ppid > 0) {
        let list = children.get(ppid);
        if (!list) {
          list = [];
          children.set(ppid, list);
        }
        list.push(pid);
      }
      view.setUint32(0, 568, true);
      ok = api.Process32NextW(snap, entry);
    }
    const seen = new Set([rootPid]);
    const queue = [rootPid];
    while (queue.length > 0) {
      const cur = queue.shift();
      const kids = children.get(cur);
      if (!kids) continue;
      for (const kid of kids) {
        if (seen.has(kid)) continue;
        seen.add(kid);
        queue.push(kid);
        const h = api.OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, kid);
        if (isValidHandle(h)) {
          api.AssignProcessToJobObject(job, h);
          api.CloseHandle(h);
        }
      }
    }
  } finally {
    api.CloseHandle(snap);
  }
}

function closeJob(api, job) {
  try {
    api.CloseHandle(job);
  } catch {
    // Handle may already be closed
  }
}

function terminateAndClose(api, job, code = 1) {
  try {
    api.TerminateJobObject(job, code);
  } finally {
    closeJob(api, job);
  }
}

function pruneKept(api) {
  for (const job of [...keptJobs]) {
    const pids = queryJobPids(api, job);
    if (!pids || pids.length === 0) {
      keptJobs.delete(job);
      closeJob(api, job);
    }
  }
}

/**
 * Attaches a followed child to its own Job Object (`KILL_ON_JOB_CLOSE | BREAKAWAY_OK`).
 * Closes the start-to-assign race with one Toolhelp descendant snapshot.
 */
export function followOnWindows(pid) {
  if (!pid || jobs.has(pid)) return false;
  const api = win();
  if (!api) return false;
  const job = api.CreateJobObjectW(null, null);
  if (!isValidHandle(job)) return false;
  // JOBOBJECT_EXTENDED_LIMIT_INFORMATION (64-bit Windows): 144 bytes, LimitFlags @ 16.
  const info = new Uint8Array(144);
  new DataView(info.buffer).setUint32(16, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK, true);
  if (api.SetInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, info, info.byteLength) === 0) {
    closeJob(api, job);
    return false;
  }
  const proc = api.OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
  if (!isValidHandle(proc)) {
    closeJob(api, job);
    return false;
  }
  const assigned = api.AssignProcessToJobObject(job, proc);
  api.CloseHandle(proc);
  if (assigned === 0) {
    closeJob(api, job);
    return false;
  }
  jobs.set(pid, job);
  // Close the gap between child start and job assignment by catching any fast descendants once.
  assignDescendantsViaToolhelp(api, job, pid);
  return true;
}

/**
 * Releases a child's job handle when that child finishes. If empty, closes it immediately;
 * otherwise keeps it alive until empty or the root ends (preserving G2).
 */
export function releaseOnWindows(pid) {
  const api = win();
  if (!api) return;
  const job = jobs.get(pid);
  if (job !== undefined) {
    jobs.delete(pid);
    const pids = queryJobPids(api, job);
    if (!pids || pids.length === 0) closeJob(api, job);
    else keptJobs.add(job);
  }
  if (keptJobs.size > 0) pruneKept(api);
}

/** Returns true if any active or kept job still has live processes. */
export function hasLiveWindowsJobs() {
  const api = win();
  if (!api) return false;
  if (keptJobs.size > 0) pruneKept(api);
  for (const job of jobs.values()) {
    const pids = queryJobPids(api, job);
    if (pids && pids.length > 0) return true;
  }
  return keptJobs.size > 0;
}

/** Active and kept job handle counts (for leak tests). */
export function windowsJobStats() {
  const api = win();
  if (api && keptJobs.size > 0) pruneKept(api);
  return { active: jobs.size, kept: keptJobs.size };
}

function taskkill(pid) {
  return new Promise((resolve) => {
    const killer = builtin('node:child_process').spawn('taskkill', TASKKILL(pid), { stdio: 'ignore', windowsHide: true });
    killer.once('close', resolve);
    killer.once('error', resolve);
  });
}

function taskkillSync(pid) {
  builtin('node:child_process').spawnSync('taskkill', TASKKILL(pid), { stdio: 'ignore', windowsHide: true });
}

function takeTargets(roots, whole) {
  const targetJobs = new Set();
  const fallbackPids = [];
  for (const root of roots) {
    const job = jobs.get(root.pid);
    if (job !== undefined) {
      jobs.delete(root.pid);
      targetJobs.add(job);
    } else if (!root.ended && root.pid) {
      fallbackPids.push(root.pid);
    }
  }
  if (whole) {
    for (const [pid, job] of [...jobs.entries()]) {
      jobs.delete(pid);
      targetJobs.add(job);
    }
    for (const job of [...keptJobs]) {
      keptJobs.delete(job);
      targetJobs.add(job);
    }
  }
  return { targetJobs, fallbackPids };
}

function isAliveWin(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Ends Windows process trees.
 * - Without `heard` (`timeout:`, normal end, `endChildren`): terminates each job immediately.
 * - With `heard` (Ctrl+C, `SIGBREAK`, or `SIGHUP` from `CTRL_CLOSE_EVENT`): waits up to `grace`
 *   (capped below the 5 s OS `CTRL_CLOSE_EVENT` limit), honors `hurry.now`, and terminates any
 *   job where only `cmd.exe` remains for two consecutive polls.
 */
export async function endOnWindows(roots, { grace = 5000, heard = false, hurry = {}, signalName = null, speakers = () => [], whole = false } = {}) {
  const api = win();
  if (!api) {
    await Promise.all(roots.filter((root) => !root.ended).map((root) => taskkill(root.pid)));
    return;
  }
  const { targetJobs, fallbackPids } = takeTargets(roots, whole);
  if (!heard) {
    for (const job of targetJobs) terminateAndClose(api, job, 1);
    await Promise.all(fallbackPids.map((pid) => taskkill(pid)));
    return;
  }
  const numericGrace = Number.isNaN(Number(grace)) ? 5000 : Number(grace);
  const isClose = signalName === 'SIGHUP';
  const effectiveGrace = isClose ? Math.min(numericGrace, WIN_CLOSE_GRACE_CAP) : numericGrace;
  const speakerCushion = isClose ? effectiveGrace : effectiveGrace + 500;
  const began = Date.now();
  const cmdOnlyStreak = new Map();
  let remainingFallbacks = fallbackPids;

  while (targetJobs.size > 0 || remainingFallbacks.length > 0) {
    const elapsed = Date.now() - began;
    const hurried = hurry.now === true;
    const expired = hurried || elapsed >= effectiveGrace;
    const activeSpeakers = new Set(typeof speakers === 'function' ? speakers() : []);
    for (const job of [...targetJobs]) {
      const pids = queryJobPids(api, job);
      if (!pids || pids.length === 0) {
        targetJobs.delete(job);
        cmdOnlyStreak.delete(job);
        closeJob(api, job);
        continue;
      }
      // Nested coordination: give an active inner speaker inside this job a short cushion
      // so outer `frun` does not cut off a flow during SETTLE_WAIT/leaveBy at the deadline.
      const hasActiveSpeaker = !hurried && activeSpeakers.size > 0 && pids.some((pid) => activeSpeakers.has(pid));
      const jobExpired = hurried || elapsed >= (hasActiveSpeaker ? speakerCushion : effectiveGrace);
      if (jobExpired) {
        targetJobs.delete(job);
        cmdOnlyStreak.delete(job);
        terminateAndClose(api, job, WIN_EXIT_CTRL);
        continue;
      }
      // Change 6: only terminate `cmd.exe` stuck on "Terminate batch job (Y/N)?" after two
      // consecutive polls following a console signal (between batch commands cmd.exe is briefly alone).
      if (onlyCmdLeft(api, pids)) {
        const streak = (cmdOnlyStreak.get(job) ?? 0) + 1;
        if (streak >= 2) {
          targetJobs.delete(job);
          cmdOnlyStreak.delete(job);
          terminateAndClose(api, job, WIN_EXIT_CTRL);
        } else {
          cmdOnlyStreak.set(job, streak);
        }
      } else {
        cmdOnlyStreak.set(job, 0);
      }
    }
    remainingFallbacks = remainingFallbacks.filter((pid) => isAliveWin(pid));
    if (expired && remainingFallbacks.length > 0) {
      await Promise.all(remainingFallbacks.map((pid) => taskkill(pid)));
      remainingFallbacks = [];
    }
    if (targetJobs.size > 0 || remainingFallbacks.length > 0) {
      await new Promise((resolve) => setTimeout(resolve, WIN_POLL));
    }
  }
}

/** Synchronous teardown on `process.exit`: terminates all target jobs (and kept jobs when `whole`). */
export function endOnWindowsNow(roots, { whole = false } = {}) {
  const api = win();
  if (!api) {
    for (const root of roots) if (!root.ended) taskkillSync(root.pid);
    return;
  }
  const { targetJobs, fallbackPids } = takeTargets(roots, whole);
  for (const job of targetJobs) terminateAndClose(api, job, 1);
  for (const pid of fallbackPids) taskkillSync(pid);
}
