'use strict';

// Manager-only change of a rep's commission start date (Isaac, 2026-11-29).
//
// Commission credit counts only orders placed on/after `assignedAt` in the
// company's `clnf.assigned_staff` metafield, and assigning a rep always stamps
// "now". When a rep is assigned a few days after an order they earned (e.g. a
// new account that ordered before anyone was assigned), a manager can move
// that start date. Every change is kept on the same metafield as an audit
// entry (who, when, old date, new date) and shown on the commission report.
//
// Pure helpers only (no Shopify, no Express) so they can be unit tested.

const MAX_CHANGES_KEPT = 20;

// Dates in this app are UTC calendar days (see docs/REPORTING_API.md), so a
// picked day counts every order from 00:00 UTC on that day.
function parseStartDate(input, now = new Date()) {
  const value = typeof input === 'string' ? input.trim() : '';
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) {
    return { error: 'Pick a start date (YYYY-MM-DD).' };
  }
  const [, y, m, d] = match.map(Number);
  const date = new Date(Date.UTC(y, m - 1, d, 0, 0, 0, 0));
  if (
    Number.isNaN(date.getTime())
    || date.getUTCFullYear() !== y
    || date.getUTCMonth() !== m - 1
    || date.getUTCDate() !== d
  ) {
    return { error: 'That is not a real date.' };
  }
  if (y < 2000) {
    return { error: 'Pick a date after 2000.' };
  }
  if (date.getTime() > now.getTime()) {
    return { error: 'The start date cannot be in the future.' };
  }
  return { iso: date.toISOString() };
}

function sameInstant(a, b) {
  if (!a || !b) return false;
  const ta = new Date(a).getTime();
  const tb = new Date(b).getTime();
  return Number.isFinite(ta) && ta === tb;
}

// Returns the new metafield value. `fallbackAssignedAt` covers assignments
// saved before `assignedAt` existed (the app falls back to the metafield's
// updatedAt for those, so the audit "from" does the same).
function applyStartDateChange(current, { startDateIso, by, now = new Date(), fallbackAssignedAt = null }) {
  if (!current?.staffId) {
    return { error: 'This company has no rep assigned.', status: 409 };
  }
  if (!by?.id) {
    return { error: 'Only staff can change a start date.', status: 403 };
  }
  const from = current.assignedAt || fallbackAssignedAt || null;
  if (sameInstant(from, startDateIso)) {
    return { error: 'That is already the start date.', status: 400 };
  }
  const change = {
    from,
    to: startDateIso,
    byStaffId: by.id,
    byName: by.name || by.email || 'Unknown',
    at: now.toISOString(),
  };
  const previous = Array.isArray(current.assignedAtChanges) ? current.assignedAtChanges : [];
  const priorCount = Math.max(Number(current.assignedAtChangeCount) || 0, previous.length);
  return {
    assignedStaff: {
      ...current,
      assignedAt: startDateIso,
      // Kept outside the trimmed list so "was X" and the count stay right
      // after more than MAX_CHANGES_KEPT changes.
      originalAssignedAt: priorCount > 0
        ? (current.originalAssignedAt || previous[previous.length - 1]?.from || null)
        : from,
      assignedAtChangeCount: priorCount + 1,
      assignedAtChanges: [change, ...previous].slice(0, MAX_CHANGES_KEPT),
    },
  };
}

// The assignment endpoint rebuilds the metafield on every save. A re-save of
// the same rep keeps its start date, so it must keep that date's audit trail
// too; a different rep starts a fresh clock with no history. Returns the
// fields to copy onto the new value (empty object when there are none).
function carryStartDateHistory(current, staffId) {
  if (!current || current.staffId !== staffId) return {};
  const changes = Array.isArray(current.assignedAtChanges) ? current.assignedAtChanges : [];
  if (!changes.length) return {};
  const carried = { assignedAtChanges: changes };
  if (current.originalAssignedAt !== undefined) carried.originalAssignedAt = current.originalAssignedAt;
  if (current.assignedAtChangeCount !== undefined) carried.assignedAtChangeCount = current.assignedAtChangeCount;
  return carried;
}

// Latest change, shaped for reports (null when the date was never changed).
function latestStartDateChange(assigned) {
  const list = Array.isArray(assigned?.assignedAtChanges) ? assigned.assignedAtChanges : [];
  const latest = list[0];
  if (!latest) return null;
  return {
    from: latest.from || null,
    to: latest.to || null,
    byStaffId: latest.byStaffId || null,
    byName: latest.byName || null,
    at: latest.at || null,
    // The date before any manager change, for "was X" on the report.
    originalFrom: assigned.originalAssignedAt || list[list.length - 1]?.from || null,
    changeCount: Math.max(Number(assigned.assignedAtChangeCount) || 0, list.length),
  };
}

module.exports = {
  MAX_CHANGES_KEPT,
  parseStartDate,
  applyStartDateChange,
  carryStartDateHistory,
  latestStartDateChange,
};
