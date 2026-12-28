const mongoose = require('mongoose');

// Kept apart from Masters: the public join form can read Masters, and these hold the tablet key
const QrLocation = mongoose.model('QrLocation', new mongoose.Schema({
  masterId: { type: mongoose.Schema.Types.ObjectId, required: true, unique: true },
  name: { type: String, required: true },
  lat: { type: Number, default: null },
  lng: { type: Number, default: null },
  radius: { type: Number, default: 150 },
  enabled: { type: Boolean, default: false },
  kioskKey: { type: String, required: true, unique: true }
}));

// A teacher's phone, known by a cookie; only the hash is stored
const CheckinDevice = mongoose.model('CheckinDevice', new mongoose.Schema({
  ein: { type: String, required: true },
  tokenHash: { type: String, required: true, unique: true },
  status: { type: String, enum: ['pending', 'approved'], default: 'pending' },
  phone: { type: String, default: '' },
  approvedBy: { type: String, default: '' }
}, { timestamps: true }));

// One per teacher per day. The phone's position is not kept, only how far it was.
const checkInSchema = new mongoose.Schema({
  ein: { type: String, required: true },
  date: { type: String, required: true },   // YYYY-MM-DD, India
  at: { type: Date, required: true },
  location: { type: String, required: true },
  distance: { type: Number, required: true },
  atSchool: { type: Boolean, required: true },
  sheet: { type: String, default: '' }      // what happened on the attendance sheet
});
checkInSchema.index({ ein: 1, date: 1 }, { unique: true });
const CheckIn = mongoose.model('CheckIn', checkInSchema);

module.exports = { QrLocation, CheckinDevice, CheckIn };
