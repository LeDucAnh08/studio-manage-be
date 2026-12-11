import type { NextFunction, Request, Response } from 'express';
import { Router } from 'express';
import multer from 'multer';
import { isValidObjectId } from 'mongoose';
import { protect } from '../middleware/auth';
import { requireRole } from '../middleware/role';
import { asyncHandler } from '../middleware/asyncHandler';
import { createRateLimit } from '../middleware/authRateLimit';
import { sendResponse } from '../utils/response';
import PrintUploadFile from '../models/PrintUploadFile';
import PrintOrder from '../models/PrintOrder';
import PrintOrderItem from '../models/PrintOrderItem';
import PrintGiftEntitlement from '../models/PrintGiftEntitlement';
import {
  addSupportNotePrintOrder,
  cancelPrintOrderByActor,
  createPrintOrder,
  getAlbumPrintContext,
  getPrintOrderDetail,
  listPrintOrders,
  quotePrintOrder,
  reconcileOrRefundPrintOrder,
  updatePrintOrderStatus,
} from '../services/printOrders';
import { removePrintFiles, sendPrintStoredFile, storePrintImageBuffer } from '../services/printStorage';
import { WorkflowProblem } from '../services/workflowTransactions';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 20 },
});

const router = Router();
router.use(protect);
router.use(createRateLimit({ limit: 180, windowMs: 60_000, message: 'Thử lại sau một phút.' }));

function handleError(res: any, error: unknown) {
  if (error instanceof WorkflowProblem) {
    sendResponse(res, error.status, false, error.message);
    return;
  }
  throw error;
}

const isStaff = (user: any) => user.roles.some((r: number) => [0, 1, 7].includes(r));
const allowRoles =
  (...roles: number[]) =>
  (req: Request, res: Response, next: NextFunction) => {
    if (!req.user || !req.user.roles.some((r: number) => roles.includes(r))) {
      res.status(403).json({ message: 'Forbidden: insufficient role' });
      return;
    }
    next();
  };

router.post(
  '/files',
  allowRoles(0, 1, 6, 7),
  upload.array('photos', 20),
  asyncHandler(async (req, res) => {
    try {
      const files = (req.files as Express.Multer.File[]) || [];
      if (!files.length) throw new WorkflowProblem(400, 'Vui lòng chọn ít nhất 1 tệp ảnh.');
      const saved = [];
      for (const file of files) {
        const stored = await storePrintImageBuffer(file.buffer);
        const doc = await PrintUploadFile.create({
          owner: req.user!._id,
          originalName: (file.originalname || 'anh-in.jpg').slice(0, 255),
          mimeType: stored.mimeType,
          width: stored.width,
          height: stored.height,
          size: stored.size,
          storageId: stored.storageId,
          thumbStorageId: stored.thumbStorageId,
        });
        saved.push({
          _id: String(doc._id),
          originalName: doc.originalName,
          mimeType: doc.mimeType,
          width: doc.width,
          height: doc.height,
          size: doc.size,
          thumbnailUrl: `/api/print-orders/files/${doc._id}?size=thumb`,
          originalUrl: `/api/print-orders/files/${doc._id}`,
        });
      }
      sendResponse(res, 201, true, 'Đã tải ảnh in lên.', saved);
    } catch (error) {
      handleError(res, error);
    }
  }),
);

router.get(
  '/files/:fileId',
  allowRoles(0, 1, 6, 7),
  asyncHandler(async (req, res) => {
    try {
      if (!isValidObjectId(req.params.fileId)) throw new WorkflowProblem(404, 'Không tìm thấy ảnh.');
      const file = await PrintUploadFile.findOne({
        _id: req.params.fileId,
        deletedAt: null,
      }).lean();
      if (!file) throw new WorkflowProblem(404, 'Không tìm thấy ảnh.');
      if (String(file.owner) !== String(req.user!._id) && !isStaff(req.user)) {
        throw new WorkflowProblem(403, 'Không có quyền truy cập tệp ảnh này.');
      }
      const thumb = req.query.size === 'thumb';
      await sendPrintStoredFile(
        res,
        thumb ? file.thumbStorageId : file.storageId,
        req.query.download === 'true' ? file.originalName : undefined,
      );
    } catch (error) {
      handleError(res, error);
    }
  }),
);

