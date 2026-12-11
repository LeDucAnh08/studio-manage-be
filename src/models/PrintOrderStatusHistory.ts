import mongoose, { Document, Schema, Types } from 'mongoose';

export interface IPrintOrderStatusHistory extends Document {
  printOrder: Types.ObjectId;
  oldStatus: string;
  newStatus: string;
  updatedBy: Types.ObjectId;
  updatedByName?: string;
  note?: string;
  trackingCode?: string;
  at: Date;
}

const schema = new Schema<IPrintOrderStatusHistory>(
  {
    printOrder: { type: Schema.Types.ObjectId, ref: 'PrintOrder', required: true, index: true },
    oldStatus: { type: String, required: true },
    newStatus: { type: String, required: true },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    updatedByName: { type: String, trim: true },
    note: { type: String, default: '', trim: true, maxlength: 1000 },
    trackingCode: { type: String, default: '', trim: true, maxlength: 120 },
    at: { type: Date, default: Date.now },
  },
  { timestamps: false, collection: 'print_order_status_history' },
);

schema.index({ printOrder: 1, at: 1 });

export default mongoose.model<IPrintOrderStatusHistory>('PrintOrderStatusHistory', schema);
