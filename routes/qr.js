const express = require('express');
const crypto = require('crypto');
const QRCode = require('qrcode');
const router = express.Router();
const Master = require('../models/Master');
const Employee = require('../models/Employee');
const { QrLocation, CheckinDevice, CheckIn } = require('../models/Qr');
const { isLoggedIn, isAccountantOrAdmin } = require('../middleware/auth');
const { safeError, mgtFilter } = require('../middleware/security');
const { logAudit } = require('./security');
const { queued, markPresent, MONTHS } = require('./attendance');
const { indiaDay } = require('../lib/backup');
const qr = require('../lib/qr');

const COOKIE = 'qrphone';
const newKey = () => crypto.randomBytes(24).toString('hex');
const secretOf = loc => process.env.SESSION_SECRET + loc.kioskKey;
const hash = token => crypto.createHash('sha256').update(token).digest('hex');
const phoneToken = req => (req.headers.cookie || '').match(new RegExp(`(?:^|; )${COOKIE}=([a-f0-9]{48})`))?.[1];
const setPhone = (res, token) => res.cookie(COOKIE, token, {
  httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', path: '/api/qr', maxAge: 400 * 24 * 60 * 60 * 1000
});
const phoneOf = async req => {
  const token = phoneToken(req);
  return token ? CheckinDevice.findOne({ tokenHash: hash(token) }) : null;
};
const timeOf = at => at.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' });
const route = fn => async (req, res) => {
  try { await fn(req, res); }
  catch (err) { res.status(500).json({ success: false, message: safeError(err, 'qr ' + req.path) }); }
};
const fail = (res, status, message) => res.status(status).json({ success: false, message });
const audit = (req, action, details) => {
  const u = req.session.user;
  return logAudit(u.id, u.username, u.fullName, u.role, action, details, req.ip);
};

async function enabledLocation(id) {
  if (!/^[a-f0-9]{24}$/.test(String(id))) return null;
  const loc = await QrLocation.findOne({ masterId: id });
  return loc?.enabled && loc.lat !== null && loc.lng !== null ? loc : null;
}

// ── Gate tablet (no login; its own key) ──────────────────────────────────────
router.get('/kiosk', route(async (req, res) => {
  const key = String(req.get('x-kiosk-key') || '');
  const loc = key && await QrLocation.findOne({ kioskKey: key });
  if (!loc) return fail(res, 403, 'This tablet link no longer works. Copy the new one from Masters.');
  if (!loc.enabled || loc.lat === null) return fail(res, 400, 'QR attendance is off for ' + loc.name);
  const url = `${req.protocol}://${req.get('host')}/checkin?l=${loc.masterId}&c=${qr.codeFor(secretOf(loc))}`;
  const svg = await QRCode.toString(url, { type: 'svg', margin: 1 });
  res.json({ success: true, location: loc.name, svg, expiresIn: qr.SLOT - Date.now() % qr.SLOT });
}));

// ── Teacher's phone (no login; every call needs a fresh scan) ────────────────
router.post('/open', route(async (req, res) => {
  const loc = await enabledLocation(req.body.l);
  if (!loc || !qr.validCode(secretOf(loc), req.body.c))
    return fail(res, 400, 'This code has expired. Scan the QR on the tablet again.');
  const phone = await phoneOf(req);
  if (phone) setPhone(res, phoneToken(req));
  const emp = phone?.status === 'approved' && await Employee.findOne({ ein: phone.ein, isActive: true });
  res.json({
    success: true, ticket: qr.ticketFor(secretOf(loc)),
    phone: phone ? phone.status : 'new', ein: phone?.ein, name: emp ? emp.employeeName : ''
  });
}));

async function ticketLocation(req, res) {
  const loc = await enabledLocation(req.body.l);
  if (loc && qr.validTicket(secretOf(loc), req.body.ticket)) return loc;
  fail(res, 400, 'Time is up. Scan the QR on the tablet again.');
}

