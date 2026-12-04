import { Schema } from 'mongoose';

export interface PrintGiftConfig {
  enabled: boolean;
  quantity: number;
  sizeId?: string;
  sizeName?: string;
  materialId?: string;
  materialName?: string;
  includeFrame: boolean;
  includeGlass: boolean;
  allowCustomConfig: boolean;
  extraPrintPrice: number;
  validDays?: number | null;
}

export const defaultPrintGift = (): PrintGiftConfig => ({
  enabled: false,
  quantity: 0,
  includeFrame: false,
  includeGlass: false,
  allowCustomConfig: false,
  extraPrintPrice: 0,
  validDays: null,
});

export const printGiftSchema = new Schema<PrintGiftConfig>(
  {
    enabled: { type: Boolean, default: false },
    quantity: { type: Number, default: 0, min: 0, max: 500 },
    sizeId: { type: String, trim: true },
    sizeName: { type: String, trim: true, maxlength: 120 },
    materialId: { type: String, trim: true },
    materialName: { type: String, trim: true, maxlength: 120 },
    includeFrame: { type: Boolean, default: false },
    includeGlass: { type: Boolean, default: false },
    allowCustomConfig: { type: Boolean, default: false },
    extraPrintPrice: { type: Number, default: 0, min: 0 },
    validDays: { type: Number, default: null, min: 1, max: 3650 },
  },
  { _id: false },
);
