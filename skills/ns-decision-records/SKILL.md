---
name: ns-decision-records
description: >-
  Sets up and maintains a repository's architecture decision records (ADRs). Use when the user asks to record, set up, track or check architecture decisions or ADRs, asks which production-readiness decisions the team still has to make (package manager, monorepo, TypeScript execution, tenant isolation, mTLS, MFA roles, money representation, runtime support), asks to record which laws and compliance frameworks apply to a service (regulatory scope: GDPR, PCI DSS, SOC 2 and the like), pastes decisions copied from the checklist's web console, or when an audit finds a decision-record item with no ADR. Detects the ADR tooling a repository already uses, asks whether decisions are shared across repositories or kept in this one when there is none, and seeds proposals from the bundled production-readiness decision pack.
---

Run the bundled helpers with the absolute path of the directory where you read this
SKILL.md (`<skill-dir>` below):

- `node "<skill-dir>/vendor/adrctl.mjs"`, called `adrctl` below: a dependency-free ADR
  CLI (Node 20+, git). It reads and writes MADR files, the format Backstage,
  Structurizr and adrs also read.
- `<skill-dir>/vendor/checklist-decision-pack.json`, called the pack below: the
  decisions every production Node.js team should record, from NodeSource's
  production-readiness checklist. Each entry is an open question with its options and
  checkable confirmation rules.

`vendor/README.md` records where both came from.

ADRs seeded by pre-release builds have a `source` with an older `urn:` prefix that still
ends in `:checklist-item:<id>` or `:profile:<id>`, instead of `urn:nodesource:…`. Treat
such an ADR as the pack entry with the same kind and `<id>` everywhere below: it is already adopted, and it counts when you index or check decisions.
`adrctl import --list` and `--check` match only the `source` the pack has now, so they
show these entries as not adopted; read the ADRs' `source` yourself before offering to
import one again. Leave their `source` as it is unless the user asks to update it.

### 1. Detect what the repository already uses

Run `adrctl detect --json` from the repository root and tell the user what it found:
the tool (`adrctl`, `adrs`, `adr-tools`, `log4brains`, `adr-kit`, `madr`, or `none`), and
each ADR directory with its file count and format.

If the repository already has ADRs or ADR tooling, keep using it. Never migrate ADRs to
another tool or format unless the user asks. Go to step 3.

### 2. If there is nothing yet, ask one question

**Should architecture decisions be shared across several repositories, or kept in this
one?** Explain the trade-off in one sentence each:

- **Shared across repositories:** one decision repository that every code repository
  points to, so a decision that spans services is recorded once and reviewed as a pull
  request. Needs the team's decision repository:
  - It exists: `adrctl connect <git URL of the decision repository>` writes `.adr.json`.
  - It doesn't: `adrctl init <directory>` scaffolds one (README, first ADR, PR template,
    CI checks). Creating the remote and pushing happen only with the user's explicit
    go-ahead.
  - For the full team workflow (consult before coding, propose, review pull requests
    against decisions), recommend the `adr` agent plugin from `nodesource/ai-adr`.
- **This repository only (local-first):** recommend plain MADR files in
  `docs/decisions`. No tool is required, and other tools can read them. Offer:
  1. **Plain MADR files (default):** write `.adr.json` containing
     `{"dir": "docs/decisions"}` so every agent finds them; `adrctl` creates and imports
     files when asked.
  2. **adrs**, if the team wants a dedicated maintained CLI (`cargo install adrs` or its
     release binaries). It reads the same files.
  3. **The `adr` agent plugin** (`nodesource/ai-adr`) in local mode, for agent skills
     that consult and review against the decisions.

Make the choice with the user. Write nothing until they have chosen.

### 3. Seed decisions from the pack

1. `adrctl import "<skill-dir>/vendor/checklist-decision-pack.json" --list` shows the
   entries and which are already adopted, either as an ADR or as a proposal pending on
   someone's unmerged branch.
2. Present the entries that are not adopted. The first, `regulatory-scope`, is a scope
   record to settle before the others: which laws and compliance frameworks apply to the
   service. Each other entry's context starts with when it applies ("Applies when the
   service is multi-tenant"). Recommend the ones that fit this repository, and say which
   you would skip and why. Let the user pick.
3. Import the picked entries:
   - **adrctl, plain MADR or adrs:**
     `adrctl import "<skill-dir>/vendor/checklist-decision-pack.json" --select <entries> --json`,
     where an entry is its number or its id (the last part of its `source`, such as
     `regulatory-scope` or `architecture-codebase.single-package-manager-enforced`).
     adrctl writes into the directory the repository already uses (it reads `.adr-dir`
     and `adrs.toml`), in files adrs can read. Prefer this over `adrs import json`,
     which keeps only each entry's context.
   - **adr-tools or log4brains:** create each ADR with that tool (`adr new "<title>"`,
     `log4brains adr new`), then fill it from
     `adrctl import "<skill-dir>/vendor/checklist-decision-pack.json" --select <number> --dry-run`.
