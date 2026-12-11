import { Router } from 'express';
import multer from 'multer';
import { protect } from '../middleware/auth';
import { requireRole } from '../middleware/role';
import { asyncHandler } from '../middleware/asyncHandler';
import { sendResponse } from '../utils/response';
import {
  createPrintCatalogItem,
  ensureDefaultPrintCatalog,
  loadPrintCatalog,
  softDeletePrintCatalogItem,
  updatePrintCatalogItem,
  type PrintCatalogKind,
} from '../services/printCatalog';
import { storePrintCatalogImage } from '../services/printStorage';
import { WorkflowProblem } from '../services/workflowTransactions';

const VALID_KINDS = new Set<PrintCatalogKind>([
  'materials',
  'sizes',
  'frames',
  'glasses',
  'products',
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, files: 1 },
});

const router = Router();
router.use(protect);

function parseKind(raw: string): PrintCatalogKind {
  if (!VALID_KINDS.has(raw as PrintCatalogKind)) {
    throw new WorkflowProblem(404, 'Không có danh mục sản phẩm in này.');
  }
  return raw as PrintCatalogKind;
}

function handleError(res: any, error: unknown) {
  if (error instanceof WorkflowProblem) {
    sendResponse(res, error.status, false, error.message);
    return;
  }
  throw error;
}

router.get(
  '/',
  asyncHandler(async (req, res) => {
    try {
      await ensureDefaultPrintCatalog();
      const isAdmin = req.user!.roles.some((r) => r === 0 || r === 1);
      const includeInactive = isAdmin && req.query.includeInactive === 'true';
      sendResponse(res, 200, true, 'OK', await loadPrintCatalog(includeInactive));
    } catch (error) {
      handleError(res, error);
    }
  }),
);

router.post(
  '/upload-image',
  requireRole(0, 1),
  upload.single('image'),
  asyncHandler(async (req, res) => {
    try {
      if (!req.file) throw new WorkflowProblem(400, 'Vui lòng chọn tệp ảnh minh họa.');
      const url = await storePrintCatalogImage(req.file);
      sendResponse(res, 201, true, 'Đã tải ảnh minh họa.', { url });
    } catch (error) {
      handleError(res, error);
    }
  }),
);

router.post(
  '/:kind',
  requireRole(0, 1),
  asyncHandler(async (req, res) => {
    try {
      const kind = parseKind(req.params.kind);
      const created = await createPrintCatalogItem(kind, req.body || {});
      sendResponse(res, 201, true, 'Đã thêm lựa chọn sản phẩm in.', created);
    } catch (error) {
      handleError(res, error);
    }
  }),
);

router.put(
  '/:kind/:id',
  requireRole(0, 1),
  asyncHandler(async (req, res) => {
    try {
      const kind = parseKind(req.params.kind);
      const updated = await updatePrintCatalogItem(kind, req.params.id, req.body || {});
      sendResponse(res, 200, true, 'Đã cập nhật lựa chọn sản phẩm in.', updated);
    } catch (error) {
      handleError(res, error);
    }
  }),
);

router.delete(
  '/:kind/:id',
  requireRole(0, 1),
  asyncHandler(async (req, res) => {
    try {
      const kind = parseKind(req.params.kind);
      const deleted = await softDeletePrintCatalogItem(kind, req.params.id);
      sendResponse(res, 200, true, 'Đã xóa mềm lựa chọn sản phẩm in.', deleted);
    } catch (error) {
      handleError(res, error);
    }
  }),
);

export default router;
