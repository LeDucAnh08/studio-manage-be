import { Request, Response } from 'express';
import { isValidObjectId } from 'mongoose';
import Package from '../models/Package';
import Booking from '../models/Booking';
import Schedule from '../models/Schedule';
import { sendResponse } from '../utils/response';
import { deletePackageImages } from '../services/packageMedia';
import PackageDetail from '../models/PackageDetail';
import { attachPackageDetails } from '../services/packageDetails';
import { parsePrintGift } from '../services/printGiftConfig';
import { withResourceTransaction, WorkflowProblem } from '../services/workflowTransactions';

const ALLOWED_FIELDS = new Set([
  'name',
  'pricePerMember',
  'depositPercent',
  'depositHoldHours',
  'duration',
  'costumes',
  'crewRatio',
  'editingScope',
  'deliveryDays',
  'studentsPerCrew',
  'description',
  'isPopular',
  'printGift',
]);
const DURATIONS = new Set(['full_day', 'half_day', 'two_thirds_day']);
const EDITING_SCOPES = new Set(['full', 'partial']);

const intInRange = (value: unknown, label: string, min: number, max: number) => {
  if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max) {
    throw new WorkflowProblem(400, `${label} phải là số nguyên từ ${min} đến ${max}.`);
  }
  return Number(value);
};

function parsePackagePayload(raw: Record<string, unknown>, isUpdate: boolean) {
  const keys = Object.keys(raw);
  if (keys.some((key) => key.startsWith('$') || key.includes('.'))) {
    throw new WorkflowProblem(400, 'Trường cập nhật không hợp lệ.');
  }

  const set: Record<string, unknown> = {};
  const unset: Record<string, 1> = {};

  if (!isUpdate || raw.name !== undefined) {
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!name || name.length > 255) {
      throw new WorkflowProblem(400, 'Vui lòng nhập tên gói chụp hợp lệ (1–255 ký tự).');
    }
    set.name = name;
  }

  if (!isUpdate || raw.pricePerMember !== undefined) {
    const price = Number(raw.pricePerMember);
    if (
      raw.pricePerMember === '' ||
      raw.pricePerMember === null ||
      !Number.isFinite(price) ||
      price < 0
    ) {
      throw new WorkflowProblem(400, 'Giá/thành viên phải là số không âm.');
    }
    set.pricePerMember = price;
  }

  if (raw.depositPercent !== undefined) {
    set.depositPercent = intInRange(raw.depositPercent, 'Tiền cọc (%)', 1, 100);
  }
  if (raw.depositHoldHours !== undefined) {
    set.depositHoldHours = intInRange(raw.depositHoldHours, 'Thời gian giữ lịch (giờ)', 1, 168);
  }

  if (raw.duration !== undefined) {
    if (raw.duration === null || raw.duration === '') {
      if (isUpdate) unset.duration = 1;
    } else if (typeof raw.duration !== 'string' || !DURATIONS.has(raw.duration)) {
      throw new WorkflowProblem(400, 'Thời lượng gói không hợp lệ.');
    } else {
      set.duration = raw.duration;
    }
  }

  if (raw.editingScope !== undefined) {
    if (typeof raw.editingScope !== 'string' || !EDITING_SCOPES.has(raw.editingScope)) {
      throw new WorkflowProblem(400, 'Phạm vi chỉnh ảnh không hợp lệ.');
    }
    set.editingScope = raw.editingScope;
  }

  if (raw.deliveryDays !== undefined) {
    if (raw.deliveryDays === null || raw.deliveryDays === '') {
      if (isUpdate) unset.deliveryDays = 1;
    } else {
      set.deliveryDays = intInRange(raw.deliveryDays, 'Số ngày trả file', 0, 365);
    }
  }

  if (raw.studentsPerCrew !== undefined) {
    if (raw.studentsPerCrew === null || raw.studentsPerCrew === '') {
      if (isUpdate) unset.studentsPerCrew = 1;
    } else {
      set.studentsPerCrew = intInRange(raw.studentsPerCrew, 'Số học sinh / 1 thợ', 1, 1000);
    }
  }

  if (raw.crewRatio !== undefined) {
    if (raw.crewRatio === null) {
      if (isUpdate) unset.crewRatio = 1;
    } else if (typeof raw.crewRatio !== 'string' || raw.crewRatio.trim().length > 255) {
      throw new WorkflowProblem(400, 'Tỉ lệ ekip không hợp lệ.');
    } else {
      set.crewRatio = raw.crewRatio.trim();
    }
  }

  if (raw.description !== undefined) {
    if (raw.description === null) {
      if (isUpdate) unset.description = 1;
    } else if (typeof raw.description !== 'string' || raw.description.trim().length > 4000) {
      throw new WorkflowProblem(400, 'Mô tả gói không được vượt quá 4000 ký tự.');
    } else {
      set.description = raw.description.trim();
    }
  }

  if (raw.isPopular !== undefined) {
    set.isPopular = raw.isPopular === true;
  }

  if (raw.printGift !== undefined) {
    if (raw.printGift === null) {
      if (isUpdate) unset.printGift = 1;
    } else {
      const parsedGift = parsePrintGift(raw.printGift);
      if (parsedGift) set.printGift = parsedGift;
    }
  }

  if (raw.costumes !== undefined) {
    if (
      !Array.isArray(raw.costumes) ||
      raw.costumes.length > 100 ||
      raw.costumes.some((id) => typeof id !== 'string' || !isValidObjectId(id))
    ) {
      throw new WorkflowProblem(400, 'Danh sách loại trang phục không hợp lệ.');
    }
    set.costumes = [...new Set(raw.costumes)];
  }

  return { set, unset };
}

