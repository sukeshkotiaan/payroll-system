const express = require('express');
const router = express.Router();
const Employee = require('../models/Employee');
const { isLoggedIn, isAccountantOrAdmin } = require('../middleware/auth');
const { mgtFilter, safeError } = require('../middleware/security');
const { logAudit } = require('./security');
const { monthIndex, sessionLabel, loadLeave } = require('../lib/leave');

const MONTHS = ['January','February','March','April','May','June',
  'July','August','September','October','November','December'];
const validPeriod = (month, year) => MONTHS.includes(month) && /^\d{4}$/.test(String(year));

// Accountants only see their own branches and never management staff.
function scope(user) {
  const filter = { isActive: true, ...mgtFilter(user.role) };
  const branches = user.branches || [];
  if (user.role === 'accountant' && branches.length && !branches.includes('all')) filter.location = { $in: branches };
  return filter;
}

router.get('/', isLoggedIn, isAccountantOrAdmin, async (req, res) => {
  try {
    const { month, year } = req.query;
    if (!validPeriod(month, year)) return res.status(400).json({ success: false, message: 'Month and year required' });
    const employees = await Employee.find({ ...scope(req.session.user), isManagement: { $ne: true } }).sort({ ein: 1 }).lean();
    const leave = await loadLeave(employees, month, year);
    const rows = employees.map(e => {
      const session = sessionLabel(monthIndex(month, year), e.section);
      const open = e.leaveOpening && e.leaveOpening.session === session ? e.leaveOpening : {};
      return {
        ein: e.ein, name: e.employeeName, section: e.section, location: e.location,
        dateOfJoining: e.dateOfJoining, fullAttendance: !!e.fullAttendance,
        openingCL: open.cl || 0, openingSL: open.sl || 0,
        ...leave.get(e.ein)
      };
    });
    return res.json({ success: true, rows });
  } catch (err) {
    return res.status(500).json({ success: false, message: safeError(err, 'leave list') });
  }
});

// CL/SL already used this leave year before attendance was kept here.
router.put('/opening', isLoggedIn, isAccountantOrAdmin, async (req, res) => {
  try {
    const { ein, month, year } = req.body;
    const cl = Number(req.body.cl), sl = Number(req.body.sl);
    const ok = (n, max) => n >= 0 && n <= max && Number.isInteger(n * 2);
    if (typeof ein !== 'string' || !validPeriod(month, year) || !ok(cl, 8) || !ok(sl, 5))
      return res.status(400).json({ success: false, message: 'CL must be 0 to 8 and SL 0 to 5, in halves' });
    const user = req.session.user;
    const emp = await Employee.findOne({ ...scope(user), ein }).select('section');
    if (!emp) return res.status(404).json({ success: false, message: 'Employee not found' });
    const session = sessionLabel(monthIndex(month, year), emp.section);
    await Employee.updateOne({ _id: emp._id }, { leaveOpening: { session, cl, sl } });
    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';
    await logAudit(user.id, user.username, user.fullName, user.role,
      'LEAVE_OPENING', `${ein} ${session}: CL used ${cl}, SL used ${sl}`, ip);
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, message: safeError(err, 'leave opening') });
  }
});

module.exports = router;