router.post('/register', route(async (req, res) => {
  if (!await ticketLocation(req, res)) return;
  if (await phoneOf(req)) return fail(res, 400, 'This phone is already registered. Scan again.');
  const ein = String(req.body.ein || '').trim().toUpperCase();
  if (!await Employee.exists({ ein, isActive: true })) return fail(res, 404, 'No employee with this EIN. Check and try again.');
  if (await CheckinDevice.exists({ ein, status: 'pending' }))
    return fail(res, 400, 'A phone is already waiting for approval for this EIN. Ask the office.');
  const token = newKey();
  await CheckinDevice.create({ ein, tokenHash: hash(token), phone: String(req.get('user-agent') || '').slice(0, 200) });
  setPhone(res, token);
  res.json({ success: true, message: 'Sent to the office. Scan again after they approve your phone.' });
}));

router.post('/checkin', route(async (req, res) => {
  const loc = await ticketLocation(req, res);
  if (!loc) return;
  const phone = await phoneOf(req);
  if (phone?.status !== 'approved') return fail(res, 403, 'This phone is not approved yet. Ask the office.');
  const { lat, lng, accuracy } = req.body;
  if (![lat, lng, accuracy].every(Number.isFinite)) return fail(res, 400, 'Location is needed to mark attendance.');
  if (accuracy > 1000) return fail(res, 400, 'Your location is not exact enough. Turn on precise location and scan again.');
  const emp = await Employee.findOne({ ein: phone.ein, isActive: true });
  if (!emp) return fail(res, 403, 'This employee is not active. Ask the office.');

  const [status, message] = await queued(async () => {
    const now = new Date();
    const date = indiaDay();
    const done = await CheckIn.findOne({ ein: emp.ein, date, atSchool: true });
    if (done) return [200, `Already marked today at ${timeOf(done.at)}.`];
    const distance = qr.distanceMetres(loc.lat, loc.lng, lat, lng);
    const atSchool = qr.atSchool(distance, accuracy, loc.radius);
    let sheet = '';
    if (atSchool) {
      const [year, month, day] = date.split('-').map(Number);
      // the scan is saved even if the sheet cannot be written, so nothing is lost
      sheet = emp.isManagement ? 'not on sheet'
        : await markPresent(emp, MONTHS[month - 1], year, day).catch(err => (console.error('[qr sheet]', err.message), 'failed'));
    }
    await CheckIn.updateOne({ ein: emp.ein, date }, { at: now, location: loc.name, distance, atSchool, sheet }, { upsert: true });
    if (!atSchool) return [400, `You appear to be ${distance} m from school, so attendance was not marked.`];
    return [200, `Marked at ${timeOf(now)}.` + (sheet === 'P' ? '' : ' Please tell your supervisor, the attendance sheet was not changed.')];
  });
  res.status(status).json({ success: status === 200, message });
}));

// ── Office (admin, management and accountant) ────────────────────────────────
router.use(isLoggedIn, isAccountantOrAdmin);

// As elsewhere, an accountant sees only their own branches and no management staff
const branchesOf = user => user.role === 'accountant' && user.branches && !user.branches.includes('all') ? user.branches : null;

async function visible(user, eins) {
  const branches = branchesOf(user);
  const filter = { ein: { $in: eins }, ...mgtFilter(user.role), ...(branches && { location: { $in: branches } }) };
  const found = await Employee.find(filter, { ein: 1, employeeName: 1 }).lean();
  return new Map(found.map(e => [e.ein, e.employeeName]));
}
// Admin and management also see entries whose employee record is gone
const seen = (user, byEin, ein) => user.role !== 'accountant' || byEin.has(ein);

