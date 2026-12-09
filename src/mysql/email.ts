import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  SqlProblem,
  json,
  readJson,
  readSql,
  sqlIdentity,
  transaction,
  type SqlUnit,
} from './database';
import { normalizedEmail } from './accounts';
import { assertSqlRuntime, sqlJobConfig, sqlQueue } from './jobs';

const RETRY_WINDOW = 23 * 3600000;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const escape = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

export function sqlEmailConfig() {
  if (process.env.EMAIL_ENABLED !== 'true') return null;
  const env = process.env,
    mode = env.EMAIL_MODE;
  if (mode !== 'test' && mode !== 'resend') throw new Error('EMAIL_MODE must be test or resend');
  const loopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(env.MYSQL_HOST || '');
  const isolated = /^(studio_mysql_test_|studio_email_|studio_sepay_)/.test(sqlIdentity().database);
  if (mode === 'test' && (!loopback || !isolated || env.NODE_ENV === 'production'))
    throw new Error('Email test mode requires an isolated local MySQL database');
  if (mode === 'resend' && (isolated || env.NODE_ENV === 'test'))
    throw new Error('Test databases cannot send real email');
  if (
    mode === 'resend' &&
    env.SEPAY_ENABLED === 'true' &&
    env.SEPAY_MODE === 'sandbox' &&
    !(
      env.NODE_ENV === 'development' &&
      env.SEPAY_TEST_ON_MAIN_DB === 'true' &&
      env.SEPAY_TEST_ON_MYSQL === sqlIdentity().fingerprint &&
      env.MYSQL_PRIMARY_FINGERPRINT === sqlIdentity().fingerprint
    )
  )
    throw new Error('Sandbox email requires the selected MySQL fingerprint opt-in');
  const url = new URL(env.EMAIL_PUBLIC_URL || '');
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    (url.protocol !== 'https:' &&
      !(local && url.protocol === 'http:' && (mode === 'test' || env.NODE_ENV === 'development')))
  )
    throw new Error(
      'EMAIL_PUBLIC_URL must be an HTTPS origin (HTTP loopback allowed in development/test)',
    );
  const from = env.EMAIL_FROM || '';
  if (/[\r\n]/.test(from) || !normalizedEmail(from.match(/<([^<>]+)>$/)?.[1] || from))
    throw new Error('EMAIL_FROM is invalid');
  if (mode === 'resend' && !env.RESEND_API_KEY) throw new Error('RESEND_API_KEY is missing');
  return {
    mode,
    from,
    origin: url.origin,
    apiKey: env.RESEND_API_KEY,
    namespace: 'studio:mysql:' + sqlIdentity().fingerprint,
  };
}

function message(
  from: string,
  to: string,
  subject: string,
  text: string,
  href: string,
  label: string,
) {
  return {
    from,
    to: [to],
    subject,
    text: `${text}\n\n${label}: ${href}`,
    html: `<div lang="vi" style="font-family:Arial,sans-serif;max-width:600px;margin:auto;padding:24px;line-height:1.6"><h1>${escape(subject)}</h1><p>${escape(text).replace(/\n/g, '<br>')}</p><p><a href="${escape(href)}">${escape(label)}</a></p></div>`,
  };
}

async function insertEmail(
  unit: SqlUnit,
  input: {
    kind: string;
    userId: string;
    orderId?: string;
    to: string;
    key: string;
    message: Record<string, any>;
    event?: Record<string, any>;
  },
) {
  const config = sqlEmailConfig();
  if (!config) return;
  const now = new Date();
  await unit.execute(
    `INSERT INTO email_outbox (dedupe_key,kind,user_id,order_id,recipient,mode,payload,status,next_attempt_at,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,'pending',?,?,?) ON DUPLICATE KEY UPDATE dedupe_key=VALUES(dedupe_key)`,
    [
      input.key,
      input.kind,
      input.userId,
      input.orderId || null,
      input.to,
      config.mode,
      json({
        schemaVersion: 2,
        namespace: config.namespace,
        message: input.message,
        ...input.event,
      }),
      now,
      now,
      now,
    ],
  );
}