router.delete(
  '/files/:fileId',
  allowRoles(0, 1, 6, 7),
  asyncHandler(async (req, res) => {
    try {
      if (!isValidObjectId(req.params.fileId)) throw new WorkflowProblem(404, 'Không tìm thấy ảnh.');
      const file = await PrintUploadFile.findOne({ _id: req.params.fileId, deletedAt: null });
      if (!file) throw new WorkflowProblem(404, 'Không tìm thấy ảnh.');
      if (String(file.owner) !== String(req.user!._id) && !isStaff(req.user)) {
        throw new WorkflowProblem(403, 'Không có quyền xóa tệp ảnh này.');
      }
      const items = await PrintOrderItem.find({ uploadFile: file._id })
        .select('printOrder')
        .lean();
      if (items.length > 0) {
        const activeOrder = await PrintOrder.exists({
          _id: { $in: items.map((i) => i.printOrder) },
          status: { $nin: ['completed', 'cancelled'] },
        });
        if (activeOrder) {
          throw new WorkflowProblem(409, 'Không thể xóa ảnh nguồn khi đơn in chưa hoàn thành.');
        }
      }
      file.deletedAt = new Date();
      await file.save();
      await removePrintFiles([file.storageId, file.thumbStorageId]);
      sendResponse(res, 200, true, 'Đã xóa ảnh.');
    } catch (error) {
      handleError(res, error);
    }
  }),
);

router.get(
  '/entitlements/me',
  allowRoles(0, 1, 6, 7),
  asyncHandler(async (req, res) => {
    try {
      const clientId =
        isStaff(req.user) && req.query.clientId && isValidObjectId(String(req.query.clientId))
          ? String(req.query.clientId)
          : String(req.user!._id);
      const rows = await PrintGiftEntitlement.find({ client: clientId })
        .sort({ createdAt: -1 })
        .lean();
      sendResponse(res, 200, true, 'OK', rows);
    } catch (error) {
      handleError(res, error);
    }
  }),
);

router.get(
  '/albums/:sourceType/:sourceOrderId/context',
  allowRoles(0, 1, 6, 7),
  asyncHandler(async (req, res) => {
    try {
      const sourceType =
        req.params.sourceType === 'concept'
          ? 'concept'
          : req.params.sourceType === 'yearbook'
            ? 'yearbook'
            : (() => {
                throw new WorkflowProblem(404, 'Loại album không hợp lệ.');
              })();
      const ctx = await getAlbumPrintContext(sourceType, req.params.sourceOrderId, req.user!);
      sendResponse(res, 200, true, 'OK', ctx);
    } catch (error) {
      handleError(res, error);
    }
  }),
);

router.post(
  '/quote',
  allowRoles(0, 1, 6, 7),
  asyncHandler(async (req, res) => {
    try {
      const quote = await quotePrintOrder(req.body || {}, req.user!);
      sendResponse(res, 200, true, 'OK', quote);
    } catch (error) {
      handleError(res, error);
    }
  }),
);

router.post(
  '/',
  allowRoles(0, 1, 6, 7),
  asyncHandler(async (req, res) => {
    try {
      const created = await createPrintOrder(
        req.body || {},
        req.user!,
        req.get('Idempotency-Key') || '',
      );
      const detail = await getPrintOrderDetail(String(created._id), req.user!);
      sendResponse(res, 201, true, 'Đã tạo đơn in ảnh.', detail);
    } catch (error) {
      handleError(res, error);
    }
  }),
);