router.get('/locations', route(async (req, res) => {
  const [masters, settings] = await Promise.all([
    Master.find({ type: 'location' }).sort({ value: 1 }).lean(), QrLocation.find().lean()
  ]);
  const branches = branchesOf(req.session.user);
  const locations = masters.filter(m => !branches || branches.includes(m.value)).map(m => {
    const s = settings.find(x => String(x.masterId) === String(m._id));
    return { id: m._id, name: m.value, lat: s?.lat ?? null, lng: s?.lng ?? null,
      radius: s?.radius ?? 150, enabled: !!s?.enabled, kioskKey: s?.kioskKey || '' };
  });
  res.json({ success: true, locations });
}));

router.put('/locations/:id', route(async (req, res) => {
  const master = await Master.findOne({ _id: req.params.id, type: 'location' });
  if (!master) return fail(res, 404, 'Location not found');
  const branches = branchesOf(req.session.user);
  if (branches && !branches.includes(master.value)) return fail(res, 403, 'This is not one of your branches');
  const { lat, lng, radius, enabled, resetKey } = req.body;
  const blank = lat === null && lng === null;
  if (!blank && !(Number.isFinite(lat) && Math.abs(lat) <= 90 && Number.isFinite(lng) && Math.abs(lng) <= 180))
    return fail(res, 400, 'Set the school position first');
  if (!Number.isFinite(radius) || radius < 20 || radius > 2000) return fail(res, 400, 'Distance must be 20 to 2000 metres');
  if (enabled && blank) return fail(res, 400, 'Set the school position before turning QR attendance on');
  const old = await QrLocation.findOne({ masterId: master._id });
  await QrLocation.updateOne({ masterId: master._id }, {
    name: master.value, lat, lng, radius, enabled: !!enabled, kioskKey: !old || resetKey ? newKey() : old.kioskKey
  }, { upsert: true });
  await audit(req, 'QR_LOCATION_SAVED', `${master.value}: ${enabled ? 'on' : 'off'}, ${radius} m at ${lat},${lng}${resetKey ? ', new tablet link' : ''}`);
  res.json({ success: true, message: 'Saved' });
}));

router.get('/devices', route(async (req, res) => {
  const user = req.session.user;
  const devices = await CheckinDevice.find({}, { tokenHash: 0 }).sort({ status: -1, createdAt: -1 }).lean();
  const byEin = await visible(user, devices.map(d => d.ein));
  res.json({ success: true, devices: devices.filter(d => seen(user, byEin, d.ein)).map(d => ({ ...d, name: byEin.get(d.ein) || '' })) });
}));

// The phone named in the request, if this user may act on it
async function ownDevice(req, res) {
  const device = await CheckinDevice.findById(req.params.id);
  if (device && seen(req.session.user, await visible(req.session.user, [device.ein]), device.ein)) return device;
  fail(res, 404, 'Phone not found');
}

router.post('/devices/:id/approve', route(async (req, res) => {
  const device = await ownDevice(req, res);
  if (!device) return;
  await CheckinDevice.deleteMany({ ein: device.ein, _id: { $ne: device._id } });   // one phone per teacher
  device.status = 'approved';
  device.approvedBy = req.session.user.username;
  await device.save();
  await audit(req, 'QR_PHONE_APPROVED', device.ein);
  res.json({ success: true, message: 'Approved' });
}));

router.delete('/devices/:id', route(async (req, res) => {
  const device = await ownDevice(req, res);
  if (!device) return;
  await device.deleteOne();
  await audit(req, 'QR_PHONE_REMOVED', device.ein);
  res.json({ success: true, message: 'Removed' });
}));

router.get('/checkins', route(async (req, res) => {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date) ? req.query.date : indiaDay();
  const scans = await CheckIn.find({ date }).sort({ at: 1 }).lean();
  const user = req.session.user;
  const byEin = await visible(user, scans.map(s => s.ein));
  res.json({ success: true, date, scans: scans.filter(s => seen(user, byEin, s.ein)).map(s => ({ ...s, time: timeOf(s.at), name: byEin.get(s.ein) || '' })) });
}));

module.exports = router;
