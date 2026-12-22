const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const Payroll = require('../models/Payroll');
const Attendance = require('../models/Attendance');
const Employee = require('../models/Employee');
const Settings = require('../models/Settings');
const { isLoggedIn, isAdmin, notSupervisor } = require('../middleware/auth');
const { getMgtEins } = require('../middleware/security');
const { logAudit } = require('./security');
const { getSettings } = require('../lib/settingsCache');
const Arrear = require('../models/Arrear');
const TDS = require('../models/TDS');
const Loan = require('../models/Loan');
const Appraisal = require('../models/Appraisal');
const { safeError } = require('../middleware/security');
const { loadLeave, applyLeave } = require('../lib/leave');

const MONTHS = ['January','February','March','April','May','June',
  'July','August','September','October','November','December'];

function getFYForMonth(month, year) {
  const monthIdx = MONTHS.indexOf(month);
  const y = parseInt(year);
  // FY runs June (index 5) to May - if month is June or later, FY starts this year
  const fyStart = monthIdx >= 5 ? y : y - 1;
  return fyStart + '-' + String(fyStart + 1).slice(2);
}

// "2025-26" → "2024-25"
function getPrevFY(fy) {
  const start = parseInt(fy.split('-')[0]);
  return (start - 1) + '-' + String(start).slice(2);
}

// Builds an appraisal map for (location, section, profile) for the given FY,
// automatically carrying forward the previous FY's salary for employees who
// have no current-FY appraisal yet.
// Returns { appraisalMap, carriedForwardEINs }
async function buildAppraisalMap(location, section, profile, currentFY, employees) {
  // 1. Fetch current FY appraisals
  const appraisals = await Appraisal.find({ location, section, profile, financialYear: currentFY });
  const appraisalMap = {};
  appraisals.forEach(a => { appraisalMap[a.ein] = a.toObject ? a.toObject() : a; });

  // 2. Find which employees have no valid current-FY salary
  const needCarry = employees.filter(emp => {
    const ap = appraisalMap[emp.ein];
    return !ap || !(ap.monthlySalary > 0);
  });

  const carriedForwardEINs = new Set();

  if (needCarry.length > 0) {
    const prevFY = getPrevFY(currentFY);
    const prevAppraisals = await Appraisal.find({
      location, section, profile, financialYear: prevFY,
      ein: { $in: needCarry.map(e => e.ein) }
    });
    prevAppraisals.forEach(a => {
      const obj = a.toObject ? a.toObject() : a;
      if (obj.monthlySalary > 0) {
        // Mark as carry-forward so the caller can note it in remarks
        appraisalMap[obj.ein] = { ...obj, _carriedForward: true, _fromFY: prevFY };
        carriedForwardEINs.add(obj.ein);
      }
    });
  }

  return { appraisalMap, carriedForwardEINs };
}

function getGroupName(section, location, profile) {
  if (section === 'State') return 'Xaviers ' + location + ' (' + profile + ')';
  if (section === 'Global' && profile === 'Teaching') return 'Global Teaching';
  if (section === 'Global' && profile === 'Non-Teaching') return 'Global Non-Teaching';
  return section + ' ' + location + ' ' + profile;
}

function getPT(grossSalary, gender, month, rules) {
  if (!rules.ptApplicable || rules.ptApplicable === 'No') return 0;
  const allSlabs = rules.ptSlabs || [];
  // A slab with no gender set applies to ALL employees.
  // A slab with an explicit gender applies only to that gender.
  const genderKey = gender === 'Female' ? 'Female' : 'Male';
  const slabs = allSlabs.filter(s => !s.gender || s.gender === genderKey);

  let matchedAmount = 0;
  for (const slab of slabs) {
    if (grossSalary >= slab.min && grossSalary <= slab.max) { matchedAmount = slab.amount; break; }
  }

  // February override only applies if PT is actually due that month
  const isFebruary = month === 'February';
  if (isFebruary && matchedAmount > 0 && rules.februaryPT) return rules.februaryPT;

  return matchedAmount;
}

// Build calculation rules for a location.
// Prefers locationSettings[location].currentRules; falls back to the
// global top-level fields that were saved before locationSettings was introduced.
function getRules(settings, location) {
  if (!settings) return {};
  const locEntry = (settings.locationSettings || []).find(ls => ls.location === location);
  if (locEntry && locEntry.currentRules) return locEntry.currentRules;
  // ── Global-settings fallback ──────────────────────────────────────────────
  return {
    basicPercent:     settings.basicPercent     || 76.923,
    hraPercent:       settings.hraPercent       || 23.077,
    pfRate:           settings.pfRate           || 12,
    pfCap:            settings.pfCap            || 1800,
    pfAgeExemption:   settings.pfAgeExemption   || 'Yes',
    pfAgeLimit:       settings.pfAgeLimit       || 58,
    esicApplicable:   settings.esicRate         ? 'Yes' : 'No',
    esicEmployeeRate: settings.esicRate         || 0.75,
    esicSalaryLimit:  settings.esicLimit        || 21000,
    ptApplicable:     (settings.ptSlabs && settings.ptSlabs.length > 0) ? 'Yes' : 'No',
    ptSlabs:          settings.ptSlabs          || [],
    februaryPT:       settings.februaryPT       || 300,
    lopBase:          settings.lopBase          || 'total_salary',
    lopDivisor:       settings.lopDivisor       || 'actual_days_in_month',
  };
}

function calculatePayroll(emp, attendance, rules, month) {
  const monthlySalary = emp.monthlySalary || 0;
  const daysInMonth = attendance.daysInMonth || 30;
  const lopDays = attendance.lopDays || 0;
  const presentDays = attendance.presentDays || 0;
  const payableDays = attendance.payableDays || 0;
  const otHours = attendance.otHours || 0;

  // LOP calculation
  const lopBase = rules.lopBase === 'basic_only' ?
    (monthlySalary * (rules.basicPercent || 76.923) / 100) : monthlySalary;
  const divisor = rules.lopDivisor === 'fixed_26' ? 26 :
    rules.lopDivisor === 'fixed_30' ? 30 : daysInMonth;
  const lopDeduction = parseFloat((lopBase / divisor * lopDays).toFixed(2));

  // Gross salary
  const grossSalary = parseFloat((monthlySalary - lopDeduction).toFixed(2));

  // Basic and HRA
  const basicPct = rules.basicPercent || 76.923;
  const hraPct = rules.hraPercent || 23.077;
  const basic = parseFloat((grossSalary * basicPct / 100).toFixed(2));
  const hra = parseFloat((grossSalary * hraPct / 100).toFixed(2));

  // PF
  let pfDeduction = 0;
  if (emp.pfApplicable) {
    const pfRate = rules.pfRate || 12;
    const pfCap = rules.pfCap || 1800;
    const pfAge = rules.pfAgeLimit || 58;
    const pfAgeExempt = rules.pfAgeExemption === 'Yes';
    let ageExempt = false;
    if (pfAgeExempt && emp.dateOfBirth) {
      // Use exact birthdate — year subtraction can be off by up to 11 months
      const dob = new Date(emp.dateOfBirth);
      const retirementDate = new Date(dob);
      retirementDate.setFullYear(retirementDate.getFullYear() + pfAge);
      if (new Date() >= retirementDate) ageExempt = true;
    }
    if (!ageExempt) {
      pfDeduction = Math.min(parseFloat((basic * pfRate / 100).toFixed(2)), pfCap);
    }
  }

  // PT
  let ptDeduction = 0;
  if (emp.ptApplicable) {
    ptDeduction = getPT(grossSalary, emp.gender, month, rules);
  }

  // ESIC — Code on Social Security 2020
  // Wage = Basic + DA + Retaining Allowance (DA/RA not tracked separately here, so wage = basic)
  // 50% rule: if excluded allowances (HRA etc.) exceed 50% of gross remuneration,
  //           the excess is added back to wages.
  let esicDeduction = 0;
  if (emp.esicApplicable && rules.esicApplicable === 'Yes') {
    const esicLimit = rules.esicSalaryLimit || 21000;
    const excludedAllowances = hra; // HRA is the excluded component in this system
    const excess50 = Math.max(0, excludedAllowances - grossSalary * 0.5);
    const esicWage = parseFloat((basic + excess50).toFixed(2));
    if (esicWage <= esicLimit) {
      const esicRate = rules.esicEmployeeRate || 0.75;
      esicDeduction = parseFloat((esicWage * esicRate / 100).toFixed(2));
    }
  }

  // OT amount (basic / 26 / 8 * OT hours * 2)
  const otAmount = otHours > 0 ?
    parseFloat((basic / 26 / 8 * otHours * 2).toFixed(2)) : 0;

  const totalDeductions = parseFloat(
    (pfDeduction + ptDeduction + esicDeduction).toFixed(2)
  );
  const netSalary = parseFloat(
    (grossSalary - totalDeductions + otAmount).toFixed(2)
  );

  return {
    monthlySalary, daysInMonth, presentDays, lopDays, payableDays,
    lopDeduction, grossSalary, basic, hra,
    pfDeduction, ptDeduction, esicDeduction,
    tdsDeduction: 0, tdsType: 'none', tdsPercent: 0,
    arrear: 0, advance: 0, otHours, otAmount,
    totalDeductions, netSalary
  };
}

