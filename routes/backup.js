const express = require('express');
const router = express.Router();
const zlib = require('zlib');
const os = require('os');
const fs = require('fs');
const multer = require('multer');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const mongoose = require('mongoose');
const { isLoggedIn, isSystemAdmin } = require('../middleware/auth');
const { logAudit } = require('./security');
const { backupLines, restoreBackup, indiaDay } = require('../lib/backup');

const upload = multer({ dest: os.tmpdir(), limits: { fileSize: 300 * 1024 * 1024, files: 1 } });
let restoring = false;

// The whole database as one file. It holds salaries and bank details, so system admin only.
router.get('/download', isLoggedIn, isSystemAdmin, async (req, res) => {
  try {
    const u = req.session.user;
    await logAudit(u.id, u.username, u.fullName, u.role, 'BACKUP_DOWNLOADED', 'Full backup downloaded',
      req.headers['x-forwarded-for'] || req.socket.remoteAddress || '');
    res.attachment(`payroll-backup-${indiaDay()}.jsonl.gz`);
    await pipeline(Readable.from(backupLines(mongoose.connection.db)), zlib.createGzip(), res);
  } catch (err) {
    // the download breaks off, and a cut-off file is refused by restore
    console.error('[backup download]', err.message);
    res.destroy();
  }
});

// Replaces the current data with the file's
router.post('/restore', isLoggedIn, isSystemAdmin, upload.single('file'), async (req, res) => {
  try {
    if (!req.file || req.body.confirm !== 'RESTORE')
      return res.status(400).json({ success: false, message: 'Choose a backup file and type RESTORE' });
    if (restoring) return res.status(409).json({ success: false, message: 'A restore is already running' });
    restoring = true;
    try {
      await restoreBackup(mongoose.connection.db, req.file.path);
    } finally { restoring = false; }
    const u = req.session.user;
    await logAudit(u.id, u.username, u.fullName, u.role, 'BACKUP_RESTORED', 'Restored from ' + req.file.originalname,
      req.headers['x-forwarded-for'] || req.socket.remoteAddress || '');
    return res.json({ success: true, message: 'Restored. Everyone should reload the app.' });
  } catch (err) {
    console.error('[backup restore]', err.message);
    return res.status(400).json({ success: false, message: 'Restore failed: ' + err.message });
  } finally {
    if (req.file) fs.unlink(req.file.path, () => {});
  }
});

module.exports = router;
