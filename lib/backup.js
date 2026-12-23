const Attendance = require('../models/Attendance');

const copy = () => Attendance.db.collection('attendance_backup');
const indiaDay = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

// One copy only, taken before the first change of each day: attendance as the last working day ended.
// shortcut: kept in the same database, so it does not survive losing the database itself.
async function backupAttendance() {
  const day = indiaDay();
  if (await copy().findOne({ _id: 'taken', day })) return;
  const sheets = await Attendance.find().lean();
  if (!sheets.length) return;   // never replace a good copy with nothing
  await copy().bulkWrite(sheets.map(s => ({ replaceOne: { filter: { _id: s._id }, replacement: s, upsert: true } })));
  await copy().deleteMany({ _id: { $nin: [...sheets.map(s => s._id), 'taken'] } });
  await copy().replaceOne({ _id: 'taken' }, { day, at: new Date() }, { upsert: true });
}

module.exports = { backupAttendance, copy };