// GET all payroll records
router.get('/', isLoggedIn, notSupervisor, async (req, res) => {
  try {
    let filter = {};
    if (req.query.month) filter.month = req.query.month;
    if (req.query.year) filter.year = parseInt(req.query.year);
    if (req.query.location) filter.location = req.query.location;
    if (req.query.status) filter.status = req.query.status;

    const user = req.session.user;
    const isAccountant = user.role === 'accountant';

    if (isAccountant) {
      // For accountants: exclude management payroll docs entirely, then strip any remaining mgt rows
      const mgtEins = await getMgtEins();
      const docs = await Payroll.find({ ...filter, isManagementPayroll: { $ne: true } }).sort({ year: -1, month: -1 });
      const records = docs.map(p => {
        const obj = p.toObject();
        const nonMgt = obj.records.filter(r => !mgtEins.has(r.ein));
        return {
          _id: obj._id, groupName: obj.groupName, month: obj.month, year: obj.year,
          location: obj.location, section: obj.section, profile: obj.profile,
          status: obj.status, processedBy: obj.processedBy,
          employeeCount: nonMgt.length,
          totalGross: parseFloat(nonMgt.reduce((s, r) => s + (r.grossSalary || 0), 0).toFixed(2)),
          totalNet:   parseFloat(nonMgt.reduce((s, r) => s + (r.netSalary   || 0), 0).toFixed(2))
        };
      });
      return res.json({ success: true, records });
    }

    const records = await Payroll.find({ ...filter, isManagementPayroll: { $ne: true } })
      .select('-records')
      .sort({ year: -1, month: -1 });
    return res.json({ success: true, records });
  } catch (err) {
    return res.status(500).json({ success: false, message: safeError(err, 'payroll list') });
  }
});

// GET month overview — all groups + attendance + payroll status for a given month
router.get('/month-overview', isLoggedIn, notSupervisor, async (req, res) => {
  try {
    const { month, year } = req.query;
    if (!month || !year) return res.status(400).json({ success: false, message: 'month and year required' });
    const yr = parseInt(year);

    // Derive valid groups from active non-management employees
    const groups = await Employee.aggregate([
      { $match: { isActive: true, isManagement: { $ne: true } } },
      { $group: { _id: { location: '$location', section: '$section', profile: '$profile' }, empCount: { $sum: 1 } } },
      { $sort: { '_id.section': 1, '_id.location': 1, '_id.profile': 1 } }
    ]);

    const payrolls = await Payroll.find({ month, year: yr }).select('-records');
    const attendances = await Attendance.find({ month, year: yr }).select('location section profile status submittedAt');

    const payrollMap = {}, attendanceMap = {};
    payrolls.forEach(p => { payrollMap[`${p.location}|${p.section}|${p.profile}`] = p; });
    attendances.forEach(a => { attendanceMap[`${a.location}|${a.section}|${a.profile}`] = a; });

    const result = groups.map(g => {
      const { location, section, profile } = g._id;
      const key = `${location}|${section}|${profile}`;
      const p = payrollMap[key] || null;
      const a = attendanceMap[key] || null;
      return {
        location, section, profile,
        groupName: getGroupName(section, location, profile),
        empCount: g.empCount,
        attendance: a ? { status: a.status, submittedAt: a.submittedAt } : null,
        payroll: p ? {
          _id: p._id, status: p.status,
          totalGross: p.totalGross, totalNet: p.totalNet,
          employeeCount: p.employeeCount, processedBy: p.processedBy
        } : null
      };
    });

    return res.json({ success: true, groups: result, month, year: yr });
  } catch (err) {
    return res.status(500).json({ success: false, message: safeError(err, 'payroll month-overview') });
  }
});

// GET single payroll
router.get('/:id', isLoggedIn, notSupervisor, async (req, res) => {
  try {
    const payroll = await Payroll.findById(req.params.id);
    if (!payroll) return res.status(404).json({ success: false, message: 'Not found' });

    const user = req.session.user;
    const isAccountant = user.role === 'accountant';

    const obj = payroll.toObject();

    // Enrich records with employee bank/PAN data if not already stored (backward-compat)
    const needsEnrich = obj.records.some(r => !r.panNumber && !r.uanNumber && !r.bankName && !r.accountNumber);
    if (needsEnrich) {
      const eins = obj.records.map(r => r.ein);
      const emps = await Employee.find({ ein: { $in: eins } })
        .select('ein section panNumber uanNumber bankName accountNumber').lean();
      const empMap = {};
      for (const e of emps) empMap[e.ein] = e;
      obj.records = obj.records.map(r => {
        const e = empMap[r.ein];
        if (!e) return r;
        return {
          ...r,
          section: r.section || e.section || '',
          panNumber: r.panNumber || e.panNumber || '',
          uanNumber: r.uanNumber || e.uanNumber || '',
          bankName: r.bankName || e.bankName || '',
          accountNumber: r.accountNumber || e.accountNumber || ''
        };
      });
    }

    if (isAccountant) {
      const mgtEins = await getMgtEins();
      obj.records = obj.records.filter(r => !mgtEins.has(r.ein));
      obj.totalGross    = parseFloat(obj.records.reduce((s, r) => s + (r.grossSalary  || 0), 0).toFixed(2));
      obj.totalNet      = parseFloat(obj.records.reduce((s, r) => s + (r.netSalary    || 0), 0).toFixed(2));
      obj.employeeCount = obj.records.length;
    }

    return res.json({ success: true, payroll: obj });
  } catch (err) {
    return res.status(500).json({ success: false, message: safeError(err, 'payroll get') });
  }
});

