import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const require = createRequire(import.meta.url)
const { reportTimestamp, saveReport } = require('../../../../../skill-assets/report-output.cjs') as {
  reportTimestamp: (now: Date | string) => string
  saveReport: (dir: string, baseName: string, markdown: string, options?: { replace?: boolean }) => Promise<string>
}

test('report timestamp is an ISO string safe for file names', () => {
  assert.equal(
    reportTimestamp(new Date('2026-07-17T14:35:22.123Z')),
    '2026-07-17T14-35-22-123Z'
  )
  assert.throws(() => reportTimestamp(new Date('x')), /Invalid report timestamp/)
})

test('save report creates missing directories and adds exactly one trailing newline', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nsolid-report-output-'))
  const dir = path.join(root, 'nested', 'assets')
  try {
    const reportPath = await saveReport(dir, 'my-report', 'first line')
    assert.equal(reportPath, path.join(dir, 'my-report.md'))
    assert.equal(await readFile(reportPath, 'utf8'), 'first line\n')

    const withNewline = await saveReport(dir, 'with-newline', 'second line\n')
    assert.equal(await readFile(withNewline, 'utf8'), 'second line\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('save report never overwrites a colliding report name and leaves no temp file', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nsolid-report-output-'))
  try {
    const first = await saveReport(dir, 'report', 'first')
    const second = await saveReport(dir, 'report', 'second')

    assert.equal(path.basename(first), 'report.md')
    assert.equal(path.basename(second), 'report-2.md')
    assert.equal(await readFile(first, 'utf8'), 'first\n')
    assert.equal(await readFile(second, 'utf8'), 'second\n')
    assert.deepEqual((await readdir(dir)).filter(name => name.endsWith('.tmp')), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('save report with replace overwrites the same name and leaves no temp file', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nsolid-report-output-'))
  try {
    const first = await saveReport(dir, 'report', 'first', { replace: true })
    const second = await saveReport(dir, 'report', 'second', { replace: true })

    assert.equal(second, first)
    assert.equal(path.basename(second), 'report.md')
    assert.equal(await readFile(second, 'utf8'), 'second\n')
    assert.deepEqual((await readdir(dir)).sort(), ['report.md'])
    if (process.platform !== 'win32') assert.equal((await stat(second)).mode & 0o777, 0o600)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('save report uses private file and directory modes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nsolid-report-output-'))
  const dir = path.join(root, 'assets')
  try {
    const reportPath = await saveReport(dir, 'report', 'content')
    if (process.platform !== 'win32') assert.equal((await stat(reportPath)).mode & 0o777, 0o600)
    if (process.platform !== 'win32') assert.equal((await stat(dir)).mode & 0o777, 0o700)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('invalid report base names reject without creating a directory', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nsolid-report-output-'))
  try {
    for (const [index, baseName] of ['', 'a/b', 'a\\b', '..'].entries()) {
      const dir = path.join(root, `invalid-${index}`)
      await assert.rejects(
        saveReport(dir, baseName, 'content'),
        /Invalid report base name/
      )
      await assert.rejects(readdir(dir), { code: 'ENOENT' })
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
