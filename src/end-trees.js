import { SPEC } from './constants.js';
import { catches, endOnWindows, endOnWindowsNow, ignores, readTable, signal } from './machine.js';

/** How long everything has, from the event on, before it is killed. */
export const GRACE = SPEC.GRACE;
const LOOK = SPEC.LOOK;
const TABLE = Symbol('the next table');

/** The trees that are ending, for a program that leaves in the middle of it. */
export const endings = new Set();

/**
 * Ends a tree (see `Tree`). It is written as steps, so that a program that is going on can wait between them and
 * one that is leaving can block: `yield` a number of milliseconds to wait, or TABLE for the next list of processes.
 *
 * | when | what |
 * | --- | --- |
 * | at once | the commands get SIGTERM; after Ctrl+C (`heard`) only who has not heard the terminal: another group than ours, or it ignores SIGINT |
 * | when the parent of one is gone | that one: a shell ends by SIGTERM and passes nothing on |
 * | after half of `grace` | everybody of the tree who was not told, but for those below a process that ends its own tree |
 * | after `grace` | SIGKILL to all that is left |
 *
 * What a program starts while it is ending is followed and not told: it is most likely cleaning up.
 *
 * - `heard`: the signal that everybody in our group has heard already, or false.
 * - `told`: who was told, by number and start; nobody is told twice.
 * - `signalled`: the program itself got a signal, which may have gone to its whole group.
 * - `endedBySignal`: was it SIGINT or SIGTERM that ended this command?
 * - `speakers`: gives the processes that said that they end their own tree.
 * - `hurry`: an object whose `now` becomes true when the grace is over at once.
 * - `blind`: called when the machine does not say what runs, so that only the commands can be ended.
 */
function* steps(tree, { grace = GRACE, heard = false, told, signalled = false, signalName = null, endedBySignal = () => false, speakers = () => [], hurry = {}, blind = () => {} }) {
  if (Number.isNaN(Number(grace))) grace = GRACE; // It would never be over
  const { roots } = tree;
  const running = roots.filter((root) => !root.ended);
  const began = Date.now();
  const over = () => hurry.now === true || Date.now() - began >= grace;
  // One of ours was ended by the signal, and we have told nobody: it went to the whole group (`timeout`, a
  // service manager), and so everybody has heard it. It is ending them in this moment, so wait for a while.
  for (let tries = 0; tries < SPEC.HEARD_TRIES && signalled && !heard && running.length > 0; tries++) {
    yield SPEC.HEARD_POLL;
    if (running.some(({ pid, group }) => !group && endedBySignal(pid))) heard = signalName || 'SIGTERM';
  }
  let table = yield TABLE;
  if (!table) {
    blind();
    yield* endWithoutTable(roots, { over, heard });
    return;
  }
  const hasChildInTree = (pid) => tree.pids.some((other) => other !== pid && table.get(other)?.parent === pid);
  const tell = (pid) => {
    const who = `${pid} ${table.get(pid).started}`;
    if (!told.has(who)) {
      // On an unheard SIGINT, a leaf catching only SIGINT (e.g. default Python handler) must receive SIGINT
      // instead of SIGTERM so its cleanup runs; shells with children still get SIGTERM.
      const useSigint = signalName === 'SIGINT' && !heard && catches(pid, 2) === true && catches(pid, 15) === false && !hasChildInTree(pid);
      signal(pid, useSigint ? 'SIGINT' : 'SIGTERM');
    }
    told.add(who);
  };
  // The tree is read before anybody is told, while the parents that lead to it are there.
  table = yield* look(tree, table);
  const original = new Set(tree.pids);
  const ours = table.get(process.pid)?.group;
  const heardIt = (pid) => Boolean(heard) && table.get(pid).group === ours;
  for (const { pid } of roots) if (tree.has(pid) && !heardIt(pid)) tell(pid);
  if (heard === 'SIGINT') for (const pid of tree.pids) if (ignores(pid, 2)) tell(pid);

  let everybody = false;
  while (tree.pids.length > 0 && !over()) {
    everybody ||= Date.now() - began >= grace / 2;
    const speaking = new Set(speakers());
    for (const pid of tree.pids) {
      if (heardIt(pid) && !everybody) continue;
      const parentGone = !tree.has(table.get(pid).parent) && !tree.isRoot(pid);
      // The machine says who heard the Ctrl+C: it does not need to be told again.
      const knows = heardIt(pid) && heard === 'SIGINT' && ignores(pid, 2) === false;
      if ((parentGone || (everybody && original.has(pid))) && !knows && !tree.isBelow(pid, speaking)) tell(pid);
    }
    yield LOOK;
    const next = yield TABLE;
    if (next) table = yield* look(tree, next); // Not known is not ended
  }
  // Their time is over: killed, and looked for again, for what was started meanwhile.
  for (let looks = 0; looks < SPEC.KILL_TRIES && tree.pids.length > 0; looks++) {
    tree.pids.forEach((pid) => signal(pid, 'SIGKILL'));
    yield SPEC.KILL_POLL;
    const next = yield TABLE;
    if (next) yield* look(tree, next);
  }
}

