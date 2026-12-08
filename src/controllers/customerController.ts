import { Request, Response } from 'express';
import crypto from 'node:crypto';
import { isValidObjectId } from 'mongoose';
import Class from '../models/Class';
import BookingWorkflow from '../models/BookingWorkflow';
import Schedule from '../models/Schedule';
import Student from '../models/Student';
import Package from '../models/Package';
import { sendResponse } from '../utils/response';
import {
  withResourceTransaction,
  WorkflowProblem,
  workflowEnabled,
} from '../services/workflowTransactions';
import {
  buildClassContractData,
  CLASS_AFTER_SHOOT_STAGES,
  CLASS_PIPELINE_STAGES,
  CONTRACT_ELIGIBLE_STAGES,
  normalizePipelineStage,
  resolveStageTransition,
  type ClassActivityEntry,
  type ClassPipelineStage,
} from '../services/classCrm';
import { createFolderAndLog } from '../services/googleSheetService';

function appendActivity(
  existing: ClassActivityEntry[] | undefined,
  entry: Omit<ClassActivityEntry, '_id'>,
) {
  const list = Array.isArray(existing) ? existing : [];
  const next: ClassActivityEntry = { _id: crypto.randomUUID(), ...entry };
  return [next, ...list].slice(0, 200);
}

export const getAll = async (req: Request, res: Response): Promise<void> => {
  const {
    search,
    stage,
    school,
    assignedSale,
    mine,
    page = '1',
    limit = '20',
  } = req.query as Record<string, string>;

  const filter: Record<string, any> = {};
  if (search && search.trim()) {
    const q = search.trim();
    filter.$or = [
      { className: { $regex: q, $options: 'i' } },
      { school: { $regex: q, $options: 'i' } },
      { contactName: { $regex: q, $options: 'i' } },
      { contactPhone: { $regex: q, $options: 'i' } },
    ];
  }
  if (stage && (CLASS_PIPELINE_STAGES as readonly string[]).includes(stage)) {
    filter.pipelineStage = stage;
  }
  if (school && school.trim()) {
    filter.school = school.trim();
  }
  if (assignedSale && isValidObjectId(assignedSale)) {
    filter.assignedSale = assignedSale;
  }
  if (mine === 'true' && req.user?._id) {
    filter.$and = [
      ...(filter.$and || []),
      { $or: [{ assignedSale: req.user._id }, { createdBy: req.user._id }] },
    ];
  }

  const pageNum = Math.max(1, Number(page) || 1);
  const limitNum = Math.min(5000, Math.max(1, Number(limit) || 20));
  const skip = (pageNum - 1) * limitNum;

  const [data, total, stageAgg, distinctSchools] = await Promise.all([
    Class.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limitNum)
      .populate('assignedSale', 'name username')
      .populate('selectedPackage', 'name pricePerMember')
      .populate('createdBy', 'name username')
      .lean(),
    Class.countDocuments(filter),
    Class.aggregate([{ $group: { _id: '$pipelineStage', count: { $sum: 1 } } }]),
    Class.distinct('school'),
  ]);

  const stageCounts: Record<string, number> = {};
  for (const st of CLASS_PIPELINE_STAGES) stageCounts[st] = 0;
  for (const row of stageAgg) {
    const key = String(row._id || 'not_started');
    stageCounts[key] = (stageCounts[key] || 0) + Number(row.count || 0);
  }

  const normalized = data.map((item: any) => ({
    ...item,
    pipelineStage: item.pipelineStage || 'not_started',
    createdByUser: item.createdBy && typeof item.createdBy === 'object' ? item.createdBy : null,
    createdBy:
      item.createdBy && typeof item.createdBy === 'object'
        ? String(item.createdBy._id)
        : item.createdBy,
  }));

  sendResponse(res, 200, true, 'OK', normalized, {
    total,
    page: pageNum,
    limit: limitNum,
    stageCounts,
    schools: distinctSchools.filter((s): s is string => typeof s === 'string' && !!s.trim()).sort(),
  });
};

