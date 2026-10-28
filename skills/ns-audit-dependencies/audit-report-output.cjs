'use strict'

const path = require('path')
const { reportTimestamp, saveReport } = require('./report-output.cjs')
const { renderAuditReport, renderAuditSummary, validateAuditSummary } = require('./render-audit-report.cjs')

const RETRYABLE_TRANSPORT_REASONS = new Set(['network', 'rate-limit', 'server', 'timeout'])

function auditOutputError (code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function allPackagesUncheckedFor (summary, allowedReasons) {
  return summary.packages.total > 0 &&
    summary.packages.checked === 0 &&
    summary.packages.unchecked === summary.packages.total &&
    summary.uncheckedPackages.every(pkg => allowedReasons.has(pkg.reason))
}

function assertPublishableAuditSummary (summary) {
  validateAuditSummary(summary)
  if (allPackagesUncheckedFor(summary, RETRYABLE_TRANSPORT_REASONS)) {
    const reasons = Array.from(new Set(summary.uncheckedPackages.map(pkg => pkg.reason))).sort()
    throw auditOutputError(
      'AUDIT_REPORT_RETRY_REQUIRED',
      `All ${summary.packages.total} package versions were unchecked due to retryable transport failures (${reasons.join(', ')}); no report was saved.`
    )
  }
  if (allPackagesUncheckedFor(summary, new Set(['authentication']))) {
    throw auditOutputError(
      'AUDIT_REPORT_AUTHENTICATION_REQUIRED',
      `All ${summary.packages.total} package versions were unchecked because NCM authentication failed; no report was saved.`
    )
  }
}

async function saveAuditReport (projectDir, markdown, options = {}) {
  return saveReport(
    path.resolve(projectDir, '.nsolid', 'assets'),
    `dependency-audit-${reportTimestamp(options.now || new Date())}`,
    markdown
  )
}

async function createSavedAuditOutput (summary, projectDir, options = {}) {
  assertPublishableAuditSummary(summary)
  const report = `${renderAuditReport(summary)}\n`
  const reportPath = await saveAuditReport(projectDir, report, options)
  const executiveSummary = `${renderAuditSummary(summary, reportPath)}\n`
  return { executiveSummary, report, reportPath }
}

module.exports = { assertPublishableAuditSummary, createSavedAuditOutput, reportTimestamp, saveAuditReport }