// PROCESS payroll
router.post('/process', isLoggedIn, isAdmin, async (req, res) => {
  try {
    const { month, year, location, section, profile } = req.body;
    if (!month || !year || !location || !section || !profile) {
      return res.status(400).json({ success: false, message: 'All fields required' });
    }

    // Check attendance submitted
    const attendance = await Attendance.findOne({
      month, year: parseInt(year), location, section, profile,
      status: { $in: ['Submitted', 'Locked', 'Pending', 'Approved'] }
    });
    if (!attendance) {
      return res.status(400).json({
        success: false,
        message: 'No submitted attendance found for this group and month'
      });
    }

    // Get calculation rules for location (cached — avoids DB round-trip on every run)
    const settings = await getSettings();
    const rules = getRules(settings, location);

    // Get employees — management employees handled separately via process-management
    const employees = await Employee.find({
      location, section, profile, isActive: true, isManagement: { $ne: true }
    });

    // Check if payroll already exists
    let payroll = await Payroll.findOne({
      month, year: parseInt(year), location, section, profile
    });

    if (payroll && payroll.status === 'Locked') {
      return res.status(400).json({
        success: false,
        message: 'Payroll is locked and cannot be reprocessed'
      });
    }

    // If reprocessing: reset any loan EMIs that were marked Paid in the previous run
    // so they are included correctly in this run and not double-counted or skipped
    if (payroll) {
      const existingLoans = await Loan.find({ location, section, profile, status: { $in: ['Active', 'Closed'] } });
      for (const loan of existingLoans) {
        if (!loan.schedule) continue;
        const sItem = loan.schedule.find(s => s.month === month && s.year === parseInt(year) && s.status === 'Paid' && String(s.paidInPayrollId) === String(payroll._id));
        if (sItem) {
          sItem.status = 'Pending';
          sItem.paidInPayrollId = null;
          loan.totalPaid = Math.max(0, parseFloat((loan.totalPaid - sItem.emiAmount).toFixed(2)));
          loan.outstandingBalance = parseFloat((loan.outstandingBalance + sItem.emiAmount).toFixed(2));
          if (loan.status === 'Closed') loan.status = 'Active';
          loan.markModified('schedule');
          await loan.save();
        }
      }
      // Reset arrears that were pulled in the previous run back to unpulled
      await Arrear.updateMany(
        { location, section, profile, month, year: parseInt(year), pulledToPayroll: true, payrollId: payroll._id },
        { pulledToPayroll: false, payrollId: null }
      );
    }

    // Build appraisal map — carries forward prev-FY salary when no current-FY record exists
    const currentFY = getFYForMonth(month, year);
    const { appraisalMap, carriedForwardEINs } = await buildAppraisalMap(
      location, section, profile, currentFY, employees
    );

    // Block only if an employee has NEITHER a current nor a previous FY appraisal
    const missingAppraisal = [];
    for (const emp of employees) {
      const ap = appraisalMap[emp.ein];
      if (!ap || !ap.monthlySalary || ap.monthlySalary <= 0) {
        missingAppraisal.push({
          ein: emp.ein,
          employeeId: emp._id,
          employeeName: emp.employeeName,
          designation: emp.designation,
          currentSalary: emp.monthlySalary || 0
        });
      }
    }

    if (missingAppraisal.length > 0) {
      return res.status(400).json({
        success: false,
        message: 'Cannot process payroll: ' + missingAppraisal.length + ' employee(s) have no appraisal for FY ' + currentFY + ' (and no previous FY salary to carry forward from)',
        appraisalMissing: true,
        financialYear: currentFY,
        missingList: missingAppraisal
      });
    }

    // Cross-check: employees in master not found in attendance records
    const notInAttendance = employees.filter(
      emp => !attendance.records.some(r => r.ein === emp.ein)
    );

    // Calculate payroll for each employee
    const leaveMap = await loadLeave(employees, month, year);
    const records = [];
    let totalGross = 0, totalPF = 0, totalPT = 0,
      totalESIC = 0, totalTDS = 0, totalNet = 0;

    for (const emp of employees) {
      let attRecord = attendance.records.find(r => r.ein === emp.ein);
      if (!attRecord) continue;

      // Full-attendance exception: override LOP/payable days to 100% regardless of sheet
      if (emp.fullAttendance) {
        const dim = attRecord.daysInMonth || 30;
        attRecord = {
          ...attRecord,
          presentDays: dim, cl: 0, sl: 0, pl: 0, spL: 0,
          absent: 0, lopDays: 0, payableDays: dim,
          halfDays: 0
        };
      }

      // Use appraisal salary as the source of truth; carry-forward noted in remarks
      const ap = appraisalMap[emp.ein];
      // If the appraisal has an effective date and the payroll month is before it, use the old salary
      let appliedSalary = ap.monthlySalary;
      let midTermNote = '';
      if (ap.effectiveMonth && ap.effectiveYear) {
        const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];
        const payrollMonthIdx = MONTHS.indexOf(month) + 1; // 1-based
        const payrollMonthNum = parseInt(year) * 100 + payrollMonthIdx;
        const effectiveMonthIdx = MONTHS.indexOf(ap.effectiveMonth) + 1;
        const effectiveMonthNum = ap.effectiveYear * 100 + effectiveMonthIdx;
        if (payrollMonthNum < effectiveMonthNum) {
          // Payroll is before the appraisal kicks in — use old salary from employee record
          appliedSalary = emp.monthlySalary || ap.monthlySalary;
          midTermNote = ' [Pre-appraisal salary; new ₹' + ap.monthlySalary + ' eff. ' + ap.effectiveMonth + ' ' + ap.effectiveYear + ']';
        } else {
          midTermNote = ' [Appraisal eff. ' + ap.effectiveMonth + ' ' + ap.effectiveYear + ']';
        }
      }
      const empForCalc = { ...emp.toObject(), monthlySalary: appliedSalary };

      const leave = emp.fullAttendance ? null : leaveMap.get(emp.ein);
      if (leave) attRecord = applyLeave(attRecord, leave);
      if (leave && leave.lop) midTermNote += ' [Unpaid leave ' + leave.lop + ' day(s): CL/SL limit]';

      const calc = calculatePayroll(empForCalc, attRecord, rules, month);

      records.push({
        ein: emp.ein,
        employeeId: emp._id,
        employeeName: emp.employeeName,
        designation: emp.designation,
        gender: emp.gender || '',
        section: emp.section || '',
        department: emp.department || '',
        panNumber: emp.panNumber || '',
        uanNumber: emp.uanNumber || '',
        bankName: emp.bankName || '',
        accountNumber: emp.accountNumber || '',
        pfApplicable: emp.pfApplicable,
        esicApplicable: emp.esicApplicable,
        ptApplicable: emp.ptApplicable,
        tdsLabel: emp.tdsLabel || 'Income Tax',
        remarks: (emp.fullAttendance ? '[Full attendance exception]' : '')
          + (carriedForwardEINs.has(emp.ein) ? ' [Salary carried fwd from FY ' + ap._fromFY + ']' : '')
          + midTermNote,
        ...calc
      });

      totalGross += calc.grossSalary;
      totalPF += calc.pfDeduction;
      totalPT += calc.ptDeduction;
      totalESIC += calc.esicDeduction;
      totalTDS += calc.tdsDeduction;
      totalNet += calc.netSalary;
    }

    // Pull arrears for this group and month
    const arrears = await Arrear.find({
      location, section, profile,
      month, year: parseInt(year),
      pulledToPayroll: false
    });

    // Apply arrears to records
    for (const arrear of arrears) {
      const record = records.find(r => r.ein === arrear.ein);
      if (record) {
        const type = arrear.type;
        const amt = parseFloat(arrear.amount) || 0;
        if (type === 'Arrear' || type === 'Leave Encashment' || type === 'Bonus') {
          record.arrear = parseFloat((record.arrear + amt).toFixed(2));
        } else {
          record.advance = parseFloat((record.advance + amt).toFixed(2));
        }
        if (record.remarks) {
          record.remarks += ', ' + type + ': ' + amt;
        } else {
          record.remarks = type + ': ' + amt;
        }
      }
    }

    // Pull TDS / Income Tax for this group and month
    const tdsRecords = await TDS.find({
      location, section, profile,
      month, year: parseInt(year)
    });
    for (const tds of tdsRecords) {
      const record = records.find(r => r.ein === tds.ein);
      if (record) {
        const emp = employees.find(e => e.ein === tds.ein);
        if (!emp || !emp.tdsApplicable) continue;
        record.tdsDeduction = parseFloat(tds.amount) || 0;
        record.tdsType = tds.tdsPercent > 0 ? 'percent' : 'manual';
        record.tdsPercent = tds.tdsPercent || 0;
        if (record.remarks) {
          record.remarks += ', ' + (emp.tdsLabel || 'Income Tax') + ': ' + tds.amount;
        } else {
          record.remarks = (emp.tdsLabel || 'Income Tax') + ': ' + tds.amount;
        }
      }
    }

    // Pull Loan EMIs for this group and month
    const activeLoans = await Loan.find({
      location, section, profile,
      status: 'Active'
    });
    const paidLoanIds = [];
    for (const loan of activeLoans) {
      const scheduleItem = loan.schedule ? loan.schedule.find(s =>
        s.month === month && s.year === parseInt(year) && s.status === 'Pending'
      ) : null;
      if (!scheduleItem) continue;
      const record = records.find(r => r.ein === loan.ein);
      if (record) {
        const emiAmt = parseFloat(scheduleItem.emiAmount) || 0;
        record.advance = parseFloat((record.advance + emiAmt).toFixed(2));
        if (record.remarks) {
          record.remarks += ', Loan EMI: ' + emiAmt;
        } else {
          record.remarks = 'Loan EMI: ' + emiAmt;
        }
        paidLoanIds.push({ loanId: loan._id, emiAmount: emiAmt });
      }
    }

    // Recalculate totals for all records
    for (const record of records) {
      record.totalDeductions = parseFloat(
        (record.pfDeduction + record.ptDeduction +
          record.esicDeduction + record.tdsDeduction + record.advance).toFixed(2)
      );
      const rawNet = parseFloat(
        (record.grossSalary - record.totalDeductions +
          record.otAmount + record.arrear).toFixed(2)
      );
      // Floor at zero — deductions cannot exceed gross in a monthly payroll run
      if (rawNet < 0) {
        record.remarks = (record.remarks ? record.remarks + '; ' : '') +
          'NOTE: Excess deductions ₹' + Math.abs(rawNet).toFixed(2) + ' — carry forward manually';
      }
      record.netSalary = Math.max(0, rawNet);
    }
    totalNet = records.reduce((s, r) => s + (r.netSalary || 0), 0);

    const groupName = getGroupName(section, location, profile);

    // Wrap core writes in a transaction so payroll, arrears and loan EMIs stay consistent
    const txSession = await mongoose.startSession();
    txSession.startTransaction();
    try {
      if (payroll) {
        const snapshot = {
          snapshotAt: new Date(),
          processedBy: payroll.processedBy || '',
          status: payroll.status,
          totalGross: payroll.totalGross,
          totalNet: payroll.totalNet,
          employeeCount: payroll.records.length,
          records: payroll.records
        };
        payroll.versionHistory = [...(payroll.versionHistory || []), snapshot].slice(-12);
        payroll.records = records;
        payroll.attendanceId = attendance._id;
        payroll.employeeCount = records.length;
        payroll.totalGross = parseFloat(totalGross.toFixed(2));
        payroll.totalPF = parseFloat(totalPF.toFixed(2));
        payroll.totalPT = parseFloat(totalPT.toFixed(2));
        payroll.totalESIC = parseFloat(totalESIC.toFixed(2));
        payroll.totalTDS = parseFloat(records.reduce((s,r) => s+(r.tdsDeduction||0), 0).toFixed(2));
        payroll.totalNet = parseFloat(totalNet.toFixed(2));
        payroll.status = 'Draft';
        payroll.processedBy = req.session.user.username;
        payroll.processedAt = new Date();
        payroll.updatedAt = new Date();
        payroll.markModified('records');
        payroll.markModified('versionHistory');
        await payroll.save({ session: txSession });
      } else {
        [payroll] = await Payroll.create([{
          month, year: parseInt(year), location, section, profile,
          groupName, attendanceId: attendance._id,
          records, status: 'Draft',
          employeeCount: records.length,
          totalGross: parseFloat(totalGross.toFixed(2)),
          totalPF: parseFloat(totalPF.toFixed(2)),
          totalPT: parseFloat(totalPT.toFixed(2)),
          totalESIC: parseFloat(totalESIC.toFixed(2)),
          totalTDS: parseFloat(records.reduce((s,r) => s+(r.tdsDeduction||0), 0).toFixed(2)),
          totalNet: parseFloat(totalNet.toFixed(2)),
          processedBy: req.session.user.username,
          processedAt: new Date()
        }], { session: txSession });
      }

      // Mark arrears as pulled
      await Arrear.updateMany(
        { location, section, profile, month, year: parseInt(year), pulledToPayroll: false },
        { pulledToPayroll: true, payrollId: payroll._id },
        { session: txSession }
      );

      // Mark loan EMIs as paid
      for (const loan of activeLoans) {
        const scheduleItem = loan.schedule ? loan.schedule.find(s =>
          s.month === month && s.year === parseInt(year) && s.status === 'Pending'
        ) : null;
        if (!scheduleItem) continue;
        const record = records.find(r => r.ein === loan.ein);
        if (!record) continue;
        scheduleItem.status = 'Paid';
        scheduleItem.paidInPayrollId = payroll._id;
        loan.totalPaid = parseFloat((loan.totalPaid + scheduleItem.emiAmount).toFixed(2));
        loan.outstandingBalance = scheduleItem.balance;
        if (scheduleItem.balance === 0) loan.status = 'Closed';
        loan.updatedAt = new Date();
        loan.markModified('schedule');
        await loan.save({ session: txSession });
      }

      await txSession.commitTransaction();
    } catch (txErr) {
      await txSession.abortTransaction();
      throw txErr;
    } finally {
      txSession.endSession();
    }

    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';
    await logAudit(req.session.user.id, req.session.user.username, req.session.user.fullName, req.session.user.role,
      'PAYROLL_PROCESSED', `Processed payroll for ${groupName} ${month} ${year} (${records.length} employees)`, ip);

    const response = {
      success: true,
      message: 'Payroll processed for ' + records.length + ' employees',
      payroll
    };
    if (notInAttendance.length > 0) {
      response.warnings = [{
        type: 'MISSING_FROM_ATTENDANCE',
        message: notInAttendance.length + ' employee(s) are in the employee master but have no attendance record this month — they were excluded from payroll.',
        employees: notInAttendance.map(e => ({ ein: e.ein, employeeName: e.employeeName }))
      }];
    }
    return res.json(response);
  } catch (err) {
    return res.status(500).json({ success: false, message: safeError(err, 'payroll process') });
  }
});

