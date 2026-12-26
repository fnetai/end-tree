import { carriers, hasAnyPipeHandle, hasPipeSupport, hides } from './machine.js';

/**
 * Commands, and every process that comes from them. Whether one does is never guessed:
 *
 * - its parent belongs to the tree,
 * - or it was started by one that did (macOS keeps that when the parent has ended),
 * - or it carries the mark of the command in its environment,
 * - or it is in a process group that was made for the command.
 *
 * When the program itself ends (`whole`) it is the root, and what it started itself belongs to it as well. So does,
 * on macOS, a program of the system that has lost its parent in the group that we lead, started after our first
 * command, if its origin was lost, or is gone and nobody else can be in the group: we are at a terminal.
 *
 * The second and third count only in our own group and in groups made for commands: who has left them, as a
 * service does that a command starts for good, has left on purpose.
 */
export class Tree {
  #members = new Map(); // pid -> started, so that a number used again is another process
  #above = new Map(); // who was the parent when it was first seen: the system forgets that when the parent ends
  #starts = new Set(); // `started` of all who belong to it, and of those who have just ended
  #kept; // those of them that stay: of the commands
  #gone = new Set();
  #mark;
  #groups;
  #allGroups;
  #whole;
  #own;
  #handles;
  #releaseHandles;

  /**
   * - `roots`: the commands, { pid, started, group }; they may have ended.
   * - `starts`: `started` of commands of which nothing else is known any more.
   * - `mark`: what everything from these commands has in its environment.
   * - `handles`: macOS unit pipe handles (hex strings) inherited by commands in this tree.
   * - `releaseHandles`: optional idempotent callback releasing held pipe entries once ending finishes.
   * - `allGroups`: every group that this program ever made for a command.
   * - `whole`: it is the tree of the program itself, which is ending.
   * - `own`: with `whole`, false leaves out what the program started itself.
   */
  constructor({ roots, starts = [], mark = null, handles = null, releaseHandles = null, allGroups = new Set(), whole = false, own = whole }) {
    this.roots = roots;
    this.#mark = mark;
    this.#handles = handles && handles.size > 0 ? handles : null;
    this.#releaseHandles = releaseHandles;
    this.#groups = new Set(roots.filter((root) => root.group).map((root) => root.pid));
    this.#allGroups = allGroups;
    this.#whole = whole;
    this.#own = own;
    for (const started of [...starts, ...roots.map((root) => root.started)]) if (started) this.#starts.add(started);
    this.#kept = new Set(this.#starts);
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
    const checkAlone = this.#whole && ours === process.pid && this.#kept.size > 0;
    const checkHandles = Boolean(this.#handles && hasPipeSupport());
    let allLiving = null;
    if (checkAlone || checkHandles) {
      allLiving = new Set([...table.values()].map((one) => one.started));
    }
    if (checkAlone) {
      const first = Math.min(...[...this.#kept].map(Number));
      // The first of a shell pipeline leads the group of its neighbours, and does not write to the terminal.
      const alone = Boolean(process.stdout?.isTTY);
      for (const [pid, one] of others) {
        const lost = one.origin === '1' || (alone && !allLiving.has(one.origin));
        if (lost && one.parent === 1 && one.group === ours && Number(one.started) > first && hides(pid)) take(pid);
      }
    }
    if (checkHandles) {
      for (const [pid, one] of others) {
        if (!near(one) || one.parent !== 1) continue;
        const lost = one.origin === '1' || !allLiving.has(one.origin);
        if (lost && hides(pid) && hasAnyPipeHandle(pid, this.#handles)) take(pid);
      }
    }
    if (this.#own) {
      const me = table.get(process.pid);
      for (const [pid, one] of others) if (near(one) && (one.parent === process.pid || (one.origin !== null && one.origin === me?.started))) take(pid);
    }
    for (let grew = true; grew;) {
      grew = false;
      for (const [pid, one] of others) {
        const comesFromUs = this.#members.has(one.parent) || this.#groups.has(one.group) || (one.origin !== null && this.#starts.has(one.origin) && near(one));
        if (!comesFromUs) continue;
        take(pid);
        grew = true;
      }
    }
    // Who was gone at the last look as well has nobody left that we do not know: a dev server that starts
    // something every second would else be remembered for ever.
    const living = new Set(this.#members.values());
    const gone = new Set([...this.#starts].filter((one) => !living.has(one) && !this.#kept.has(one)));
    for (const one of gone) if (this.#gone.has(one)) this.#starts.delete(one);
    const lines = new Set(this.pids.flatMap((pid) => this.#line(pid)));
    for (const pid of this.#above.keys()) if (!lines.has(pid)) this.#above.delete(pid);
    this.#gone = gone;
  }

  /** Is it one of `pids`, or was it started below one of them? */
  isBelow(pid, pids) {
    return this.#line(pid).some((one) => pids.has(one));
  }

  /** The process and who is above it. Numbers are used again, so the line could close to a ring. */
  #line(pid) {
    const line = [];
    for (let at = pid; at !== undefined && line.length <= this.#above.size; at = this.#above.get(at)) line.push(at);
    return line;
  }

  /** `started` of all who belong to it, and of those who have just ended. */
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

  release() {
    const fn = this.#releaseHandles;
    this.#releaseHandles = null;
    fn?.();
  }

  get pids() {
    return [...this.#members.keys()];
  }
}
