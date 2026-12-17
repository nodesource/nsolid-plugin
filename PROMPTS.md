# PROMPTS.md: how Heap Whisperer was built

Built in one afternoon with Claude Code (Opus 5.5), working in a Claude
project that has every NodeSource repository attached, and a phone-sized
amount of steering from me.

## The brief that started it

The project's coordinator turned my rough idea into a brief for a coding
thread. This is the part that mattered:

> Build "Heap Whisperer" in nodesource/nsolid-plugin, on the `hack-leak`
> branch, not in a separate repo. A CLI that starts a Node app with the
> inspector, takes three heap snapshots and shows which classes grow between
> them and the retainer path that keeps them alive. Ship a sample app with a
> leak for the demo. It must run with `npx github:nodesource/nsolid-plugin#hack-leak`
> in under 60 s from an empty folder, with no configuration. Read issue #75 of
> the plugin, which describes the three-snapshot technique.

## Context that sped it up the most

1. **An issue written as a spec.** nodesource/nsolid-plugin#75 already said
   what a survivor is (ids in S2, not in S1, still in S3), how to report it
   (by class, with sizes and retaining paths) and its acceptance tests (a
   fixture that leaks one class into a `Map`; a run with no growth says
   nothing leaked). Pointing the agent at the issue replaced a page of prompt.
2. **CLAUDE.md in the backend repo.** It told the agent the product names to
   use in anything customers see, and the house style for prose: short
   sentences, specific names and numbers.
3. **Project memory.** A note from the parallel hackathon project (Dependency
   X-Ray) recorded the trick that makes `npx github:` fast: an orphan branch
   that holds only `package.json` and the built files, with no dependencies.
   This one reused it without being asked.
4. **No dependencies as a constraint.** "Node 22+ only, nothing to install"
   kept the agent on the inspector protocol over Node's built-in `WebSocket`
   and on parsing the snapshot format by hand, which is what makes the
   one-command run take seconds.

## The loop that made it good

The agent didn't stop at "it runs". Each round was: run the tool against a
fixture, read the report as a user would, fix what read wrong.

- First run: the top suspect was `Object` (the `history` entries inside each
  leaked `Session`), the path started at `(GC roots) → global → ModuleWrap`,
  and the source line pointed at line 1. Fixes: nest a class under the
  suspect that holds it, start the path at the outermost variable, and read
  the declaration line from the source file.
- Second fixture, written by the agent to break the first heuristics: a CJS
  app with two leaks at once, an `EventEmitter` listener added per request
  and a `global.auditTrail.push()`. That exposed a cycle (`Order` held by
  `Array`, `Array` held by `Order`), fixed by only counting a holder that is
  itself a survivor. It also produced the hints ("a listener for 'tick' is
  added on every call and never removed").
- A control run (`--fixed`): the same app with the leak fixed must report
  nothing. It does, which is the second acceptance test in #75.

## Round two: an independent review

A separate Claude session reviewed the tool independently and wrote a
reproducible fixture per failure mode
(`leaks.cjs` with one leak per `MODE`, a 474 MB heap, an Express app with
two leaks, `npm start`). Its findings, all fixed the same afternoon:

- An array of numbers grew 19.5 MB and eight 800 KB objects grew 5.4 MB,
  and the tool said "Nothing keeps growing", because it only counted
  objects. Now classes are also judged by size, each leak is ranked by the
  bytes it holds, and old containers that keep growing are reported.
- `-- npm start` watched npm, not the app. Now a `--require` preload opens
  the inspector in the first Node process that isn't a package manager.
- A `setInterval` leak printed 199 lines of `._idlePrev → Timeout`. Repeated
  links now fold into one line (`×342`), and the report names the callback.
- An app that crashed mid-run left the tool hanging, because Node waits for
  an attached debugger before it exits. Now the tool lets go and prints the
  app's last output.
- `--top 5` hid the second leak in the Express app behind the first one's
  child classes. Child classes are now grouped under the leak that holds
  them.
- A 474 MB heap failed with "Invalid string length". The snapshot is now
  parsed from its bytes.

The trick: the fixing session got the reviewer's fixtures and their exact
commands, so every fix was checked against the run that had failed.

## Round three: the rest of the review

The review's second list, also done: Node 18 and 20 (a 100-line WebSocket
client replaced the global one that only exists from Node 22.4), string
leaks that pointed at V8's string table (those tables are now walked last,
so the path ends at the real variable), `--analyze` with snapshots in the
wrong order (sorted by object id, since V8 hands ids out in order), file and
line read from the snapshot itself, clear `--attach` errors, a "1 Session
per request, about 3.5 KB each" line, and the `--json` output wired into
the plugin's `ns-advanced-memory-leak-hunter` skill (issue #75).

One regression showed up only because every fixture ran again after each
change: in the Express app, requests held closures and closures held
requests, so neither leak was a root and the listener leak vanished. Cycles
between classes are now broken at the user class.

## Round four: the real Console

The last step was the plugin skill (`ns-advanced-memory-leak-hunter`)
against N|Solid Console 7 staging and a real app (acme-storefront), with
me running Claude Code locally and pasting its output back into the
project thread. Each paste was one fix:

- The skill only knew Console 6's tools and auth. It now picks the Console
  by the tools its MCP server offers (`take_heap_snapshot`, `find_agents`,
  `download_asset`) and runs entirely on Console 7 when they are there.
- Each snapshot took over 3 minutes. The cause was the app, not the
  Console: after 35 minutes of leaking the heap was 700 MB. The demo app
  now leaks 1.5 MB a minute, and the skill waits for a slow snapshot with
  `list_commands` instead of asking again (which failed with 409).
- My Claude Code auto mode blocked `download_asset`. The agent refused to
  reach the files another way and asked; the skill now asks once, up front,
  for the snapshots and the downloads.

It found the real leak: a response cache keyed on `req.originalUrl`, where
the front end's `_=<timestamp>` makes every key new.

## Prompts worth stealing

- "Run it, then read the output as the support engineer who will paste it
  into a ticket. Fix whatever they would have to ask about."
- "Write a second fixture whose only purpose is to break your heuristics."
- "Every report needs a negative control: the same app without the bug must
  come out clean."

## MCP servers and tools

- Claude Code with the GitHub CLI for the issue and the branch.
- No MCP server for the CLI itself: it talks to the app through the V8
  inspector.
- Through the plugin, the Console 7 MCP server takes and downloads the
  snapshots (`claude mcp add --transport http nsolid-staging
  https://skunk-mcp.staging.nodesource.io/mcp`), and the skill runs
  `heap-whisperer.mjs --analyze --json` on them.
