import mongoose, { Document, Schema, Types } from 'mongoose';

export interface IPrintUploadFile extends Document {
  owner: Types.ObjectId;
  originalName: string;
  mimeType: string;
  width: number;
  height: number;
  size: number;
  storageId: string;
  thumbStorageId: string;
  deletedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IPrintUploadFile>(
  {
    owner: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    originalName: { type: String, required: true, trim: true, maxlength: 255 },
    mimeType: { type: String, required: true, trim: true, maxlength: 80 },
    width: { type: Number, required: true, min: 1 },
    height: { type: Number, required: true, min: 1 },
    size: { type: Number, required: true, min: 1 },
    storageId: { type: String, required: true, unique: true },
    thumbStorageId: { type: String, required: true },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'print_upload_files' },
);

export default mongoose.model<IPrintUploadFile>('PrintUploadFile', schema);
