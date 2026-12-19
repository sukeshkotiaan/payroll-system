const mongoose = require('mongoose');

const photoSchema = new mongoose.Schema({
  filename:    { type: String, required: true, unique: true },
  contentType: { type: String, required: true },
  data:        { type: Buffer, required: true },
  size:        { type: Number, default: 0 },
  createdAt:   { type: Date, default: Date.now }
});

module.exports = mongoose.model('Photo', photoSchema);
