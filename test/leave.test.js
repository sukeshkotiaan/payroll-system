const test = require('node:test');
const assert = require('node:assert');
const { monthIndex, computeLeave, applyLeave } = require('../lib/leave');

const old = { section: 'State', dateOfJoining: '2020-06-01' };
const days = list => list.map((status, i) => ({ day: i + 1, status }));
const run = (emp, months, month, year) => computeLeave(emp,
  new Map(Object.entries(months).map(([k, v]) => {
    const [m, y] = k.split(' ');
    return [monthIndex(m, y), days(v)];
  })), monthIndex(month, year));

test('half day uses 0.5 CL, or half a day of pay when none is left', () => {
  const r = run(old, { 'July 2026': ['HD'] }, 'July', 2026);
  assert.deepStrictEqual([r.lop, r.clUsed, r.presentDelta], [0, 0.5, 0.5]);
  const none = run({ ...old, leaveOpening: { session: '2026-27', cl: 8 } }, { 'July 2026': ['HD'] }, 'July', 2026);
  assert.deepStrictEqual([none.lop, none.presentDelta], [0.5, 0]);
});

test('at most 2 CL a month', () => {
  const r = run(old, { 'July 2026': ['CL', 'CL', 'CL'] }, 'July', 2026);
  assert.deepStrictEqual([r.lop, r.clUsed, r.presentDelta], [1, 2, -1]);
});

test('8 CL and 5 SL a year, fresh again in June', () => {
  const months = {};
  for (const m of ['June', 'July', 'August', 'September']) months[m + ' 2026'] = ['CL', 'CL', 'SL'];
  months['October 2026'] = ['CL', 'SL', 'SL'];
  const oct = run(old, months, 'October', 2026);
  assert.deepStrictEqual([oct.lop, oct.clLeft, oct.slLeft], [2, 0, 0]);
  months['June 2027'] = ['CL'];
  assert.strictEqual(run(old, months, 'June', 2027).lop, 0);
});

test('State joiner: nothing in probation, then 1 CL a month up to 4, no SL', () => {
  const emp = { section: 'State', dateOfJoining: '2026-06-01' };
  assert.strictEqual(run(emp, { 'August 2026': ['CL'] }, 'August', 2026).lop, 1);
  const sep = run(emp, { 'September 2026': ['CL', 'CL', 'SL'] }, 'September', 2026);
  assert.deepStrictEqual([sep.lop, sep.clAllowed, sep.slAllowed], [2, 1, 0]);
  assert.strictEqual(run(emp, {}, 'May', 2027).clAllowed, 4);
  assert.strictEqual(run(emp, {}, 'June', 2027).clAllowed, 8);
});

test('State joiner after Diwali starts next session', () => {
  const emp = { section: 'State', dateOfJoining: '2026-11-15' };
  assert.strictEqual(run(emp, {}, 'April', 2027).clAllowed, 0);
  assert.strictEqual(run(emp, {}, 'June', 2027).clAllowed, 8);
});

test('Global first year: 4 CL in all, even across two sessions', () => {
  const emp = { section: 'Global', dateOfJoining: '2027-01-01' };
  const months = { 'January 2027': ['CL'], 'March 2027': ['CL', 'CL'], 'June 2027': ['CL', 'CL'] };
  const jun = run(emp, months, 'June', 2027);
  assert.deepStrictEqual([jun.lop, jun.clLeft, jun.slAllowed], [1, 0, 0]);
  assert.strictEqual(run(emp, months, 'January', 2028).clAllowed, 8);
});

test('unpaid leave is added to absences', () => {
  const r = applyLeave({ lopDays: 1, presentDays: 20, payableDays: 25 }, { lop: 1, presentDelta: -1 });
  assert.deepStrictEqual([r.lopDays, r.presentDays, r.payableDays], [2, 19, 24]);
});
