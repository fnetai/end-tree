import { carriers } from './machine.js';

/**
 * Commands, and every process that comes from them. Whether one does is never guessed:
 *
 * - its parent belongs to the tree,
 * - or it was started by one that did (macOS keeps that when the parent has ended),
 * - or it carries the mark of the command in its environment,
 * - or it is in a process group that was made for the command.
 *
 * The second and third count only in our own group and in groups made for commands: who has left them, as a
 * service does that a command starts for good, has left on purpose.
 */
export class Tree {
  #members = new Map(); // pid -> started, so that a number used again is another process
  #above = new Map(); // who was the parent when it was first seen: the system forgets that when the parent ends
  #starts = new Set(); // `started` of all that ever belonged to it
  #mark;
  #groups;
  #allGroups;

  /**
   * - `roots`: the commands, { pid, started, group }; they may have ended.
   * - `starts`: `started` of commands of which nothing else is known any more.
   * - `mark`: what everything from these commands has in its environment.
   * - `allGroups`: every group that this program ever made for a command.
   */
  constructor({ roots, starts = [], mark = null, allGroups = new Set() }) {
    this.roots = roots;
    this.#mark = mark;
    this.#groups = new Set(roots.filter((root) => root.group).map((root) => root.pid));
    this.#allGroups = allGroups;
    for (const started of [...starts, ...roots.map((root) => root.started)]) if (started) this.#starts.add(started);
  }

  #add(pid, one) {
    this.#members.set(pid, one.started);
    this.#starts.add(one.started);
    if (!this.#above.has(pid)) this.#above.set(pid, one.parent);
  }

  /** Drops who has ended, and takes in who belongs to it now. */
  update(table) {
    for (const [pid, started] of this.#members) if (table.get(pid)?.started !== started) this.#members.delete(pid);
    const ours = table.get(process.pid)?.group;
    const near = (one) => one.group === ours || this.#allGroups.has(one.group) || this.#groups.has(one.group);
    const others = new Map([...table].filter(([pid]) => pid > 1 && pid !== process.pid && !this.#members.has(pid)));
    const take = (pid) => {
      this.#add(pid, others.get(pid));
      others.delete(pid);
    };
    for (const { pid, started, group, ended } of this.roots) {
      const now = others.get(pid);
      if (!now) continue;
      // One that has ended may have given its number away, and with it that of its group.
      if (started ? now.started === started : !ended) take(pid);
      else if (group) this.#groups.delete(pid);
    }
    if (this.#mark) carriers([...others.keys()].filter((pid) => near(others.get(pid))), this.#mark).forEach(take);
    for (let grew = true; grew;) {
      grew = false;
      for (const [pid, one] of others) {
        const comesFromUs = this.#members.has(one.parent) || this.#groups.has(one.group) || (one.origin !== null && this.#starts.has(one.origin) && near(one));
        if (!comesFromUs) continue;
        take(pid);
        grew = true;
      }
    }
  }

  /** Is it one of `pids`, or was it started below one of them? */
  isBelow(pid, pids) {
    // Numbers are used again, so the line of parents could close to a ring.
    let left = this.#above.size + 1;
    for (let at = pid; at !== undefined && left > 0; at = this.#above.get(at), left--) if (pids.has(at)) return true;
    return false;
  }

  /** `started` of all that ever belonged to it. */
  get starts() {
    return this.#starts;
  }

  /** `started` of those that are there. */
  get living() {
    return this.#members.values();
  }

  isRoot(pid) {
    return this.roots.some((root) => root.pid === pid);
  }

  has(pid) {
    return this.#members.has(pid);
  }

  get pids() {
    return [...this.#members.keys()];
  }
}
