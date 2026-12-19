const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const Photo = require('../models/Photo');
const Employee = require('../models/Employee');

const uploadsDir = path.join(__dirname, '../public/uploads');
const MIME_BY_EXT = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };

// Stores a multer memory-storage file in MongoDB (Render's disk is wiped on every restart)
// and returns the /uploads/<filename> URL that the rest of the app already uses.
async function savePhoto(file) {
  const ext = path.extname(file.originalname || '').toLowerCase();
  const safeExt = MIME_BY_EXT[ext] ? ext : '.jpg';
  const filename = 'photo_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex') + safeExt;
  await Photo.create({
    filename,
    contentType: /^image\/(jpeg|png|webp)$/.test(file.mimetype) ? file.mimetype : MIME_BY_EXT[safeExt],
    data: file.buffer,
    size: file.size || file.buffer.length
  });
  return '/uploads/' + filename;
}

// Marks employees whose photo file no longer exists (neither in MongoDB nor on disk)
// as having no photo, so they show as "Not Sent" and a fresh upload link can be sent.
async function resetMissingPhotos() {
  const emps = await Employee.find({ photo: /^\/uploads\//, }).select('photo').lean();
  if (!emps.length) return 0;
  const names = emps.map(e => e.photo.replace(/^\/uploads\//, ''));
  const inDb = new Set((await Photo.find({ filename: { $in: names } }).select('filename').lean()).map(p => p.filename));
  const missingIds = emps
    .filter(e => {
      const name = e.photo.replace(/^\/uploads\//, '');
      return !inDb.has(name) && !fs.existsSync(path.join(uploadsDir, name));
    })
    .map(e => e._id);
  if (!missingIds.length) return 0;
  await Employee.updateMany(
    { _id: { $in: missingIds } },
    { $set: { photo: '', photoStatus: 'none', photoRejectedNote: '' } }
  );
  return missingIds.length;
}

module.exports = { savePhoto, resetMissingPhotos };
