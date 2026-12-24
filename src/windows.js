/**
 * Windows process-tree control using Job Objects via `kernel32.dll` (`bun:ffi`).
 *
 * One Job Object per followed child — NEVER on ourselves (the root process).
 * Putting the root in a job would break G2 ("give it detached: true if it is to stay"),
 * because on Windows a child spawned with `detached: true` stays inside its parent's
 * Job Object unless it asks for `CREATE_BREAKAWAY_FROM_JOB`. With one job per followed
 * child, detached children of the outermost program are never assigned and live on after
 * the root ends. (Under `frun` / `fnet cli`, the flow itself is inside its parent's job,
 * so `detached: true` holds for the outermost program only.)
 *
 * Falls back to `taskkill /PID <pid> /T /F` when `bun:ffi` is unavailable (e.g. Node.js)
 * or when neither the child nor any verified descendant could be assigned to a job.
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
const WIN_KILL_POLL = 10;
const WIN_KILL_MAX_WAIT = 1000;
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
      GetProcessTimes: { args: [FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      GetSystemTimeAsFileTime: { args: [FFIType.ptr], returns: FFIType.void },
      GetConsoleProcessList: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.u32 },
      GetLastError: { args: [], returns: FFIType.u32 },
    }).symbols;
  } catch {
    k32 = null; // Not Bun, or FFI unavailable
  }
  return k32;
}

/** Active jobs indexed by the followed child's PID: `{ handle, marks: Set<string> }`. */
const jobs = new Map();
/**
 * Released children whose jobs were not empty (or could not be read) at release.
 * With `KILL_ON_JOB_CLOSE`, closing the handle early would kill what a finished step
 * left behind (e.g. `cmd /c start /B worker`); keep it until confirmed empty, its scope
 * mark times out, or the root ends.
 */
const keptJobs = new Set();

function isValidHandle(h) {
  return h !== 0n && h !== INVALID_HANDLE_VALUE;
}