// UPDATE single employee payroll (TDS, arrear, advance, remarks)
router.patch('/:id/record', isLoggedIn, isAdmin, async (req, res) => {
  try {
    const { ein, tdsType, tdsPercent, tdsDeduction, arrear, advance, remarks } = req.body;
    const payroll = await Payroll.findById(req.params.id);
    if (!payroll) return res.status(404).json({ success: false, message: 'Not found' });
    if (payroll.status === 'Locked') {
      return res.status(400).json({ success: false, message: 'Payroll is locked' });
    }
    const record = payroll.records.find(r => r.ein === ein);
    if (record) {
      record.tdsType = tdsType || record.tdsType;
      record.tdsPercent = parseFloat(tdsPercent) || 0;
      if (tdsType === 'percent') {
        record.tdsDeduction = parseFloat(
          (record.grossSalary * record.tdsPercent / 100).toFixed(2)
        );
      } else {
        record.tdsDeduction = parseFloat(tdsDeduction) || 0;
      }
      record.arrear = parseFloat(arrear) || 0;
      record.advance = parseFloat(advance) || 0;
      record.remarks = remarks || '';
      record.totalDeductions = parseFloat(
        (record.pfDeduction + record.ptDeduction +
          record.esicDeduction + record.tdsDeduction + record.advance).toFixed(2)
      );
      record.netSalary = Math.max(0, parseFloat(
        (record.grossSalary - record.totalDeductions +
          record.otAmount + record.arrear).toFixed(2)
      ));
    }

    // Recalculate totals
    payroll.totalTDS = parseFloat(
      payroll.records.reduce((s, r) => s + (r.tdsDeduction || 0), 0).toFixed(2)
    );
    payroll.totalNet = parseFloat(
      payroll.records.reduce((s, r) => s + (r.netSalary || 0), 0).toFixed(2)
    );
    payroll.updatedAt = new Date();
    payroll.markModified('records');
    await payroll.save();
    return res.json({ success: true, message: 'Updated', record });
  } catch (err) {
    return res.status(500).json({ success: false, message: safeError(err, 'payroll update-record') });
  }
});

