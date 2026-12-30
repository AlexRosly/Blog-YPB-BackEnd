'use strict';

// Only constants defined by the worker may survive a journal projection.
const stages = new Set(['processing', 'source', 'writer', 'facts', 'review', 'publication', 'preflight', 'selection', 'editor']);
const technical = new Set(['blocked_source', 'cached', 'source_unavailable', 'circuit_breaker', 'configuration', 'processing_error', 'model_incomplete', 'model_timeout',
  'model_transport', 'review_incomplete', 'source_fetch', 'source_heading', 'source_layout',
  'source_multiple', 'source_table', 'source_timetable', 'invalid_copy']);
const editorial = new Set(['outside_window', 'invalid_notice', 'already_covered', 'editor_review', 'source_url', 'source_category', 'source_changed', 'source_stale', 'source_short',
  'source_long', 'risk', 'unsafe', 'no_trip_detail', 'duplicate_body', 'writer_declined', 'copied',
  'fact_mismatch', 'unsupported', 'conflict', 'duplicate', 'weak', 'review_conflict', 'evidence_count',
  'evidence_invalid', 'publication_check']);
const other = new Set(['manual', 'existing_draft', 'withdrawn', 'already_published', 'dismissed', 'processing', 'not_observed', 'started', 'published', 'ready', 'job_changed', 'quota', 'no_report']);
function kindOf(code) {
  if (technical.has(code) || (typeof code === 'string' && /^(?:source_http_[3-5]|model_http_[45])\d\d$/.test(code))) return 'technical';
  return editorial.has(code) ? 'editorial' : 'unknown';
}
function safeCode(code) { return other.has(code) || kindOf(code) !== 'unknown' ? code : 'unknown'; }
function safeStage(stage) { return stages.has(stage) ? stage : 'unknown'; }

const actions = new Set(['editor_review', 'check_next_scan', 'retry_once', 'verify_duplicate', 'wait_for_slot',
  'inspect_worker', 'none', 'wait_for_result']);
function nextFor(code, retry = false) {
  if (retry) return 'retry_once';
  if (['ready','editor_review','manual','existing_draft','risk'].includes(code)) return 'editor_review';
  if (['already_published','outside_window','published','dismissed','withdrawn'].includes(code)) return 'none';
  if (['duplicate','duplicate_body','already_covered','publication_check'].includes(code)) return 'verify_duplicate';
  if (['blocked_source','cached','source_unavailable','source_stale'].includes(code)) return 'check_next_scan';
  if (code === 'quota') return 'wait_for_slot';
  if (code === 'started') return 'wait_for_result';
  return kindOf(code) === 'technical' || ['unknown','not_observed','processing'].includes(code) ? 'inspect_worker' : 'editor_review';
}
function safeNext(next, code) { return actions.has(next) ? next : nextFor(code); }

module.exports = { safeCode, safeStage, kindOf, nextFor, safeNext };
