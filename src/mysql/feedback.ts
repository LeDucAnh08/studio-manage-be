import { Router } from 'express';
import { sqlProtect, lockActor } from './accounts';
import { actor, roles, handle } from './http';
import { readSql, transaction, integer, SqlProblem, type SqlUnit } from './database';
import { classDto } from './staffData';
import { sendResponse } from '../utils/response';
async function dto(unit: SqlUnit, row: Record<string, any>) {
  const cls = row.class_id
    ? await unit.one('SELECT * FROM classYearbook WHERE id=?', [row.class_id])
    : null;
  return {
    _id: await unit.external('feedback', row.id, 'feedbacks'),
    customer: cls ? await classDto(unit, cls) : null,
    phone: row.phone,
    crewFeedback: row.crew_rating
      ? { rating: row.crew_rating, description: row.crew_description }
      : undefined,
    albumFeedback: row.album_rating
      ? { rating: row.album_rating, description: row.album_description }
      : undefined,
    rating: row.rating,
    comment: row.comment,
    content: row.content,
    suggestion: row.suggestion,
    isRead: !!row.is_read,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
export function feedbackRoutes() {
  const router = Router();
  router.use(sqlProtect, roles(0, 1));
  router.get(
    '/',
    handle(async (req, res) => {
      const page = integer(req.query.page ?? 1, 'Trang', 1, 100000),
        limit = integer(req.query.limit ?? 20, 'Số dòng', 1, 100),
        read = req.query.isRead === 'true' ? 1 : req.query.isRead === 'false' ? 0 : null;
      const result = await readSql(async (unit) => {
        const rows = await unit.rows(
            'SELECT * FROM feedback WHERE (? IS NULL OR is_read=?) ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?',
            [read, read, limit, (page - 1) * limit],
          ),
          counts = await unit.one(
            'SELECT COUNT(*) AS total,SUM(is_read=0) AS unread FROM feedback',
          );
        return {
          data: await Promise.all(rows.map((row) => dto(unit, row))),
          total: Number(counts!.total),
          unread: Number(counts!.unread || 0),
        };
      });
      sendResponse(res, 200, true, 'OK', result.data, {
        page,
        limit,
        total: result.total,
        totalRead: result.total - result.unread,
        totalUnread: result.unread,
      });
    }),
  );
  router.patch(
    '/:id/read',
    handle(async (req, res) => {
      if (req.body?.isRead !== undefined && typeof req.body.isRead !== 'boolean')
        throw new SqlProblem(400, 'Trạng thái đã đọc không hợp lệ.');
      const result = await transaction(async (unit) => {
        await lockActor(unit, actor(req), [0, 1]);
        const id = await unit.resolve('feedback', req.params.id, ['feedbacks']),
          row = await unit.one('SELECT * FROM feedback WHERE id=? FOR UPDATE', [id]);
        if (!row) throw new SqlProblem(404, 'Không tìm thấy đánh giá.');
        await unit.update('feedback', 'id', id, {
          is_read: req.body?.isRead ?? true,
          updated_at: new Date(),
        });
        return dto(unit, { ...row, is_read: req.body?.isRead ?? true });
      });
      sendResponse(res, 200, true, 'Cập nhật thành công', result);
    }),
  );
  router.delete(
    '/:id',
    handle(async (req, res) => {
      await transaction(async (unit) => {
        await lockActor(unit, actor(req), [0, 1]);
        const id = await unit.resolve('feedback', req.params.id, ['feedbacks']),
          row = await unit.one('SELECT * FROM feedback WHERE id=? FOR UPDATE', [id]);
        if (!row) throw new SqlProblem(404, 'Không tìm thấy đánh giá.');
        if (row.order_id)
          throw new SqlProblem(409, 'Đánh giá liên kết đơn không thể xóa qua màn hình cũ.');
        await unit.execute('DELETE FROM feedback WHERE id=?', [id]);
      });
      sendResponse(res, 200, true, 'Đã xóa feedback');
    }),
  );
  return router;
}