/** Called inside the business transaction, after the corresponding state change. */
export async function enqueueServiceEmail(
  unit: SqlUnit,
  orderId: string,
  event: 'service_approved' | 'photos_delivered',
  version?: number,
) {
  const config = sqlEmailConfig();
  if (!config) return;
  const row = await unit.one(
    'SELECT o.service_type,o.client_id,u.name,u.username,u.email,u.email_verified_at,u.is_active FROM orders o JOIN users u ON u.id=o.client_id WHERE o.id=?',
    [orderId],
  );
  if (!row?.is_active || !row.email_verified_at || !row.email) return;
  const id = await unit.external(
    'orders',
    orderId,
    row.service_type === 'yearbook' ? 'bookings' : 'conceptorders',
  );
  const service = row.service_type === 'yearbook' ? 'chụp kỉ yếu' : 'chụp concept';
  let text = `Xin chào ${row.name || row.username},\n`,
    label = 'Xem đơn dịch vụ';
  let awaitingDeposit = false;
  const href = `${config.origin}/account/${row.service_type === 'yearbook' ? 'bookings' : 'concept-orders'}/${id}${event === 'photos_delivered' ? '/delivery?version=' + version : ''}`;
  if (event === 'service_approved') {
    const order = await unit.one(
      'SELECT lifecycle,package_reservation_expires_at,agreement_snapshot FROM yearbook_orders WHERE order_id=?',
      [orderId],
    );
    if (!order) throw new Error('Approval email requires a yearbook order');
    text += `Studio đã duyệt yêu cầu ${service} của bạn (mã ${id}).`;
    if (order.lifecycle === 'awaiting_deposit') {
      awaitingDeposit = true;
      const agreement = readJson<Record<string, any>>(order.agreement_snapshot, {});
      text += `\nTiền cọc theo thỏa thuận: ${Number(agreement.depositRequired || 0).toLocaleString('vi-VN')} đ.`;
      if (order.package_reservation_expires_at)
        text += `\nHạn đặt cọc: ${new Date(order.package_reservation_expires_at).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })} (giờ Việt Nam).`;
      text +=
        '\nLịch đang được giữ tạm và chỉ được xác nhận khi đủ điều kiện đặt cọc. Đăng nhập để xem hướng dẫn thanh toán và tình trạng mới nhất.';
    } else
      text +=
        '\nStudio sẽ liên hệ tư vấn và xác nhận lịch chính thức. Vui lòng đăng nhập để xem chi tiết.';
  } else {
    if (!Number.isSafeInteger(version) || version! < 1)
      throw new Error('Delivery email requires an immutable version');
    text += `Thợ chụp đã bàn giao album ${service} của bạn (mã ${id}), phiên bản ${version}.\nVui lòng đăng nhập để xem ảnh và phản hồi hoặc nghiệm thu theo trạng thái hiện tại của đơn.`;
    label = 'Xem ảnh bàn giao';
  }
  await insertEmail(unit, {
    kind: event,
    userId: String(row.client_id),
    orderId,
    to: row.email,
    key: `mysql-${config.namespace.split(':').pop()}:${event}:${orderId}${event === 'photos_delivered' ? ':' + version : ''}`,
    message: message(
      config.from,
      row.email,
      event === 'service_approved'
        ? 'Yêu cầu dịch vụ đã được duyệt — Yume Studio'
        : 'Album ảnh của bạn đã được bàn giao — Yume Studio',
      text,
      href,
      label,
    ),
    event: { service: row.service_type, deliveryVersion: version, awaitingDeposit },
  });
}

type OrderNotice = 'schedule_confirmed' | 'order_changed' | 'order_cancelled';