export const getOne = async (req: Request, res: Response): Promise<void> => {
  const customer = await Class.findById(req.params.id)
    .select('+publicAccessToken')
    .populate('assignedSale', 'name username')
    .populate('selectedPackage', 'name pricePerMember')
    .populate('createdBy', 'name username')
    .lean<any>();
  if (!customer) {
    sendResponse(res, 404, false, 'Not found');
    return;
  }
  const stage = (customer.pipelineStage || 'not_started') as ClassPipelineStage;
  const token = customer.publicAccessToken || '';
  const { publicAccessToken: _hidden, ...safe } = customer;
  sendResponse(res, 200, true, 'OK', {
    ...safe,
    pipelineStage: stage,
    feedbackUrl:
      token && CLASS_AFTER_SHOOT_STAGES.has(stage)
        ? `/feedback/${customer._id}?access=${token}`
        : '',
    createdByUser:
      customer.createdBy && typeof customer.createdBy === 'object' ? customer.createdBy : null,
    createdBy:
      customer.createdBy && typeof customer.createdBy === 'object'
        ? String(customer.createdBy._id)
        : customer.createdBy,
  });
};

interface ClassStudent {
  _id: unknown;
  name: string;
  gender?: string;
  contact?: string;
  height?: number;
  weight?: number;
  pantsSize?: string;
  shirtSize?: string;
  notes?: string;
}

export const getStudents = async (req: Request, res: Response): Promise<void> => {
  const id = req.params.id;
  if (!isValidObjectId(id)) {
    sendResponse(res, 400, false, 'Mã lớp không hợp lệ.');
    return;
  }
  if (!(await Class.exists({ _id: id }))) {
    sendResponse(res, 404, false, 'Không tìm thấy lớp học.');
    return;
  }
  const workflow = await BookingWorkflow.findOne({ customer: id })
    .select('members')
    .lean<{ members: ClassStudent[] } | null>();
  const members: ClassStudent[] = workflow
    ? (workflow.members ?? [])
    : await Student.find({ customer: id })
        .select('name gender height weight pantsSize shirtSize notes')
        .sort({ createdAt: 1, _id: 1 })
        .lean();
  const students = members.map((member) => ({
    _id: String(member._id),
    name: member.name,
    gender: member.gender,
    contact: member.contact,
    height: member.height,
    weight: member.weight,
    pantsSize: member.pantsSize,
    shirtSize: member.shirtSize,
    notes: member.notes,
  }));
  sendResponse(res, 200, true, 'OK', {
    source: workflow ? 'booking' : 'legacy',
    students,
  });
};

export const create = async (req: Request, res: Response): Promise<void> => {
  const payload = {
    ...req.body,
    createdBy: req.user!._id,
    assignedSale: req.body?.assignedSale || null,
    pipelineStage: req.body?.pipelineStage || 'not_started',
    activityLogs: appendActivity([], {
      type: 'created',
      toStage: (req.body?.pipelineStage || 'not_started') as ClassPipelineStage,
      note: 'Tạo hồ sơ lớp mới',
      actorId: String(req.user!._id),
      actorName: req.user!.name || req.user!.username,
      at: new Date().toISOString(),
    }),
  };
  const created = await Class.create(payload);
  const full = await Class.findById(created._id)
    .populate('assignedSale', 'name username')
    .populate('selectedPackage', 'name pricePerMember')
    .lean();
  sendResponse(res, 201, true, 'Tạo khách hàng thành công', full || created);
};

export const update = async (req: Request, res: Response): Promise<void> => {
  const updateData = { ...req.body };
  delete updateData.publicAccessToken;
  delete updateData.createdBy;
  delete updateData._id;
  delete updateData.__v;
  if ('assignedSale' in updateData && !updateData.assignedSale) {
    updateData.assignedSale = null;
  }
  const existing = await Class.findById(req.params.id);
  if (!existing) {
    sendResponse(res, 404, false, 'Not found');
    return;
  }
  Object.assign(existing, updateData);
  existing.activityLogs = appendActivity(existing.activityLogs, {
    type: 'updated',
    note: 'Cập nhật thông tin lớp',
    actorId: String(req.user!._id),
    actorName: req.user!.name || req.user!.username,
    at: new Date().toISOString(),
  });
  await existing.save();
  const full = await Class.findById(existing._id)
    .populate('assignedSale', 'name username')
    .populate('selectedPackage', 'name pricePerMember')
    .lean();
  sendResponse(res, 200, true, 'Cập nhật thành công', full);
};

