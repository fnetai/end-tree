import { GRACE } from './end-trees.js';
import { endChildren } from './program.js';

/**
 * Ends a process and everything below it: SIGTERM first, so that it can end in order, and SIGKILL for what is
 * still there after `grace`. Resolves when nothing of it is left.
 *
 * @param {import('node:child_process').ChildProcess | import('node:child_process').ChildProcess[] | { pid: number }} child - One, or several that end together
 * @param {object} [options] - Options
 * @param {number} [options.grace=5000] - How long it has, in milliseconds
 */
export default async function endTree(child, { grace = GRACE } = {}) {
  await endChildren([child].flat().filter((one) => one.pid), { grace, silent: false });
}

export { SPEC } from './constants.js';
export { GRACE } from './end-trees.js';
export { backend, hasWindowsConsole, selectDescendants, windowsJobStats } from './machine.js';
export { Run, armRoot, atEnd, childEnv, childStdio, endChildren, follow, guard, guardNoMore, leave, marks, newMark, releaseMark } from './program.js';
