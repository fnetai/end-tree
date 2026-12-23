/**
 * What the machine says about its processes. Its modules are asked for only when they are needed: code that
 * holds this one can so also be part of a page.
 */
const builtin = (name) => process.getBuiltinModule(name);

/**
 * The processes, as a Map of pid to
 * - `parent`, `group`
 * - `started`: tells a process from a later one that was given the same number
 * - `origin`: the `started` of the process that started it, which stays when that one ends (macOS, else null).
 *   A shell that ends before its child has become the program it runs takes it along: then it is '1'.
 *
 * Those that have ended and only wait to be asked for (zombies) are not in it. It is null when the machine
 * does not say.
 */
let selectedBackend = null;
let warnedPs = false;

/** Which backend this machine uses to read processes: 'kernel', 'proc', 'ps', 'windows', or null before first use. */
export const backend = () => selectedBackend;

function warnMacPsFallback(reason) {
  if (warnedPs || process.platform !== 'darwin' || !globalThis.Bun) return;
  warnedPs = true;
  try {
    console.error(`[end-tree] warning: macOS kernel process reader unavailable${reason ? ` (${reason})` : ''}; falling back to ps (slower, blind to SIP-hidden origins)`);
  } catch {
    // stderr may be closed
  }
}

export function readTable() {
  if (process.platform === 'win32') {
    selectedBackend = 'windows';
    return null;
  }
  if (process.platform === 'linux') {
    const table = fromProc();
    if (table) {
      selectedBackend = 'proc';
      return table;
    }
    selectedBackend = 'ps';
    return fromPs();
  }
  if (mac()) {
    selectedBackend = 'kernel';
    return fromKernel();
  }
  selectedBackend = 'ps';
  return fromPs();
}

/** Does it say who started a process, also when that one has ended? */
export const knowsOrigins = () => process.platform === 'darwin' && mac() !== null;

/** `started` of one process, or null. */
export function startOf(pid) {
  if (process.platform === 'linux') return statOf(pid)?.started ?? null;
  return process.platform === 'darwin' && mac() ? mac().ids(pid)?.started ?? null : null;
}

/**
 * Which of these processes were started with `mark` in their environment? Linux shows it of all of ours; macOS
 * hides it of its own programs (/bin/sh, /bin/sleep), but there `origin` says where they come from.
 */
export function carriers(pids, mark) {
  if (pids.length === 0) return [];
  if (process.platform === 'linux') {
    return pids.filter((pid) => {
      try {
        return builtin('node:fs').readFileSync(`/proc/${pid}/environ`, 'latin1').includes(mark);
      } catch {
        return false;
      }
    });
  }
  if (mac()) return pids.filter((pid) => mac().start(pid)?.includes(mark));
  const lines = ps(['eww', '-o', 'pid=,command=', '-p', pids.join(',')]).split('\n');
  return lines.filter((line) => line.includes(mark)).map((line) => Number.parseInt(line, 10));
}

/** Does macOS hide the environment of this process? Unsure is no. */
export const hides = (pid) => knowsOrigins() && mac().start(pid)?.includes('PATH=') === false;

/** Does this process sit in the foreground process group of its controlling terminal? Null when unreadable. */
export function isForeground() {
  if (process.platform === 'win32') return null;
  if (process.platform === 'linux') {
    const fg = fgFromProc();
    if (fg !== null) return fg;
    return fgFromPs();
  }
  if (process.platform === 'darwin' && mac()) return mac().isForeground();
  return fgFromPs();
}
function procSignalMask(pid, key, number) {
  try {
    const match = new RegExp(`^${key}:\\s*([0-9a-f]+)$`, 'm').exec(builtin('node:fs').readFileSync(`/proc/${pid}/status`, 'utf8'));
    if (!match) return null;
    const mask = BigInt(`0x${match[1]}`);
    return (mask & (1n << BigInt(number - 1))) !== 0n;
  } catch {
    return null;
  }
}