export const updateStage = async (req: Request, res: Response): Promise<void> => {
  const body = req.body || {};
  const requestedStage = normalizePipelineStage(body.stage);
  const isOverride = body.adminOverride === true;
  if (isOverride && !req.user!.roles.some((r) => [0, 1].includes(r))) {
    sendResponse(res, 403, false, 'Chỉ Admin được phép đặt trạng thái trực tiếp.');
    return;
  }
  const cls = await Class.findById(req.params.id);
  if (!cls) {
    sendResponse(res, 404, false, 'Không tìm thấy lớp học.');
    return;
  }
  const fromStage = (cls.pipelineStage || 'not_started') as ClassPipelineStage;
  const note = typeof body.note === 'string' ? body.note.trim() : '';
  const { finalStage, autoNextFrom } = resolveStageTransition({
    fromStage,
    requestedStage,
    isOverride,
    note,
  });
  if (requestedStage === 'deposited') {
    const dep = Number(body.depositAmount ?? cls.depositAmount ?? 0);
    if (!Number.isFinite(dep) || dep <= 0) {
      sendResponse(res, 400, false, 'Vui lòng nhập số tiền cọc hợp lệ.');
      return;
    }
    cls.depositAmount = Math.round(dep);
    cls.depositDate = body.depositDate ? new Date(body.depositDate) : cls.depositDate || new Date();
  }
  if ('assignedSale' in body) {
    cls.assignedSale = body.assignedSale || null;
  }
  const requestedPackageId =
    (typeof body.packageId === 'string' && body.packageId.trim()) ||
    (typeof body.schedule?.packageId === 'string' && body.schedule.packageId.trim()) ||
    '';
  if (requestedPackageId) {
    if (
      !isValidObjectId(requestedPackageId) ||
      !(await Package.exists({ _id: requestedPackageId }))
    ) {
      sendResponse(res, 400, false, 'Gói kỷ yếu không tồn tại.');
      return;
    }
    cls.selectedPackage = requestedPackageId as any;
  } else if (body.packageId === null) {
    cls.selectedPackage = null;
  }
  const nowIso = new Date().toISOString();
  cls.pipelineStage = finalStage;
  cls.activityLogs = appendActivity(cls.activityLogs, {
    type: 'stage_change',
    fromStage,
    toStage: requestedStage,
    note,
    actorId: String(req.user!._id),
    actorName: req.user!.name || req.user!.username,
    at: nowIso,
  });
  if (autoNextFrom && finalStage !== requestedStage) {
    cls.activityLogs = appendActivity(cls.activityLogs, {
      type: 'stage_change',
      fromStage: autoNextFrom,
      toStage: finalStage,
      note:
        autoNextFrom === 'deposited'
          ? 'Tự động chuyển sang Chưa chụp sau khi xác nhận tiền cọc'
          : 'Tự động chuyển sang Chưa trả ảnh in sau khi hoàn tất chụp',
      actorId: String(req.user!._id),
      actorName: 'Hệ thống',
      at: nowIso,
    });
  }
  await cls.save();

  if (requestedStage === 'deposited' && body.createSchedule && body.schedule?.shootDate) {
    await Schedule.create({
      customer: cls._id,
      package: body.schedule.packageId || body.packageId || undefined,
      shootDate: new Date(body.schedule.shootDate),
      startTime: body.schedule.startTime || '07:00',
      endTime: body.schedule.endTime || '17:00',
      location: body.schedule.location || cls.contactAddress,
      leadPhotographer: body.schedule.leadPhotographer || undefined,
      bookedBy: body.assignedSale || req.user!._id,
      status: 'confirmed',
      notes: note,
    });
  }

  const full = await Class.findById(cls._id)
    .populate('assignedSale', 'name username')
    .populate('selectedPackage', 'name pricePerMember')
    .lean();
  sendResponse(res, 200, true, 'Đã cập nhật trạng thái lớp.', full);
};

