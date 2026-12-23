const test = require('node:test');
const assert = require('node:assert');
const Loan = require('../models/Loan');
const Arrear = require('../models/Arrear');
const { releasePayrollLinks } = require('../lib/payrollLinks');

test('releasing a payroll restores its EMI only, and frees its arrears', async t => {
  const loan = {
    totalPaid: 2000, outstandingBalance: 0, status: 'Closed', markModified() {}, async save() {},
    schedule: [
      { status: 'Paid', paidInPayrollId: 'other', emiAmount: 1000 },
      { status: 'Paid', paidInPayrollId: 'gone', emiAmount: 1000 }
    ]
  };
  t.mock.method(Loan, 'find', async () => [loan]);
  const arrears = t.mock.method(Arrear, 'updateMany', async () => {});
  await releasePayrollLinks('gone');
  assert.deepStrictEqual([loan.totalPaid, loan.outstandingBalance, loan.status], [1000, 1000, 'Active']);
  assert.deepStrictEqual(loan.schedule.map(s => s.status), ['Paid', 'Pending']);
  assert.deepStrictEqual(arrears.mock.calls[0].arguments[0], { payrollId: 'gone' });
});