// SUBMIT for approval
router.patch('/:id/submit', isLoggedIn, isAdmin, async (req, res) => {
  try {
    const payroll = await Payroll.findById(req.params.id);
    if (!payroll) return res.status(404).json({ success: false, message: 'Not found' });
    payroll.status = 'Pending Approval';
    payroll.updatedAt = new Date();
    await payroll.save();
    return res.json({ success: true, message: 'Payroll submitted for approval' });
  } catch (err) {
    return res.status(500).json({ success: false, message: safeError(err, 'payroll submit') });
  }
});

// APPROVE payroll (accepts Draft or Pending Approval — Submit step is optional)
router.patch('/:id/approve', isLoggedIn, isAdmin, async (req, res) => {
  try {
    const payroll = await Payroll.findById(req.params.id);
    if (!payroll) return res.status(404).json({ success: false, message: 'Not found' });
    if (!['Draft', 'Pending Approval'].includes(payroll.status)) {
      return res.status(400).json({ success: false, message: `Cannot approve a payroll with status: ${payroll.status}` });
    }
    // Segregation of duties: the processor cannot also be the approver
    if (payroll.processedBy && payroll.processedBy === req.session.user.username) {
      return res.status(403).json({ success: false, message: 'The user who processed this payroll cannot approve it. A different authorised user must approve.' });
    }
    payroll.status = 'Approved';
    payroll.approvedBy = req.session.user.username;
    payroll.approvedAt = new Date();
    payroll.updatedAt = new Date();
    await payroll.save();
    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';
    await logAudit(req.session.user.id, req.session.user.username, req.session.user.fullName, req.session.user.role,
      'PAYROLL_APPROVED', `Approved payroll: ${payroll.groupName} ${payroll.month} ${payroll.year}`, ip);
    return res.json({ success: true, message: 'Payroll approved' });
  } catch (err) {
    return res.status(500).json({ success: false, message: safeError(err, 'payroll approve') });
  }
});

// LOCK payroll — also auto-marks any remaining Pending loan EMIs as Paid
router.patch('/:id/lock', isLoggedIn, isAdmin, async (req, res) => {
  try {
    const payroll = await Payroll.findById(req.params.id);
    if (!payroll) return res.status(404).json({ success: false, message: 'Not found' });

    // Auto-mark loan EMIs: safety net in case processing missed any
    const { month, year, location, section, profile } = payroll;
    const employeeEINs = new Set(payroll.records.map(r => r.ein));
    const activeLoans = await Loan.find({ location, section, profile, status: 'Active' });
    for (const loan of activeLoans) {
      if (!employeeEINs.has(loan.ein)) continue;
      const scheduleItem = loan.schedule.find(s =>
        s.month === month && s.year === year && s.status === 'Pending'
      );
      if (!scheduleItem) continue;
      scheduleItem.status = 'Paid';
      scheduleItem.paidInPayrollId = payroll._id;
      loan.totalPaid = parseFloat((loan.totalPaid + scheduleItem.emiAmount).toFixed(2));
      loan.outstandingBalance = scheduleItem.balance;
      if (scheduleItem.balance === 0) loan.status = 'Closed';
      loan.updatedAt = new Date();
      loan.markModified('schedule');
      await loan.save();
    }

    payroll.status = 'Locked';
    payroll.updatedAt = new Date();
    await payroll.save();
    // Lock the corresponding attendance record so it can no longer be edited
    await Attendance.updateOne(
      { month: payroll.month, year: payroll.year, location: payroll.location, section: payroll.section, profile: payroll.profile },
      { $set: { status: 'Locked' } }
    );
    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';
    await logAudit(req.session.user.id, req.session.user.username, req.session.user.fullName, req.session.user.role,
      'PAYROLL_LOCKED', `Locked payroll: ${payroll.groupName} ${payroll.month} ${payroll.year}`, ip);
    return res.json({ success: true, message: 'Payroll locked and loan EMIs updated' });
  } catch (err) {
    return res.status(500).json({ success: false, message: safeError(err, 'payroll lock') });
  }
});

// DELETE payroll (draft only)
router.delete('/:id', isLoggedIn, isAdmin, async (req, res) => {
  try {
    const payroll = await Payroll.findById(req.params.id);
    if (!payroll) return res.status(404).json({ success: false, message: 'Not found' });
    if (payroll.status === 'Locked') {
      return res.status(400).json({ success: false, message: 'Cannot delete locked payroll' });
    }
    await Payroll.findByIdAndDelete(req.params.id);
    return res.json({ success: true, message: 'Deleted' });
  } catch (err) {
    return res.status(500).json({ success: false, message: safeError(err, 'payroll delete') });
  }
});


