import { Router } from 'express';
import { actor, handle, roles, type SqlActor } from './http';
import { sqlProtect, lockActor } from './accounts';
import {
  entityId,
  integer,
  json,
  readJson,
  readSql,
  SqlProblem,
  transaction,
  type SqlUnit,
  externalAliases,
} from './database';
import { text } from './catalog';
import { isOperator } from './salePolicy';
import { createYearbook } from './yearbook';
import { checkoutConceptSql } from './conceptOrders';
import { createRentalSql } from './rentals';
import { saleSummary, saleSummaryFingerprint } from './saleSummary';
import { sendResponse } from '../utils/response';

const services = ['yearbook', 'concept', 'rental'];
function payloadInput(value: any) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    JSON.stringify(value).length > 1000000
  )
    throw new SqlProblem(400, 'Thông tin yêu cầu không hợp lệ hoặc vượt quá 1 MB.');
  return value;
}
async function load(unit: SqlUnit, id: string, user: SqlActor, lock = false) {
  const row = await unit.one(
    'SELECT * FROM sales_order_proposals WHERE id=?' + (lock ? ' FOR UPDATE' : ''),
    [entityId(id)],
  );
  if (
    !row ||
    (!isOperator(user) &&
      (!user.roles.includes(6) || String(row.client_id) !== user.sqlId || row.status === 'draft'))
  )
    throw new SqlProblem(404, 'Không tìm thấy yêu cầu đặt hộ.');
  return row;
}
async function dto(unit: SqlUnit, row: any, user: SqlActor) {
  const client = await unit.one('SELECT name,username FROM users WHERE id=?', [row.client_id]);
  const revisions = await unit.rows(
    'SELECT r.*,u.name AS sender_name,u.username AS sender_username FROM sales_proposal_revisions r JOIN users u ON u.id=r.sent_by WHERE r.proposal_id=? ORDER BY r.version DESC',
    [row.id],
  );
  const current = revisions.find((r) => r.version === row.version);
  const order = current?.order_id
    ? await unit.one('SELECT id,service_type FROM orders WHERE id=?', [current.order_id])
    : null;
  const orderId = order
    ? await unit.external(
        'orders',
        order.id,
        row.service_type === 'yearbook'
          ? 'bookings'
          : row.service_type === 'concept'
            ? 'conceptorders'
            : 'rentalorders',
      )
    : null;
  return {
    _id: String(row.id),
    serviceType: row.service_type,
    clientId: await unit.external('users', row.client_id, 'users'),
    clientName: client?.name || client?.username || '',
    version: row.version,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(isOperator(user)
      ? { payload: readJson(row.payload, {}), editorState: readJson(row.editor_state, null) }
      : {}),
    revisions: revisions.map((r) => ({
      version: r.version,
      payload: readJson(r.payload, {}),
      summary: readJson(r.summary, {}),
      sentBy: r.sender_name || r.sender_username,
      sentAt: r.sent_at,
      respondedAt: r.responded_at,
      responseNote: r.response_note,
    })),
    orderPath: orderId
      ? row.service_type === 'yearbook'
        ? `/account/bookings/${orderId}`
        : row.service_type === 'concept'
          ? `/account/concept-orders/${orderId}?payment=deposit`
          : `/account/rentals/${orderId}?payment=deposit`
      : null,
  };
}
export function saleProposalRoutes() {
  const router = Router();
  router.use(sqlProtect, roles(0, 1, 6, 7));
  router.get(
    '/dashboard',
    roles(0, 1, 7),
    handle(async (_req, res) => {
      const data = await readSql(async (unit) => {
        const row = await unit.one(`SELECT
        (SELECT COUNT(*) FROM yearbook_orders WHERE intake_status='pending') AS pending,
        ((SELECT COUNT(*) FROM yearbook_orders WHERE lifecycle='awaiting_deposit')+(SELECT COUNT(*) FROM concept_orders WHERE status='awaiting_deposit')+(SELECT COUNT(*) FROM rental_orders WHERE status='awaiting_deposit')) AS awaitingDeposit,
        ((SELECT COUNT(*) FROM schedules WHERE status='confirmed' AND start_at>=UTC_TIMESTAMP(3) AND start_at<DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 7 DAY))+(SELECT COUNT(*) FROM concept_orders WHERE status='confirmed' AND start_at>=UTC_TIMESTAMP(3) AND start_at<DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 7 DAY))) AS upcoming,
        (SELECT COUNT(*) FROM yearbook_orders y WHERE y.lifecycle='confirmed' AND (SELECT COUNT(*) FROM studentYearbook m WHERE m.order_id=y.order_id)<y.members_count) AS missingStudents,
        (SELECT COUNT(*) FROM rental_orders WHERE (status='confirmed' AND requested_receive_date BETWEEN DATE(UTC_TIMESTAMP()+INTERVAL 7 HOUR) AND DATE(UTC_TIMESTAMP()+INTERVAL 7 HOUR)+INTERVAL 7 DAY) OR (status='checked_out' AND requested_return_date<=DATE(UTC_TIMESTAMP()+INTERVAL 7 HOUR)+INTERVAL 7 DAY)) AS rentalsDue,
        (SELECT COUNT(*) FROM sales_order_proposals WHERE status='sent') AS proposals`);
        return Object.fromEntries(Object.entries(row!).map(([key, value]) => [key, Number(value)]));
      });
      sendResponse(res, 200, true, 'OK', data);
    }),
  );
  router.get(
    '/customers',
    roles(0, 1, 7),
    handle(async (req, res) => {
      const search = text(req.query.search || '', 100, false);
      const result = await readSql(async (unit) => {
        const rows = await unit.rows(
          "SELECT id,username,name,email FROM users WHERE role_id=6 AND is_active=1 AND (?='' OR LOCATE(?,CONCAT(username,' ',COALESCE(name,''),' ',COALESCE(email,'')))>0) ORDER BY name,username LIMIT 30",
          [search, search],
        );
        return Promise.all(
          rows.map(async (row) => ({
            _id: await unit.external('users', row.id, 'users'),
            name: row.name || row.username,
            username: row.username,
          })),
        );
      });
      sendResponse(res, 200, true, 'OK', result);
    }),
  );
  router.get(
    '/',
    handle(async (req, res) => {
      const user = actor(req),
        page = integer(req.query.page ?? 1, 'Trang', 1, 100000);
      const result = await readSql(async (unit) => {
        const where = isOperator(user) ? '' : "WHERE client_id=? AND status<>'draft'";
        const params = isOperator(user) ? [] : [user.sqlId];
        const count = await unit.one(
          'SELECT COUNT(*) AS n FROM sales_order_proposals ' + where,
          params,
        );
        const rows = await unit.rows(
          `SELECT p.id,p.client_id,p.service_type,p.version,p.status,p.updated_at,u.name AS client_name,u.username AS client_username FROM sales_order_proposals p JOIN users u ON u.id=p.client_id ${where} ORDER BY p.updated_at DESC,p.id DESC LIMIT 20 OFFSET ${(page - 1) * 20}`,
          params,
        );
        const clients = await externalAliases(
          unit,
          'users',
          rows.map((row) => String(row.client_id)),
          'users',
        );
        return {
          data: rows.map((row) => ({
            _id: String(row.id),
            clientId: clients.get(String(row.client_id)),
            clientName: row.client_name || row.client_username,
            serviceType: row.service_type,
            version: row.version,
            status: row.status,
            updatedAt: row.updated_at,
            orderPath: null,
            revisions: [],
          })),
          total: Number(count!.n),
        };
      });
      sendResponse(res, 200, true, 'OK', result.data, { page, limit: 20, total: result.total });
    }),
  );
  router.post(
    '/',
    roles(0, 1, 7),
    handle(async (req, res) => {
      if (!services.includes(req.body.serviceType))
        throw new SqlProblem(400, 'Chọn dịch vụ hợp lệ.');
      const payload = payloadInput(req.body.payload),
        editorState = req.body.editorState == null ? null : payloadInput(req.body.editorState);
      const result = await transaction(async (unit) => {
        const user = await lockActor(unit, actor(req), [0, 1, 7]);
        const clientId = await unit.resolve('users', req.body.clientId, ['users']);
        const client = await unit.one('SELECT role_id,is_active FROM users WHERE id=? FOR UPDATE', [
          clientId,
        ]);
        if (!client || client.role_id !== 6 || !client.is_active)
          throw new SqlProblem(400, 'Chọn tài khoản khách hàng đang hoạt động.');
        const id = await unit.insert('sales_order_proposals', {
          client_id: clientId,
          service_type: req.body.serviceType,
          payload: json(payload),
          editor_state: json(editorState),
          created_by: user.sqlId,
          updated_by: user.sqlId,
          created_at: new Date(),
          updated_at: new Date(),
        });
        return dto(unit, await load(unit, id, user), user);
      });
      sendResponse(res, 201, true, 'Đã lưu nháp yêu cầu; chưa đặt dịch vụ.', result);
    }),
  );
  router.get(
    '/:id',
    handle(async (req, res) =>
      sendResponse(
        res,
        200,
        true,
        'OK',
        await readSql(async (unit) =>
          dto(unit, await load(unit, req.params.id, actor(req)), actor(req)),
        ),
      ),
    ),
  );
  router.post(
    '/:id/:action',
    handle(async (req, res) => {
      const action = req.params.action;
      if (!['save', 'send', 'withdraw', 'decline', 'confirm'].includes(action))
        throw new SqlProblem(404, 'Thao tác không hợp lệ.');
      const result = await transaction(async (unit) => {
        const user = await lockActor(
          unit,
          actor(req),
          ['confirm', 'decline'].includes(action) ? [6] : [0, 1, 7],
        );
        const row = await load(unit, req.params.id, user, true);
        if (row.version !== req.body.expectedVersion)
          throw new SqlProblem(409, 'Yêu cầu đã thay đổi. Vui lòng tải lại phiên bản mới.');
        const revision = await unit.one(
          'SELECT * FROM sales_proposal_revisions WHERE proposal_id=? AND version=? FOR UPDATE',
          [row.id, row.version],
        );
        if (action === 'confirm' && row.status === 'confirmed') return dto(unit, row, user);
        if (row.status === 'confirmed') throw new SqlProblem(409, 'Yêu cầu đã tạo đơn chính thức.');
        const now = new Date();
        if (action === 'save') {
          const payload = payloadInput(req.body.payload),
            editorState = req.body.editorState == null ? null : payloadInput(req.body.editorState);
          await unit.update('sales_order_proposals', 'id', row.id, {
            payload: json(payload),
            editor_state: json(editorState),
            version: row.version + 1,
            status: 'draft',
            updated_by: user.sqlId,
            updated_at: now,
          });
        } else if (action === 'send') {
          if (row.status !== 'draft')
            throw new SqlProblem(409, 'Chỉ gửi bản nháp; muốn gửi lại hãy lưu phiên bản mới.');
          const payload = readJson<any>(row.payload, {}),
            summary = await saleSummary(unit, row.service_type, payload);
          await unit.insert('sales_proposal_revisions', {
            proposal_id: row.id,
            version: row.version,
            payload: json(payload),
            summary: json(summary),
            sent_by: user.sqlId,
            sent_at: now,
          });
          await unit.update('sales_order_proposals', 'id', row.id, {
            status: 'sent',
            updated_at: now,
            updated_by: user.sqlId,
          });
        } else if (action === 'withdraw') {
          await unit.update('sales_order_proposals', 'id', row.id, {
            status: 'withdrawn',
            version: row.version + 1,
            updated_at: now,
            updated_by: user.sqlId,
          });
        } else {
          if (row.status !== 'sent' || !revision)
            throw new SqlProblem(409, 'Bản yêu cầu không còn chờ xác nhận.');
          if (action === 'decline') {
            await unit.update('sales_proposal_revisions', 'id', revision.id, {
              responded_at: now,
              response_note: text(req.body.note, 1000),
            });
            await unit.update('sales_order_proposals', 'id', row.id, {
              status: 'declined',
              updated_at: now,
            });
          } else {
            if (req.body.accepted !== true)
              throw new SqlProblem(
                400,
                'Vui lòng đồng ý nội dung, giá và điều khoản trước khi đặt.',
              );
            const payload = readJson<any>(revision.payload, {});
            if (
              saleSummaryFingerprint(await saleSummary(unit, row.service_type, payload)) !==
              saleSummaryFingerprint(readJson(revision.summary, {}))
            )
              throw new SqlProblem(
                409,
                'Giá hoặc điều khoản đã thay đổi. Vui lòng nhờ Sale gửi lại yêu cầu.',
              );
            const key = `sale-proposal-${row.id}-${row.version}`;
            let orderId: string;
            if (row.service_type === 'yearbook')
              orderId = await unit.resolve(
                'orders',
                (await createYearbook(unit, user, payload, key)).id,
                ['bookings'],
              );
            else {
              const created =
                row.service_type === 'concept'
                  ? await checkoutConceptSql(user, payload, key, unit)
                  : await createRentalSql(user, payload, key, unit);
              orderId = await unit.resolve(
                'orders',
                created.data._id,
                row.service_type === 'concept' ? ['conceptorders'] : ['rentalorders'],
              );
            }
            await unit.update('sales_proposal_revisions', 'id', revision.id, {
              order_id: orderId,
              responded_at: now,
            });
            await unit.update('sales_order_proposals', 'id', row.id, {
              status: 'confirmed',
              updated_at: now,
            });
            await unit.insert('order_events', {
              order_id: orderId,
              source: row.service_type === 'yearbook' ? 'workflow' : row.service_type,
              action: 'sale-proposal.confirm',
              message: `Khách xác nhận yêu cầu đặt hộ ${row.id}, phiên bản ${row.version}. Người soạn: ${await unit.external('users', revision.sent_by, 'users')}.`,
              actor_id: user.sqlId,
              audience: 'client',
              occurred_at: now,
            });
          }
        }
        return dto(unit, await load(unit, row.id, user), user);
      }, action === 'confirm');
      sendResponse(
        res,
        200,
        true,
        action === 'confirm' ? 'Đã tạo đơn sau khi khách xác nhận.' : 'Đã cập nhật yêu cầu.',
        result,
      );
    }),
  );
  return router;
}
