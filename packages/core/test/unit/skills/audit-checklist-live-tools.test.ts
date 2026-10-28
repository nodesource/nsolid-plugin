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

// The tools ns-audit-checklist's live tier may call, read from the skill's own list in step 6 of its
// SKILL.md. The agent can't see annotations, so the skill names them, and this keeps that list honest.
const skillMd = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../skills/ns-audit-checklist/SKILL.md')
const toolListSection = readFileSync(skillMd, 'utf8').split('**Call only these read-only tools:**')[1]?.split('A hook that needs')[0] ?? ''
const LIVE_TIER_TOOLS = [...toolListSection.matchAll(/`([a-z_]+)`/g)].map(match => match[1])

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