export const addNote = async (req: Request, res: Response): Promise<void> => {
  const note = typeof req.body?.note === 'string' ? req.body.note.trim() : '';
  if (!note) {
    sendResponse(res, 400, false, 'Vui lòng nhập nội dung ghi chú.');
    return;
  }
  const cls = await Class.findById(req.params.id);
  if (!cls) {
    sendResponse(res, 404, false, 'Không tìm thấy lớp học.');
    return;
  }
  cls.activityLogs = appendActivity(cls.activityLogs, {
    type: 'note',
    note,
    actorId: String(req.user!._id),
    actorName: req.user!.name || req.user!.username,
    at: new Date().toISOString(),
  });
  await cls.save();
  const full = await Class.findById(cls._id).populate('assignedSale', 'name username').lean();
  sendResponse(res, 200, true, 'Đã thêm ghi chú.', full);
};

export const createOrLinkFolder = async (req: Request, res: Response): Promise<void> => {
  const cls = await Class.findById(req.params.id);
  if (!cls) {
    sendResponse(res, 404, false, 'Không tìm thấy lớp học.');
    return;
  }
  let folderUrl =
    typeof req.body?.driveFolderUrl === 'string' ? req.body.driveFolderUrl.trim() : '';
  let folderId = typeof req.body?.driveFolderId === 'string' ? req.body.driveFolderId.trim() : '';

  if (!folderUrl) {
    const sched = await Schedule.findOne({ customer: cls._id }).sort({ shootDate: -1 }).lean();
    const drive = await createFolderAndLog({
      scheduleId: String(sched?._id || cls._id),
      school: cls.school || '',
      className: cls.className,
      shootDate: sched?.shootDate
        ? new Date(sched.shootDate).toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })
        : new Date().toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' }),
      location: sched?.location || cls.contactAddress,
    });
    if (!drive) {
      sendResponse(
        res,
        400,
        false,
        'Chưa cấu hình Google Apps Script (GAS_WEBHOOK_URL). Vui lòng dán link folder Google Drive thủ công.',
      );
      return;
    }
    folderId = drive.folderId;
    folderUrl = drive.folderUrl;
  }
  cls.driveFolderId = folderId || cls.driveFolderId || '';
  cls.driveFolderUrl = folderUrl;
  cls.activityLogs = appendActivity(cls.activityLogs, {
    type: 'folder_created',
    note: `Đã liên kết folder Drive (${folderUrl})`,
    actorId: String(req.user!._id),
    actorName: req.user!.name || req.user!.username,
    at: new Date().toISOString(),
  });
  await cls.save();
  const full = await Class.findById(cls._id).populate('assignedSale', 'name username').lean();
  sendResponse(res, 200, true, 'Đã lưu folder Google Drive cho lớp.', full);
};

