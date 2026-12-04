import mongoose, { Document, Schema, Types } from 'mongoose';

export interface IPrintGiftEntitlement extends Document {
  client: Types.ObjectId;
  sourceType: 'yearbook' | 'concept';
  sourceOrderId: Types.ObjectId;
  albumId?: Types.ObjectId | null;
  packageId: Types.ObjectId;
  packageName: string;
  totalQuantity: number;
  usedQuantity: number;
  sizeId?: string;
  sizeName?: string;
  materialId?: string;
  materialName?: string;
  includeFrame: boolean;
  includeGlass: boolean;
  allowCustomConfig: boolean;
  extraPrintPrice: number;
  expiresAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IPrintGiftEntitlement>(
  {
    client: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    sourceType: { type: String, enum: ['yearbook', 'concept'], required: true },
    sourceOrderId: { type: Schema.Types.ObjectId, required: true },
    albumId: { type: Schema.Types.ObjectId, default: null },
    packageId: { type: Schema.Types.ObjectId, required: true },
    packageName: { type: String, required: true, trim: true },
    totalQuantity: { type: Number, required: true, default: 0, min: 0 },
    usedQuantity: { type: Number, required: true, default: 0, min: 0 },
    sizeId: { type: String, trim: true },
    sizeName: { type: String, trim: true },
    materialId: { type: String, trim: true },
    materialName: { type: String, trim: true },
    includeFrame: { type: Boolean, default: false },
    includeGlass: { type: Boolean, default: false },
    allowCustomConfig: { type: Boolean, default: false },
    extraPrintPrice: { type: Number, default: 0, min: 0 },
    expiresAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'print_gift_entitlements' },
);

schema.index({ sourceType: 1, sourceOrderId: 1 }, { unique: true });

export default mongoose.model<IPrintGiftEntitlement>('PrintGiftEntitlement', schema);
