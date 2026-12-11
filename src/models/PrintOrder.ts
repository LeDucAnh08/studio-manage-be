import mongoose, { Document, Schema, Types } from 'mongoose';

export const PRINT_ORDER_STATUSES = [
  'awaiting_payment',
  'paid',
  'received',
  'checking_file',
  'printing',
  'framing',
  'packing',
  'shipping',
  'delivered',
  'completed',
  'cancelled',
  'issue',
] as const;

export type PrintOrderStatus = (typeof PRINT_ORDER_STATUSES)[number];

export interface IPrintOrder extends Document {
  orderCode: string;
  client: Types.ObjectId;
  createdBy: Types.ObjectId;
  assignedTo?: Types.ObjectId | null;
  source: 'standalone' | 'album';
  albumServiceType?: 'yearbook' | 'concept';
  sourceOrderId?: Types.ObjectId | null;
  albumId?: Types.ObjectId | null;
  packageId?: Types.ObjectId | null;
  packageName?: string;
  entitlementId?: Types.ObjectId | null;
  status: PrintOrderStatus;
  paymentStatus: 'unpaid' | 'pending' | 'paid' | 'free' | 'refunded' | 'partial_refund';
  pricing: {
    printSubtotal: number;
    frameSubtotal: number;
    glassSubtotal: number;
    shippingFee: number;
    giftDiscount: number;
    extraFee: number;
    totalAmount: number;
    totalToPay: number;
    freeImagesUsed: number;
    extraImagesCount: number;
    totalCopies: number;
    totalItems: number;
  };
  paymentReference?: string;
  studioNote: string;
  customerNote: string;
  lockedAt?: Date | null;
  confirmedAt?: Date | null;
  expiresAt?: Date | null;
  version: number;
  checkoutKey: string;
  fingerprint: string;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IPrintOrder>(
  {
    orderCode: { type: String, required: true, unique: true, index: true },
    client: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    assignedTo: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    source: { type: String, enum: ['standalone', 'album'], required: true, index: true },
    albumServiceType: { type: String, enum: ['yearbook', 'concept'] },
    sourceOrderId: { type: Schema.Types.ObjectId, default: null, index: true },
    albumId: { type: Schema.Types.ObjectId, default: null },
    packageId: { type: Schema.Types.ObjectId, default: null },
    packageName: { type: String, default: '' },
    entitlementId: { type: Schema.Types.ObjectId, ref: 'PrintGiftEntitlement', default: null },
    status: {
      type: String,
      enum: PRINT_ORDER_STATUSES,
      default: 'awaiting_payment',
      index: true,
    },
    paymentStatus: {
      type: String,
      enum: ['unpaid', 'pending', 'paid', 'free', 'refunded', 'partial_refund'],
      default: 'pending',
    },
    pricing: {
      type: new Schema(
        {
          printSubtotal: { type: Number, default: 0, min: 0 },
          frameSubtotal: { type: Number, default: 0, min: 0 },
          glassSubtotal: { type: Number, default: 0, min: 0 },
          shippingFee: { type: Number, default: 0, min: 0 },
          giftDiscount: { type: Number, default: 0, min: 0 },
          extraFee: { type: Number, default: 0, min: 0 },
          totalAmount: { type: Number, default: 0, min: 0 },
          totalToPay: { type: Number, default: 0, min: 0 },
          freeImagesUsed: { type: Number, default: 0, min: 0 },
          extraImagesCount: { type: Number, default: 0, min: 0 },
          totalCopies: { type: Number, default: 0, min: 0 },
          totalItems: { type: Number, default: 0, min: 0 },
        },
        { _id: false },
      ),
      required: true,
    },
    paymentReference: { type: String, trim: true, index: true },
    studioNote: { type: String, default: '', trim: true, maxlength: 2000 },
    customerNote: { type: String, default: '', trim: true, maxlength: 1000 },
    lockedAt: { type: Date, default: null },
    confirmedAt: { type: Date, default: null },
    expiresAt: { type: Date, default: null, index: true },
    version: { type: Number, default: 0, min: 0 },
    checkoutKey: { type: String, required: true, select: false },
    fingerprint: { type: String, required: true, select: false },
  },
  { timestamps: true, collection: 'print_orders' },
);

schema.index({ client: 1, checkoutKey: 1 }, { unique: true });
schema.index({ status: 1, createdAt: -1 });

export default mongoose.model<IPrintOrder>('PrintOrder', schema);
