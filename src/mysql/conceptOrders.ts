import { isOperator, saleConceptActions } from './salePolicy';
import { Router } from 'express';
import {
  readSql,
  readJson,
  transaction,
  SqlProblem,
  integer,
  json,
  type SqlUnit,
} from './database';
import { actor, handle, roles, type SqlActor } from './http';
import { sqlProtect, lockActor } from './accounts';
import { advanceVersion, claimCommand, commandKey, digest } from './commands';
import { conceptRange, CONCEPT_SETTINGS, loadConceptPackage, text } from './catalog';
import { publicPortfolio } from './portfolio';
import { createPaymentRequest, paymentProviderConfig, postPayment } from './payments';
import { sendResponse } from '../utils/response';
import { createRateLimit } from '../middleware/authRateLimit';
import {
  availableConceptSlots,
  loadConceptOrder,
  conceptOrderDto,
  saveConceptOrder,
  conceptEvent,
  conceptStatuses,
  canRescheduleConcept,
  cancellationConcept,
  adminConcept,
  ownerConcept,
  assignedConcept,
  netConcept,
  validateConceptResources,
} from './conceptOrderStore';
import { dayString, calendarDay, rentalStockAvailable } from './rentalStore';

function assert(ok: unknown, message: string, status = 409): asserts ok {
  if (!ok) throw new SqlProblem(status, message);
}
function referenceLink(value: unknown) {
  const raw = text(value, 1000);
  try {
    const url = new URL(raw);
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch {}
  throw new SqlProblem(400, 'Dùng đường dẫn HTTPS hợp lệ.');
}
export async function expireConceptOrdersSql(now = new Date()) {
  return transaction(async (unit) => {
    const rows = await unit.rows(
      "SELECT order_id FROM concept_orders WHERE status='awaiting_deposit' AND reservation_status='held' AND reservation_expires_at<=?",
      [now],
    );
    for (const row of rows) {
      const order = await loadConceptOrder(unit, String(row.order_id), undefined, true);
      order.status = 'expired';
      order.reservation.status = 'released';
      order.refundDue = netConcept(order);
      order.version++;
      await unit.execute(
        "UPDATE payment_requests SET status='void' WHERE order_id=? AND status='pending'",
        [order._sqlId],
      );
      conceptEvent(order, 'expired', 'Hết thời hạn cọc; đã giải phóng giữ chỗ.');
      await saveConceptOrder(unit, order);
    }
    return rows.length;
  }, true);
}
export async function checkoutConceptSql(
  by: SqlActor,
  body: any,
  keyValue: unknown,
  existingUnit?: SqlUnit,
  createdBy: SqlActor = by,
) {
  const key = commandKey(keyValue),
    fingerprint = digest(body);
  return transaction(
    async (unit) => {
      await lockActor(unit, by, [6]);
      const prior = await unit.one(
        "SELECT id,creation_fingerprint FROM orders WHERE client_id=? AND service_type='concept' AND creation_key=? FOR UPDATE",
        [by.sqlId, key],
      );
      if (prior) {
        assert(prior.creation_fingerprint === fingerprint, 'Khóa checkout đã được dùng.');
        return {
          replay: true,
          data: await conceptOrderDto(unit, await loadConceptOrder(unit, String(prior.id), by), by),
        };
      }
      if (process.env.CUSTOMER_EMAIL_VERIFICATION_ENABLED === 'true') {
        const user = await unit.one('SELECT email,email_verified_at FROM users WHERE id=?', [
          by.sqlId,
        ]);
        assert(user?.email && user.email_verified_at, 'Xác thực email trước khi đặt cọc.', 403);
      }
      const pending = await unit.one<{ count: string }>(
        "SELECT COUNT(*) AS count FROM concept_orders c JOIN orders o ON o.id=c.order_id WHERE o.client_id=? AND c.status='awaiting_deposit' AND c.reservation_status='held' AND c.reservation_expires_at>UTC_TIMESTAMP(3)",
        [by.sqlId],
      );
      assert(integer(pending!.count) < 2, 'Bạn đang có hai đơn chờ cọc.');
      const { row, pkg } = await loadConceptPackage(unit, body.packageId);
      assert(
        body.packageVersion === pkg.version && body.accepted === true,
        'Kiểm tra và đồng ý giá gói hiện tại.',
      );
      const { start, end } = conceptRange(pkg, body.startAt),
        people = integer(body.people, 'Số người', 1, pkg.maxPeople),
        phone = text(body.phone, 25);
      assert(/^(?:0\d{9}|\+84\d{9})$/.test(phone), 'Số điện thoại không hợp lệ.', 400);
      assert(
        Array.isArray(body.references) && body.references.length <= 10,
        'Tối đa 10 link ảnh mẫu.',
        400,
      );
      const now = new Date(),
        expiresAt = new Date(+now + 15 * 60000),
        snapshot = {
          ...pkg,
          printGift: readJson<Record<string, any>>(row.content, {}).printGift ?? { enabled: false },
          conceptName: row.name,
          deposit: Math.ceil((pkg.price * 30) / 100),
          policyVersion: 1,
          depositPercent: 30,
          holdMinutes: 15,
          freeFeedbackRounds: 2,
          acceptedAt: now,
        };
      const input = body.wardrobeMeasurements,
        measurementMode = input !== undefined,
        costumeInput = measurementMode && body.costumes === undefined ? [] : body.costumes;
      assert(
        Array.isArray(costumeInput) && costumeInput.length <= 100,
        'Danh sách trang phục không hợp lệ.',
        400,
      );
      const measurements: any[] = [];
      if (measurementMode) {
        assert(
          Array.isArray(input) &&
            input.length <= 100 &&
            (pkg.costumeCount > 0
              ? input.length === people
              : input.length === 0 || input.length === people) &&
            costumeInput.length === 0,
          'Điền size, chiều cao và cân nặng cho từng người để studio chuẩn bị trang phục.',
          400,
        );
        for (const person of input) {
          const size = text(person?.size, 12);
          assert(
            typeof person?.heightCm === 'number' &&
              Number.isFinite(person.heightCm) &&
              person.heightCm >= 30 &&
              person.heightCm <= 250 &&
              typeof person?.weightKg === 'number' &&
              Number.isFinite(person.weightKg) &&
              person.weightKg >= 1 &&
              person.weightKg <= 350,
            'Chiều cao hoặc cân nặng không hợp lệ.',
            400,
          );
          measurements.push({ size, heightCm: person.heightCm, weightKg: person.weightKg });
        }
      }
      const costumes: any[] = [],
        seen = new Set<string>();
      for (const costume of costumeInput) {
        const id = await unit.resolve('costumes', costume?.costumeId, ['costumes']),
          size = text(costume?.size, 12),
          key = id + ':' + size;
        assert(!seen.has(key), 'Trang phục bị trùng.', 400);
        seen.add(key);
        costumes.push({
          costumeSqlId: id,
          costumeId: await unit.external('costumes', id, 'costumes'),
          size,
          quantity: integer(costume.quantity, 'Số lượng', 1, 100),
        });
      }
      const photographerSqlId = await unit.resolve('users', body.photographerId, ['users']);
      const draft: any = {
        snapshot,
        startAt: start,
        endAt: end,
        conceptSqlId: String(row.id),
        photographerSqlId,
        costumes,
      };
      await validateConceptResources(unit, draft);
      const id = await unit.insert('orders', {
        service_type: 'concept',
        client_id: by.sqlId,
        creation_key: key,
        creation_fingerprint: fingerprint,
        contact_name: text(body.contactName, 100),
        phone,
        note: null,
        version: 0,
        created_at: now,
        updated_at: now,
      });
      await unit.execute(
        "INSERT INTO concept_orders (order_id,service_type,concept_id,snapshot,people,brief,reference_links,start_at,end_at,original_start_at,status,reservation_status,reservation_expires_at,wardrobe_status,reschedule_count,refund_due,retained) VALUES (?,'concept',?,?,?,?,?,?,?,?,'awaiting_deposit','held',?,'pending',0,0,0)",
        [
          id,
          row.id,
          json(snapshot),
          people,
          text(body.brief, 4000, false),
          json(body.references.map(referenceLink)),
          start,
          end,
          start,
          expiresAt,
        ],
      );
      await unit.insert('order_crew', {
        order_id: id,
        user_id: photographerSqlId,
        role: 'photographer',
        phase: 'assigned',
        start_at: start,
        end_at: end,
      });
      for (const [position, person] of measurements.entries())
        await unit.insert('concept_participants', {
          order_id: id,
          position,
          size: person.size,
          height_cm: person.heightCm,
          weight_kg: person.weightKg,
        });
      for (const costume of costumes)
        await unit.insert('costume_reservations', {
          order_id: id,
          costume_id: costume.costumeSqlId,
          size: costume.size,
          quantity: costume.quantity,
          receive_date: dayString(start),
          return_date: dayString(end),
          phase: 'concept',
          status: 'held',
          expires_at: expiresAt,
          name_snapshot: costume.name,
        });
      await createPaymentRequest(unit, {
        orderId: id,
        kind: 'deposit',
        amount: snapshot.deposit,
        expiresAt,
      });
      await unit.insert('order_events', {
        order_id: id,
        source: 'concept',
        action: 'checkout',
        message: 'Đang giữ chỗ 15 phút; chờ cọc 30%.',
        actor_id: createdBy.sqlId,
        occurred_at: now,
      });
      return {
        replay: false,
        data: await conceptOrderDto(unit, await loadConceptOrder(unit, id, by), by),
      };
    },
    true,
    existingUnit,
  );
}
export async function conceptCommandSql(
  value: string,
  by: SqlActor,
  operation: string,
  body: any,
  keyValue: unknown,
) {
  const key = commandKey(keyValue);
  return transaction(async (unit) => {
    await lockActor(unit, by);
    if (by.roles.includes(7) && !(saleConceptActions as readonly string[]).includes(operation))
      throw new SqlProblem(403, 'Sale chỉ được phân công hậu kỳ và chuẩn bị/nhận trả trang phục.');
    const order = await loadConceptOrder(unit, value, by, true),
      fingerprint = digest({ actor: by._id, operation, ...body });
    if (
      !(await claimCommand(unit, {
        scope: 'concept',
        dedupeKey: `${order._id}:${key}`,
        fingerprint,
        actorId: by.sqlId,
        orderId: order._sqlId,
        action: operation,
      }))
    )
      return conceptOrderDto(unit, order, by);
    await advanceVersion(unit, order._sqlId, body.expectedVersion);
    order.version++;
    const now = new Date();
    switch (operation) {
      case 'reschedule': {
        assert(
          ownerConcept(order, by) && canRescheduleConcept(order),
          'Chỉ được đổi một lần trước ít nhất 48 giờ.',
        );
        const range = conceptRange(order.snapshot, body.startAt);
        assert(
          +range.start >= +now + 48 * 3600000 && +range.start !== +order.startAt,
          'Chọn lịch mới trước ít nhất 48 giờ.',
          400,
        );
        order.startAt = range.start;
        order.endAt = range.end;
        await validateConceptResources(unit, order);
        order.rescheduleCount++;
        conceptEvent(order, operation, `Đã đổi lịch sang ${dayString(order.startAt)}.`, by);
        break;
      }
      case 'cancel':
        assert(ownerConcept(order, by), 'Chỉ chủ đơn được tự hủy.', 403);
        Object.assign(order, cancellationConcept(order));
        order.status = 'cancelled';
        order.reservation.status = 'released';
        break;
      case 'assign': {
        assert(
          isOperator(by) && ['confirmed', 'shot'].includes(order.status),
          'Không được phân công.',
          403,
        );
        const id = await unit.resolve('users', body.editorId, ['users']);
        assert(
          await unit.one(
            'SELECT id FROM users WHERE id=? AND role_id=3 AND is_active=1 FOR UPDATE',
            [id],
          ),
          'Chọn thợ đang hoạt động.',
          400,
        );
        order.editorSqlId = id;
        break;
      }
      case 'wardrobe':
        assert(
          isOperator(by) && ['confirmed', 'shot'].includes(order.status),
          'Không được cập nhật trang phục.',
          403,
        );
        assert(
          ['prepared', 'returned'].includes(body.status) &&
            (body.status !== 'returned' || order.status === 'shot'),
          'Trạng thái không hợp lệ.',
          400,
        );
        order.wardrobe = body.status;
        break;
      case 'shot':
        assert(
          (adminConcept(by) || assignedConcept(order, by)) &&
            order.status === 'confirmed' &&
            +order.startAt <= +now,
          'Chưa thể đánh dấu đã chụp.',
        );
        order.status = 'shot';
        order.shotAt = now;
        await createPaymentRequest(unit, {
          orderId: order._sqlId,
          kind: 'balance',
          amount: order.snapshot.price - order.snapshot.deposit,
          expiresAt: new Date(+now + 30 * 86400000),
        });
        break;
      case 'renew-payment': {
        assert(ownerConcept(order, by) || adminConcept(by), 'Không được tạo khoản thu.', 403);
        const id = await unit.resolve('payment_requests', body.paymentId),
          request = await unit.one(
            "SELECT r.*,COALESCE((SELECT SUM(amount) FROM payments p WHERE p.request_id=r.id AND p.kind<>'refund'),0) AS received FROM payment_requests r WHERE r.id=? AND r.order_id=? FOR UPDATE",
            [id, order._sqlId],
          );
        assert(
          request &&
            request.kind !== 'deposit' &&
            request.status === 'pending' &&
            request.expires_at &&
            +new Date(request.expires_at) <= +now &&
            ['shot', 'completed'].includes(order.status),
          'Khoản thu không thể gia hạn.',
        );
        await unit.update('payment_requests', 'id', id, { status: 'void' });
        const next = await createPaymentRequest(unit, {
          orderId: order._sqlId,
          kind: request.kind,
          amount: integer(request.amount) - integer(request.received),
          expiresAt: new Date(+now + 7 * 86400000),
        });
        if (request.kind === 'revision')
          await unit.execute(
            'UPDATE revision_requests SET payment_request_id=? WHERE order_id=? AND payment_request_id=?',
            [next.id, order._sqlId, id],
          );
        break;
      }
      case 'reconcile': {
        assert(adminConcept(by), 'Chỉ quản trị viên đối soát.', 403);
        const id = await unit.resolve('sepay_receipts', body.receiptId, ['sepayreceipts']),
          note = text(body.note, 1000),
          receipt = await unit.one('SELECT * FROM sepay_receipts WHERE id=? FOR UPDATE', [id]),
          config = paymentProviderConfig();
        assert(
          receipt &&
            receipt.status === 'review' &&
            !receipt.has_conflict &&
            receipt.direction === 'in' &&
            (!receipt.order_id || String(receipt.order_id) === order._sqlId) &&
            receipt.mode === config.mode &&
            receipt.account_number === config.accountNumber &&
            receipt.gateway === config.bankGateway,
          'Chứng từ không đủ điều kiện đối soát.',
        );
        const codes = [
          ...new Set<string>(
            (receipt.content || '').toUpperCase().match(/\b(?:CONC|YUME|RENT)[A-F0-9]{16}\b/g) ||
              [],
          ),
        ];
        assert(
          !codes.length ||
            (codes.length === 1 &&
              order.paymentRequests.some((request: any) => request.reference === codes[0])),
          'Không chuyển tiền đã khớp mã khác sang đơn này.',
        );
        await unit.update('sepay_receipts', 'id', id, { order_id: order._sqlId });
        if (['cancelled', 'expired'].includes(order.status)) {
          await postPayment(unit, {
            orderId: order._sqlId,
            kind: 'unallocated',
            amount: integer(receipt.amount),
            source: 'sepay',
            receiptId: id,
            receivedAt: receipt.transaction_at,
          });
          order.refundDue += integer(receipt.amount);
        } else {
          const requestId = await unit.resolve('payment_requests', body.paymentId),
            request = await unit.one(
              "SELECT r.*,COALESCE((SELECT SUM(amount) FROM payments p WHERE p.request_id=r.id AND p.kind<>'refund'),0) AS received FROM payment_requests r WHERE r.id=? AND r.order_id=? FOR UPDATE",
              [requestId, order._sqlId],
            );
          assert(
            request &&
              request.kind !== 'deposit' &&
              request.status === 'pending' &&
              integer(receipt.amount) <= integer(request.amount) - integer(request.received) &&
              receipt.mode === request.mode &&
              receipt.account_number === request.account_number &&
              receipt.gateway === request.bank_gateway,
            'Chỉ đối soát khoản thu còn thiếu sau xác nhận; cọc có vấn đề cần hủy/hoàn rồi đặt lại.',
          );
          await postPayment(unit, {
            orderId: order._sqlId,
            kind: request.kind,
            amount: integer(receipt.amount),
            source: 'sepay',
            requestId,
            receiptId: id,
            receivedAt: receipt.transaction_at,
          });
          if (integer(request.received) + integer(receipt.amount) === integer(request.amount)) {
            if (request.kind === 'extra')
              await unit.execute(
                "UPDATE albums SET status='queued',version=version+1 WHERE order_id=? AND status='awaiting_extra'",
                [order._sqlId],
              );
            if (request.kind === 'revision')
              await unit.execute(
                "UPDATE revision_requests SET status='paid' WHERE order_id=? AND payment_request_id=?",
                [order._sqlId, requestId],
              );
          }
        }
        await unit.update('sepay_receipts', 'id', id, {
          status: 'applied',
          resolved_by: by.sqlId,
          resolution_note: note,
          resolved_at: now,
        });
        break;
      }
      case 'exception-cancel':
        assert(
          adminConcept(by) && !['cancelled', 'expired'].includes(order.status),
          'Chỉ admin xử lý ngoại lệ.',
          403,
        );
        {
          const reason = text(body.note, 1000),
            refundDue = integer(body.refundDue, 'Số tiền hoàn', 0, netConcept(order));
          order.status = 'cancelled';
          order.refundDue = refundDue;
          order.retained = netConcept(order) - refundDue;
          order.reservation.status = 'released';
          conceptEvent(order, operation, `Ngoại lệ hủy: ${reason}; cần hoàn ${refundDue} đ.`, by);
        }
        break;
      case 'refund': {
        assert(adminConcept(by), 'Chỉ quản trị viên ghi hoàn tiền.', 403);
        const amount = integer(body.amount, 'Số tiền', 1, order.refundDue),
          reference = text(body.reference, 120);
        assert(
          !order.payments.some((p: any) => p.kind === 'refund' && p.reference === reference),
          'Chứng từ hoàn đã được ghi.',
        );
        await postPayment(unit, {
          orderId: order._sqlId,
          kind: 'refund',
          amount,
          reference,
          source: 'manual',
          recordedBy: by.sqlId,
          receivedAt: now,
        });
        order.refundDue -= amount;
        break;
      }
      default:
        throw new SqlProblem(404, 'Không có thao tác này.');
    }
    if (['cancelled', 'expired'].includes(order.status))
      await unit.execute(
        "UPDATE payment_requests SET status='void' WHERE order_id=? AND status='pending'",
        [order._sqlId],
      );
    conceptEvent(
      order,
      operation,
      operation === 'shot'
        ? 'Buổi chụp hoàn tất; mời thanh toán phần còn lại.'
        : 'Đã cập nhật hồ sơ đơn.',
      by,
    );
    await saveConceptOrder(unit, order);
    return conceptOrderDto(unit, await loadConceptOrder(unit, order._sqlId, by), by);
  }, true);
}
export function conceptOrderRoutes() {
  const router = Router();
  router.use(
    sqlProtect,
    createRateLimit({ limit: 180, windowMs: 60000, message: 'Thử lại sau một phút.' }),
  );
  router.get(
    '/',
    handle(async (req, res) => {
      await expireConceptOrdersSql();
      const by = actor(req),
        page = integer(req.query.page ?? 1, 'Trang', 1, 100000),
        limit = integer(req.query.limit ?? 20, 'Số dòng', 1, 100),
        statuses =
          req.query.view !== undefined
            ? conceptStatuses(req.query.view)
            : req.query.status
              ? [String(req.query.status)]
              : undefined;
      await readSql(async (unit) => {
        const clauses = ["o.service_type='concept'"],
          params: unknown[] = [];
        if (!isOperator(by)) {
          if (by.roles.includes(6)) {
            clauses.push('o.client_id=?');
            params.push(by.sqlId);
          } else if (by.roles.includes(3)) {
            clauses.push(
              "EXISTS (SELECT 1 FROM order_crew c WHERE c.order_id=o.id AND c.phase='assigned' AND c.user_id=?)",
            );
            params.push(by.sqlId);
          } else throw new SqlProblem(403, 'Không có quyền xem đơn concept.');
        }
        if (statuses) {
          clauses.push(`c.status IN (${statuses.map(() => '?').join(',')})`);
          params.push(...statuses);
        }
        const where = clauses.join(' AND '),
          total = await unit.one<{ count: string }>(
            `SELECT COUNT(*) AS count FROM orders o JOIN concept_orders c ON c.order_id=o.id WHERE ${where}`,
            params,
          ),
          rows = await unit.rows(
            `SELECT o.id FROM orders o JOIN concept_orders c ON c.order_id=o.id WHERE ${where} ORDER BY o.created_at DESC,o.id DESC LIMIT ${limit} OFFSET ${(page - 1) * limit}`,
            params,
          ),
          data = [];
        for (const row of rows)
          data.push(
            await conceptOrderDto(unit, await loadConceptOrder(unit, String(row.id), by), by),
          );
        sendResponse(res, 200, true, 'OK', data, { page, limit, total: integer(total!.count) });
      });
    }),
  );
  router.post(
    '/',
    roles(6),
    handle(async (req, res) => {
      const result = await checkoutConceptSql(actor(req), req.body, req.get('Idempotency-Key'));
      sendResponse(res, result.replay ? 200 : 201, true, 'Đang giữ chỗ 15 phút.', result.data);
    }),
  );
  router.get(
    '/staff',
    roles(0, 1, 7),
    handle(async (_req, res) => {
      sendResponse(
        res,
        200,
        true,
        'OK',
        await readSql(async (unit) =>
          Promise.all(
            (
              await unit.rows(
                'SELECT id,name,username FROM users WHERE role_id=3 AND is_active=1 ORDER BY id',
              )
            ).map(async (user) => ({
              _id: await unit.external('users', user.id, 'users'),
              name: user.name,
              username: user.username,
            })),
          ),
        ),
      );
    }),
  );
  router.get(
    '/calendar-holds',
    roles(0, 1, 3, 7),
    handle(async (req, res) => {
      const by = actor(req);
      sendResponse(
        res,
        200,
        true,
        'OK',
        await readSql(async (unit) => {
          const rows = await unit.rows(
              "SELECT o.id FROM orders o JOIN concept_orders c ON c.order_id=o.id WHERE c.status='awaiting_deposit' AND c.reservation_status='held' AND c.reservation_expires_at>UTC_TIMESTAMP(3)" +
                (isOperator(by)
                  ? ''
                  : " AND EXISTS (SELECT 1 FROM order_crew cr WHERE cr.order_id=o.id AND cr.user_id=? AND cr.role='photographer')") +
                ' ORDER BY c.start_at LIMIT 10000',
              isOperator(by) ? [] : [by.sqlId],
            ),
            data = [];
          for (const row of rows) {
            const order = await loadConceptOrder(unit, String(row.id), by);
            const user = await unit.one('SELECT name,username FROM users WHERE id=?', [
              order.photographerSqlId,
            ]);
            data.push({
              _id: 'concept:' + order._id,
              shootDate: order.startAt,
              startTime: new Date(+order.startAt + 7 * 3600000).toISOString().slice(11, 16),
              endTime: new Date(+order.endAt + 7 * 3600000).toISOString().slice(11, 16),
              status: 'pending',
              className: 'Giữ chỗ concept · ' + order.snapshot.name,
              leadName: user?.name || user?.username,
              notes: 'Hạn cọc: ' + new Date(order.reservation.expiresAt).toISOString(),
            });
          }
          return data;
        }),
      );
    }),
  );
  router.get(
    '/:id',
    handle(async (req, res) => {
      await expireConceptOrdersSql();
      const by = actor(req);
      sendResponse(
        res,
        200,
        true,
        'OK',
        await readSql(async (unit) =>
          conceptOrderDto(unit, await loadConceptOrder(unit, String(req.params.id), by), by),
        ),
      );
    }),
  );
  router.post(
    '/:id/:operation',
    handle(async (req, res) => {
      sendResponse(
        res,
        200,
        true,
        'Đã cập nhật.',
        await conceptCommandSql(
          String(req.params.id),
          actor(req),
          String(req.params.operation),
          req.body,
          req.get('Idempotency-Key'),
        ),
      );
    }),
  );
  return router;
}
export function conceptDiscoveryRoutes() {
  const router = Router();
  router.use(sqlProtect);
  router.get(
    '/photographers/:id',
    handle(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      sendResponse(
        res,
        200,
        true,
        'OK',
        await readSql((unit) => publicPortfolio(unit, String(req.params.id))),
      );
    }),
  );
  router.get(
    '/availability',
    handle(async (req, res) => {
      sendResponse(
        res,
        200,
        true,
        'OK',
        await readSql(async (unit) => {
          const { row, pkg } = await loadConceptPackage(unit, req.query.packageId),
            day = text(req.query.day, 10);
          assert(
            /^\d{4}-\d{2}-\d{2}$/.test(day) &&
              Number.isFinite(+new Date(day + 'T00:00:00+07:00')) &&
              dayString(new Date(day + 'T00:00:00+07:00')) === day,
            'Ngày không hợp lệ.',
            400,
          );
          const slots = await availableConceptSlots(unit, String(row.id), pkg, day);
          return { day, available: !!slots.length, slots };
        }),
      );
    }),
  );
  router.get(
    '/costumes',
    handle(async (req, res) => {
      sendResponse(
        res,
        200,
        true,
        'OK',
        await readSql(async (unit) => {
          const { row, pkg } = await loadConceptPackage(unit, req.query.packageId),
            { start, end } = conceptRange(pkg, req.query.startAt),
            costumes = await unit.rows(
              "SELECT DISTINCT c.id,c.name FROM costumes c JOIN concept_costume_types t ON t.costume_type_id=c.costume_type_id WHERE t.concept_id=? AND c.item_kind='clothing' ORDER BY c.id",
              [row.id],
            ),
            result = [];
          for (const costume of costumes) {
            const sizes = await unit.rows(
                "SELECT size,SUM(quantity) AS quantity FROM costume_inventory WHERE costume_id=? AND `condition`='good' GROUP BY size",
                [costume.id],
              ),
              available: Record<string, number> = {};
            for (const size of sizes) {
              available[size.size] = await rentalStockAvailable(
                unit,
                String(costume.id),
                size.size,
                start,
                end,
              );
            }
            result.push({
              _id: await unit.external('costumes', costume.id, 'costumes'),
              name: costume.name,
              available,
            });
          }
          return result;
        }),
      );
    }),
  );
  return router;
}
