import { endOnWindows, endOnWindowsNow, isDeaf, readTable, signal } from './machine.js';
import { Tree } from './tree.js';

/** How long everything has, from the event on, before it is killed. */
export const GRACE = 5000;
const LOOK = 100;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

/** The trees that are ending, for a program that leaves in the middle of it. */
export const endings = new Set();

/**
 * Ends a tree (see `Tree`), and resolves when all of it has ended.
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
 * - `program`: the program itself was told to end, so a signal may have gone to its whole group.
 * - `endedBySignal`: was it SIGINT or SIGTERM that ended this command?
 * - `speakers`: gives the processes that said that they end their own tree.
 * - `hurry`: an object whose `now` becomes true when the grace is over at once.
 * - `blind`: called when the machine does not say what runs, so that only the commands can be ended.
 */
export async function endTree(tree, options) {
  endings.add(tree);
  try {
    await end(tree, options);
  } finally {
    endings.delete(tree);
  }
}

async function end(tree, { grace = GRACE, heard = false, told, program = false, endedBySignal = () => false, speakers = () => [], hurry = {}, blind = () => {} }) {
  const { roots } = tree;
  if (Number.isNaN(Number(grace))) grace = GRACE; // It would never be over
  if (process.platform === 'win32') return Promise.all(roots.filter((root) => !root.ended).map((root) => endOnWindows(root.pid)));
  const began = Date.now();
  const over = () => hurry.now === true || Date.now() - began >= grace;
  const running = roots.filter((root) => !root.ended);
  // One of ours was ended by the signal, and we have told nobody: it went to the whole group (`timeout`, a
  // service manager), and so everybody has heard it. It is ending them in this moment, so wait for a while.
  for (let tries = 0; tries < 8 && program && !heard; tries++) {
    await sleep(10);
    if (running.some(({ pid, group }) => !group && endedBySignal(pid))) heard = 'SIGTERM';
  }
  let table = await nextTable();
  if (table === null) {
    blind();
    return endWithoutTable(roots, { over, heard });
  }
  const tell = (pid) => {
    const who = `${pid} ${table.get(pid).started}`;
    if (!told.has(who)) signal(pid, 'SIGTERM');
    told.add(who);
  };
  // The tree is read before anybody is told, while the parents that lead to it are there.
  table = await look(tree, table);
  const original = new Set(tree.pids);
  const ours = table.get(process.pid)?.group;
  const heardIt = (pid) => Boolean(heard) && table.get(pid).group === ours;
  for (const { pid } of roots) if (tree.has(pid) && !heardIt(pid)) tell(pid);
  if (heard === 'SIGINT') for (const pid of tree.pids) if (isDeaf(pid)) tell(pid);

  let everybody = false;
  while (tree.pids.length > 0) {
    if (over()) return kill(tree);
    everybody ||= Date.now() - began >= grace / 2;
    const speaking = new Set(speakers());
    for (const pid of tree.pids) {
      if (heardIt(pid) && !everybody) continue;
      const parentGone = !tree.has(table.get(pid).parent) && !tree.isRoot(pid);
      // The machine says who heard the Ctrl+C: it does not need to be told again.
      const knows = heardIt(pid) && heard === 'SIGINT' && isDeaf(pid) === false;
      if ((parentGone || (everybody && original.has(pid))) && !knows && !tree.isBelow(pid, speaking)) tell(pid);
    }
    await sleep(LOOK);
    const next = await nextTable();
    if (next === null) continue; // Not known is not ended
    table = await look(tree, next);
  }
  return undefined;
}

/**
 * Brings the tree up to `table`. A table is read one process after the other: one that ends in this moment, and
 * the one it has just started, can both be missing. So nobody there is believed only when seen twice.
 */
async function look(tree, table) {
  tree.update(table);
  if (tree.pids.length > 0) return table;
  const next = await nextTable() ?? table;
  tree.update(next);
  return next;
}

/** Kills what is there, and looks again for what was started meanwhile, until nothing is there. */
async function kill(tree) {
  for (let looks = 0, empty = 0; looks < 50 && empty < 2; looks++) {
    const table = await nextTable();
    empty = killWhatIsThere(tree, table) ? 0 : empty + 1;
    if (!table) return;
    await sleep(5);
  }
}

function killWhatIsThere(tree, table) {
  if (!table) {
    for (const { pid, group, ended } of tree.roots) if (group || !ended) signal(group ? -pid : pid, 'SIGKILL');
    return false;
  }
  tree.update(table);
  tree.pids.forEach((pid) => signal(pid, 'SIGKILL'));
  return tree.pids.length > 0;
}

/** A machine that does not say what runs: only the commands can be followed, and the groups made for them. */
async function endWithoutTable(roots, { over, heard }) {
  const all = roots.filter((root) => root.group || !root.ended).map(({ pid, group }) => (group ? -pid : pid));
  for (const one of all) if (!heard || one < 0) signal(one, 'SIGTERM');
  while (all.some((one) => signal(one, 0))) {
    if (over()) {
      for (const one of all) signal(one, 'SIGKILL');
      return;
    }
    await sleep(LOOK);
  }
}

/** The program is leaving in this moment (`process.exit`), and nothing can be waited for: kills these trees, and all that are ending. */
export function killNow(more) {
  const trees = [...endings, ...more];
  if (process.platform === 'win32') {
    for (const { roots } of trees) for (const { pid, ended } of roots) if (!ended) endOnWindowsNow(pid);
    return;
  }
  for (let looks = 0; looks < 3 && trees.length > 0; looks++) {
    const table = readTable();
    for (const tree of trees) killWhatIsThere(tree, table);
  }
}