// BULK PROCESS all groups for a month
router.post('/process-all', isLoggedIn, isAdmin, async (req, res) => {
  try {
    const { month, year } = req.body;
    if (!month || !year) {
      return res.status(400).json({ success: false, message: 'Month and year required' });
    }

    const attendances = await Attendance.find({
      month, year: parseInt(year),
      status: { $in: ['Submitted', 'Locked', 'Pending', 'Approved'] }
    });

    if (attendances.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'No submitted attendance found for ' + month + ' ' + year
      });
    }

    const results = [];
    const settings = await getSettings();

    for (const attendance of attendances) {
      try {
        const { location, section, profile } = attendance;
        const rules = getRules(settings, location);

        const employees = await Employee.find({
          location, section, profile, isActive: true, isManagement: { $ne: true }
        });

        let existingPayroll = await Payroll.findOne({
          month, year: parseInt(year), location, section, profile
        });

        if (existingPayroll && existingPayroll.status === 'Locked') {
          results.push({ group: getGroupName(section, location, profile), status: 'Skipped - Locked' });
          continue;
        }

        // If reprocessing: reset loan EMIs and arrears from the previous run
        if (existingPayroll) {
          const prevLoans = await Loan.find({ location, section, profile, status: { $in: ['Active', 'Closed'] } });
          for (const loan of prevLoans) {
            if (!loan.schedule) continue;
            const sItem = loan.schedule.find(s => s.month === month && s.year === parseInt(year) && s.status === 'Paid' && String(s.paidInPayrollId) === String(existingPayroll._id));
            if (sItem) {
              sItem.status = 'Pending';
              sItem.paidInPayrollId = null;
              loan.totalPaid = Math.max(0, parseFloat((loan.totalPaid - sItem.emiAmount).toFixed(2)));
              loan.outstandingBalance = parseFloat((loan.outstandingBalance + sItem.emiAmount).toFixed(2));
              if (loan.status === 'Closed') loan.status = 'Active';
              loan.markModified('schedule');
              await loan.save();
            }
          }
          await Arrear.updateMany(
            { location, section, profile, month, year: parseInt(year), pulledToPayroll: true, payrollId: existingPayroll._id },
            { pulledToPayroll: false, payrollId: null }
          );
        }

        // Build appraisal map — carries forward prev-FY salary when no current-FY record exists
        const groupFY = getFYForMonth(month, year);
        const { appraisalMap: groupAppraisalMap, carriedForwardEINs: groupCarriedEINs } =
          await buildAppraisalMap(location, section, profile, groupFY, employees);

        // Skip this group only if some employees have NO salary record at all (not even prev FY)
        const groupMissing = employees.filter(emp => {
          const ap = groupAppraisalMap[emp.ein];
          return !ap || !ap.monthlySalary || ap.monthlySalary <= 0;
        });

        if (groupMissing.length > 0) {
          results.push({
            group: getGroupName(section, location, profile),
            status: 'Skipped — ' + groupMissing.length + ' employee(s) have no appraisal for FY ' + groupFY + ' (and no previous FY to carry forward from)',
            missingList: groupMissing.map(e => ({ ein: e.ein, employeeName: e.employeeName }))
          });
          continue;
        }

        const leaveMap = await loadLeave(employees, month, year);
        const records = [];
        let totalGross = 0, totalPF = 0, totalPT = 0,
          totalESIC = 0, totalTDS = 0, totalNet = 0;

        for (const emp of employees) {
          let attRecord = attendance.records.find(r => r.ein === emp.ein);
          if (!attRecord) continue;
          // Full-attendance exception: override LOP/payable days to 100%
          if (emp.fullAttendance) {
            const dim = attRecord.daysInMonth || 30;
            attRecord = {
              ...attRecord,
              presentDays: dim, cl: 0, sl: 0, pl: 0, spL: 0,
              absent: 0, lopDays: 0, payableDays: dim, halfDays: 0
            };
          }
          const ap = groupAppraisalMap[emp.ein];
          const empForCalc = { ...emp.toObject(), monthlySalary: ap.monthlySalary };
          const leave = emp.fullAttendance ? null : leaveMap.get(emp.ein);
          if (leave) attRecord = applyLeave(attRecord, leave);
          const calc = calculatePayroll(empForCalc, attRecord, rules, month);
          records.push({
            ein: emp.ein, employeeId: emp._id,
            employeeName: emp.employeeName, designation: emp.designation,
            gender: emp.gender || '', department: emp.department || '',
            pfApplicable: emp.pfApplicable, esicApplicable: emp.esicApplicable,
            ptApplicable: emp.ptApplicable,
            tdsLabel: emp.tdsLabel || 'Income Tax',
            remarks: emp.fullAttendance
              ? '[Full attendance exception]' + (groupCarriedEINs.has(emp.ein) ? ' [Salary carried fwd from FY ' + ap._fromFY + ']' : '')
              : (groupCarriedEINs.has(emp.ein) ? '[Salary carried fwd from FY ' + ap._fromFY + ']' : '')
                + (leave && leave.lop ? ' [Unpaid leave ' + leave.lop + ' day(s): CL/SL limit]' : ''),
            ...calc
          });
          totalGross += calc.grossSalary;
          totalPF += calc.pfDeduction;
          totalPT += calc.ptDeduction;
          totalESIC += calc.esicDeduction;
          totalTDS += calc.tdsDeduction;
          totalNet += calc.netSalary;
        }

        // Pull arrears
        const arrears = await Arrear.find({
          location, section, profile,
          month, year: parseInt(year), pulledToPayroll: false
        });
        for (const arrear of arrears) {
          const record = records.find(r => r.ein === arrear.ein);
          if (record) {
            const amt = parseFloat(arrear.amount) || 0;
            const type = arrear.type;
            if (type === 'Arrear' || type === 'Leave Encashment' || type === 'Bonus') {
              record.arrear = parseFloat((record.arrear + amt).toFixed(2));
            } else {
              record.advance = parseFloat((record.advance + amt).toFixed(2));
            }
            record.remarks = record.remarks ?
              record.remarks + ', ' + type + ': ' + amt : type + ': ' + amt;
          }
        }

        // Pull TDS / Income Tax — amount is pre-computed in TDS table
        const tdsRecs = await TDS.find({ location, section, profile, month, year: parseInt(year) });
        for (const tds of tdsRecs) {
          const record = records.find(r => r.ein === tds.ein);
          if (record) {
            const emp = employees.find(e => e.ein === tds.ein);
            if (!emp || !emp.tdsApplicable) continue;
            record.tdsDeduction = parseFloat(tds.amount) || 0;
            record.tdsType = tds.tdsPercent > 0 ? 'percent' : 'manual';
            record.tdsPercent = tds.tdsPercent || 0;
            record.remarks = record.remarks ? record.remarks + ', ' + (emp.tdsLabel || 'Income Tax') + ': ' + tds.amount : (emp.tdsLabel || 'Income Tax') + ': ' + tds.amount;
          }
        }

        // Pull Loan EMIs
        const loans = await Loan.find({ location, section, profile, status: 'Active' });
        for (const loan of loans) {
          const sItem = loan.schedule ? loan.schedule.find(s =>
            s.month === month && s.year === parseInt(year) && s.status === 'Pending'
          ) : null;
          if (!sItem) continue;
          const record = records.find(r => r.ein === loan.ein);
          if (record) {
            const emiAmt = parseFloat(sItem.emiAmount) || 0;
            record.advance = parseFloat((record.advance + emiAmt).toFixed(2));
            record.remarks = record.remarks ? record.remarks + ', Loan EMI: ' + emiAmt : 'Loan EMI: ' + emiAmt;
          }
        }

        // Recalculate totals with net salary floor
        for (const record of records) {
          record.totalDeductions = parseFloat(
            (record.pfDeduction + record.ptDeduction +
              record.esicDeduction + record.tdsDeduction + record.advance).toFixed(2)
          );
          const rawNet = parseFloat(
            (record.grossSalary - record.totalDeductions +
              record.otAmount + record.arrear).toFixed(2)
          );
          if (rawNet < 0) {
            record.remarks = (record.remarks ? record.remarks + '; ' : '') +
              'NOTE: Excess deductions ₹' + Math.abs(rawNet).toFixed(2) + ' — carry forward manually';
          }
          record.netSalary = Math.max(0, rawNet);
        }
        totalNet = records.reduce((s, r) => s + (r.netSalary || 0), 0);

        const groupName = getGroupName(section, location, profile);
        const payrollData = {
          month, year: parseInt(year), location, section, profile,
          groupName, attendanceId: attendance._id, records,
          status: 'Draft',
          employeeCount: records.length,
          totalGross: parseFloat(totalGross.toFixed(2)),
          totalPF: parseFloat(totalPF.toFixed(2)),
          totalPT: parseFloat(totalPT.toFixed(2)),
          totalESIC: parseFloat(totalESIC.toFixed(2)),
          totalTDS: parseFloat(totalTDS.toFixed(2)),
          totalNet: parseFloat(totalNet.toFixed(2)),
          processedBy: req.session.user.username,
          processedAt: new Date()
        };

        let savedPayroll;
        if (existingPayroll) {
          Object.assign(existingPayroll, payrollData);
          existingPayroll.markModified('records');
          savedPayroll = await existingPayroll.save();
        } else {
          savedPayroll = await Payroll.create(payrollData);
        }

        // Mark arrears as pulled
        await Arrear.updateMany(
          { location, section, profile, month, year: parseInt(year), pulledToPayroll: false },
          { pulledToPayroll: true, payrollId: savedPayroll._id }
        );

        // Mark loan EMIs as Paid (mirrors single /process route)
        for (const loan of loans) {
          const sItem = loan.schedule ? loan.schedule.find(s =>
            s.month === month && s.year === parseInt(year) && s.status === 'Pending'
          ) : null;
          if (!sItem) continue;
          const record = records.find(r => r.ein === loan.ein);
          if (!record) continue;
          sItem.status = 'Paid';
          sItem.paidInPayrollId = savedPayroll._id;
          loan.totalPaid = parseFloat((loan.totalPaid + sItem.emiAmount).toFixed(2));
          loan.outstandingBalance = sItem.balance;
          if (sItem.balance === 0) loan.status = 'Closed';
          loan.updatedAt = new Date();
          loan.markModified('schedule');
          await loan.save();
        }

        results.push({
          group: groupName,
          employees: records.length,
          status: 'Processed'
        });
      } catch(e) {
        results.push({
          group: attendance.location + ' ' + attendance.section,
          status: 'Error: ' + e.message
        });
      }
    }

    return res.json({
      success: true,
      message: results.filter(r => r.status === 'Processed').length + ' groups processed',
      results
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: safeError(err, 'payroll process-all') });
  }
});

