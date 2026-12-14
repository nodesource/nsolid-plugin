# Recorded `nsolid` MCP server

`tools-list.json` is the `tools/list` response of the N|Solid Console 7 MCP server, as of 2026-10-21. It
was recorded with a token that has the `read`, `operate` and `admin` scopes on one tenant, so it lists
every tool (79). Over an OAuth sign-in the server offers fewer: no admin-tier tools.

Tests that need to know what the server offers, such as which tools are read-only, read this file
instead of a live server. Record it again when the server adds, removes or re-annotates a tool that a
skill names.

`live-tier-recording.json` is a live tier run of `ns-audit-checklist`, recorded on 2026-11-03 from a
Console 7 local dev stack (tenant `dev`) with NodeSource's localdemo apps reporting to it. Each entry
is one MCP call the audit made: the tool, its arguments and the server's answer. The API token's id
is replaced. Tests check that every call is on the skill's tool list, that its arguments match the
tool's input schema in `tools-list.json`, and that `list_vulnerabilities` still returns what the
correlation reads. `checklist-correlate.test.ts` runs the correlation script on those findings,
against the small lockfiles in `../lockfiles/`. Record it again when a hook or the server's answers
change shape.
