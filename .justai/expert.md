---
tags:
  - end-tree
  - flownet
  - index
  - process
  - signals

summary: |
  The index for `@fnet/end-tree` (repo `fnetai/end-tree`): the small Flownet node that ends a
  process and everything below it, in order first and by force after five seconds, and that ends
  the commands of a whole program at Ctrl+C and SIGTERM. `@fnet/shell-flow` is built on it.

queries:
  - "What is the fnetai/end-tree repo?"
  - "Where is the documentation of @fnet/end-tree?"
  - "Which Flownet node ends a process tree?"
  - "@fnet/end-tree"
  - "Index of @fnet/end-tree documents"
  - "Find the node that kills child processes"
---

# `@fnet/end-tree`

One thing: a process ends, with everything below it, and nobody else is touched.

| Document | Answers |
| --- | --- |
| `why-end-tree-and-not-tree-kill.md` | why it exists, what `tree-kill` cannot do, side by side |
| `end-a-process-and-everything-below-it.md` | `endTree(child)`, the steps from SIGTERM to SIGKILL, ending the commands of a program at Ctrl+C, the options |
| `how-does-flownet-know-which-processes-are-its-own.md` | the mark `FNET_RUNS`, what is left alone, why no `ps` is needed, several programs that end together |