// BATCH APPROVE — approve all Draft/Pending payrolls for a month in one call
router.patch('/batch-approve', isLoggedIn, isAdmin, async (req, res) => {
  try {
    const { month, year } = req.body;
    if (!month || !year) return res.status(400).json({ success: false, message: 'month and year required' });
    const payrolls = await Payroll.find({
      month, year: parseInt(year),
      status: { $in: ['Draft', 'Pending Approval'] }
    });
    if (payrolls.length === 0) return res.json({ success: true, message: 'No payrolls to approve', count: 0 });
    const now = new Date();
    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';
    const approver = req.session.user.username;
    let approved = 0;
    const skipped = [];
    for (const p of payrolls) {
      // Segregation of duties: skip payrolls processed by the same user
      if (p.processedBy && p.processedBy === approver) {
        skipped.push(p.groupName);
        continue;
      }
      p.status = 'Approved';
      p.approvedBy = approver;
      p.approvedAt = now;
      p.updatedAt = now;
      await p.save();
      await logAudit(req.session.user.id, approver, req.session.user.fullName, req.session.user.role,
        'PAYROLL_APPROVED', `Batch approved: ${p.groupName} ${p.month} ${p.year}`, ip);
      approved++;
    }
    const msg = `Approved ${approved} payroll group(s)` +
      (skipped.length ? `. Skipped ${skipped.length} (processed by same user): ${skipped.join(', ')}` : '');
    return res.json({ success: true, message: msg, count: approved, skipped });
  } catch (err) {
    return res.status(500).json({ success: false, message: safeError(err, 'payroll batch-approve') });
  }
});

// BATCH LOCK — lock all Approved payrolls for a month and auto-mark loan EMIs
router.patch('/batch-lock', isLoggedIn, isAdmin, async (req, res) => {
  try {
    const { month, year } = req.body;
    if (!month || !year) return res.status(400).json({ success: false, message: 'month and year required' });
    const payrolls = await Payroll.find({ month, year: parseInt(year), status: 'Approved' });
    if (payrolls.length === 0) return res.json({ success: true, message: 'No approved payrolls to lock', count: 0 });
    const now = new Date();
    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';
    for (const payroll of payrolls) {
      // Auto-mark loan EMIs
      const employeeEINs = new Set(payroll.records.map(r => r.ein));
      const activeLoans = await Loan.find({ location: payroll.location, section: payroll.section, profile: payroll.profile, status: 'Active' });
      for (const loan of activeLoans) {
        if (!employeeEINs.has(loan.ein)) continue;
        const scheduleItem = loan.schedule.find(s => s.month === month && s.year === parseInt(year) && s.status === 'Pending');
        if (!scheduleItem) continue;
        scheduleItem.status = 'Paid';
        scheduleItem.paidInPayrollId = payroll._id;
        loan.totalPaid = parseFloat((loan.totalPaid + scheduleItem.emiAmount).toFixed(2));
        loan.outstandingBalance = scheduleItem.balance;
        if (scheduleItem.balance === 0) loan.status = 'Closed';
        loan.updatedAt = now;
        loan.markModified('schedule');
        await loan.save();
      }
      payroll.status = 'Locked';
      payroll.updatedAt = now;
      await payroll.save();
      await logAudit(req.session.user.id, req.session.user.username, req.session.user.fullName, req.session.user.role,
        'PAYROLL_LOCKED', `Batch locked: ${payroll.groupName} ${payroll.month} ${payroll.year}`, ip);
    }
    return res.json({ success: true, message: `Locked ${payrolls.length} payroll group(s) and updated loan EMIs`, count: payrolls.length });
  } catch (err) {
    return res.status(500).json({ success: false, message: safeError(err, 'payroll batch-lock') });
  }
});

