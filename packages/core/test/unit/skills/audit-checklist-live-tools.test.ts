import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const fixture = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../fixtures/nsolid-mcp/tools-list.json')
const { tools } = JSON.parse(readFileSync(fixture, 'utf8')) as {
  tools: {
    name: string
    annotations?: { readOnlyHint?: boolean }
    inputSchema?: { properties?: Record<string, unknown>, required?: string[] }
  }[]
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

// The tools the checklist's verify hooks name, read from the vendored module the skill runs.
const vendored = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../skills/ns-audit-checklist/vendor/checklist.mjs')
const HOOK_TOOLS = [...new Set([...readFileSync(vendored, 'utf8').matchAll(/mcp__nsolid__([a-z_]+)/g)].map(match => match[1]))]

test('every tool a verify hook names is one the live tier calls or skips on purpose', () => {
  assert.ok(HOOK_TOOLS.length > 0, 'the vendored checklist names no mcp__nsolid__ tools')
  const known = new Set([...LIVE_TIER_TOOLS, ...NOT_CALLED])
  // A hook naming any other tool would quietly come back not-checked on every run.
  assert.deepEqual(HOOK_TOOLS.filter(name => !known.has(name)), [])
})

// A live tier run against a Console 7 local dev stack (localdemo, tenant dev), recorded from the
// session: each call's tool, arguments and the server's answer.
const recordingFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../fixtures/nsolid-mcp/live-tier-recording.json')
const recording = JSON.parse(readFileSync(recordingFile, 'utf8')) as {
  tenant: string
  app: string
  calls: { tool: string, input: Record<string, unknown>, response: unknown }[]
}

test('the recorded live tier called only tools on the list, with arguments the server accepts', () => {
  assert.ok(recording.calls.length > 0)
  for (const call of recording.calls) {
    assert.ok(LIVE_TIER_TOOLS.includes(call.tool), `${call.tool} is not on the live tier's list`)
    const schema = byName.get(call.tool)?.inputSchema ?? {}
    const properties = Object.keys(schema.properties ?? {})
    for (const key of Object.keys(call.input)) {
      assert.ok(properties.includes(key), `${call.tool} has no ${key} argument`)
    }
    for (const key of schema.required ?? []) {
      assert.ok(key in call.input, `${call.tool} needs ${key}`)
    }
  }
})

test('the recorded list_vulnerabilities answer has what the correlation reads', () => {
  const call = recording.calls.find(entry => entry.tool === 'list_vulnerabilities')
  assert.ok(call, 'the recording has no list_vulnerabilities call')
  assert.equal(call.input.tenant, recording.tenant)
  assert.equal(call.input.app, recording.app)
  const findings = call.response as Record<string, unknown>[]
  assert.ok(Array.isArray(findings) && findings.length > 0)
  for (const finding of findings) {
    assert.equal(typeof finding.advisory, 'string')
    assert.equal(typeof finding.severity, 'string')
    assert.ok(Array.isArray(finding.packages) && finding.packages.length > 0, `${finding.advisory} names no package`)
    // "proxy-addr@2.0.7 (fixed in 2.0.8) via fastify@4.28.1": the installed name and version
    // lead each entry, and the correlation checks them against the lockfile.
    for (const entry of finding.packages as unknown[]) {
      assert.match(String(entry), /^(?:@[^/@\s]+\/)?[^@\s]+@[^\s(]+/, `${finding.advisory}: ${String(entry)}`)
    }
  }
})
