# Heap Whisperer

Find a memory leak in any Node.js app with one command.

```sh
npx github:nodesource/nsolid-plugin#hack-leak
```

With no arguments it runs a small demo service that leaks, drives traffic at
it, takes three heap snapshots five seconds apart and tells you what leaks and
which variable holds it. The whole run takes about 20 seconds and needs only
Node.js 22.4 or later. Nothing else is installed.

## How it works

The three-snapshot technique:

1. Take snapshot **S1**, let the app work, take **S2**, let it work again, take **S3**.
2. The objects born between S1 and S2 that are still alive at S3 are the leak
   candidates. Objects that were created and released in between disappear,
   so ordinary garbage doesn't show up.
3. Heap Whisperer groups those survivors by class, keeps the classes whose
   count grows across all three snapshots, and finds the shortest path from
   the GC roots to a sample of them. The most common path is the one shown.
4. It names the variable at the top of that path, the line where it is
   declared, and what to look for (a listener never removed, a Map never
   pruned, an array that only grows).

Snapshots are taken through the inspector protocol (`HeapProfiler`), the same
way Chrome DevTools does. They are kept on disk, so you can open them in
DevTools afterwards.

## Your own app

```sh
# Run your app under the inspector and hit one of its URLs between snapshots
npx github:nodesource/nsolid-plugin#hack-leak --load http://127.0.0.1:3000/orders -- server.js

# Attach to a process that is already running with --inspect
npx github:nodesource/nsolid-plugin#hack-leak --attach 9229 --interval 60

# Analyze three snapshots you already have (for example from the N|Solid Console)
npx github:nodesource/nsolid-plugin#hack-leak --analyze S1.heapsnapshot S2.heapsnapshot S3.heapsnapshot

# The demo with its leak fixed: a clean report
npx github:nodesource/nsolid-plugin#hack-leak --fixed

# Machine-readable output, for an agent or a skill
npx github:nodesource/nsolid-plugin#hack-leak --json
```

Each snapshot pauses the process for as long as it takes to write it (well
under a second for a small service, longer for a large heap). Object ids only
match within one process, so the three snapshots must come from the same
process: a restart in between voids the run.

## Example

```
  Leak suspects  (born S1→S2, alive at S3, growing across all three)

  class          survivors  self size   count S1 → S2 → S3
  Session              930    58.1 KB   373 → 1,303 → 2,233
    └ Array            931    29.1 KB   615 → 1,540 → 2,470  held by Session

  1. Why Session stays alive  (100% of sampled survivors share this path)
     scope of demo/leaky-app.mjs
     └─sessionCache → Map
       └─(table) → (array)
         └─[3591] → Session

     ➜ held by sessionCache declared at demo/leaky-app.mjs:26
     ➜ entries are set() and never delete()d: evict them, cap the size, or use a WeakMap / an LRU
```

## Limits

- A snapshot is read with `JSON.parse`, so a heap over a few hundred MB needs
  a streaming reader (planned, see nodesource/nsolid-plugin#75).
- The "held bytes" figure is the self size of the survivors reached through
  each suspect, not a full retained size from a dominator tree.