/** Does it ignore this signal, by its number (SIGHUP 1, SIGINT 2, SIGTERM 15)? Null where the machine does not say. */
export function ignores(pid, number) {
  if (process.platform === 'darwin') return mac()?.ignores(pid, number) ?? null;
  return procSignalMask(pid, 'SigIgn', number);
}

/** Does it catch this signal, by its number (SIGINT 2, SIGTERM 15)? Null where the machine does not say. */
export function catches(pid, number) {
  if (process.platform === 'darwin') return mac()?.catches(pid, number) ?? null;
  return procSignalMask(pid, 'SigCgt', number);
}

/** Sends a signal, and says whether the process is there. */
export function signal(pid, name) {
  try {
    process.kill(pid, name);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** Windows seam for Job Object attachment (#527); no-op today. */
export function followOnWindows(_pid) {}

/** Windows ends a tree itself, and at once: its programs cannot be asked. */
export function endOnWindows(pid) {
  return new Promise((resolve) => {
    const killer = builtin('node:child_process').spawn('taskkill', TASKKILL(pid), { stdio: 'ignore', windowsHide: true });
    killer.once('close', resolve);
    killer.once('error', resolve);
  });
}

export function endOnWindowsNow(pid) {
  builtin('node:child_process').spawnSync('taskkill', TASKKILL(pid), { stdio: 'ignore', windowsHide: true });
}

const TASKKILL = (pid) => ['/PID', String(pid), '/T', '/F'];

function fgFromProc() {
  try {
    const stat = builtin('node:fs').readFileSync('/proc/self/stat', 'utf8');
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (rest.length < 6) return null;
    const pgrp = Number(rest[2]);
    const tpgid = Number(rest[5]);
    if (!Number.isFinite(pgrp) || !Number.isFinite(tpgid)) return null;
    return tpgid > 0 && tpgid === pgrp;
  } catch {
    return null;
  }
}

function fgFromPs() {
  try {
    const line = ps(['-o', 'pid=,pgid=,tpgid=', '-p', String(process.pid)]).trim();
    const match = /^\s*(\d+)\s+(\d+)\s+(-?\d+)\s*$/.exec(line);
    if (!match) return null;
    const pgid = Number(match[2]);
    const tpgid = Number(match[3]);
    return tpgid > 0 && tpgid === pgid;
  } catch {
    return null;
  }
}

// ---- Linux: read directly. Small images have no `ps`.

function statOf(pid) {
  let stat;
  try {
    stat = builtin('node:fs').readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return null; // It has ended meanwhile
  }
  // The name of the program stands in brackets and may hold spaces and brackets itself.
  const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const [state, parent, group] = rest;
  if (rest.length < 20 || state === 'Z' || state === 'X') return null;
  return { parent: Number(parent), group: Number(group), started: rest[19], origin: null };
}

function fromProc() {
  const table = new Map();
  try {
    for (const name of builtin('node:fs').readdirSync('/proc')) {
      const one = /^\d+$/.test(name) ? statOf(name) : null;
      if (one) table.set(Number(name), one);
    }
  } catch {
    return null;
  }
  return table.size > 0 ? table : null;
}

// ---- macOS: asked of the kernel, by libproc and sysctl. All processes in half a millisecond, where `ps` takes
// fifty, and what `ps` does not know: a number for each process that is never used again, and that of its parent
// when it was started.

let kernel;
function mac() {
  if (kernel !== undefined) return kernel;
  try {
    kernel = openKernel(builtin('bun:ffi').dlopen);
    selectedBackend = 'kernel';
  } catch (error) {
    kernel = null; // Not Bun, or it is not allowed here
    selectedBackend = 'ps';
    warnMacPsFallback(error instanceof Error ? error.message : String(error));
  }
  return kernel;
}

function openKernel(dlopen) {
  const { symbols } = dlopen('/usr/lib/libSystem.B.dylib', {
    proc_listallpids: { args: ['ptr', 'i32'], returns: 'i32' },
    proc_pidinfo: { args: ['i32', 'i32', 'u64', 'ptr', 'i32'], returns: 'i32' },
    sysctl: { args: ['ptr', 'u32', 'ptr', 'ptr', 'ptr', 'usize'], returns: 'i32' },
  });
  const short = new Uint32Array(16); // struct proc_bsdshortinfo: pid, ppid, pgid, status, ...
  const bsd = new DataView(new ArrayBuffer(136)); // struct proc_bsdinfo: pbi_pgid@100, e_tpgid@112 (PROC_PIDTBSDINFO = 3)
  const unique = new BigUint64Array(7); // struct proc_uniqidentifierinfo: uuid, p_uniqueid, p_puniqueid, ...
  const about = new DataView(new ArrayBuffer(648)); // struct kinfo_proc
  const ask = (mib, into) => {
    const length = new BigUint64Array([BigInt(into.byteLength)]);
    return symbols.sysctl(new Int32Array(mib), mib.length, into, length, null, 0) === 0 ? Number(length[0]) : 0;
  };
  let bytes = null;
  const all = {
    pids() {
      const room = new Int32Array(symbols.proc_listallpids(null, 0) + 256);
      return room.subarray(0, Math.max(0, symbols.proc_listallpids(room, room.byteLength)));
    },
    ids(pid) {
      if (symbols.proc_pidinfo(pid, 17, 0, unique, 56) !== 56) return null; // PROC_PIDUNIQIDENTIFIERINFO
      return { started: String(unique[2]), origin: String(unique[3]) };
    },
    row(pid) {
      // PROC_PIDT_SHORTBSDINFO. It says nothing of a zombie; SZOMB is 5.
      if (symbols.proc_pidinfo(pid, 13, 0, short, 64) !== 64 || short[3] === 5) return null;
      const [, parent, group] = short;
      const ids = all.ids(pid);
      return ids && { parent, group, ...ids };
    },
    /** Its arguments and its environment, as it was started. */
    start(pid) {
      bytes ??= new Uint8Array(1 << 20); // ARG_MAX
      const length = ask([1, 49, pid], bytes); // CTL_KERN, KERN_PROCARGS2
      return length > 0 ? Buffer.from(bytes.buffer, 0, length) : null;
    },
    ignores(pid, number) {
      if (ask([1, 14, 1, pid], about) !== 648) return null; // CTL_KERN, KERN_PROC, KERN_PROC_PID
      return (about.getUint32(232, true) & (1 << (number - 1))) !== 0; // kp_proc.p_sigignore
    },
    catches(pid, number) {
      if (ask([1, 14, 1, pid], about) !== 648) return null; // CTL_KERN, KERN_PROC, KERN_PROC_PID
      return (about.getUint32(236, true) & (1 << (number - 1))) !== 0; // kp_proc.p_sigcatch
    },
    isForeground() {
      if (symbols.proc_pidinfo(process.pid, 3, 0, bsd.buffer, 136) !== 136) return null; // PROC_PIDTBSDINFO
      const pgid = bsd.getUint32(100, true);
      const tpgid = bsd.getUint32(112, true);
      return tpgid > 0 && tpgid === pgid;
    },
  };
  if (!all.row(process.pid)) throw new Error('not the structures we know');
  return all;
}

function fromKernel() {
  const table = new Map();
  for (const pid of mac().pids()) {
    const one = pid > 0 ? mac().row(pid) : null;
    if (one) table.set(pid, one);
  }
  return table;
}

// ---- Where neither is there

function ps(args) {
  const options = { env: { ...process.env, LC_ALL: 'C' }, encoding: 'utf8', timeout: 1000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024 };
  const { status, stdout, pid } = builtin('node:child_process').spawnSync('ps', args, options);
  // It is a child of ours itself, and has ended.
  return status === 0 ? stdout.split('\n').filter((line) => Number.parseInt(line, 10) !== pid).join('\n') : '';
}

function fromPs() {
  const table = new Map();
  for (const line of ps(['-A', '-o', 'pid=,ppid=,pgid=,stat=,lstart=']).split('\n')) {
    const found = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (!found || found[4].startsWith('Z')) continue;
    table.set(Number(found[1]), { parent: Number(found[2]), group: Number(found[3]), started: found[5], origin: null });
  }
  return table.size > 0 ? table : null;
}
