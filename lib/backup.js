const fs = require('fs');
const zlib = require('zlib');
const { StringDecoder } = require('string_decoder');
const { pipeline } = require('stream/promises');
const mongoose = require('mongoose');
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

// Full backup file: gzip, one record per line. Live logins and one-time links are left out.
const SKIP = ['sessions', 'otps', 'photouploadtokens'];
const TEMP = '__restore';
const { EJSON } = mongoose.mongo.BSON;   // keeps ids, dates and photos as they are

async function* backupLines(db) {
  for (const { name } of await db.listCollections({}, { nameOnly: true }).toArray()) {
    if (SKIP.includes(name) || name.startsWith('system.') || name.endsWith(TEMP)) continue;
    yield EJSON.stringify({ c: name }) + '\n';   // named even when empty, so a restore empties it too
    for await (const doc of db.collection(name).find()) yield EJSON.stringify({ c: name, doc }, { relaxed: false }) + '\n';
  }
}

// Load the whole file beside the live data, and swap only when all of it has loaded
async function restoreBackup(db, file) {
  const counts = {};
  const batches = {};
  const temp = name => db.collection(name + TEMP);
  const flush = async name => { if (batches[name].length) await temp(name).insertMany(batches[name].splice(0)); };
  const dropTemps = async () => {
    for (const { name } of await db.listCollections({}, { nameOnly: true }).toArray())
      if (name.endsWith(TEMP)) await db.collection(name).drop();
  };
  const add = async line => {
    const { c, doc } = EJSON.parse(line, { relaxed: false });
    if (typeof c !== 'string' || SKIP.includes(c)) throw new Error('This is not a payroll backup file');
    if (!batches[c]) { batches[c] = []; counts[c] = 0; await db.createCollection(c + TEMP); }
    if (!doc) return;
    counts[c]++;
    if (batches[c].push(doc) >= 50) await flush(c);
  };

  await dropTemps();
  try {
    await pipeline(fs.createReadStream(file), zlib.createGunzip(), async source => {
      const text = new StringDecoder('utf8');
      let rest = '';
      for await (const chunk of source) {
        const lines = (rest + text.write(chunk)).split('\n');
        rest = lines.pop();
        for (const line of lines) await add(line);
      }
      if (rest) throw new Error('The file is cut off');
    });
    if (!counts.users) throw new Error('The file has no user logins, so it was not restored');

    // the history of who did what is kept, never rewound
    if (await db.collection('auditlogs').countDocuments()) delete batches.auditlogs;
    for (const name of Object.keys(batches)) {
      await flush(name);
      const indexes = await db.collection(name).indexes().catch(() => []);   // none if new
      for (const { key, v, ns, ...options } of indexes)
        if (options.name !== '_id_') await temp(name).createIndex(key, options);
    }
    for (const name of Object.keys(batches)) await temp(name).rename(name, { dropTarget: true });
  } finally {
    await dropTemps();
  }
  return counts;
}

module.exports = { backupAttendance, copy, indiaDay, backupLines, restoreBackup };
