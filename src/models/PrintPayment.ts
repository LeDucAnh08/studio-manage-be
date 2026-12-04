import mongoose, { Document, Schema, Types } from 'mongoose';

export interface IPrintPayment extends Document {
  printOrder: Types.ObjectId;
  client: Types.ObjectId;
  kind: 'payment' | 'refund';
  amount: number;
  received: number;
  method: 'sepay' | 'manual' | 'bank_transfer' | 'cash' | 'other';
  reference: string;
  provider?: 'sepay';
  mode?: 'sandbox' | 'live';
  bankCode?: string;
  bankGateway?: string;
  bankName?: string;
  accountNumber?: string;
  accountName?: string;
  status: 'pending' | 'paid' | 'void' | 'refunded';
  providerReceipt?: Types.ObjectId;
  transaction?: Types.ObjectId;
  actor?: Types.ObjectId;
  note?: string;
  expiresAt?: Date | null;
  paidAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IPrintPayment>(
  {
    printOrder: { type: Schema.Types.ObjectId, ref: 'PrintOrder', required: true, index: true },
    client: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    kind: { type: String, enum: ['payment', 'refund'], default: 'payment' },
    amount: { type: Number, required: true, min: 1 },
    received: { type: Number, default: 0, min: 0 },
    method: {
      type: String,
      enum: ['sepay', 'manual', 'bank_transfer', 'cash', 'other'],
      default: 'sepay',
    },
    reference: { type: String, required: true, unique: true },
    provider: { type: String, enum: ['sepay'] },
    mode: { type: String, enum: ['sandbox', 'live'] },
    bankCode: String,
    bankGateway: String,
    bankName: String,
    accountNumber: String,
    accountName: String,
    status: {
      type: String,
      enum: ['pending', 'paid', 'void', 'refunded'],
      default: 'pending',
    },
    providerReceipt: { type: Schema.Types.ObjectId, ref: 'SePayReceipt' },
    transaction: { type: Schema.Types.ObjectId, ref: 'Transaction' },
    actor: { type: Schema.Types.ObjectId, ref: 'User' },
    note: { type: String, trim: true, maxlength: 1000 },
    expiresAt: { type: Date, default: null },
    paidAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'print_payments' },
);

schema.index({ printOrder: 1, kind: 1, status: 1 });

export default mongoose.model<IPrintPayment>('PrintPayment', schema);
