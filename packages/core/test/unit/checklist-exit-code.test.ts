import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { constants } from 'node:os'
import { childExitCode } from '../../src/checklist.js'

describe('childExitCode', () => {
  it('passes the module exit code through', () => {
    assert.equal(childExitCode(0, null), 0)
    assert.equal(childExitCode(1, null), 1)
    assert.equal(childExitCode(2, null), 2)
  })

  it('reports a killed run as 128 + the signal number, not the module input-rejected code', () => {
    assert.equal(childExitCode(null, 'SIGTERM'), 128 + constants.signals.SIGTERM)
    assert.equal(childExitCode(null, 'SIGINT'), 128 + constants.signals.SIGINT)
    assert.notEqual(childExitCode(null, 'SIGTERM'), 1)
  })
})
