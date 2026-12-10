# Architecture Decision Records

This repository is the shared record of architecturally significant decisions for
our systems. People and AI coding agents read it before making design changes,
and propose new decisions here through pull requests.

The ADR index is in [`{{dir}}/README.md`]({{dir}}/README.md).

## How it works

* Each decision is one Markdown file, `{{dir}}/NNNN-short-title.md`, in
  [MADR 4](https://adr.github.io/madr/) format with YAML front matter.
* Front matter says **where a decision applies** (`repos`, `paths`, `tags`), so
  agents can find the ADRs that govern the code they are changing.
* The `### Confirmation` section lists concrete rules. Code reviews (human or
  agent) check changes against them.
* A proposal is a pull request. The PR is the discussion. It merges once the
  decision makers have set the status to `accepted` (or `rejected`, which keeps
  the reasoning on record).
* Accepted ADRs are not rewritten. To change a decision, write a new ADR that
  supersedes the old one, or deprecate it.

See [ADR-0001]({{dir}}/0001-record-architecture-decisions-with-madr.md) for the full process.

## Statuses

| Status | Meaning |
| --- | --- |
| `proposed` | Under discussion. Not binding. |
| `accepted` | Binding. Code is expected to follow it. |
| `rejected` | Considered and declined. Kept so the question is not re-litigated blindly. |
| `deprecated` | No longer applies, with no direct replacement. |
| `superseded` | Replaced by the ADR named in `superseded-by`. |

## Working with this repository

With the `adr` agent plugin installed, ask your agent things like "what ADRs
apply to this change?", "propose an ADR for moving to event sourcing", or
"review this PR against our ADRs".

Without an agent, use the bundled CLI (Node.js 20+, no dependencies):

```sh
node tools/adrctl.mjs list --status accepted
node tools/adrctl.mjs search message queue
node tools/adrctl.mjs new "Use Kafka for domain events" --tags messaging --no-worktree
node tools/adrctl.mjs validate --strict
node tools/adrctl.mjs index
```

## Automation

* `adr-validate.yml` runs `adrctl validate --strict` on every pull request.
* `adr-index.yml` regenerates `{{dir}}/README.md` after merges, so pull requests
  never conflict on the index.
* `adr-agent-review.yml` (optional) asks Claude to review ADR pull requests.
