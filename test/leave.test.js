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

test('State joiner from 1 December starts next session; November still counts', () => {
  const dec = { section: 'State', dateOfJoining: '2026-12-01' };
  assert.strictEqual(run(dec, {}, 'April', 2027).clAllowed, 0);
  assert.strictEqual(run(dec, {}, 'June', 2027).clAllowed, 8);
  assert.strictEqual(run({ section: 'State', dateOfJoining: '2026-11-30' }, {}, 'May', 2027).clAllowed, 3);
});

test('2.5 days away with 2 CL: CL covers 2, half a day is unpaid', () => {
  const r = run(old, { 'July 2026': ['A', 'A', 'HD'] }, 'July', 2026);
  assert.deepStrictEqual([r.lop, r.clUsed, r.absentCovered, r.adjust, r.presentDelta], [0.5, 2, 2, -1.5, 2]);
  const paid = applyLeave({ lopDays: 2, presentDays: 28.5, payableDays: 28.5 }, r);
  assert.deepStrictEqual([paid.lopDays, paid.presentDays], [0.5, 30.5]);
});

test('Global leave year starts in April, State in June', () => {
  const used = { 'March 2027': ['CL', 'CL'] };
  assert.strictEqual(run({ ...old, section: 'Global' }, used, 'April', 2027).clLeft, 8);
  assert.strictEqual(run(old, used, 'April', 2027).clLeft, 6);
});

test('Global first year: 4 CL in all, even across two sessions', () => {
  const emp = { section: 'Global', dateOfJoining: '2027-01-01' };
  const months = { 'January 2027': ['CL'], 'March 2027': ['CL', 'CL'], 'June 2027': ['CL', 'CL'] };
  const jun = run(emp, months, 'June', 2027);
  assert.deepStrictEqual([jun.lop, jun.clLeft, jun.slAllowed], [1, 0, 0]);
  assert.strictEqual(run(emp, months, 'January', 2028).clAllowed, 8);
});

test('unpaid leave is added to absences', () => {
  const r = applyLeave({ lopDays: 1, presentDays: 20, payableDays: 25 }, { adjust: 1, presentDelta: -1 });
  assert.deepStrictEqual([r.lopDays, r.presentDays, r.payableDays], [2, 19, 24]);
});

test('absences before the joining date are unpaid and use no CL', () => {
  const emp = { section: 'Global', dateOfJoining: '2026-07-04' };
  const r = run(emp, { 'July 2026': ['A', 'A', 'A', 'A'] }, 'July', 2026);
  // days 1-3 are before joining; day 4 is the first day of work and can use CL
  assert.deepStrictEqual([r.lop, r.clUsed, r.adjust], [3, 1, -1]);
});