function sleepSync(ms) {
  if (globalThis.Bun) Bun.sleepSync(ms);
  else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Current system time as a Windows 100-ns FILETIME `bigint`, or `null` when unavailable. */
export function currentWindowsFiletime() {
  const api = win();
  if (!api) return null;
  const buf = new Uint8Array(8);
  api.GetSystemTimeAsFileTime(buf);
  return new DataView(buf.buffer).getBigUint64(0, true);
}

/**
 * Does this process have a console attached?
 * Uses `GetConsoleProcessList` (> 0) rather than `GetConsoleWindow()`, because a hidden
 * console (`CREATE_NO_WINDOW`, as CI runners use) has no window (`hwnd=0`) yet still
 * receives `GenerateConsoleCtrlEvent`. Returns `false` only for `DETACHED_PROCESS` / no console.
 */
export function hasWindowsConsole() {
  const api = win();
  if (!api) return false;
  const buf = new Uint32Array(8);
  return api.GetConsoleProcessList(buf, buf.length) > 0;
}

/**
 * Pure BFS descendant filter using parent PID and process creation time (`FILETIME`).
 * Prevents pulling an unrelated process into our Job Object after Windows reuses a PID:
 * a candidate child is accepted ONLY if both its own and its parent's creation times are
 * readable (`!== null`), `kid.createdAt >= parentCreatedAt`, and (when `snapshotAt` is
 * provided) `kid.createdAt <= snapshotAt` so a younger PID-reused stranger created between
 * the snapshot and handle open is rejected too.
 *
 * @param {number} rootPid
 * @param {bigint | null} rootCreatedAt
 * @param {Array<{ pid: number, ppid: number, createdAt: bigint | null }>} entries
 * @param {bigint | null} [snapshotAt]
 * @returns {number[]}
 */
export function selectDescendants(rootPid, rootCreatedAt, entries, snapshotAt = null) {
  if (rootCreatedAt === null || rootCreatedAt === undefined) return [];
  const childrenByParent = new Map();
  for (const entry of entries) {
    if (!entry || entry.pid <= 0 || entry.ppid <= 0) continue;
    let list = childrenByParent.get(entry.ppid);
    if (!list) {
      list = [];
      childrenByParent.set(entry.ppid, list);
    }
    list.push(entry);
  }
  const selected = [];
  const seen = new Set([rootPid]);
  const queue = [{ pid: rootPid, createdAt: rootCreatedAt }];
  while (queue.length > 0) {
    const parent = queue.shift();
    if (parent.createdAt === null || parent.createdAt === undefined) continue;
    const kids = childrenByParent.get(parent.pid);
    if (!kids) continue;
    for (const kid of kids) {
      if (seen.has(kid.pid)) continue;
      if (kid.createdAt === null || kid.createdAt === undefined) continue;
      if (kid.createdAt < parent.createdAt) continue;
      if (snapshotAt !== null && snapshotAt !== undefined && kid.createdAt > snapshotAt) continue;
      seen.add(kid.pid);
      selected.push(kid.pid);
      queue.push({ pid: kid.pid, createdAt: kid.createdAt });
    }
  }
  return selected;
}

function readCreatedAtHandle(api, h) {
  const c = new Uint8Array(8);
  const e = new Uint8Array(8);
  const k = new Uint8Array(8);
  const u = new Uint8Array(8);
  if (api.GetProcessTimes(h, c, e, k, u) === 0) return null;
  return new DataView(c.buffer).getBigUint64(0, true);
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

function assignDescendantsViaToolhelp(api, job, rootPid, rootCreatedAt) {
  if (rootCreatedAt === null || rootCreatedAt === undefined) return 0;
  const snap = api.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (!isValidHandle(snap)) return 0;
  // Capture upper bound immediately after snapshot so a younger PID-reused stranger created
  // between the snapshot and OpenProcess cannot pass `parent <= kid <= snapshot`.
  const snapshotAt = currentWindowsFiletime();
  if (snapshotAt === null) {
    api.CloseHandle(snap);
    return 0;
  }
  const byParent = new Map();
  try {
    // PROCESSENTRY32W on 64-bit Windows (ARM64 and x64): 568 bytes,
    // th32ProcessID @ 8, th32ParentProcessID @ 32.
    const entry = new Uint8Array(568);
    const view = new DataView(entry.buffer);
    view.setUint32(0, 568, true);
    let ok = api.Process32FirstW(snap, entry);
    while (ok !== 0) {
      const pid = view.getUint32(8, true);
      const ppid = view.getUint32(32, true);
      if (pid > 0 && ppid > 0) {
        let list = byParent.get(ppid);
        if (!list) {
          list = [];
          byParent.set(ppid, list);
        }
        list.push(pid);
      }
      view.setUint32(0, 568, true);
      ok = api.Process32NextW(snap, entry);
    }
  } finally {
    api.CloseHandle(snap);
  }
  // Collect only snapshot-reachable candidates, then read creation time and assign through
  // the exact same open handle so nothing can change between verification and assignment.
  const candidates = [];
  const visited = new Set([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    const ppid = queue.shift();
    const kids = byParent.get(ppid);
    if (!kids) continue;
    for (const pid of kids) {
      if (visited.has(pid)) continue;
      visited.add(pid);
      candidates.push({ pid, ppid });
      queue.push(pid);
    }
  }
  const handles = new Map();
  const entries = [];
  let assignedCount = 0;
  try {
    for (const { pid, ppid } of candidates) {
      const h = api.OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
      if (!isValidHandle(h)) continue;
      const createdAt = readCreatedAtHandle(api, h);
      handles.set(pid, h);
      entries.push({ pid, ppid, createdAt });
    }
    const descendants = selectDescendants(rootPid, rootCreatedAt, entries, snapshotAt);
    for (const kid of descendants) {
      const h = handles.get(kid);
      if (h !== undefined && api.AssignProcessToJobObject(job, h) !== 0) {
        assignedCount += 1;
      }
    }
  } finally {
    for (const h of handles.values()) api.CloseHandle(h);
  }
  return assignedCount;
}

function closeJob(api, job) {
  try {
    api.CloseHandle(job);
  } catch {
    // Handle may already be closed
  }
}

function isConfirmedEmpty(api, job) {
  const pids = queryJobPids(api, job);
  return pids !== null && pids.length === 0;
}

async function terminateAndWaitAsync(api, entries, code = 1) {
  if (entries.length === 0) return;
  for (const entry of entries) {
    try {
      api.TerminateJobObject(entry.handle, code);
    } catch {
      // Handle may already have failed
    }
  }
  const deadline = Date.now() + WIN_KILL_MAX_WAIT;
  let pending = [...entries];
  while (pending.length > 0 && Date.now() < deadline) {
    const next = [];
    for (const entry of pending) {
      if (isConfirmedEmpty(api, entry.handle)) closeJob(api, entry.handle);
      else next.push(entry);
    }
    pending = next;
    if (pending.length > 0) {
      await new Promise((resolve) => setTimeout(resolve, WIN_KILL_POLL));
    }
  }
  for (const entry of pending) closeJob(api, entry.handle);
}

function terminateAndWaitSync(api, entries, code = 1) {
  if (entries.length === 0) return;
  for (const entry of entries) {
    try {
      api.TerminateJobObject(entry.handle, code);
    } catch {
      // Handle may already have failed
    }
  }
  const deadline = Date.now() + WIN_KILL_MAX_WAIT;
  let pending = [...entries];
  while (pending.length > 0 && Date.now() < deadline) {
    const next = [];
    for (const entry of pending) {
      if (isConfirmedEmpty(api, entry.handle)) closeJob(api, entry.handle);
      else next.push(entry);
    }
    pending = next;
    if (pending.length > 0) sleepSync(WIN_KILL_POLL);
  }
  for (const entry of pending) closeJob(api, entry.handle);
}

function pruneKept(api) {
  for (const entry of [...keptJobs]) {
    // Unknown (null) is NOT empty: keep the handle so KILL_ON_JOB_CLOSE cannot kill live orphans.
    if (isConfirmedEmpty(api, entry.handle)) {
      keptJobs.delete(entry);
      closeJob(api, entry.handle);
    }
  }
}

function addMarks(targetSet, marks) {
  if (!marks) return;
  if (typeof marks === 'string') {
    if (marks) targetSet.add(marks);
    return;
  }
  for (const m of marks) {
    if (m) targetSet.add(m);
  }
}

/**
 * Attaches a followed child to its own Job Object (`KILL_ON_JOB_CLOSE | BREAKAWAY_OK`).
 * Closes the start-to-assign race with one Toolhelp + `GetProcessTimes` descendant snapshot.
 * If the child exited before assignment (fast shim), still runs the descendant pass using
 * `spawnedAt` and keeps the job if any descendant was captured.
 */
export function followOnWindows(pid, marks = null, spawnedAt = null) {
  if (!pid) return false;
  const existing = jobs.get(pid);
  if (existing) {
    addMarks(existing.marks, marks);
    return true;
  }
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
  let assigned = 0;
  let rootCreatedAt = spawnedAt;
  const proc = api.OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (isValidHandle(proc)) {
    const ts = readCreatedAtHandle(api, proc);
    if (ts !== null) rootCreatedAt = ts;
    assigned = api.AssignProcessToJobObject(job, proc);
    api.CloseHandle(proc);
  }
  const descAssigned = assignDescendantsViaToolhelp(api, job, pid, rootCreatedAt);
  if (assigned === 0 && descAssigned === 0) {
    closeJob(api, job);
    return false;
  }
  const markSet = new Set();
  addMarks(markSet, marks);
  const entry = { handle: job, marks: markSet };
  if (assigned !== 0) {
    jobs.set(pid, entry);
  } else {
    // Fast shim already exited, but its descendants were captured into this job.
    keptJobs.add(entry);
  }
  return true;
}

/**
 * Releases a child's job handle when that child finishes. Closes it ONLY when confirmed empty;
 * if non-empty or unreadable (`null`), keeps it alive until empty, its mark times out, or root ends.
 */
export function releaseOnWindows(pid) {
  const api = win();
  if (!api) return;
  const entry = jobs.get(pid);
  if (entry !== undefined) {
    jobs.delete(pid);
    if (isConfirmedEmpty(api, entry.handle)) closeJob(api, entry.handle);
    else keptJobs.add(entry);
  }
  if (keptJobs.size > 0) pruneKept(api);
}

/** Returns true if any active or kept job is non-empty (or unreadable). */
export function hasLiveWindowsJobs() {
  const api = win();
  if (!api) return false;
  if (keptJobs.size > 0) pruneKept(api);
  for (const entry of jobs.values()) {
    if (!isConfirmedEmpty(api, entry.handle)) return true;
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

function takeTargets(roots, { whole = false, mark = null } = {}) {
  const targetJobs = new Set();
  const fallbackPids = [];
  for (const root of roots) {
    const entry = jobs.get(root.pid);
    if (entry !== undefined) {
      jobs.delete(root.pid);
      targetJobs.add(entry);
    } else if (!root.ended && root.pid) {
      fallbackPids.push(root.pid);
    }
  }
  if (mark) {
    for (const [pid, entry] of [...jobs.entries()]) {
      if (entry.marks.has(mark)) {
        jobs.delete(pid);
        targetJobs.add(entry);
      }
    }
    for (const entry of [...keptJobs]) {
      if (entry.marks.has(mark)) {
        keptJobs.delete(entry);
        targetJobs.add(entry);
      }
    }
  }
  if (whole) {
    for (const [pid, entry] of [...jobs.entries()]) {
      jobs.delete(pid);
      targetJobs.add(entry);
    }
    for (const entry of [...keptJobs]) {
      keptJobs.delete(entry);
      targetJobs.add(entry);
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
 * - Without `heard` (`timeout:`, normal end, `endChildren`): terminates each job immediately
 *   and polls until empty (max ~1 s) before closing handles.
 * - With `heard` (Ctrl+C, `SIGBREAK`, or `SIGHUP` from `CTRL_CLOSE_EVENT`): waits up to `grace`
 *   (capped below the 5 s OS `CTRL_CLOSE_EVENT` limit), honors `hurry.now`, treats unreadable PID
 *   lists (`null`) as still running until grace expires, and terminates any job where only
 *   `cmd.exe` remains for two consecutive polls.
 */
export async function endOnWindows(roots, { grace = 5000, heard = false, hurry = {}, signalName = null, speakers = () => [], mark = null, whole = false } = {}) {
  const api = win();
  if (!api) {
    await Promise.all(roots.filter((root) => !root.ended).map((root) => taskkill(root.pid)));
    return;
  }
  const { targetJobs, fallbackPids } = takeTargets(roots, { whole, mark });
  if (!heard) {
    await terminateAndWaitAsync(api, [...targetJobs], 1);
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
    const toTerminate = [];
    for (const entry of [...targetJobs]) {
      const pids = queryJobPids(api, entry.handle);
      if (pids === null) {
        // Unknown is NOT empty: wait until grace expires or hurry arrives before terminating.
        if (expired) {
          targetJobs.delete(entry);
          cmdOnlyStreak.delete(entry);
          toTerminate.push(entry);
        }
        continue;
      }
      if (pids.length === 0) {
        targetJobs.delete(entry);
        cmdOnlyStreak.delete(entry);
        closeJob(api, entry.handle);
        continue;
      }
      // Nested coordination: give an active inner speaker inside this job a short cushion
      // so outer `frun` does not cut off a flow during SETTLE_WAIT/leaveBy at the deadline.
      const hasActiveSpeaker = !hurried && activeSpeakers.size > 0 && pids.some((pid) => activeSpeakers.has(pid));
      const jobExpired = hurried || elapsed >= (hasActiveSpeaker ? speakerCushion : effectiveGrace);
      if (jobExpired) {
        targetJobs.delete(entry);
        cmdOnlyStreak.delete(entry);
        toTerminate.push(entry);
        continue;
      }
      // Change 6: only terminate `cmd.exe` stuck on "Terminate batch job (Y/N)?" after two
      // consecutive polls following a console signal (between batch commands cmd.exe is briefly alone).
      if (onlyCmdLeft(api, pids)) {
        const streak = (cmdOnlyStreak.get(entry) ?? 0) + 1;
        if (streak >= 2) {
          targetJobs.delete(entry);
          cmdOnlyStreak.delete(entry);
          toTerminate.push(entry);
        } else {
          cmdOnlyStreak.set(entry, streak);
        }
      } else {
        cmdOnlyStreak.set(entry, 0);
      }
    }
    if (toTerminate.length > 0) {
      await terminateAndWaitAsync(api, toTerminate, WIN_EXIT_CTRL);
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

/** Synchronous teardown on `process.exit`: terminates all target jobs and waits until empty (max ~1 s). */
export function endOnWindowsNow(roots, { whole = false, mark = null } = {}) {
  const api = win();
  if (!api) {
    for (const root of roots) if (!root.ended) taskkillSync(root.pid);
    return;
  }
  const { targetJobs, fallbackPids } = takeTargets(roots, { whole, mark });
  terminateAndWaitSync(api, [...targetJobs], 1);
  for (const pid of fallbackPids) taskkillSync(pid);
}