/**
 * Brings the tree up to `table`. A table is read one process after the other: one that ends in this moment, and
 * the one it has just started, can both be missing. So nobody there is believed only when seen twice.
 */
function* look(tree, table) {
  tree.update(table);
  if (tree.pids.length > 0) return table;
  const next = (yield TABLE) ?? table;
  tree.update(next);
  return next;
}

/** A machine that does not say what runs: only the commands can be followed, and the groups made for them. */
function* endWithoutTable(roots, { over, heard }) {
  const all = roots.filter((root) => root.group || !root.ended).map(({ pid, group }) => (group ? -pid : pid));
  for (const one of all) if (!heard || one < 0) signal(one, 'SIGTERM');
  while (all.some((one) => signal(one, 0))) {
    if (over()) {
      for (const one of all) signal(one, 'SIGKILL');
      return;
    }
    yield LOOK;
  }
}

/**
 * The table as it is after this call, one for all who ask in the same turn of the event loop: trees often end
 * together, and a machine with some thousand processes takes a while to say what runs.
 */
let asked = null;
const nextTable = () => asked ??= new Promise((resolve) => {
  setImmediate(() => {
    asked = null;
    resolve(readTable());
  });
});

/** Ends a tree while the program goes on. Resolves when nothing of it is left. */
export async function endTree(tree, options) {
  endings.add(tree);
  try {
    if (process.platform === 'win32') {
      await endOnWindows(tree.roots, {
        grace: options?.grace,
        heard: options?.heard,
        hurry: options?.hurry,
        signalName: options?.signalName,
        speakers: options?.speakers,
        mark: options?.mark ?? null,
        whole: options?.whole === true,
      });
      return;
    }
    const all = steps(tree, options);
    for (let step = all.next(); !step.done;) {
      const what = step.value;
      step = all.next(what === TABLE ? await nextTable() : await new Promise((resolve) => setTimeout(resolve, what)));
    }
  } finally {
    endings.delete(tree);
    tree.release?.();
  }
}

function block(ms) {
  if (globalThis.Bun) Bun.sleepSync(ms);
  else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** The same in the moment in which the program is leaving (`process.exit`): returns when nothing of it is left. */
export function endTreeNow(tree, options) {
  try {
    if (process.platform === 'win32') {
      endOnWindowsNow(tree.roots, { whole: options?.whole === true, mark: options?.mark ?? null });
      return;
    }
    const all = steps(tree, options);
    for (let step = all.next(); !step.done;) {
      const what = step.value;
      if (what !== TABLE) block(what);
      step = all.next(what === TABLE ? readTable() : undefined);
    }
  } finally {
    tree.release?.();
  }
}