export const createContract = async (req: Request, res: Response): Promise<void> => {
  const cls = await Class.findById(req.params.id);
  if (!cls) {
    sendResponse(res, 404, false, 'Không tìm thấy lớp học.');
    return;
  }
  const stage = (cls.pipelineStage || 'not_started') as ClassPipelineStage;
  if (!CONTRACT_ELIGIBLE_STAGES.has(stage) && Number(cls.depositAmount || 0) <= 0) {
    sendResponse(
      res,
      400,
      false,
      'Lớp cần hoàn tất bước Đã cọc (hoặc ghi nhận tiền cọc) trước khi tạo hợp đồng.',
    );
    return;
  }
  const body = req.body || {};
  let pkg: any = null;
  if (body.packageId && isValidObjectId(body.packageId)) {
    pkg = await Package.findById(body.packageId).populate('costumes', 'name').lean();
  }
  const actorName = req.user!.name || req.user!.username;
  const contract = buildClassContractData({
    classRecord: {
      className: cls.className,
      school: cls.school,
      contactAddress: cls.contactAddress,
      total: cls.total,
      totalMale: cls.totalMale,
      totalFemale: cls.totalFemale,
      depositAmount: cls.depositAmount,
      depositDate: cls.depositDate,
    },
    pkg,
    input: body,
    actorName,
  });

  cls.total = contract.total;
  cls.totalMale = contract.totalMale;
  cls.totalFemale = contract.totalFemale;
  cls.depositAmount = contract.depositAmount;
  if (contract.depositDate) cls.depositDate = new Date(contract.depositDate);
  if (typeof body.contractUrl === 'string') cls.contractUrl = body.contractUrl.trim();
  cls.contractData = contract;
  cls.activityLogs = appendActivity(cls.activityLogs, {
    type: 'contract_created',
    note: `Đã tạo hợp đồng (${contract.packageName} · ${contract.totalAmount.toLocaleString('vi-VN')} đ)`,
    actorId: String(req.user!._id),
    actorName,
    at: new Date().toISOString(),
  });
  await cls.save();
  const full = await Class.findById(cls._id).populate('assignedSale', 'name username').lean();
  sendResponse(res, 200, true, 'Đã tạo hợp đồng cho lớp.', full);
};

export const remove = async (req: Request, res: Response): Promise<void> => {
  let customer: any;
  const removeCustomer = async (session?: any) => {
    const bookingQuery = BookingWorkflow.exists({ customer: req.params.id });
    const scheduleQuery = Schedule.exists({ customer: req.params.id });
    if (session) {
      bookingQuery.session(session);
      scheduleQuery.session(session);
    }
    if ((await bookingQuery) || (await scheduleQuery))
      throw new WorkflowProblem(
        409,
        'This customer is linked to a booking or schedule and cannot be deleted',
      );
    const query = Class.findByIdAndDelete(req.params.id);
    if (session) query.session(session);
    customer = await query;
  };
  try {
    if (workflowEnabled())
      await withResourceTransaction(async (session) => removeCustomer(session));
    else await removeCustomer();
  } catch (error) {
    const problem = error as WorkflowProblem;
    sendResponse(res, problem.status ?? 500, false, problem.message ?? 'Internal server error');
    return;
  }
  if (!customer) {
    sendResponse(res, 404, false, 'Not found');
    return;
  }
  sendResponse(res, 200, true, 'Đã xóa khách hàng');
};

export const getPublicLink = async (req: Request, res: Response): Promise<void> => {
  const customer = await Class.findById(req.params.id).select('+publicAccessToken');
  if (!customer) {
    sendResponse(res, 404, false, 'Not found');
    return;
  }
  if (await BookingWorkflow.exists({ customer: customer._id })) {
    sendResponse(res, 409, false, 'Use the booking member intake link for this customer');
    return;
  }
  if (!customer.publicAccessToken) {
    customer.publicAccessToken = crypto.randomBytes(24).toString('hex');
    await customer.save();
  }
  sendResponse(res, 200, true, 'OK', { token: customer.publicAccessToken });
};

export const getFeedbackLink = async (req: Request, res: Response): Promise<void> => {
  const customer = await Class.findById(req.params.id).select('+publicAccessToken');
  if (!customer) {
    sendResponse(res, 404, false, 'Not found');
    return;
  }
  const stage = (customer.pipelineStage || 'not_started') as ClassPipelineStage;
  if (!CLASS_AFTER_SHOOT_STAGES.has(stage)) {
    sendResponse(
      res,
      400,
      false,
      'Chỉ có thể tạo link feedback sau khi lớp đã hoàn tất buổi chụp.',
    );
    return;
  }
  if (!customer.publicAccessToken) {
    customer.publicAccessToken = crypto.randomBytes(24).toString('hex');
    await customer.save();
  }
  sendResponse(res, 200, true, 'OK', {
    token: customer.publicAccessToken,
    url: `/feedback/${customer._id}?access=${customer.publicAccessToken}`,
  });
};
