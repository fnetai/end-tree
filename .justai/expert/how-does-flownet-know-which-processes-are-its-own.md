---
tags:
  - end-tree
  - flownet
  - process
  - environment
  - design

summary: |
  It never guesses. A process belongs to a run when its parent does, when it was started by one that
  did (macOS keeps that after the parent has ended), or when it carries the run's mark: `FNET_RUNS` in
  the environment, a random id for each program above it and for the step that started it. Programs of
  others in the same terminal or script are never touched, and a service that has left the process
  group is left alone.

queries:
  # Questions
  - "How does Flownet know which processes are its own?"
  - "What is the FNET_RUNS environment variable?"
  - "Why does Flownet set FNET_RUNS?"
  - "Can Flownet kill a process that it did not start?"
  - "How is a background process found after its shell has ended?"
  - "Does Flownet need ps to find processes?"
  - "Why does a daemon that a step started survive the flow?"
  - "What is the fnet-ending folder in the temporary directory?"
  - "How do a flow and the flow inside it end without killing each other's programs?"

  # Noun/keyword phrases
  - "FNET_RUNS"
  - "Orphan processes"
  - "Mark of a process"
  - "fnet-ending"
  - "Process ownership"

  # Imperative/task forms
  - "Find the processes a Flownet run left behind"
  - "Tell the processes of one step from those of another"

  # Symptoms
  - "FNET_RUNS shows up in the environment of my program"
  - "A program I started beside the flow was ended"
  - "How is a system program such as /bin/sleep found that a shell left in the background on macOS?"
  - "What does FNET_RUN_FDS in the environment of my program mean?"
  - "Why is descriptor 3 open in a command that a flow starts?"
---

# How does Flownet know which processes are its own?

A process belongs to a run in one of these ways.

1. **Its parent does.** The system says who the parent is, as long as that one lives.
2. **It was started by one that did.** When a shell ends, what it left in the background loses its
   parent. macOS still knows who started it; Linux does not.
3. **It carries the mark.** Everything a run starts inherits the environment variable `FNET_RUNS`. Linux
   shows it; macOS hides it for its own programs (`/bin/sh`, `/bin/sleep`), which is why it needs the second.

```text
FNET_RUNS=<a program above>:<this program>:<the step>
```

Each id is random. The program is found by its id, one step by its own, so what one step left behind
can be ended and what another left stays.

## What is left alone

- **Programs of others.** In a script everything is in one process group, and all of it loses its parent
  when the script ends. Rules by group and start time would take programs of others.
- **What your program starts itself,** without `childEnv()`, while the program goes on. When the program ends, it
  is the root of that as well.
- **A service that detached on purpose.** The second and third way count only in the process group of the
  run and in groups made for its commands. A daemon that a command starts with a session of its own, and
  whose parent has ended, lives on.

On macOS the second way needs the chain of who started whom, so while commands run their trees are looked at:
20 milliseconds after one starts, and more and more seldom, down to once a second.

## A system program left in the background on macOS

`/bin/sleep 60 &` as the last act of a shell: the shell can end in the very moment in which it starts the
program. macOS then forgets who started it, the parent is gone, and the environment of a system program is
hidden. All three ways are closed.

For this case a command that is started with `startIn(step, options, spawnFn)` (since 0.4.0) gets a second
form of the mark: the read end of a pipe. Everything below the command inherits it, and nobody else can have
its handle while the pipe stays open. macOS tells which descriptors a process has open, for system programs too, so whoever holds this pipe is
ours. It is looked up only for a process that has lost its parent and its origin, hides its environment, and is
in the group of the run or in one made for a command.

Who closes all descriptors (`ssh`, Python's `subprocess` with `close_fds=True`) is not found by this one, only
by the three ways above. A command started with `childEnv()` alone has no pipe; there such a program can be
left behind when the flow runs inside a script. When the program that ends leads its process group (typed in a
terminal, run by a service), it is taken as well.

## `FNET_RUN_FDS`, and why descriptor 3 is open

On macOS a command started with `startIn()` finds one more open descriptor, 3 or the next free number, and a
variable that names it:

```text
FNET_RUN_FDS=3=<handle of the pipe>,4=<handle of the pipe>
```

It is the mark described above, one for each Flownet program on the way down. Nothing is ever written to it, and
a program need not care: `exec 3>&1` in a script simply replaces it. A Flownet program that starts others passes
on what it got, but only after it has asked the system whether its descriptor really is that pipe; a wrong or old
value is dropped. That way the outer program still knows what an inner one left behind after `kill -9`.

Our own end stays open until no process holds the other one and no ending tree still holds its handle
(since 0.4.1; before, closing the write end while a tree was still ending could let macOS hand the same
handle to the next pipe). As long as it is open the system cannot give the handle to another pipe. On
Linux and Windows there is neither the descriptor nor the variable.

## No `ps`

Linux is read from `/proc`, and macOS is asked by its kernel (libproc, through `bun:ffi`): all processes in
about a millisecond, and with a number for each that is never used again. `ps` is used only where neither
is there (and Bun on macOS warns once to stderr if it ever falls back to `ps`). `backend()` reports which
reader is active (`'kernel'`, `'proc'`, `'ps'`, `'windows'`). On Windows a Job Object holds each followed child
with everything below it (since 0.3.0); `taskkill /T /F` is only the fallback.

## Programs inside programs

A flow can run a flow. While they end, each writes its number into the folder
`fnet-ending-<id of the topmost>` in the temporary directory. The ones above see it and leave
everything below that number to it, so nobody is told twice. The folder is gone afterwards.

## Related

- `end-a-process-and-everything-below-it.md`
