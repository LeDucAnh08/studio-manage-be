import mongoose, { Document, Schema, Types } from 'mongoose';

export interface ITransaction extends Document {
  customer?: Types.ObjectId | null;
  type: 'income' | 'expense';
  amount: number;
  categoryId: Types.ObjectId;
  description?: string;
  date: Date;
  createdBy?: Types.ObjectId;
  accountantRefunded: boolean;
  workflowBooking?: Types.ObjectId;
  workflowPayment?: Types.ObjectId;
  paymentSource?: 'manual' | 'sepay';
  providerReceipt?: Types.ObjectId;
  rentalOrder?: Types.ObjectId;
  rentalPayment?: Types.ObjectId;
  conceptOrder?: Types.ObjectId;
  conceptPayment?: Types.ObjectId;
  printOrder?: Types.ObjectId;
  printPayment?: Types.ObjectId;
}

const transactionSchema = new Schema<ITransaction>(
  {
    customer: { type: Schema.Types.ObjectId, ref: 'Class', default: null },
    type: { type: String, enum: ['income', 'expense'], required: true },
    amount: { type: Number, required: true, min: 0 },
    categoryId: { type: Schema.Types.ObjectId, ref: 'Category', required: true },
    description: { type: String, trim: true },
    date: { type: Date, required: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    accountantRefunded: { type: Boolean, default: false },
    workflowBooking: { type: Schema.Types.ObjectId, ref: 'Booking', index: true },
    workflowPayment: { type: Schema.Types.ObjectId, ref: 'BookingWorkflow' },
    paymentSource: { type: String, enum: ['manual', 'sepay'] },
    providerReceipt: { type: Schema.Types.ObjectId, ref: 'SePayReceipt' },
    conceptOrder: { type: Schema.Types.ObjectId, ref: 'ConceptOrder', index: true },
    conceptPayment: Schema.Types.ObjectId,
    rentalOrder: { type: Schema.Types.ObjectId, ref: 'RentalOrder', index: true },
    rentalPayment: { type: Schema.Types.ObjectId },
    printOrder: { type: Schema.Types.ObjectId, ref: 'PrintOrder', index: true },
    printPayment: { type: Schema.Types.ObjectId },
  },
  { timestamps: true },
);

transactionSchema.index({ date: 1 });
transactionSchema.index({ customer: 1 });
transactionSchema.index({ type: 1 });
transactionSchema.index({ createdBy: 1, date: 1 });
transactionSchema.index({ workflowBooking: 1, workflowPayment: 1 }, { unique: true, sparse: true });
transactionSchema.index({ rentalOrder: 1, rentalPayment: 1 }, { unique: true, sparse: true });
transactionSchema.index({ printOrder: 1, printPayment: 1 }, { unique: true, sparse: true });

export default mongoose.model<ITransaction>('Transaction', transactionSchema);