router.get(
  '/',
  allowRoles(0, 1, 6, 7),
  asyncHandler(async (req, res) => {
    try {
      const result = await listPrintOrders(req.query, req.user!);
      sendResponse(res, 200, true, 'OK', result);
    } catch (error) {
      handleError(res, error);
    }
  }),
);

router.get(
  '/:id',
  allowRoles(0, 1, 6, 7),
  asyncHandler(async (req, res) => {
    try {
      const detail = await getPrintOrderDetail(req.params.id, req.user!);
      sendResponse(res, 200, true, 'OK', detail);
    } catch (error) {
      handleError(res, error);
    }
  }),
);

router.get(
  '/:id/items/:itemId/image',
  allowRoles(0, 1, 6, 7),
  asyncHandler(async (req, res) => {
    try {
      const detail = await getPrintOrderDetail(req.params.id, req.user!);
      const item = detail.items.find((i: any) => String(i._id) === req.params.itemId);
      if (!item || !item.uploadFile) {
        throw new WorkflowProblem(404, 'Không tìm thấy ảnh của đơn in.');
      }
      const file = await PrintUploadFile.findById(item.uploadFile).lean();
      if (!file) throw new WorkflowProblem(404, 'Tệp ảnh không còn tồn tại.');
      const thumb = req.query.size === 'thumb';
      await sendPrintStoredFile(
        res,
        thumb ? file.thumbStorageId : file.storageId,
        req.query.download === 'true' ? item.fileName || file.originalName : undefined,
      );
    } catch (error) {
      handleError(res, error);
    }
  }),
);

router.patch(
  '/:id/status',
  requireRole(0, 1),
  asyncHandler(async (req, res) => {
    try {
      const updated = await updatePrintOrderStatus(req.params.id, req.user!, req.body || {});
      const detail = await getPrintOrderDetail(String(updated._id), req.user!);
      sendResponse(res, 200, true, 'Đã cập nhật trạng thái đơn in.', detail);
    } catch (error) {
      handleError(res, error);
    }
  }),
);

router.post(
  '/:id/cancel',
  requireRole(0, 1, 6),
  asyncHandler(async (req, res) => {
    try {
      const cancelled = await cancelPrintOrderByActor(
        req.params.id,
        req.user!,
        req.body?.reason,
      );
      const detail = await getPrintOrderDetail(String(cancelled._id), req.user!);
      sendResponse(res, 200, true, 'Đã hủy đơn in ảnh.', detail);
    } catch (error) {
      handleError(res, error);
    }
  }),
);

router.post(
  '/:id/reconcile',
  requireRole(0, 1),
  asyncHandler(async (req, res) => {
    try {
      const updated = await reconcileOrRefundPrintOrder(
        req.params.id,
        req.user!,
        'manual_payment',
        req.body || {},
      );
      const detail = await getPrintOrderDetail(String(updated._id), req.user!);
      sendResponse(res, 200, true, 'Đã xác nhận thanh toán thủ công cho đơn in.', detail);
    } catch (error) {
      handleError(res, error);
    }
  }),
);

router.post(
  '/:id/refund',
  requireRole(0, 1),
  asyncHandler(async (req, res) => {
    try {
      const updated = await reconcileOrRefundPrintOrder(
        req.params.id,
        req.user!,
        'refund',
        req.body || {},
      );
      const detail = await getPrintOrderDetail(String(updated._id), req.user!);
      sendResponse(res, 200, true, 'Đã ghi nhận hoàn tiền đơn in.', detail);
    } catch (error) {
      handleError(res, error);
    }
  }),
);

router.post(
  '/:id/note',
  allowRoles(0, 1, 7),
  asyncHandler(async (req, res) => {
    try {
      const updated = await addSupportNotePrintOrder(req.params.id, req.user!, req.body?.note);
      const detail = await getPrintOrderDetail(String(updated._id), req.user!);
      sendResponse(res, 200, true, 'Đã lưu ghi chú đơn in.', detail);
    } catch (error) {
      handleError(res, error);
    }
  }),
);

export default router;