async function orderNoticeState(unit: SqlUnit, orderId: string) {
  const order = await unit.one('SELECT * FROM orders WHERE id=?', [orderId]);
  if (!order || !['yearbook', 'concept', 'rental'].includes(order.service_type)) return null;
  const table = { yearbook: 'yearbook_orders', concept: 'concept_orders', rental: 'rental_orders' }[
    order.service_type as 'yearbook' | 'concept' | 'rental'
  ];
  const detail = await unit.one(`SELECT * FROM ${table} WHERE order_id=?`, [orderId]);
  if (!detail) return null;
  const cancelled =
    ['cancelled', 'expired'].includes(detail.status || detail.lifecycle) ||
    detail.intake_status === 'cancelled';
  const schedule = await unit.one('SELECT * FROM schedules WHERE order_id=?', [orderId]);
  const crew = schedule
    ? await unit.rows(
        "SELECT c.user_id,c.role,u.name,u.username FROM schedule_crew c JOIN users u ON u.id=c.user_id WHERE c.schedule_id=? ORDER BY CASE c.role WHEN 'lead' THEN 0 ELSE 1 END,c.user_id",
        [schedule.id],
      )
    : [];
  const quote = await unit.one(
    'SELECT * FROM quotes WHERE order_id=? AND is_current=1 AND accepted_at IS NOT NULL',
    [orderId],
  );
  const change = await unit.one(
    "SELECT id FROM order_changes WHERE order_id=? AND status='applied' ORDER BY accepted_at DESC,id DESC LIMIT 1",
    [orderId],
  );
  const scheduleBasis = schedule && {
    id: String(schedule.id),
    start: schedule.start_at,
    end: schedule.end_at,
    day: schedule.shoot_date,
    startTime: schedule.legacy_start_time,
    endTime: schedule.legacy_end_time,
    location: schedule.location,
    crew: crew.map((person) => [String(person.user_id), person.role]),
  };
  const confirmed =
    !cancelled &&
    order.service_type !== 'rental' &&
    schedule &&
    ['confirmed', 'completed'].includes(schedule.status) &&
    (order.service_type === 'yearbook'
      ? detail.intake_status === 'approved'
      : ['confirmed', 'shot', 'completed'].includes(detail.status));
  return {
    order,
    detail,
    schedule,
    crew,
    quote,
    cancelled,
    confirmed,
    scheduleFingerprint: hash(JSON.stringify(scheduleBasis)),
    changeFingerprint: hash(
      JSON.stringify({
        schedule: scheduleBasis,
        quote: quote?.id,
        change: change?.id,
        reschedules: detail.reschedule_count,
      }),
    ),
  };
}

/** Only call after the effective change has been persisted in this transaction. */
export async function enqueueOrderStateEmail(
  unit: SqlUnit,
  orderId: string,
  event: OrderNotice,
  identity = '',
  reason = '',
) {
  const config = sqlEmailConfig();
  if (!config) return;
  const state = await orderNoticeState(unit, orderId);
  if (
    !state ||
    (event === 'schedule_confirmed' && !state.confirmed) ||
    (event === 'order_cancelled' ? !state.cancelled : state.cancelled)
  )
    return;
  const user = await unit.one(
    'SELECT * FROM users WHERE id=? AND is_active=1 AND email_verified_at IS NOT NULL',
    [state.order.client_id],
  );
  if (!user?.email) return;
  const service = state.order.service_type as 'yearbook' | 'concept' | 'rental';
  const collection = { yearbook: 'bookings', concept: 'conceptorders', rental: 'rentalorders' }[
    service
  ];
  const route = { yearbook: 'bookings', concept: 'concept-orders', rental: 'rentals' }[service];
  const name = { yearbook: 'chụp kỉ yếu', concept: 'chụp concept', rental: 'thuê trang phục' }[
    service
  ];
  const id = await unit.external('orders', orderId, collection);
  const expired = state.detail.status === 'expired';
  const action =
    event === 'schedule_confirmed'
      ? 'Lịch chụp đã được chốt chính thức'
      : event === 'order_changed'
        ? 'Thay đổi đơn dịch vụ đã có hiệu lực'
        : expired
          ? 'Đơn dịch vụ đã hết hạn'
          : 'Đơn dịch vụ đã hủy';
  let text = `Xin chào ${user.name || user.username},\n${action} cho dịch vụ ${name} của bạn (mã ${id}).`;
  if (reason) text += `\nNội dung: ${reason}`;
  if (event !== 'order_cancelled') {
    if (state.schedule) {
      const date = (value: any) =>
        new Date(value).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
      text +=
        state.schedule.start_at && state.schedule.end_at
          ? `\nLịch chụp: ${date(state.schedule.start_at)} – ${date(state.schedule.end_at)} (giờ Việt Nam).`
          : `\nNgày chụp: ${state.schedule.shoot_date}; ${state.schedule.legacy_start_time || ''} – ${state.schedule.legacy_end_time || ''} (giờ Việt Nam).`;
      if (state.schedule.location) text += `\nĐịa điểm: ${state.schedule.location}.`;
      if (state.crew.length)
        text += `\nEkip: ${state.crew.map((person) => `${person.name || person.username}${person.role === 'lead' ? ' (chính)' : ' (hỗ trợ)'}`).join(', ')}.`;
    } else if (service === 'rental' && state.quote) {
      const date = (value: any) => String(value).slice(0, 10).split('-').reverse().join('/');
      text += `\nNgày nhận: ${date(state.quote.receive_date)}.\nNgày trả: ${date(state.quote.return_date)}.`;
    } else text += '\nLịch chụp chính thức sẽ được xác nhận khi đơn đủ điều kiện.';
  }
  text += '\nĐăng nhập để xem chi tiết hiện hành và các khoản thanh toán hoặc cần hoàn trong đơn.';
  await insertEmail(unit, {
    kind: event,
    userId: String(state.order.client_id),
    orderId,
    to: user.email,
    key: `mysql-${sqlIdentity().fingerprint}:${event}:${orderId}:${hash(identity || event)}`,
    message: message(
      config.from,
      user.email,
      `${action} — Yume Studio`,
      text,
      `${config.origin}/account/${route}/${id}`,
      event === 'schedule_confirmed' ? 'Xem lịch chụp' : 'Xem chi tiết đơn',
    ),
    event: {
      service,
      terminalStatus: expired ? 'expired' : 'cancelled',
      stateFingerprint:
        event === 'schedule_confirmed' ? state.scheduleFingerprint : state.changeFingerprint,
    },
  });
}

