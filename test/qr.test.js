const test = require('node:test');
const assert = require('node:assert');
const qr = require('../lib/qr');

test('a QR code works for its own slot and the next, then stops', () => {
  const t = 1_000_000 * qr.SLOT;
  const code = qr.codeFor('s', t);
  assert.ok(qr.validCode('s', code, t + qr.SLOT - 1));
  assert.ok(qr.validCode('s', code, t + 2 * qr.SLOT - 1));
  assert.ok(!qr.validCode('s', code, t + 2 * qr.SLOT));
  assert.ok(!qr.validCode('other', code, t));
  assert.ok(!qr.validCode('s', undefined, t));
});

test('a ticket expires and cannot be edited', () => {
  const ticket = qr.ticketFor('s', 0);
  assert.ok(qr.validTicket('s', ticket, 179_000));
  assert.ok(!qr.validTicket('s', ticket, 181_000));
  assert.ok(!qr.validTicket('s', ticket.replace(/^\d+/, '999999999'), 1));
  assert.ok(!qr.validTicket('s', 'junk', 1));
});

test('distance and the allowance for a rough GPS', () => {
  assert.strictEqual(qr.distanceMetres(19, 73, 19, 73), 0);
  assert.ok(Math.abs(qr.distanceMetres(19, 73, 19.001, 73) - 111) <= 1);
  assert.ok(qr.atSchool(190, 500, 150) === true);
  assert.ok(qr.atSchool(201, 500, 150) === false);
  assert.ok(qr.atSchool(160, 0, 150) === false);
});
