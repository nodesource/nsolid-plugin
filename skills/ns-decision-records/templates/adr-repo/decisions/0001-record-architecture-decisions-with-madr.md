---
number: 1
status: accepted
date: {{date}}
decision-makers: [architecture-team]
consulted: []
informed: [all-engineering]
tags: [process, adr]
repos: ["*"]
paths: []
supersedes: []
superseded-by:
related: []
---

# Record architecture decisions as MADR files in a shared repository

## Context and Problem Statement

Architectural decisions that span several repositories end up scattered across
chat threads, tickets and people's memory. AI coding agents work in one
repository at a time and cannot see that context, so they make locally sensible
changes that contradict earlier decisions. We need one place where people and
agents can find, propose and review decisions.

## Decision Drivers

* Agents must be able to find the decisions that govern the code they are changing.
* Proposing a decision must fit the pull-request workflow the team already uses.
* Decisions must be reviewable, versioned and attributable.
* The format must be plain text, tool-agnostic and readable without special software.

## Considered Options

* MADR files in a dedicated, shared git repository
* ADR files inside each code repository (`docs/adr/`)
* A wiki or document tool

## Decision Outcome

Chosen option: "MADR files in a dedicated, shared git repository", because it
gives every repository and agent one source of truth, reuses pull requests for
discussion and approval, and stays plain Markdown.

### Consequences

* Good, because decisions that affect several repositories are recorded once.
* Good, because agents can query decisions by repository, path and tag.
* Bad, because code repositories need a small `.adr.json` pointer and CI needs
  read access to this repository.

### Confirmation

* Every ADR is a file named `NNNN-lowercase-title.md` in `{{dir}}/`, with the front
  matter fields `status`, `date`, `decision-makers`, `tags`, `repos` and `paths`.
* An ADR merges to `main` only with status `accepted` or `rejected`, unless the
  decision makers explicitly agree to publish it as `proposed`.
* Accepted ADRs are not edited except to change status, fix typos or add links.
  Changing a decision means a new ADR that supersedes the old one.
* Each accepted ADR has a `### Confirmation` section with checkable rules.
* `adrctl validate --strict` passes on `main`.

## Pros and Cons of the Options

### MADR files in a dedicated, shared git repository

* Good, because cross-cutting decisions have one home.
* Good, because CODEOWNERS and branch protection control who can accept decisions.
* Bad, because a decision and the code implementing it land in different pull requests.

### ADR files inside each code repository

* Good, because a decision and its implementation can ship together.
* Bad, because cross-repository decisions are duplicated or go missing.

### A wiki or document tool

* Good, because it is easy for non-engineers to edit.
* Bad, because agents and CI cannot query or validate it reliably, and history is weak.

## More Information

* Format: [MADR 4](https://adr.github.io/madr/), extended with `tags`, `repos`,
  `paths`, `supersedes`, `superseded-by` and `related` front matter fields.
* Process: propose via pull request, discuss in review, decision makers flip the
  status to `accepted` or `rejected`, then merge.
