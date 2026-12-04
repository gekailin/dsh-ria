// Reflection schedule spec + diff.
//
// The reflection settings are the source of truth for cadence/time/weekday, but
// DSH owns the schedule entry. ensureReflectionSchedule used to short-circuit on
// an unchanged prompt and never rewrite the timing, so changing
// settings.reflection.time (23:40 -> 06:40) left the stored RRULE/DTSTART at the
// old value and the timer never fired. These helpers keep the comparison in one
// place and make it testable without a host.

import { reflectionRrule } from '../settings/normalize.ts'

export const REFLECTION_SCHEDULE_TITLE = 'Ria: 定期反思'

/** Build what the schedule entry must contain for these settings. */
export function buildReflectionScheduleSpec(settings, prompt, at = Date.now()) {
  const rrule = reflectionRrule(settings, at)
  return {
    title: REFLECTION_SCHEDULE_TITLE,
    prompt,
    kind: 'rrule',
    rrule,
    active: true,
    timing: { kind: 'rrule', rrule },
  }
}

/**
 * Compare one stored entry against the spec. Only descriptive fields and timing
 * participate; target/status are owned by the host and the user.
 * @param {object} item - one schedule list entry (flattened record).
 * @param {object} spec - buildReflectionScheduleSpec() output.
 */
export function diffReflectionSchedule(item, spec) {
  const fields = []
  if (!item || !spec) return { changed: false, fields }
  if (String(item.prompt || '') !== String(spec.prompt || '')) fields.push('prompt')
  // Some host projections omit `kind`; only a present, different kind matters.
  if (item.kind !== undefined && item.kind !== null && String(item.kind) !== String(spec.kind || 'rrule')) fields.push('kind')
  // RRULE carries cadence, weekday and the time-of-day DTSTART, so comparing the
  // built rrule covers every timing field the settings derive.
  if (String(item.rrule || '') !== String(spec.rrule || '')) fields.push('timing')
  // A rule can be in sync while the host entry is paused. This is distinct from
  // a timing/prompt change: enable it with active:true alone.
  if (item.active === false) fields.push('active')
  return { changed: fields.length > 0, fields }
}

/**
 * Decide whether the settings may overwrite the stored entry.
 *
 * "Whoever changed last wins": the settings block only wins when it was edited
 * after the stored entry was last changed (and after our last sync). A schedule
 * entry edited later than both (a human pausing it, or a manual timing edit) is
 * left alone and reported as skipped-user-override.
 *
 * Timestamps come from reflection state: settingsUpdatedAt is written by
 * applyReflectionSettings when the reflection settings actually change, and
 * scheduleSyncedAt is written after every successful create/update.
 */
export function decideReflectionScheduleSync({ item, spec, state, settingsChangedAt = 0, at = Date.now() }: Record<string, any> = {}) {
  const diff = diffReflectionSchedule(item, spec)
  if (!item) return { action: 'create', fields: diff.fields, reason: 'missing' }
  if (!diff.changed) return { action: 'none', fields: [], reason: 'in-sync' }
  const scheduleChangedAt = Number.isFinite(Date.parse(item.updatedAt)) ? Date.parse(item.updatedAt) : 0
  const syncedAt = Number.isFinite(Number(state && state.scheduleSyncedAt)) ? Number(state.scheduleSyncedAt) : 0
  const settingsAt = Number.isFinite(Number(settingsChangedAt)) ? Number(settingsChangedAt) : 0
  // No recorded stamp on either side (state written by an older build): the
  // settings are authoritative so the reported bug can heal on the next run.
  const known = syncedAt > 0 || settingsAt > 0
  // An edit that lands in the same millisecond as our own sync is still an edit:
  // treating that tie as "settings newer" made a user override depend on clock
  // granularity (and made the regression test flaky). Ties go to the entry.
  const editedSinceSync = syncedAt > 0 ? scheduleChangedAt >= syncedAt : scheduleChangedAt > 0
  if (known && editedSinceSync && scheduleChangedAt > settingsAt) {
    return { action: 'skip-user-override', fields: diff.fields, reason: 'schedule-changed-after-settings' }
  }
  return { action: 'update', fields: diff.fields, reason: 'settings-newer' }
}
