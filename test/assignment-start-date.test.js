'use strict';

// Run with: npm test
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  MAX_CHANGES_KEPT,
  parseStartDate,
  applyStartDateChange,
  carryStartDateHistory,
  latestStartDateChange,
} = require('../lib/assignment-start-date');

const NOW = new Date('2026-11-30T01:30:00Z');
const manager = { id: 'staff_isaac', name: 'Isaac', email: 'isaac@example.com', role: 'manager' };

test('parseStartDate takes a UTC calendar day and rejects bad or future dates', () => {
  assert.deepEqual(parseStartDate('2026-11-19', NOW), { iso: '2026-11-19T00:00:00.000Z' });
  assert.deepEqual(parseStartDate(' 2026-11-30 ', NOW), { iso: '2026-11-30T00:00:00.000Z' });
  assert.ok(parseStartDate('2026-12-01', NOW).error, 'future day');
  assert.ok(parseStartDate('2026-02-30', NOW).error, 'not a real day');
  assert.ok(parseStartDate('11/19/2026', NOW).error, 'wrong format');
  assert.ok(parseStartDate('2026-11-19T10:00:00Z', NOW).error, 'time not accepted');
  assert.ok(parseStartDate('1999-12-31', NOW).error, 'too old');
  assert.ok(parseStartDate(undefined, NOW).error);
  assert.ok(parseStartDate(20261119, NOW).error);
});

test('applyStartDateChange moves the date and records who, when, from and to', () => {
  const current = {
    staffId: 'staff_michael',
    name: 'Michael Alvarez',
    email: 'michael@example.com',
    assignedAt: '2026-11-22T14:16:52.000Z',
  };
  const result = applyStartDateChange(current, { startDateIso: '2026-11-19T00:00:00.000Z', by: manager, now: NOW });
  assert.equal(result.error, undefined);
  assert.equal(result.assignedStaff.staffId, 'staff_michael');
  assert.equal(result.assignedStaff.name, 'Michael Alvarez');
  assert.equal(result.assignedStaff.assignedAt, '2026-11-19T00:00:00.000Z');
  assert.deepEqual(result.assignedStaff.assignedAtChanges, [{
    from: '2026-11-22T14:16:52.000Z',
    to: '2026-11-19T00:00:00.000Z',
    byStaffId: 'staff_isaac',
    byName: 'Isaac',
    at: NOW.toISOString(),
  }]);
  assert.equal(result.assignedStaff.originalAssignedAt, '2026-11-22T14:16:52.000Z');
  assert.equal(result.assignedStaff.assignedAtChangeCount, 1);
  // The input is not mutated.
  assert.equal(current.assignedAt, '2026-11-22T14:16:52.000Z');
  assert.equal(current.assignedAtChanges, undefined);
});

test('applyStartDateChange keeps earlier changes newest first and caps the list', () => {
  const older = Array.from({ length: MAX_CHANGES_KEPT }, (_, i) => ({
    from: `2026-01-${String(i + 2).padStart(2, '0')}T00:00:00.000Z`,
    to: `2026-01-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`,
    byStaffId: 'staff_isaac',
    byName: 'Isaac',
    at: '2026-02-01T00:00:00.000Z',
  }));
  const current = { staffId: 's1', assignedAt: '2026-01-01T00:00:00.000Z', assignedAtChanges: older };
  const { assignedStaff } = applyStartDateChange(current, { startDateIso: '2025-12-15T00:00:00.000Z', by: manager, now: NOW });
  assert.equal(assignedStaff.assignedAtChanges.length, MAX_CHANGES_KEPT);
  assert.equal(assignedStaff.assignedAtChanges[0].to, '2025-12-15T00:00:00.000Z');
  assert.equal(assignedStaff.assignedAtChanges[1], older[0]);
  // The trimmed entry's date and the full count survive.
  assert.equal(assignedStaff.assignedAtChangeCount, MAX_CHANGES_KEPT + 1);
  assert.equal(assignedStaff.originalAssignedAt, older[older.length - 1].from);

  const again = applyStartDateChange(assignedStaff, { startDateIso: '2025-12-10T00:00:00.000Z', by: manager, now: NOW }).assignedStaff;
  assert.equal(again.assignedAtChangeCount, MAX_CHANGES_KEPT + 2);
  assert.equal(again.originalAssignedAt, older[older.length - 1].from);
  assert.equal(latestStartDateChange(again).originalFrom, older[older.length - 1].from);
  assert.equal(latestStartDateChange(again).changeCount, MAX_CHANGES_KEPT + 2);
});

test('applyStartDateChange uses the metafield date when assignedAt was never saved', () => {
  const { assignedStaff } = applyStartDateChange(
    { staffId: 's1' },
    { startDateIso: '2026-03-01T00:00:00.000Z', by: manager, now: NOW, fallbackAssignedAt: '2026-04-02T10:00:00Z' },
  );
  assert.equal(assignedStaff.assignedAtChanges[0].from, '2026-04-02T10:00:00Z');
});

test('applyStartDateChange refuses unassigned companies, non-staff and no-op changes', () => {
  const iso = '2026-11-19T00:00:00.000Z';
  assert.equal(applyStartDateChange(null, { startDateIso: iso, by: manager }).status, 409);
  assert.equal(applyStartDateChange({ staffId: 's1' }, { startDateIso: iso, by: null }).status, 403);
  const same = applyStartDateChange({ staffId: 's1', assignedAt: '2026-11-19T00:00:00Z' }, { startDateIso: iso, by: manager });
  assert.equal(same.status, 400);
});

test('carryStartDateHistory keeps history only for a re-save of the same rep', () => {
  const changes = [{ from: 'a', to: 'b', byStaffId: 'staff_isaac', byName: 'Isaac', at: 'c' }];
  const current = {
    staffId: 's1', assignedAt: 'b', assignedAtChanges: changes, originalAssignedAt: 'a', assignedAtChangeCount: 1,
  };
  assert.deepEqual(carryStartDateHistory(current, 's1'), {
    assignedAtChanges: changes, originalAssignedAt: 'a', assignedAtChangeCount: 1,
  });
  assert.deepEqual(carryStartDateHistory(current, 's2'), {});
  assert.deepEqual(carryStartDateHistory(null, 's1'), {});
  assert.deepEqual(carryStartDateHistory({ staffId: 's1' }, 's1'), {});
});

test('latestStartDateChange summarizes the newest change for reports', () => {
  assert.equal(latestStartDateChange(null), null);
  assert.equal(latestStartDateChange({ staffId: 's1', assignedAt: 'x' }), null);
  const summary = latestStartDateChange({
    staffId: 's1',
    assignedAtChanges: [
      { from: '2026-11-20T00:00:00.000Z', to: '2026-11-19T00:00:00.000Z', byStaffId: 'staff_isaac', byName: 'Isaac', at: '2026-11-30T01:00:00Z' },
      { from: '2026-11-22T14:16:52.000Z', to: '2026-11-20T00:00:00.000Z', byStaffId: 'staff_m', byName: 'Mitchell', at: '2026-11-29T01:00:00Z' },
    ],
  });
  assert.deepEqual(summary, {
    from: '2026-11-20T00:00:00.000Z',
    to: '2026-11-19T00:00:00.000Z',
    byStaffId: 'staff_isaac',
    byName: 'Isaac',
    at: '2026-11-30T01:00:00Z',
    originalFrom: '2026-11-22T14:16:52.000Z',
    changeCount: 2,
  });
});
