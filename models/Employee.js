const mongoose = require('mongoose');

const qualificationSchema = new mongoose.Schema({
  degree: { type: String, default: '' },
  institution: { type: String, default: '' },
  yearOfPassing: { type: String, default: '' },
  grade: { type: String, default: '' }
}, { _id: false });

const employeeSchema = new mongoose.Schema({
  ein: { type: String, required: true, unique: true, trim: true },
  title: { type: String, default: '' },
  location: { type: String, required: true },
  section: { type: String, required: true },
  profile: { type: String, required: true },
  department: { type: String, default: '' },
  employeeName: { type: String, required: true, trim: true },
  gender: { type: String, default: '' },
  designation: { type: String, required: true, trim: true },
  supervisorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  supervisorName: { type: String, default: '' },
  dateOfBirth: { type: Date, required: true },
  dateOfJoining: { type: Date, required: true },
  dateOfExit: { type: Date, default: null },
  panNumber: { type: String, trim: true, uppercase: true, default: '' },
  aadhaarNumber: { type: String, trim: true, default: '' },
  phoneNumber: { type: String, required: false, trim: true, default: '' },
  email: { type: String, trim: true, lowercase: true, default: '' },
  address: { type: String, trim: true, default: '' },
  photo: { type: String, default: '' },
  uanNumber: { type: String, trim: true, default: '' },
  qualifications: { type: [qualificationSchema], default: [] },
  monthlySalary: { type: Number, default: 0 },
  paymentMode: { type: String, enum: ['Bank Transfer', 'NEFT', 'Cash', 'Cheque'], default: 'Bank Transfer' },
  ctcAnnual: { type: Number, required: true },
  ctcMonthly: { type: Number, default: 0 },
  basic: { type: Number, default: 0 },
  hraAllowance: { type: Number, default: 0 },
  pf: { type: Number, default: 0 },
  pt: { type: Number, default: 0 },
  pfApplicable: { type: Boolean, default: false },
  esicApplicable: { type: Boolean, default: false },
  ptApplicable: { type: Boolean, default: false },
  tdsApplicable: { type: Boolean, default: false },
  tdsLabel: { type: String, enum: ['Income Tax', 'TDS'], default: 'Income Tax' },
  isManagement: { type: Boolean, default: false },
  isRestricted: { type: Boolean, default: false },
  isActive: { type: Boolean, default: true },
  bankName: { type: String, default: '' },
  accountNumber: { type: String, default: '' },
  ifscCode: { type: String, trim: true, uppercase: true, default: '' },
  accountHolderName: { type: String, default: '' },
  currencyCode: { type: String, default: 'INR' },
  serviceOutlet: { type: String, default: '430' },
  partTranType: { type: String, default: 'C' },
  accountType: { type: String, enum: ['Saving', 'Current', ''], default: '' },
  senderAccountNo: { type: String, default: '' },
  originatorName: { type: String, default: '' },
  fullAttendance: { type: Boolean, default: false },
  // CL/SL used in a leave year before attendance was kept in this system
  leaveOpening: {
    session: { type: String, default: '' }, // e.g. "2026-27"
    cl: { type: Number, default: 0 },
    sl: { type: Number, default: 0 }
  },
  bankVerificationStatus: { type: String, enum: ['Not Filled', 'Pending', 'Verified'], default: 'Not Filled' },
  bankVerifiedBy: { type: String, default: '' },
  bankVerifiedAt: { type: Date, default: null },
  bloodGroup: { type: String, default: '' },
  idCardPrintedYear: { type: String, default: '' }, // e.g. "2025-26"
  photoStatus: { type: String, enum: ['none', 'pending_review', 'approved', 'rejected'], default: 'none' },
  photoRejectedNote: { type: String, default: '' },
  photoLinkSentAt: { type: Date, default: null },
  remarks: { type: String, default: '' },
  createdBy: { type: String, default: '' },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now }
});

module.exports = mongoose.model('Employee', employeeSchema);