function handleProblem(res: Response, error: unknown): boolean {
  if (error instanceof WorkflowProblem) {
    sendResponse(res, error.status, false, error.message);
    return true;
  }
  return false;
}

export const getAll = async (_req: Request, res: Response): Promise<void> => {
  const packages = await Package.find()
    .select('-details')
    .sort({ name: 1 })
    .populate('costumes')
    .lean();
  sendResponse(res, 200, true, 'OK', packages);
};

export const getOne = async (req: Request, res: Response): Promise<void> => {
  const pkg = await Package.findById(req.params.id).populate('costumes').lean();
  if (!pkg) {
    sendResponse(res, 404, false, 'Not found');
    return;
  }
  try {
    sendResponse(res, 200, true, 'OK', await attachPackageDetails(pkg));
  } catch (error) {
    if (!handleProblem(res, error)) throw error;
  }
};

export const create = async (req: Request, res: Response): Promise<void> => {
  try {
    const { set } = parsePackagePayload({ ...(req.body || {}) }, false);
    const created = await Package.create(set);
    const populated = await Package.findById(created._id).populate('costumes').lean();
    sendResponse(res, 201, true, 'Tạo gói chụp thành công', populated ?? created);
  } catch (error) {
    if (!handleProblem(res, error)) throw error;
  }
};

export const update = async (req: Request, res: Response): Promise<void> => {
  try {
    const { set, unset } = parsePackagePayload({ ...(req.body || {}) }, true);
    const updateDoc: Record<string, unknown> = {};
    if (Object.keys(set).length > 0) updateDoc.$set = set;
    if (Object.keys(unset).length > 0) updateDoc.$unset = unset;
    const pkg = await Package.findByIdAndUpdate(
      req.params.id,
      Object.keys(updateDoc).length > 0 ? updateDoc : { $set: {} },
      {
        new: true,
        runValidators: true,
      },
    )
      .populate('costumes')
      .lean();
    if (!pkg) {
      sendResponse(res, 404, false, 'Không tìm thấy gói chụp.');
      return;
    }
    sendResponse(res, 200, true, 'Cập nhật thành công', pkg);
  } catch (error) {
    if (!handleProblem(res, error)) throw error;
  }
};

export const remove = async (req: Request, res: Response): Promise<void> => {
  try {
    const detail = await withResourceTransaction(async (session) => {
      const existing = await Package.findById(req.params.id).session(session);
      if (!existing) throw new WorkflowProblem(404, 'Không tìm thấy gói chụp.');
      const [hasBooking, hasSchedule] = await Promise.all([
        Booking.exists({ package: req.params.id }).session(session),
        Schedule.exists({ package: req.params.id }).session(session),
      ]);
      if (hasBooking || hasSchedule) {
        throw new WorkflowProblem(409, 'Gói đã có đơn hoặc lịch chụp; không thể xóa.');
      }
      await Package.findByIdAndDelete(req.params.id, { session });
      return PackageDetail.findOneAndDelete({ package: req.params.id }, { session });
    });
    if (detail) await deletePackageImages(detail.gallery.map((image) => image.id));
    sendResponse(res, 200, true, 'Đã xóa gói chụp');
  } catch (error) {
    if (!handleProblem(res, error)) throw error;
  }
};