export async function requestSqlEmailVerification(unit: SqlUnit, userId: string, value: unknown) {
  const config = sqlEmailConfig();
  if (!config) throw new SqlProblem(503, 'Tính năng email tạm chưa khả dụng.');
  const email = normalizedEmail(value);
  if (!email) throw new SqlProblem(400, 'Nhập địa chỉ email hợp lệ.');
  const user = await unit.one('SELECT * FROM users WHERE id=? AND is_active=1 FOR UPDATE', [
    userId,
  ]);
  if (!user || user.role_id !== 6)
    throw new SqlProblem(403, 'Chức năng dành cho tài khoản khách hàng.');
  if (user.email === email && user.email_verified_at)
    throw new SqlProblem(409, 'Email đã được xác minh.');
  const now = new Date(),
    sameWindow =
      user.verification_window_at && +now - +new Date(user.verification_window_at) < 86400000;
  if (user.verification_requested_at && +now - +new Date(user.verification_requested_at) < 60000)
    throw new SqlProblem(429, 'Vui lòng chờ 60 giây trước khi gửi lại email.');
  if (sameWindow && user.verification_count >= 10)
    throw new SqlProblem(429, 'Đã đạt giới hạn xác minh email trong ngày.');
  const token = randomBytes(32).toString('hex'),
    expires = new Date(+now + 3600000);
  await unit.update('users', 'id', userId, {
    email,
    email_verified_at: null,
    verification_token_hash: hash(token),
    verification_expires_at: expires,
    verification_requested_at: now,
    verification_window_at: sameWindow ? user.verification_window_at : now,
    verification_count: sameWindow ? user.verification_count + 1 : 1,
    updated_at: now,
  });
  await insertEmail(unit, {
    kind: 'verify_email',
    userId,
    to: email,
    key: `mysql-verify:${sqlIdentity().fingerprint}:${userId}:${token}`,
    message: message(
      config.from,
      email,
      'Xác minh địa chỉ email của bạn — Yume Studio',
      'Đăng nhập bằng tài khoản đã yêu cầu để xác minh email nhận thông báo. Liên kết có hiệu lực trong 1 giờ, chỉ dùng một lần. Nếu không thực hiện yêu cầu này, hãy bỏ qua email.',
      `${config.origin}/account/verify-email#token=${token}`,
      'Xác minh email',
    ),
    event: { tokenHash: hash(token) },
  });
  return { email, emailVerifiedAt: null, testMode: config.mode === 'test' };
}

