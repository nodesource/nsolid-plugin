# Heap Whisperer

Find a memory leak in any Node.js app with one command.

```sh
npx github:nodesource/nsolid-plugin#hack-leak
```

With no arguments it runs a small demo service that leaks, drives traffic at
it, takes three heap snapshots five seconds apart and tells you what leaks and
which variable holds it. The whole run takes about 20 seconds and needs only
Node.js 18.3 or later (tested on 18, 20, 22 and 24). Nothing else is installed.

## How it works

The three-snapshot technique:

1. Take snapshot **S1**, let the app work, take **S2**, let it work again, take **S3**.
2. The objects born between S1 and S2 that are still alive at S3 are the leak
   candidates. Objects that were created and released in between disappear,
   so ordinary garbage doesn't show up.
3. Heap Whisperer groups those survivors by class, keeps the classes whose
   count or size grows across all three snapshots, and finds the shortest
   path from the GC roots to the largest of them. The most common path is
   the one shown, with repeated links (a list of timers, a chain of
   concatenated strings) folded into one line.
4. A class reached through another leaking class is listed under it, so
   `--top` counts leaks, not classes. Each leak is ranked by the bytes of
   new objects it holds.
5. Containers that existed before S1 and grow in every snapshot (an array of
   numbers, an object used as a map) are reported too, by size, since they
   have no new objects to count.
6. It names the variable at the top of the path and the line where it is
   declared, the function on the path that the user's code created (a
   listener, a timer callback), and what to look for.

Snapshots are taken through the inspector protocol (`HeapProfiler`), the same
way Chrome DevTools does. They are kept on disk, so you can open them in
DevTools afterwards.

## Your own app

```sh
# Run your app under the inspector and hit one of its URLs between snapshots
npx github:nodesource/nsolid-plugin#hack-leak --load http://127.0.0.1:3000/orders -- server.js

# Any command: the first Node process that isn't npm, pnpm, yarn or nodemon is the one watched
npx github:nodesource/nsolid-plugin#hack-leak --load http://127.0.0.1:3000/ -- npm start

# Attach to a process that is already running with --inspect (a port, host:port or ws:// URL)
npx github:nodesource/nsolid-plugin#hack-leak --attach 9229 --interval 60
npx github:nodesource/nsolid-plugin#hack-leak --attach 10.0.0.5:9229

# Analyze three snapshots you already have (for example from the N|Solid Console).
# They are put in the order they were taken, whatever order you pass them in.
npx github:nodesource/nsolid-plugin#hack-leak --analyze S1.heapsnapshot S2.heapsnapshot S3.heapsnapshot

# The demo with its leak fixed: a clean report
npx github:nodesource/nsolid-plugin#hack-leak --fixed

# Machine-readable output, for an agent or a skill
npx github:nodesource/nsolid-plugin#hack-leak --json
```

Each snapshot pauses the process for as long as it takes to write it (well
under a second for a small service, longer for a large heap). Object ids only
match within one process, so the three snapshots must come from the same
process: a restart in between voids the run. If the app exits during the
run, Heap Whisperer stops and prints the app's last output.

## With the N|Solid plugin

The `ns-advanced-memory-leak-hunter` skill ships the same script. When a heap
sample shows growth but not what holds it, the skill takes three snapshots
of the same process through the N|Solid Console, downloads them with
`fetch-asset.cjs`, and runs `heap-whisperer.mjs --analyze ... --json`. Its
report quotes `suspects[].holder` (the variable, file and line) and
`suspects[].hint`.

## Example

```
  what           survivors      holds   S1 → S2 → S3
  Session              565     2.0 MB   377 → 942 → 1,506
    └ (string)       5,662   168.2 KB   21,648 → 27,310 → 32,950
    └ Array            566    17.7 KB   625 → 1,185 → 1,749

  1. Why Session stays alive  (100% of sampled survivors share this path)
     └─sessionCache → Map
       └─(table) → (array)
         └─[3122] → Session

     ➜ held by sessionCache declared at demo/leaky-app.mjs:26
     ➜ entries are set() and never delete()d: evict them, cap the size, or use a WeakMap or an LRU

  Verdict
  ● Session: 571 created after S1 still alive at S3, about 2.0 MB with what they hold, kept through sessionCache (demo/leaky-app.mjs:26).
    1 Session per request, about 3.5 KB each (571 requests between S1 and S2)
```

A timer leak reads like this:

```
  1. Why Timeout stays alive  (100% of sampled survivors share this path)
     └─timerListMap → Object
       └─[3600000] → TimersList
         └─._idlePrev → Timeout (×342)

     ➜ held by timerListMap inside Node (node:timers)
     ➜ through the function (anonymous)() created at leaks.cjs:24
     ➜ a timer keeps its callback alive: clearInterval()/clearTimeout() it when the work is done
```

## Limits

- Snapshots are parsed from their bytes, not with `JSON.parse`, so large
  heaps load: three 900 MB snapshots of a 450 MB heap take about 50 s to
  analyze. Taking each of them paused that app for about 35 s.
- "holds" is the self size of the new objects reached through each leak,
  not a full retained size from a dominator tree.
- A bounded cache that is still filling up looks like a leak. Run with a
  longer `--interval` and it flattens out.
- With `--analyze`, file and line come from the snapshot itself (each
  function points at its script). The declaration line is found in the
  local file when it exists, else in the first 1,024 characters of source
  the snapshot keeps.
