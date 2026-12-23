// Leave rules as confirmed by the accountant. Lines marked ASSUMED were not asked.
const Attendance = require('../models/Attendance');

const MONTHS = ['January','February','March','April','May','June',
  'July','August','September','October','November','December'];
const CL_YEAR = 8, SL_YEAR = 5, CL_PER_MONTH = 2, NEW_JOINER_CL = 4, PROBATION_MONTHS = 3;

// Months as one running number, so ranges are simple arithmetic.
const monthIndex = (month, year) => parseInt(year) * 12 + MONTHS.indexOf(month);

// Leave year: State runs June to May, Global April to March.
const sessionStart = (idx, section) => {
  const first = section === 'Global' ? 3 : 5;
  return (Math.floor(idx / 12) - (idx % 12 >= first ? 0 : 1)) * 12 + first;
};
const sessionLabel = (idx, section) => {
  const y = Math.floor(sessionStart(idx, section) / 12);
  return y + '-' + String(y + 1).slice(2);
};

// CL/SL that may be used in month m, counted from month `from`.
function allowance(emp, m) {
  const regular = { cl: CL_YEAR, sl: SL_YEAR, from: sessionStart(m, emp.section) };
  if (!emp.dateOfJoining) return regular;
  const doj = new Date(emp.dateOfJoining);
  const joined = doj.getUTCFullYear() * 12 + doj.getUTCMonth();

  if (emp.section === 'Global') {
    // No probation. First 12 months: 1 CL a month, 4 in all. SL only at discretion (mark SpL).
    if (m < joined + 12) return { cl: Math.max(0, Math.min(NEW_JOINER_CL, m - joined + 1)), sl: 0, from: joined };
    return regular;
  }

  // State: earned 1 a month after probation, usable until May. ASSUMED: it starts with the first full month after probation.
  const eligible = joined + PROBATION_MONTHS + (doj.getUTCDate() > 1 ? 1 : 0);
  const none = { cl: 0, sl: 0, from: sessionStart(m, emp.section) };
  if (m < eligible) return none;
  if (sessionStart(m, emp.section) !== sessionStart(joined, emp.section)) return regular;
  // "After Diwali" means joining from 1 December.
  const month = joined % 12;
  if (month === 11 || month < 5) return none;
  return { cl: Math.min(NEW_JOINER_CL, m - eligible + 1), sl: 0, from: sessionStart(m, emp.section) };
}

// daysByMonth: Map(monthIndex -> [{day, status}]). Returns the position at month `target`.
// Absences and half days use CL first; what CL cannot cover is unpaid. Unused leave lapses.
// lop = all unpaid days in the month; adjust = change to the sheet's own lopDays (its 'A' count).
function computeLeave(emp, daysByMonth, target) {
  const open = emp.leaveOpening || {};
  const taken = new Map(); // monthIndex -> { cl, sl } actually paid from balance
  const usedBefore = (m, a, key) => {
    let n = open.session === sessionLabel(m, emp.section) ? (open[key] || 0) : 0;
    for (let k = a.from; k < m; k++) n += taken.has(k) ? taken.get(k)[key] : 0;
    return n;
  };

  // Days before the joining date are never covered by leave.
  const doj = emp.dateOfJoining ? new Date(emp.dateOfJoining) : null;
  const joined = doj ? doj.getUTCFullYear() * 12 + doj.getUTCMonth() : null;

  let result;
  const start = Math.min(sessionStart(target, emp.section), target - 12);
  for (let m = start; m <= target; m++) {
    const a = allowance(emp, m);
    const clUsed = usedBefore(m, a, 'cl'), slUsed = usedBefore(m, a, 'sl');
    let cl = 0, sl = 0, lop = 0, presentDelta = 0, absent = 0, absentCovered = 0;
    const days = [...(daysByMonth.get(m) || [])].sort((x, y) => x.day - y.day);
    for (const { day, status } of days) {
      if (status === 'CL' || status === 'HD' || status === 'A') {
        const want = status === 'HD' ? 0.5 : 1;
        const beforeJoining = m === joined && day < doj.getUTCDate();
        const paid = beforeJoining ? 0 : Math.max(0, Math.min(want, a.cl - clUsed - cl, CL_PER_MONTH - cl));
        cl += paid;
        lop += want - paid;
        // The sheet counts a CL day as present, a half day as 0.5 and an absence as 0.
        presentDelta += status === 'CL' ? paid - 1 : paid;
        if (status === 'A') { absent += 1; absentCovered += paid; }
      } else if (status === 'SL') {
        const paid = Math.max(0, Math.min(1, a.sl - slUsed - sl));
        sl += paid;
        lop += 1 - paid;
        presentDelta += paid - 1;
      }
    }
    taken.set(m, { cl, sl });
    result = {
      lop, adjust: lop - absent, presentDelta, absentCovered,
      clAllowed: a.cl, clUsed: clUsed + cl, clLeft: Math.max(0, a.cl - clUsed - cl),
      slAllowed: a.sl, slUsed: slUsed + sl, slLeft: Math.max(0, a.sl - slUsed - sl)
    };
  }
  return result;
}

// Leave position of each employee for one payroll month, keyed by EIN.
async function loadLeave(employees, month, year) {
  const target = monthIndex(month, year);
  const docs = await Attendance.find({
    year: { $in: [parseInt(year) - 1, parseInt(year)] },
    'records.ein': { $in: employees.map(e => e.ein) }
  }).lean();

  const byEin = new Map();
  for (const doc of docs) {
    const idx = monthIndex(doc.month, doc.year);
    if (idx > target) continue;
    for (const rec of doc.records) {
      if (!byEin.has(rec.ein)) byEin.set(rec.ein, new Map());
      const months = byEin.get(rec.ein);
      // Someone moved between groups can have two sheets for a month: one entry per day.
      const days = new Map((months.get(idx) || []).map(d => [d.day, d]));
      for (const d of rec.days || []) if (d.status) days.set(d.day, d);
      months.set(idx, [...days.values()]);
    }
  }
  return new Map(employees.map(e => [e.ein, computeLeave(e, byEin.get(e.ein) || new Map(), target)]));
}

// Attendance totals for payroll with unpaid leave added.
function applyLeave(record, leave) {
  const r = record.toObject ? record.toObject() : { ...record };
  return {
    ...r,
    lopDays: Math.max(0, (r.lopDays || 0) + leave.adjust),
    presentDays: (r.presentDays || 0) + leave.presentDelta,
    payableDays: (r.payableDays || 0) + leave.presentDelta
  };
}

// Note shown on the payroll record.
function leaveRemark(leave) {
  if (!leave) return '';
  return (leave.absentCovered ? ' [CL used for ' + leave.absentCovered + ' absent day(s)]' : '')
    + (leave.lop ? ' [Unpaid ' + leave.lop + ' day(s)]' : '');
}

module.exports = { monthIndex, sessionLabel, allowance, computeLeave, loadLeave, applyLeave, leaveRemark };
