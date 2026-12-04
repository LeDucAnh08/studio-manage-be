import mongoose, { Document, Schema } from 'mongoose';

export interface IPrintCatalogOption extends Document {
  name: string;
  imageUrl?: string;
  extraPrice: number;
  active: boolean;
  displayOrder: number;
  deletedAt?: Date | null;
  widthCm?: number;
  heightCm?: number;
  createdAt: Date;
  updatedAt: Date;
}

export function createPrintOptionModel(
  modelName: string,
  collectionName: string,
  withDimensions = false,
) {
  const schema = new Schema<IPrintCatalogOption>(
    {
      name: { type: String, required: true, trim: true, maxlength: 120 },
      imageUrl: { type: String, default: '', trim: true, maxlength: 500 },
      extraPrice: { type: Number, required: true, default: 0, min: 0 },
      active: { type: Boolean, default: true },
      displayOrder: { type: Number, default: 0, min: 0 },
      deletedAt: { type: Date, default: null },
      ...(withDimensions
        ? {
            widthCm: { type: Number, min: 1, max: 500 },
            heightCm: { type: Number, min: 1, max: 500 },
          }
        : {}),
    },
    { timestamps: true, collection: collectionName },
  );
  schema.index({ deletedAt: 1, active: 1, displayOrder: 1, name: 1 });
  return mongoose.model<IPrintCatalogOption>(modelName, schema);
}
