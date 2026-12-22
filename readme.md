# @fnet/end-tree

Ends a process and everything below it: first by asking, so that each program can end in order, then by force. When it resolves, nothing is left.

```js
import { spawn } from 'node:child_process';
import endTree from '@fnet/end-tree';

const child = spawn('sh', ['-c', 'my-server & my-worker; true']);
await endTree(child);                  // SIGTERM, up to five seconds, then SIGKILL
await endTree(child, { grace: 1000 }); // less patience
```

It has no dependencies and works on macOS, Linux (it needs no `ps`) and Windows.

It is also how a whole program ends its commands at Ctrl+C and SIGTERM. `@fnet/shell-flow` uses it for `frun` and for the `shell:` step of a flow.

```js
import { childEnv, follow } from '@fnet/end-tree';

const child = spawn('my-server', { env: childEnv() });
follow(child); // ends with this program, however that ends, with everything below it
```

Why it exists beside `tree-kill`, the rules, the options and what it can not do: [.justai/expert/](.justai/expert.md).
