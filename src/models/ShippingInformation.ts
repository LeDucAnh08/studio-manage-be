import mongoose, { Document, Schema, Types } from 'mongoose';

export interface IShippingInformation extends Document {
  printOrder: Types.ObjectId;
  client: Types.ObjectId;
  deliveryMethod: 'delivery' | 'pickup';
  recipientName: string;
  phone: string;
  address: string;
  note?: string;
  carrier?: string;
  trackingCode?: string;
  estimatedDeliveryAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IShippingInformation>(
  {
    printOrder: { type: Schema.Types.ObjectId, ref: 'PrintOrder', required: true, unique: true },
    client: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    deliveryMethod: { type: String, enum: ['delivery', 'pickup'], default: 'delivery' },
    recipientName: { type: String, required: true, trim: true, maxlength: 120 },
    phone: { type: String, required: true, trim: true, maxlength: 30 },
    address: { type: String, required: true, trim: true, maxlength: 500 },
    note: { type: String, default: '', trim: true, maxlength: 1000 },
    carrier: { type: String, default: '', trim: true, maxlength: 120 },
    trackingCode: { type: String, default: '', trim: true, maxlength: 120 },
    estimatedDeliveryAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'shipping_information' },
);

export default mongoose.model<IShippingInformation>('ShippingInformation', schema);
