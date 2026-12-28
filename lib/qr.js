const crypto = require('crypto');

const SLOT = 20 * 1000;       // the tablet's code changes this often
const TICKET = 3 * 60 * 1000; // time to allow location after scanning

const sign = (secret, text) => crypto.createHmac('sha256', secret).update(text).digest('hex').slice(0, 24);
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

const codeFor = (secret, now = Date.now()) => sign(secret, 'code|' + Math.floor(now / SLOT));
// The one before still counts, so a scan at the moment it changes is not refused
const validCode = (secret, code, now = Date.now()) =>
  [now, now - SLOT].some(t => same(String(code), codeFor(secret, t)));

const ticketFor = (secret, now = Date.now()) => `${now + TICKET}.${sign(secret, 'ticket|' + (now + TICKET))}`;
function validTicket(secret, ticket, now = Date.now()) {
  const [until, signature = ''] = String(ticket).split('.');
  return Number(until) > now && same(signature, sign(secret, 'ticket|' + until));
}

function distanceMetres(lat1, lng1, lat2, lng2) {
  const rad = d => d * Math.PI / 180;
  const a = Math.sin(rad(lat2 - lat1) / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lng2 - lng1) / 2) ** 2;
  return Math.round(2 * 6371000 * Math.asin(Math.sqrt(a)));
}

// Indoor GPS is rough, so allow for the phone's own error, but only up to 50 m
const atSchool = (distance, accuracy, radius) => distance - Math.min(accuracy || 0, 50) <= radius;

module.exports = { SLOT, codeFor, validCode, ticketFor, validTicket, distanceMetres, atSchool };
