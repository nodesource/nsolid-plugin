import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const fixture = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../fixtures/nsolid-mcp/tools-list.json')
const { tools } = JSON.parse(readFileSync(fixture, 'utf8')) as {
  tools: { name: string, annotations?: { readOnlyHint?: boolean } }[]
}
const byName = new Map(tools.map(tool => [tool.name, tool]))

// The tools ns-audit-checklist's live tier may call (design step 6, openspec/changes/add-ns-audit-checklist).
// The agent can't see annotations, so the skill lists them by name. The list moves to the skill's SKILL.md with #17.
const LIVE_TIER_TOOLS = [
  'agent_config', 'asset_usage', 'event_histogram', 'find_agents', 'find_package',
  'fleet_snapshot', 'get_agent', 'get_alert', 'get_sbom', 'get_trace',
  'heap_diff', 'list_alert_deliveries', 'list_alert_rules', 'list_alerts', 'list_apps',
  'list_assets', 'list_audit_events', 'list_behaviors', 'list_ended_processes', 'list_events',
  'list_runtimes', 'list_tenants', 'list_threads', 'list_vulnerabilities', 'profile_hotspots',
  'query_metric', 'search_logs', 'search_spans', 'span_histogram', 'vulnerability_data'
]

// Hooks that name these get `not-checked`: running them would change the process or send a message.
const NOT_CALLED = ['take_heap_snapshot', 'test_alert_channel', 'take_cpu_profile']

test('every tool the live tier may call exists and is read-only', () => {
  assert.equal(new Set(LIVE_TIER_TOOLS).size, 30)
  for (const name of LIVE_TIER_TOOLS) {
    const tool = byName.get(name)
    assert.ok(tool, `${name} is not in the recorded tools/list`)
    assert.equal(tool.annotations?.readOnlyHint, true, `${name} is not read-only`)
  }
})

test('the tools the live tier skips are not read-only', () => {
  for (const name of NOT_CALLED) {
    const tool = byName.get(name)
    assert.ok(tool, `${name} is not in the recorded tools/list`)
    assert.notEqual(tool.annotations?.readOnlyHint, true, `${name} is read-only: the live tier could call it`)
  }
})
