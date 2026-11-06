// report-output.cjs — Timestamping and atomic report saves shared by skills.
// Synced into skills by packages/core/scripts/sync-shared-skill-assets.mjs;
// edit skill-assets/, not the copies.

'use strict'

const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

function reportTimestamp (now) {
  const date = now instanceof Date ? now : new Date(now)
  if (Number.isNaN(date.getTime())) throw new Error('Invalid report timestamp')
  return date.toISOString().replace(/[:.]/g, '-')
}

function isValidBaseName (baseName) {
  return typeof baseName === 'string' &&
    baseName.length > 0 &&
    !baseName.includes('/') &&
    !baseName.includes('\\') &&
    !baseName.includes('..')
}

// Saves `markdown` as <dir>/<baseName>.md through a temporary file, so a reader never sees half a
// report. By default it never overwrites: a name that exists gets -2, -3 and so on. With
// `{ replace: true }` it replaces <baseName>.md atomically, for a report that belongs to one run and
// is rendered again, such as an audit whose live tier finished after the first render.
async function saveReport (dir, baseName, markdown, options = {}) {
  if (!isValidBaseName(baseName)) throw new Error('Invalid report base name')

  const reportDir = path.resolve(dir)
  const contents = markdown.endsWith('\n') ? markdown : `${markdown}\n`
  const tempPath = path.join(reportDir, `.${baseName}-${process.pid}-${crypto.randomUUID()}.tmp`)

  await fs.promises.mkdir(reportDir, { recursive: true, mode: 0o700 })
  try {
    await fs.promises.writeFile(tempPath, contents, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    if (options && options.replace === true) {
      const reportPath = path.join(reportDir, `${baseName}.md`)
      await fs.promises.rename(tempPath, reportPath)
      return reportPath
    }
    for (let collision = 0; ; collision++) {
      const suffix = collision === 0 ? '' : `-${collision + 1}`
      const reportPath = path.join(reportDir, `${baseName}${suffix}.md`)
      try {
        await fs.promises.link(tempPath, reportPath)
        return reportPath
      } catch (error) {
        if (!error || error.code !== 'EEXIST') throw error
      }
    }
  } finally {
    await fs.promises.unlink(tempPath).catch(error => {
      if (!error || error.code !== 'ENOENT') throw error
    })
  }
}

module.exports = { reportTimestamp, saveReport }