4. With a shared decision repository, the import lands in a proposal worktree. After
   the files are filled in and the user agrees, `adrctl -C "<worktree>" submit` opens the
   pull request.

Every imported entry is a **proposal**. Help the team complete each one:
- choose an option and say why in Decision Outcome;
- rename the title from the question to the decision;
- adapt the Confirmation rules to this repository;
- name the decision makers.

The **regulatory-scope** record is a table instead of a choice. Set each row's **In scope**
to `yes`, `no` or `undetermined` and fill in **Why, for this service** with the fact that
decides it. Keep the columns, the row names and those three values exactly as imported,
since the production-readiness audit reads them back. Summarize the rows in Decision
Outcome, and record a review date. Whether a law applies is the user's call (and
counsel's), not yours: ask, and leave a row `undetermined` rather than guess.

The user may paste decisions copied from the checklist's web console (its "Copy for your
agent" button). They name the pack entry and the answers: import that entry unchanged, then fill
it in, so `--check` can still compare it with the pack.

The status becomes `accepted` only when the user says the decision makers agreed.

### 4. Turn failed audit items into proposals

When an `ns-audit-checklist` run exists, use the newest
`.nsolid/checklist/runs/*/run.json` with `"status": "complete"`. Read its
`verdicts/*.json`: each verdict has an `id`, an `outcome`, a `summary` and, when N|Solid
checked it, `live.status`. Take the items the report scores as failing, which can differ
from `outcome`:

- every verdict with `"outcome": "fail"`, unless its `live.status` is `confirmed` (N|Solid
  confirmed the control, so it scores as a pass);
- every verdict whose `live.status` is `no-signal`, whatever its outcome;
- minus the ids in that run's `score.json` `ignored`, whose verdicts the facts excluded.

For each, find the pack entry whose `source_uri` is
`urn:nodesource:checklist-item:<id>`, where `<id>` is the verdict's `id`. If the repository
has no ADR for that entry yet (step 3's `--list` shows it as not adopted), offer to import
that pack entry as a proposed ADR, listing the audit's summary as the reason. Import only
the entries the user accepts, with the command in step 3; they arrive as proposals. Never
write an ADR the user didn't accept, and never invent one for an item the pack doesn't
cover.

### 5. Keep agents and audits pointed at the decisions

- **Agent instructions:** `adrctl agents` writes the accepted decisions into a
  generated block in `AGENTS.md` and/or `CLAUDE.md`, which agents load every session.
  Use `--file <name>` when neither exists. Show the diff first.
- **Audit index:** if the repository has a `.nsolid/` directory, or the user wants
  NodeSource's production-readiness audit to find these decisions, keep
  `.nsolid/decisions.yaml` as an index from checklist item to ADR. Imported ADRs carry
  `source: urn:nodesource:checklist-item:<id>`; record one entry per ADR:

  ```yaml
  sync:
    enabled: false
    org_registry: null
  decisions:
    - checklist_item: architecture-codebase.single-package-manager-enforced
      adr: docs/decisions/0003-use-pnpm-as-the-only-package-manager.md
      id: ADR-0003
  ```

  The ADR holds the decision itself. The index only says where to find it. The
  regulatory-scope record has no checklist item: index it as `profile: regulatory-scope`
  (its `source` is `urn:nodesource:profile:regulatory-scope`).

### 6. Later: pack updates

After a plugin update, run
`adrctl import "<skill-dir>/vendor/checklist-decision-pack.json" --check`. It lists
adopted ADRs whose pack entry has changed. Update a proposal that is still undecided.
For an accepted decision, ask whether the change warrants a superseding ADR. Never
rewrite an accepted ADR.

## Guardrails
- Importing never decides anything: entries arrive as proposals. Set `accepted` only when the user says the decision makers agreed.
- Never migrate existing ADRs to another tool or format, and never overwrite an existing `.adr.json`, `AGENTS.md`, `CLAUDE.md` or `.nsolid/decisions.yaml` without showing the diff.
- Never push, create a repository, or open a pull request without the user's explicit go-ahead.
- Never invent an ADR reference for a decision nobody recorded: report it as missing and offer to seed a proposal.
- Never mark a regulatory regime out of scope on your own judgment: set `no` only with the fact the user gives, and leave anything unconfirmed `undetermined`.
- adrctl touches the network only to reach a shared decision repository with git; local ADRs need no network.
