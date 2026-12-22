---
tags:
  - end-tree
  - flownet
  - process
  - design
  - tree-kill

summary: |
  `tree-kill` sends one signal to the processes that are below another one at this moment, and returns.
  `@fnet/end-tree` ends them: it waits, gives them five seconds, kills what is left, and finds a program whose
  shell has already ended, which `tree-kill` cannot. Flownet needs that because `frun` and a flow are the root of
  all that they start: when they end, everything ends. It replaced `tree-kill` in `@fnet/shell-flow` 0.6.0.

queries:
  # Questions
  - "Why does Flownet have its own end-tree instead of tree-kill?"
  - "What is the difference between tree-kill and @fnet/end-tree?"
  - "Why was tree-kill replaced in shell-flow?"
  - "What can tree-kill not do?"
  - "Why is end-tree larger than tree-kill?"
  - "Does end-tree follow the usual way of stopping processes?"

  # Noun/keyword phrases
  - "tree-kill"
  - "end-tree and tree-kill compared"
  - "Orphan process after the shell has ended"

  # Imperative/task forms
  - "Choose between tree-kill and end-tree"
  - "Replace tree-kill"

  # Symptoms
  - "tree-kill leaves a process running"
  - "tree-kill returns before the process has ended"
---

# Why `@fnet/end-tree`, and not `tree-kill`?

`tree-kill` is good at what it does: it asks the system who is below a process, sends each of them one signal,
and is done. It is 118 lines and has no fault. Flownet needs more than that.

| The tree | `tree-kill` with SIGTERM | `@fnet/end-tree` |
| --- | --- | --- |
| a program that takes 0.7 s to clean up | tells it, and returns while it runs | returns when it is gone |
| a program that ignores SIGTERM | it runs on | killed after five seconds |
| `server &` in a shell that has ended | **does not find it** | found, told, waited for |

The first two can be built around `tree-kill`, and `@fnet/shell-flow` did so up to 0.4.3. The third cannot. When a
shell ends, the system hands its children to process 1, and nobody can see any more where they came from. Most of
the code here is for that: knowing again whose they are, without touching the programs of anybody else.

## What it is for

`frun`, a flow, and every step that starts a program. They are the root of all that they start: when the root
ends, however it ends, what is below it ends.

## The way it is done is the usual one

Ask first (SIGTERM), give time, kill what is left: as systemd, Docker and Kubernetes do it. Finding what lost its
parent by a variable in the environment is what the runner of GitHub Actions and Jenkins do.

## Related

- `end-a-process-and-everything-below-it.md`
- `how-does-flownet-know-which-processes-are-its-own.md`
