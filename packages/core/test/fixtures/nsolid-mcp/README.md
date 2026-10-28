# Recorded `nsolid` MCP server

`tools-list.json` is the `tools/list` response of the N|Solid Console 7 MCP server, as of 2026-10-21. It
was recorded with a token that has the `read`, `operate` and `admin` scopes on one tenant, so it lists
every tool (79). Over an OAuth sign-in the server offers fewer: no admin-tier tools.

Tests that need to know what the server offers, such as which tools are read-only, read this file
instead of a live server. Record it again when the server adds, removes or re-annotates a tool that a
skill names.