// GET management payroll list — admin/management only
router.get('/management-list', isLoggedIn, isAdmin, async (req, res) => {
  try {
    const { month, year } = req.query;
    const filter = { isManagementPayroll: true };
    if (month) filter.month = month;
    if (year)  filter.year  = parseInt(year);
    const records = await Payroll.find(filter).select('-records').sort({ year: -1, month: -1 });
    return res.json({ success: true, records });
  } catch (err) {
    return res.status(500).json({ success: false, message: safeError(err, 'mgmt-list') });
  }
});

// PROCESS management payroll — admin/management only
// Full attendance assumed (LOP = 0); appraisal salary used as-is
router.post('/process-management', isLoggedIn, isAdmin, async (req, res) => {
  try {
    const { month, year } = req.body;
    if (!month || !year) {
      return res.status(400).json({ success: false, message: 'Month and year required' });
    }

    const mgtEmployees = await Employee.find({ isManagement: true, isActive: true });
    if (mgtEmployees.length === 0) {
      return res.status(404).json({ success: false, message: 'No active management employees found' });
    }

    const settings = await getSettings();
    const currentFY = getFYForMonth(month, year);

    // Fetch appraisals for management employees
    const mgtEINs = mgtEmployees.map(e => e.ein);
    const appraisals = await Appraisal.find({ ein: { $in: mgtEINs }, financialYear: currentFY });
    const appraisalMap = {};
    appraisals.forEach(a => { appraisalMap[a.ein] = a.toObject ? a.toObject() : a; });

    // Carry forward from previous FY if missing
    const prevFY = getPrevFY(currentFY);
    const needCarry = mgtEmployees.filter(e => !appraisalMap[e.ein] || !(appraisalMap[e.ein].monthlySalary > 0));
    if (needCarry.length > 0) {
      const prevAp = await Appraisal.find({ ein: { $in: needCarry.map(e => e.ein) }, financialYear: prevFY });
      prevAp.forEach(a => {
        const obj = a.toObject ? a.toObject() : a;
        if (obj.monthlySalary > 0) appraisalMap[obj.ein] = { ...obj, _carriedForward: true, _fromFY: prevFY };
      });
    }

    const missingAppraisal = mgtEmployees.filter(e => !appraisalMap[e.ein] || !(appraisalMap[e.ein].monthlySalary > 0));
    if (missingAppraisal.length > 0) {
      return res.status(400).json({
        success: false,
        message: 'Cannot process: ' + missingAppraisal.map(e => e.employeeName).join(', ') + ' have no appraisal for FY ' + currentFY,
        missingList: missingAppraisal.map(e => ({ ein: e.ein, employeeName: e.employeeName }))
      });
    }

    // Use first management employee's location for rules (management typically Thane)
    const rulesLocation = mgtEmployees[0].location || 'Thane';
    const rules = getRules(settings, rulesLocation);

    // Calculate — full attendance, no LOP
    const daysInMonth = new Date(parseInt(year), MONTHS.indexOf(month) + 1, 0).getDate();
    const records = [];
    let totalGross = 0, totalPF = 0, totalPT = 0, totalESIC = 0, totalNet = 0;

    for (const emp of mgtEmployees) {
      const ap = appraisalMap[emp.ein];
      const empForCalc = { ...emp.toObject(), monthlySalary: ap.monthlySalary };
      const fakeAttendance = {
        daysInMonth, lopDays: 0, presentDays: daysInMonth, payableDays: daysInMonth, otHours: 0
      };
      const calc = calculatePayroll(empForCalc, fakeAttendance, rules, month);

      records.push({
        ein: emp.ein,
        employeeId: emp._id,
        employeeName: emp.employeeName,
        designation: emp.designation,
        gender: emp.gender || '',
        section: emp.section || '',
        department: emp.department || '',
        panNumber: emp.panNumber || '',
        uanNumber: emp.uanNumber || '',
        bankName: emp.bankName || '',
        accountNumber: emp.accountNumber || '',
        pfApplicable: emp.pfApplicable,
        esicApplicable: emp.esicApplicable,
        ptApplicable: emp.ptApplicable,
        tdsLabel: emp.tdsLabel || 'Income Tax',
        remarks: ap._carriedForward ? '[Salary carried fwd from FY ' + ap._fromFY + ']' : '',
        ...calc
      });

      totalGross += calc.grossSalary;
      totalPF    += calc.pfDeduction;
      totalPT    += calc.ptDeduction;
      totalESIC  += calc.esicDeduction;
      totalNet   += calc.netSalary;
    }

    // Pull TDS for management employees for this month
    const tdsRecords = await TDS.find({ ein: { $in: mgtEINs }, month, year: parseInt(year) });
    for (const tds of tdsRecords) {
      const record = records.find(r => r.ein === tds.ein);
      if (record) {
        const emp = mgtEmployees.find(e => e.ein === tds.ein);
        if (!emp || !emp.tdsApplicable) continue;
        record.tdsDeduction = parseFloat(tds.amount) || 0;
        record.tdsType = tds.tdsPercent > 0 ? 'percent' : 'manual';
        record.tdsPercent = tds.tdsPercent || 0;
        record.totalDeductions = parseFloat((record.pfDeduction + record.ptDeduction + record.esicDeduction + record.tdsDeduction + record.advance).toFixed(2));
        record.netSalary = Math.max(0, parseFloat((record.grossSalary - record.totalDeductions + record.otAmount + record.arrear).toFixed(2)));
        record.remarks = record.remarks ? record.remarks + ', ' + (emp.tdsLabel || 'Income Tax') + ': ' + tds.amount : (emp.tdsLabel || 'Income Tax') + ': ' + tds.amount;
      }
    }
    totalNet = records.reduce((s, r) => s + (r.netSalary || 0), 0);

    // Upsert management payroll doc (special marker values for group fields)
    let mgtPayroll = await Payroll.findOne({ month, year: parseInt(year), isManagementPayroll: true });

    if (mgtPayroll && mgtPayroll.status === 'Locked') {
      return res.status(400).json({ success: false, message: 'Management payroll is locked for this month' });
    }

    const payrollData = {
      month, year: parseInt(year),
      location: 'Management', section: 'Management', profile: 'Management',
      groupName: 'Management',
      isManagementPayroll: true,
      records, status: 'Draft',
      employeeCount: records.length,
      totalGross: parseFloat(totalGross.toFixed(2)),
      totalPF:    parseFloat(totalPF.toFixed(2)),
      totalPT:    parseFloat(totalPT.toFixed(2)),
      totalESIC:  parseFloat(totalESIC.toFixed(2)),
      totalTDS:   parseFloat(records.reduce((s, r) => s + (r.tdsDeduction || 0), 0).toFixed(2)),
      totalNet:   parseFloat(totalNet.toFixed(2)),
      processedBy: req.session.user.username,
      processedAt: new Date(),
      updatedAt: new Date()
    };

    if (mgtPayroll) {
      Object.assign(mgtPayroll, payrollData);
      mgtPayroll.markModified('records');
      await mgtPayroll.save();
    } else {
      mgtPayroll = await Payroll.create(payrollData);
    }

    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';
    await logAudit(req.session.user.id, req.session.user.username, req.session.user.fullName, req.session.user.role,
      'PAYROLL_PROCESSED', `Processed management payroll for ${month} ${year} (${records.length} employees)`, ip);

    return res.json({ success: true, message: 'Management payroll processed for ' + records.length + ' employee(s)', payroll: mgtPayroll });
  } catch (err) {
    return res.status(500).json({ success: false, message: safeError(err, 'mgmt-process') });
  }
});

module.exports = router;
