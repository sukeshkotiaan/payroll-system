const Loan = require('../models/Loan');
const Arrear = require('../models/Arrear');

// Undo what processing a payroll marked: loan EMIs go back to Pending and arrears
// become unpulled. Used before reprocessing and when a payroll is deleted.
async function releasePayrollLinks(payrollId) {
  const loans = await Loan.find({ 'schedule.paidInPayrollId': payrollId });
  for (const loan of loans) {
    for (const item of loan.schedule) {
      if (item.status !== 'Paid' || String(item.paidInPayrollId) !== String(payrollId)) continue;
      item.status = 'Pending';
      item.paidInPayrollId = null;
      loan.totalPaid = Math.max(0, parseFloat((loan.totalPaid - item.emiAmount).toFixed(2)));
      loan.outstandingBalance = parseFloat((loan.outstandingBalance + item.emiAmount).toFixed(2));
      if (loan.status === 'Closed') loan.status = 'Active';
    }
    loan.markModified('schedule');
    await loan.save();
  }
  await Arrear.updateMany({ payrollId }, { pulledToPayroll: false, payrollId: null });
}

module.exports = { releasePayrollLinks };
