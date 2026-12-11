import mongoose, { Document, Schema, Types } from 'mongoose';

export interface IPrintOrderItem extends Document {
  printOrder: Types.ObjectId;
  sourceKind: 'upload' | 'album_drive' | 'album_local';
  uploadFile?: Types.ObjectId | null;
  sourcePhotoId?: string;
  fileName: string;
  materialId: Types.ObjectId;
  materialName: string;
  sizeId: Types.ObjectId;
  sizeName: string;
  frameId: Types.ObjectId;
  frameName: string;
  glassId: Types.ObjectId;
  glassName: string;
  quantity: number;
  freeUnits: number;
  paidUnits: number;
  unitPrintPrice: number;
  unitFramePrice: number;
  unitGlassPrice: number;
  printSubtotal: number;
  frameSubtotal: number;
  glassSubtotal: number;
  giftDiscount: number;
  lineTotal: number;
  note?: string;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IPrintOrderItem>(
  {
    printOrder: { type: Schema.Types.ObjectId, ref: 'PrintOrder', required: true, index: true },
    sourceKind: {
      type: String,
      enum: ['upload', 'album_drive', 'album_local'],
      required: true,
    },
    uploadFile: { type: Schema.Types.ObjectId, ref: 'PrintUploadFile', default: null },
    sourcePhotoId: { type: String, trim: true },
    fileName: { type: String, required: true, trim: true, maxlength: 255 },
    materialId: { type: Schema.Types.ObjectId, ref: 'PrintMaterial', required: true },
    materialName: { type: String, required: true, trim: true },
    sizeId: { type: Schema.Types.ObjectId, ref: 'PrintSize', required: true },
    sizeName: { type: String, required: true, trim: true },
    frameId: { type: Schema.Types.ObjectId, ref: 'PrintFrame', required: true },
    frameName: { type: String, required: true, trim: true },
    glassId: { type: Schema.Types.ObjectId, ref: 'PrintGlass', required: true },
    glassName: { type: String, required: true, trim: true },
    quantity: { type: Number, required: true, min: 1, max: 500 },
    freeUnits: { type: Number, default: 0, min: 0 },
    paidUnits: { type: Number, default: 0, min: 0 },
    unitPrintPrice: { type: Number, default: 0, min: 0 },
    unitFramePrice: { type: Number, default: 0, min: 0 },
    unitGlassPrice: { type: Number, default: 0, min: 0 },
    printSubtotal: { type: Number, default: 0, min: 0 },
    frameSubtotal: { type: Number, default: 0, min: 0 },
    glassSubtotal: { type: Number, default: 0, min: 0 },
    giftDiscount: { type: Number, default: 0, min: 0 },
    lineTotal: { type: Number, default: 0, min: 0 },
    note: { type: String, default: '', trim: true, maxlength: 500 },
  },
  { timestamps: true, collection: 'print_order_items' },
);

export default mongoose.model<IPrintOrderItem>('PrintOrderItem', schema);