export async function processSqlEmail(
  id?: string,
  transport?: (payload: Record<string, any>, key: string) => Promise<string>,
) {
  const config = sqlEmailConfig();
  if (!config || process.env.MYSQL_MAINTENANCE_MODE === 'true') return 'idle';
  await assertSqlRuntime();
  const lease = randomUUID();
  const job = await transaction<Record<string, any> | null>(async (unit) => {
    await assertSqlRuntime(unit);
    const row = await unit.one(
      `SELECT * FROM email_outbox WHERE mode=? AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.namespace'))=?
       AND JSON_EXTRACT(payload,'$.schemaVersion')=2 ${id ? 'AND id=?' : ''}
       AND ((status='pending' AND next_attempt_at<=UTC_TIMESTAMP(3)) OR (status='sending' AND locked_until<=UTC_TIMESTAMP(3)))
       ORDER BY next_attempt_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [config.mode, config.namespace, ...(id ? [id] : [])],
    );
    if (!row) return null;
    await unit.update('email_outbox', 'id', row.id, {
      status: 'sending',
      lease_token: lease,
      locked_until: new Date(Date.now() + 60000),
      attempts: row.attempts + 1,
      updated_at: new Date(),
    });
    return {
      ...row,
      attempts: row.attempts + 1,
      payload: readJson<Record<string, any>>(row.payload, {}),
    };
  });
  if (!job) return 'idle';
  const finish = (status: string, values: Record<string, any> = {}) =>
    transaction(async (unit) => {
      const current = await unit.one(
        "SELECT id FROM email_outbox WHERE id=? AND lease_token=? AND status='sending' FOR UPDATE",
        [job.id, lease],
      );
      if (current)
        await unit.update('email_outbox', 'id', job.id, {
          status,
          lease_token: null,
          locked_until: null,
          updated_at: new Date(),
          ...values,
        });
    });
  const skip = (reason: string) =>
    finish(job.delivery_uncertain ? 'delivery_unknown' : 'skipped', { last_error: reason });
  if (
    job.attempts > 10 ||
    (job.first_attempt_at && Date.now() - +new Date(job.first_attempt_at) >= RETRY_WINDOW)
  ) {
    await finish(job.delivery_uncertain ? 'delivery_unknown' : 'failed', {
      last_error: 'email_retry_budget_expired',
    });
    return 'handled';
  }
  let attempted = false;
  try {
    const valid = await transaction(async (unit) => {
      await assertSqlRuntime(unit);
      const user = await unit.one('SELECT * FROM users WHERE id=? AND is_active=1 AND email=?', [
        job.user_id,
        job.recipient,
      ]);
      if (!user) return false;
      if (job.kind === 'verify_email')
        return (
          !user.email_verified_at &&
          user.verification_token_hash === job.payload.tokenHash &&
          +new Date(user.verification_expires_at) > Date.now()
        );
      if (!user.email_verified_at) return false;
      const order = await unit.one('SELECT * FROM orders WHERE id=? AND client_id=?', [
        job.order_id,
        job.user_id,
      ]);
      if (!order || order.service_type !== job.payload.service) return false;
      if (['schedule_confirmed', 'order_changed', 'order_cancelled'].includes(job.kind)) {
        const state = await orderNoticeState(unit, job.order_id);
        if (!state) return false;
        if (job.kind === 'order_cancelled')
          return (
            state.cancelled &&
            job.payload.terminalStatus ===
              (state.detail.status === 'expired' ? 'expired' : 'cancelled')
          );
        return (
          !state.cancelled &&
          (job.kind === 'schedule_confirmed'
            ? state.confirmed && state.scheduleFingerprint === job.payload.stateFingerprint
            : state.changeFingerprint === job.payload.stateFingerprint)
        );
      }
      if (job.kind === 'service_approved')
        return !!(await unit.one(
          "SELECT order_id FROM yearbook_orders WHERE order_id=? AND intake_status='approved' AND lifecycle<>'cancelled' AND (?=0 OR (lifecycle='awaiting_deposit' AND package_reservation_expires_at>UTC_TIMESTAMP(3)))",
          [job.order_id, !!job.payload.awaitingDeposit],
        ));
      if (job.kind !== 'photos_delivered') return false;
      const current =
        order.service_type === 'yearbook'
          ? await unit.one(
              "SELECT order_id FROM yearbook_orders WHERE order_id=? AND delivery_version=? AND lifecycle IN ('delivered','accepted','completed')",
              [job.order_id, job.payload.deliveryVersion],
            )
          : await unit.one(
              "SELECT a.order_id FROM albums a JOIN concept_orders c ON c.order_id=a.order_id WHERE a.order_id=? AND a.delivery_version=? AND a.status IN ('delivered','completed') AND c.status IN ('shot','completed')",
              [job.order_id, job.payload.deliveryVersion],
            );
      return (
        !!current &&
        !!(await unit.one('SELECT id FROM deliveries WHERE order_id=? AND version=?', [
          job.order_id,
          job.payload.deliveryVersion,
        ]))
      );
    });
    if (!valid) {
      await skip('recipient_or_event_no_longer_valid');
      return 'handled';
    }
    const stamp = await transaction(async (unit) => {
      await assertSqlRuntime(unit);
      return unit.execute(
        "UPDATE email_outbox SET first_attempt_at=COALESCE(first_attempt_at,UTC_TIMESTAMP(3)),delivery_uncertain=1 WHERE id=? AND lease_token=? AND status='sending' AND locked_until>UTC_TIMESTAMP(3) AND (first_attempt_at IS NULL OR first_attempt_at>?)",
        [job.id, lease, new Date(Date.now() - RETRY_WINDOW)],
      );
    });
    if (!stamp) return 'handled';
    attempted = true;
    let providerId: string;
    if (config.mode === 'test')
      providerId = transport
        ? await transport(job.payload.message, job.dedupe_key)
        : `test-${job.id}`;
    else {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': job.dedupe_key,
        },
        body: JSON.stringify(job.payload.message),
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok)
        throw Object.assign(new Error(`resend_http_${response.status}`), {
          permanent: response.status < 500 && ![408, 409, 429].includes(response.status),
          definitive: response.status < 500 && ![408, 409].includes(response.status),
        });
      const body = (await response.json()) as { id?: string };
      if (!body.id) throw new Error('resend_missing_message_id');
      providerId = body.id;
    }
    await finish('sent', {
      provider_id: providerId,
      sent_at: new Date(),
      last_error: '',
      delivery_uncertain: false,
      ...(config.mode === 'test' ? { test_message: json(job.payload.message) } : {}),
    });
    return 'handled';
  } catch (error) {
    const problem = error as { permanent?: boolean; definitive?: boolean; message?: string };
    const uncertain = !!job.delivery_uncertain || (attempted && !problem.definitive);
    const terminal = problem.permanent || job.attempts >= 10;
    await finish(terminal ? (uncertain ? 'delivery_unknown' : 'failed') : 'pending', {
      delivery_uncertain: uncertain,
      last_error: /^resend_/.test(problem.message || '')
        ? problem.message
        : 'email_delivery_or_database_error',
      next_attempt_at: new Date(
        Date.now() + Math.min(3600000, 30000 * 2 ** Math.min(job.attempts - 1, 7)),
      ),
    });
    return terminal ? 'handled' : 'retry';
  }
}

export async function dispatchSqlEmails() {
  const config = sqlEmailConfig();
  if (!config || process.env.MYSQL_MAINTENANCE_MODE === 'true') return;
  await assertSqlRuntime();
  if (sqlJobConfig().mode === 'legacy') {
    for (let n = 0; n < 20; n++) if ((await processSqlEmail()) === 'idle') break;
    return;
  }
  const rows = await readSql((unit) =>
    unit.rows(
      `SELECT id FROM email_outbox WHERE mode=? AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.namespace'))=? AND JSON_EXTRACT(payload,'$.schemaVersion')=2
     AND ((status='pending' AND next_attempt_at<=UTC_TIMESTAMP(3)) OR (status='sending' AND locked_until<=UTC_TIMESTAMP(3))) ORDER BY next_attempt_at,id LIMIT 100`,
      [config.mode, config.namespace],
    ),
  );
  const queue = sqlQueue('email');
  for (const row of rows) {
    const jobId = 'mysql-email-' + row.id,
      prior = await queue.getJob(jobId);
    if (prior) {
      const state = await prior.getState();
      if (!['completed', 'failed', 'unknown'].includes(state)) continue;
      await prior.remove();
    }
    await queue.add(
      'send-email',
      { schemaVersion: 2, namespace: config.namespace, emailId: String(row.id) },
      { jobId },
    );
  }
}
