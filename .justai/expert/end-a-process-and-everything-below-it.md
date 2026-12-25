---
tags:
  - end-tree
  - flownet
  - process
  - signals
  - ctrl-c
  - how-to

summary: |
  `endTree(child)` of `@fnet/end-tree` ends a child process and everything below it: SIGTERM, time
  to end in order (five seconds, `grace`), then SIGKILL, and it resolves when nothing is left.
  `follow(child)` makes a child end with your program at Ctrl+C and SIGTERM, with the exit code of
  the signal (130, 143) and a second Ctrl+C that kills at once. For macOS, Linux and Windows,
  without dependencies.

queries:
  # Questions
  - "How do I end a process and everything below it?"
  - "How do I kill a child process with its children in Bun or Node.js?"
  - "How do I end my child processes when my program gets Ctrl+C?"
  - "How long does a process have before it is killed?"
  - "How do I end several processes together?"
  - "How do I end what a step left in the background?"
  - "How do I end a process that leads its own process group?"
  - "What happens to children when my program calls process.exit?"
  - "What happens to a background process when the program that started it ends?"
  - "Is there a replacement for tree-kill?"

  # Noun/keyword phrases
  - "endTree"
  - "follow(child)"
  - "endChildren"
  - "grace"
  - "Kill a process tree"
  - "tree-kill alternative"
  - "SIGTERM then SIGKILL"

  # Imperative/task forms
  - "Kill a process tree"
  - "Give a process time to shut down before killing it"
  - "End child processes on Ctrl+C"
  - "Stop a server and its workers"

  # Symptoms
  - "Child processes survive after I killed the shell"
  - "A background process is left after my program ended"
  - "My program exits before its children have cleaned up"
---

# End a process and everything below it

```js
import { spawn } from 'node:child_process';
import endTree from '@fnet/end-tree';

const child = spawn('sh', ['-c', 'my-server & my-worker; true']);
await endTree(child);
```

It resolves when nothing of it is left. An array of children ends together, and `{ pid }` will do for a
process that you did not start with `spawn`.

| When | What |
| --- | --- |
| at once | the process itself gets SIGTERM |
| when the parent of one is gone | that one gets SIGTERM: a shell ends by it and passes nothing on |
| after half of `grace` | everybody who was not told |
| after `grace` (5000 ms) | SIGKILL to all that is left |

