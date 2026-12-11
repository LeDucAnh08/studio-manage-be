import mongoose, { Document, Schema, Types } from 'mongoose';

export interface IPrintProduct extends Document {
  name: string;
  description?: string;
  imageUrl?: string;
  basePrice: number;
  defaultMaterial?: Types.ObjectId | null;
  defaultSize?: Types.ObjectId | null;
  defaultFrame?: Types.ObjectId | null;
  defaultGlass?: Types.ObjectId | null;
  active: boolean;
  displayOrder: number;
  deletedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IPrintProduct>(
  {
    name: { type: String, required: true, trim: true, maxlength: 160 },
    description: { type: String, default: '', trim: true, maxlength: 1000 },
    imageUrl: { type: String, default: '', trim: true, maxlength: 500 },
    basePrice: { type: Number, required: true, default: 0, min: 0 },
    defaultMaterial: { type: Schema.Types.ObjectId, ref: 'PrintMaterial', default: null },
    defaultSize: { type: Schema.Types.ObjectId, ref: 'PrintSize', default: null },
    defaultFrame: { type: Schema.Types.ObjectId, ref: 'PrintFrame', default: null },
    defaultGlass: { type: Schema.Types.ObjectId, ref: 'PrintGlass', default: null },
    active: { type: Boolean, default: true },
    displayOrder: { type: Number, default: 0, min: 0 },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'print_products' },
);

schema.index({ deletedAt: 1, active: 1, displayOrder: 1, name: 1 });

export default mongoose.model<IPrintProduct>('PrintProduct', schema);
