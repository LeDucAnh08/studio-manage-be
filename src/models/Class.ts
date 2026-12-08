import mongoose, { Document, Schema, Types } from 'mongoose';
import {
  CLASS_PIPELINE_STAGES,
  type ClassActivityEntry,
  type ClassContractData,
  type ClassPipelineStage,
} from '../services/classCrm';

export interface IClass extends Document {
  className: string;
  school?: string;
  contactName: string;
  contactPhone: string;
  contactAddress: string;
  total: number;
  totalMale: number;
  totalFemale: number;
  notes?: string;
  createdBy?: Types.ObjectId;
  publicAccessToken?: string;
  pipelineStage: ClassPipelineStage;
  customerSource?: string;
  assignedSale?: Types.ObjectId | null;
  expectedShootDate?: Date | null;
  depositAmount: number;
  depositDate?: Date | null;
  selectedPackage?: Types.ObjectId | null;
  driveFolderId?: string;
  driveFolderUrl?: string;
  contractUrl?: string;
  contractData?: ClassContractData | null;
  activityLogs: ClassActivityEntry[];
}

const classSchema = new Schema<IClass>(
  {
    className: { type: String, required: true, trim: true },
    school: { type: String, trim: true },
    contactName: { type: String, required: true, trim: true },
    contactPhone: { type: String, required: true, trim: true },
    contactAddress: { type: String, required: true, trim: true },
    total: { type: Number, required: true, default: 0 },
    totalMale: { type: Number, required: true, default: 0 },
    totalFemale: { type: Number, required: true, default: 0 },
    notes: { type: String },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    publicAccessToken: { type: String, select: false, index: true },
    pipelineStage: {
      type: String,
      enum: CLASS_PIPELINE_STAGES,
      default: 'not_started',
      index: true,
    },
    customerSource: { type: String, trim: true, default: '' },
    assignedSale: { type: Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    expectedShootDate: { type: Date, default: null },
    depositAmount: { type: Number, default: 0, min: 0 },
    depositDate: { type: Date, default: null },
    selectedPackage: { type: Schema.Types.ObjectId, ref: 'Package', default: null },
    driveFolderId: { type: String, trim: true, default: '' },
    driveFolderUrl: { type: String, trim: true, default: '' },
    contractUrl: { type: String, trim: true, default: '' },
    contractData: { type: Schema.Types.Mixed, default: null },
    activityLogs: { type: Schema.Types.Mixed, default: [] },
  },
  { timestamps: true, collection: 'classes' },
);

classSchema.index({ className: 'text', school: 'text' });
classSchema.index({ createdBy: 1, createdAt: -1 });

export default mongoose.model<IClass>('Class', classSchema);