A command that a program starts while it is ending is followed and not told: it is most likely
cleaning up. On Windows (under Bun via `bun:ffi` `kernel32.dll`), each followed child gets its own
Job Object (`KILL_ON_JOB_CLOSE | BREAKAWAY_OK`) — never the root process itself, so `detached: true`
children of the outermost program live on (under `frun` / `fnet cli`, the flow runs inside its
parent's job so a detached child ends with the outer program). Descendant capture uses
`GetProcessTimes` (`child >= parent` at every level) to prevent PID-reuse grabs, and non-empty or
unreadable job handles are kept (tagged with their scope marks) until confirmed empty, their mark
times out, or the root ends. `timeout:` and normal ends call `TerminateJobObject` and poll until
empty (max `1 s`); Ctrl+C / `SIGBREAK` exit `130` and `SIGHUP` (from `CTRL_CLOSE_EVENT`, capped at
`4 s`) exits `129`. `taskkill /T /F` is kept only as a fallback when `bun:ffi` is unavailable
(Node.js) or job assignment fails.

## End the commands of a program with it

```js
import { childEnv, follow } from '@fnet/end-tree';

const child = spawn('my-server', { stdio: 'inherit', env: childEnv() });
follow(child);
```

While a followed child runs, the program listens to Ctrl+C and SIGTERM. It ends the children by the
steps above and then itself, by the same signal: whoever started it sees 130 or 143.

- After Ctrl+C the terminal has told everybody already, so nobody hears it twice.
- A second Ctrl+C, half a second later or more, kills at once. A faster one is still the first.
- If your program listens to the signal itself, it decides whether it ends. The children end.
- The program is the root: when it ends in another way (`process.exit`, an error, nothing left to do), all that its
  commands started, and what it started itself, ends with it by the same steps. It keeps its exit code. When nothing is left
  to do it waits, so a timer that was `unref`ed can still fire meanwhile; at `process.exit` it blocks. What detached
  itself lives on.
- While something that a command left behind is still there, signals are listened to, also when no command runs.
- What a command of a worker thread left behind ends with the worker, or at `process.exit` of it, not at a signal to the program.
- The closed terminal (SIGHUP) is an end as well, unless the program was started with `nohup` or listens to SIGHUP itself.

Start the child with `childEnv()`: without its mark, what a shell left in the background cannot be
found (`how-does-flownet-know-which-processes-are-its-own.md`).

| Option of `follow` | |
| --- | --- |
| `grace` | how long the child has, in milliseconds |
| `group: true` | it was started `detached`: it has not heard the terminal, and all of its group is its own |
| `mark` | the mark of the step that starts it, see below |
| `ours: true` | keep your listeners on it; you ask `run.mayGoOn` when it has ended |
| `hold: true` | it counts as running until you call the function that `follow` returns |
| `blind` | called when the machine does not say what runs, so that only the child can be ended |
| `starts` | a `Set` collecting `started` timestamps of commands in a group so `endChildren` can sweep exited commands' macOS origins |

## Arm the root of a program

```js
import { armRoot } from '@fnet/end-tree';

armRoot({ leaves: false });
```

`armRoot` stamps `FNET_RUNS` idempotently, watches `exit` and `beforeExit`, and subscribes to
`node:diagnostics_channel` (`tracingChannel('child_process.spawn')`) so non-detached
`node:child_process` spawns (`spawn`, `exec`, `execFile`, `fork`) turn signal listening on right away
and turn it back off once the child and anything it left behind are gone — keeping Ctrl+C working in
CPU-bound loops that are not running a child.

- A program that your code starts and leaves behind ends with yours; give it `detached: true` if it is
  to stay (for example, opening a browser with `xdg-open`).
- Started with `Bun.spawn`, `Bun.$` or a sync call: ends with the program at every end but a signal
  that nobody hears. Outside the program, `frun` and the CLI above, a systemd cgroup, a container, or
  an avioos host takes care of it.
- `leaves: true` is for `frun` and the Flownet CLIs only. Generated programs pass `leaves: false` so
  user code keeps its own signal handlers.

## Leave the program with an exit code

```js
import { leave } from '@fnet/end-tree';

await leave(3); // ends everything this program started, in order, then exits with 3
```

Use `leave(code)` instead of `process.exit(code)` when other branches of the program may still be
running (since 0.3.0). The first caller wins; a second one waits and never goes on, also when it comes from
another copy of `@fnet/end-tree` in the same program. When a signal arrives meanwhile, its exit code
counts. `exit:` of `@fnet/shell-flow` is built on it.

## One step of several

```js
import { Run, childEnv, childStdio, endChildren, follow, newMark, releaseMark } from '@fnet/end-tree';

const run = new Run();
const step = newMark();
const starts = new Set();
await run.mayGoOn(); // never resolves when the program is leaving: nothing starts any more
const child = spawn('sh', ['-c', command], {
  env: childEnv({}, step),
  stdio: childStdio('pipe', step),
});
follow(child, { ours: true, mark: step, starts });
await endChildren([child], { mark: step, starts, silent: false }); // with what this step left behind, and no other
releaseMark(step); // optional after a normal step exit with no endChildren() call
```

On macOS, `childStdio(stdio, step)` attaches verified inherited `FNET_RUN_FDS` pipes and this unit's
read-end descriptor (always returning a dense array when adding descriptors); on other platforms it
returns `stdio` unchanged. `releaseMark(step)` closes the parent's read end when a step ends normally
and closes the write end once no child or orphan still holds the read end.

Pass `starts` when a group runs several commands in sequence: on macOS, if an earlier command started
a system program (such as `/bin/sleep`) and exited before the group timed out, `starts` preserves the
exited command's origin so the group sweep still finds it in one pass and one `grace`.

`backend()` returns which process reader this machine uses (`'kernel'`, `'proc'`, `'ps'`, `'windows'`,
or `null` before first use). On Bun for macOS, falling back from `bun:ffi` to `ps` prints a one-time
warning to stderr; Node.js hosts have no `bun:ffi` and stay quiet.

`SPEC` exports the shared timing, mark, and exit-code constants kept equal to the Rust port in
`fnetai/cli`.

## Related

- `how-does-flownet-know-which-processes-are-its-own.md`
- `what-happens-to-the-programs-of-a-run-when-it-ends.md` of `@fnet/shell-flow`
