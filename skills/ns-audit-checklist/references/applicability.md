# Applicability: answering the scope questions

Step 2 of `SKILL.md` answers each question that `applicability-questions` returns. Each
question is an item's condition ("the service uses GraphQL", "the service runs in Kubernetes"),
and its answer decides whether that item is judged at all, so a wrong `no` hides a real gap and
nothing in the report would show it. This file says how to answer.

## The rule: only a strong, specific signal answers `no`

Answer each question `yes`, `no` or `unknown`, with the evidence and its source.

- **`no` needs proof of absence.** Answer `no` only when every place the condition would show
  has been checked and none shows it; for a pattern, its row below says where. List the files
  and manifests you checked in the evidence.
- **A weak signal, or none, is `unknown`.** `unknown` keeps the items in scope. The report
  lists them, so a reader can see the question was left open.
- **`yes` can rest on a medium signal.** A wrong `yes` costs the reader a few minutes on a
  section that doesn't apply. That is cheap next to a hidden gap.
- **Never answer a question marked `ask`.** It goes to the user (see "Questions for the user").

## Where signals come from, most reliable first

1. **A config or manifest file:** `pnpm-workspace.yaml`, `serverless.yml`, a SAM template. Its
   presence is hard to fake and hard to leave behind by accident.
2. **A dependency in a `package.json`:** proof the library is in the tree, not that it's used.
   A migration away can leave it behind for a while.
3. **The source:** an `import` or `require` of the library, or a file convention (`.graphql`
   files, a `resolvers/` directory). Use it to raise or lower confidence in a dependency
   signal, not on its own.
4. **Infrastructure as code:** Kubernetes manifests, Helm charts, sidecar annotations. The
   only source for infrastructure patterns, which no dependency reveals.
5. **The user:** where no file can answer, or where a wrong guess costs too much.

Check every workspace package's `package.json`, not only the root one. Search with
`git ls-files`, never the raw file tree, so vendored and ignored directories don't count.

## Signals for common patterns

Many conditions name one of these patterns. A pattern tag on an item is not itself a question:
the item's condition is, and it is often broader than the pattern (an API contract, not only a
GraphQL schema). Use the table to answer a condition that names the pattern.

| Pattern | Answers `yes` | Corroborates | Answers `no` when |
|---|---|---|---|
| `monorepo` | `pnpm-workspace.yaml`, a `workspaces` field in `package.json`, `nx.json`, `turbo.json` or `lerna.json` | none needed | none of those files exists |
| `graphql` | `graphql`, `apollo-server*`, `@apollo/server`, `@apollo/client`, `graphql-yoga`, `mercurius`, `type-graphql` or `@graphql-tools/*` in a dependency list | an import of `graphql`, or a `.graphql`, `.gql` or `schema.graphql` file | no manifest lists any of them and no such file or import exists |
| `websocket-realtime` | `ws`, `socket.io`, `socket.io-client`, `uWebSockets.js`, `@fastify/websocket` or `express-ws` in a dependency list | `new WebSocket(`, `.upgrade(` or `io.on('connection'` in the source | no manifest lists any of them and the source shows none of those calls |
| `message-queue-outbox` | a queue client (`amqplib`, `kafkajs`, `bullmq`, `@aws-sdk/client-sqs`, `sqs-consumer`, `@google-cloud/pubsub`) in a dependency list | for the transactional-outbox item only: a relational database client in the same service | no manifest lists a queue client |
| `event-sourcing-cqrs` | `eventstore`, `@eventstore/db-client` or `axon` in a dependency list | a directory named `events`, `aggregates` or `projections` | a directory alone is the weakest signal here: treat it as `unknown`, not `yes` or `no` |
| `serverless` | `serverless.yml` or `.yaml`, a SAM template with `AWS::Serverless::Function`, `vercel.json` with functions, `netlify.toml` with functions, Firebase `functions/` with `firebase.json` | none needed | none of those files exists. `@aws-sdk/*` alone is not a signal either way |
| `service-mesh` | Istio `VirtualService` or `DestinationRule`, an `istio-injection` label, a `linkerd.io/inject` annotation, or Consul Connect config in Kubernetes manifests or Helm charts | none needed | the repository has Kubernetes manifests or Helm charts and none of them has these. With no manifests at all, `unknown` |
| `distributed-client` | `electron` with `electron-builder` or `@electron-forge/*`; a `bin` field on a package that isn't `"private": true`; a React Native or Capacitor project | release steps that sign or notarize installers, or publish to an update feed or app store | none of those is present |
| `bff` | none: ask | a service directory named `bff`, `gateway` or `web-bff` | never: ask |
| `multi-tenancy` | none: ask | a `tenant_id`, `tenantId` or `organization_id` column in migrations or schema files, or middleware with "tenant" in its name | never: ask |

A pattern used anywhere in a monorepo applies to the whole repository in v1. Per-package scope
comes later, once the package boundaries from `monorepo` are trusted.

## Questions for the user

Questions marked `ask` go to the user, with what you found as a hint. Never decide them from
the files, even when a hint is strong.

- **BFF.** No file signals it. Put the MCP distinction in the question, because owners asked
  without it couldn't answer: an MCP server in front of an API is a BFF when it composes or
  reshapes API calls for agent clients, and isn't when each tool maps to one endpoint
  unchanged.
- **Multi-tenancy.** It gates `security-posture.multi-tenant-data-isolation-verified`, a
  critical item. Show the weak signals as a hint ("the migrations have a `tenant_id`
  column"), and let the answer decide.
- **The EU market.** `distributed-client` detects the shape of a product, not where it is sold.
  Whether the Cyber Resilience Act items apply is a legal fact: ask, and don't infer it from
  the pattern. A backend can be in scope as a product's remote data processing without
  `distributed-client` at all.

With no one to answer, as in CI, an `ask` question stays `unknown`. Its items are reported
as "assumed applicable, unconfirmed".

## Regulatory scope comes from the ADR

Don't ask for regulatory scope. Read it from the project's regulatory-scope ADR, found through
`.nsolid/decisions.yaml` or by its `source`, `urn:nodesource:profile:regulatory-scope`
(or, in an ADR seeded by a pre-release build, a `source` ending in
`:profile:regulatory-scope`). It
goes into `profile.json`, not into the facts: in v1 it only changes how regulatory tags are
shown. Without the ADR, every regulatory tag is undetermined, and the report offers
`ns-decision-records` to record the scope.

## Kept answers

`.nsolid/checklist/applicability.yaml` keeps every answer: its value, its source (a file, the
user, or a judge), when, and the checklist version. On the next run:

- Check the signals again; it is cheap.
- Reuse a kept answer when nothing contradicts it.
- Ask again only when a new signal contradicts a kept answer, such as a `graphql` dependency
  in a repository whose answer was `no`. Say what changed when you ask.

## Evidence

Each answer's evidence names the files you read or searched, as repository-relative paths with
forward slashes. Never an absolute path, `..`, a backslash or a drive letter. Don't open a
secret to answer a question: that `git ls-files` lists `.env` is enough to know it is tracked.
