const test = require('node:test');
const assert = require('node:assert');
const { mergeRecords } = require('../routes/attendance');

const rec = (ein, ...statuses) => ({ ein, days: statuses.map((status, i) => ({ day: i + 1, status })) });
const marks = records => records.map(r => r.ein + ':' + r.days.map(d => d.status || '-').join(','));

test('a stale screen cannot blank or drop what was marked since', () => {
  const stored = [rec('A', 'P', 'A'), rec('B', '', '')];
  const sent = [rec('A', '', '')];                       // loaded before A was marked, without B
  assert.deepStrictEqual(marks(mergeRecords(stored, sent)), ['A:P,A', 'B:-,-']);
});

test('new marks are saved, totals follow the merged days, new employees are added', () => {
  const out = mergeRecords([rec('A', 'P', '')], [rec('A', 'A', 'P'), rec('C', 'P')]);
  assert.deepStrictEqual(marks(out), ['A:A,P', 'C:P']);
  assert.strictEqual(out[0].absent, 1);
  assert.strictEqual(out[0].presentDays, 1);
});
