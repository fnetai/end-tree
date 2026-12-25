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
20 milliseconds after one starts, and more and more seldom, down to once a second. When a system program
(`/bin/sleep 60 &`) loses its origin because its shell exited in the very moment it started it, `@fnet/end-tree`
uses a second form of the mark on macOS: each command started with `startIn(step, options, spawnFn)` gets one
pipe whose read end is passed to the command alongside `FNET_RUN_FDS` (`fd=hexhandle,...`). The parent closes
its own read end immediately and holds only the write end (with `FD_CLOEXEC`) until the kernel reports no reader
remains (`pipe_peerhandle == 0`), so the handle cannot be reused while any child or orphan still holds it.
Before trusting or forwarding any entry from `FNET_RUN_FDS`, a process verifies via `PROC_PIDFDPIPEINFO` that
its own descriptor at that number is a pipe with that exact `pipe_handle`, keeps verified outer descriptors at
their existing numbers, and adds its new read end on the next free number (`>= 3`). On lookup, macOS checks
pipe handles only for unmatched processes in our group or a command's group whose environment is hidden, whose
parent is `1`, and whose origin is `1` or no longer alive. Programs that close all descriptors (`ssh`, Python
`subprocess` with `close_fds=True`, likely `sudo`) remain covered by parent, origin, and `FNET_RUNS` only.
`childEnv()` itself never opens a pipe.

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
