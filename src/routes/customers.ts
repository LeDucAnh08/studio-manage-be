import type { NextFunction, Request, Response } from 'express';
import { Router } from 'express';
import { protect } from '../middleware/auth';
import { asyncHandler } from '../middleware/asyncHandler';
import * as c from '../controllers/customerController';

const allowRoles =
  (...roles: number[]) =>
  (req: Request, res: Response, next: NextFunction) => {
    if (!req.user || !req.user.roles.some((r: number) => roles.includes(r))) {
      res.status(403).json({ message: 'Forbidden: insufficient role' });
      return;
    }
    next();
  };

const router = Router();

router.use(protect, allowRoles(0, 1, 7));

router.route('/').get(asyncHandler(c.getAll)).post(asyncHandler(c.create));
router.get('/:id/students', asyncHandler(c.getStudents));
router.get('/:id/public-link', allowRoles(0, 1), asyncHandler(c.getPublicLink));
router.get('/:id/feedback-link', asyncHandler(c.getFeedbackLink));
router.post('/:id/stage', asyncHandler(c.updateStage));
router.post('/:id/notes', asyncHandler(c.addNote));
router.post('/:id/folder', asyncHandler(c.createOrLinkFolder));
router.post('/:id/contract', asyncHandler(c.createContract));
router
  .route('/:id')
  .get(asyncHandler(c.getOne))
  .put(asyncHandler(c.update))
  .delete(allowRoles(0, 1), asyncHandler(c.remove));

export default router;
