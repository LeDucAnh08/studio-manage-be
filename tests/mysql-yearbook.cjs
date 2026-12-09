const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const mysql = require('mysql2/promise');
const express = require('express');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
process.env.TS_NODE_PROJECT = path.resolve(__dirname, '../tsconfig.json');
require('ts-node/register/transpile-only');
const db = require('../src/mysql/database');
const migrations = require('../src/mysql/migrations');
const { yearbookRoutes, expireYearbookBookings } = require('../src/mysql/yearbook');
const { yearbookStage } = require('../src/mysql/yearbookStore');
const { sqlError } = require('../src/mysql/http');
const email = require('../src/mysql/email');
const jobs = require('../src/mysql/jobs');
const { accountsRoutes } = require('../src/mysql/accounts');
const root = path.resolve(__dirname, '../..');
const database = 'studio_mysql_test_yearbook_' + crypto.randomBytes(8).toString('hex');
let admin, server, base, ids, tokens, pkg;
before(async () => {
  assert.match(database, /^studio_mysql_test_yearbook_[a-f0-9]{16}$/);
  const state = JSON.parse(
    fs.readFileSync(path.join(root, '.workflow-tools/mysql-local/instance.json'), 'utf8'),
  );
  assert.equal(state.kind, 'studio-project-mysql-local');
  assert.equal(state.root, root);
  const ca = fs.readFileSync(path.join(root, '.workflow-tools/mysql-local/data/ca.pem'), 'utf8');
  admin = await mysql.createConnection({
    host: '127.0.0.1',
    port: state.port,
    user: 'root',
    password: state.rootPassword,
    ssl: { ca, rejectUnauthorized: true },
  });
  await admin.query(
    'CREATE DATABASE `' + database + '` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci',
  );
  await admin.changeUser({ database });
  await migrations.applyFreshSchema(new db.SqlUnit(admin));
  await migrations.upgradeEmailSchema(new db.SqlUnit(admin));
  Object.assign(process.env, {
    MYSQL_HOST: '127.0.0.1',
    MYSQL_PORT: String(state.port),
    MYSQL_DATABASE: database,
    MYSQL_USER: 'root',
    MYSQL_PASSWORD: state.rootPassword,
    MYSQL_SSL: 'true',
    MYSQL_SSL_CA: ca,
    JWT_SECRET: 'yearbook-integration-secret-over-32',
    EMAIL_ENABLED: 'true',
    EMAIL_MODE: 'test',
    EMAIL_FROM: 'Studio <notify@example.test>',
    EMAIL_PUBLIC_URL: 'http://localhost:4001',
    NODE_ENV: 'test',
    SEPAY_ENABLED: 'false',
    CLIENT_PORTAL_ENABLED: 'true',
  });
  await db.initializeSql();
  await jobs.initializeSqlRuntime();
  ids = await db.transaction(async (unit) => {
    const password_hash = await bcrypt.hash('yearbook-test-password', 12),
      result = {};
    for (const [name, role_id] of [
      ['admin', 1],
      ['customer', 6],
      ['other', 6],
      ['photo', 3],
    ])
      result[name] = await unit.insert('users', {
        username: 'yearbook.' + name,
        password_hash,
        role_id,
        is_active: true,
        email: name === 'customer' ? 'customer@example.test' : null,
        email_verified_at: name === 'customer' ? new Date() : null,
        created_at: new Date(),
        updated_at: new Date(),
      });
    const updated = new Date();
    result.package = await unit.insert('yearbook_packages', {
      name: 'Gói kiểm thử',
      price_per_member: 100000,
      deposit_percent: 30,
      deposit_hold_hours: 24,
      delivery_days: 14,
      students_per_crew: 50,
      details_version: 0,
      details: '{}',
      created_at: updated,
      updated_at: updated,
    });
    result.updated = updated.toISOString();
    return result;
  });
  tokens = Object.fromEntries(
    Object.entries(ids)
      .filter(([key]) => ['admin', 'customer', 'other', 'photo'].includes(key))
      .map(([key, id]) => [key, jwt.sign({ id }, process.env.JWT_SECRET)]),
  );
  const app = express();
  app.use(express.json());
  const routers = yearbookRoutes();
  app.use('/api/bookings', routers.bookings);
  app.use('/api/auth', accountsRoutes().auth);
  app.use('/api/workflows', routers.workflows);
  app.use('/api/public/member-intake', routers.memberIntake);
  app.use(sqlError);
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
});
after(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  await db.closeSql();
  if (admin) {
    assert.match(database, /^studio_mysql_test_yearbook_[a-f0-9]{16}$/);
    await admin.query('DROP DATABASE `' + database + '`');
    await admin.end();
  }
});
let sequence = 0;
async function call(route, { user = 'customer', body, method = body ? 'POST' : 'GET', key } = {}) {
  const response = await fetch(base + '/api' + route, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(user ? { Authorization: 'Bearer ' + tokens[user] } : {}),
      ...(key ? { 'Idempotency-Key': key } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() };
}
async function details(id, user = 'customer') {
  const result = await call('/bookings/' + id + '/workflow', { user });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body.data;
}
async function action(id, action, fields = {}, user = 'admin', key) {
  const current = await details(id, user);
  return call('/bookings/' + id + '/workflow/actions', {
    user,
    key: key || 'yearbook-action-' + ++sequence,
    body: { expectedVersion: current.workflow.version, action, ...fields },
  });
}
function payload(day, agreement = false) {
  const input = {
    packageId: ids.package,
    members: 2,
    contactName: 'Đại diện lớp',
    phone: '0901234567',
    className: '12A',
    school: 'Trường kiểm thử',
    startAt: day + 'T09:00:00+07:00',
    endAt: day + 'T11:00:00+07:00',
    location: 'Studio',
    students: [
      {
        name: 'Học sinh A',
        phone: '0901234567',
        height: 160,
        weight: 50,
        shirtSize: 'M',
        pantsSize: 'M',
      },
      { name: 'Học sinh B', height: 170, weight: 60, shirtSize: 'L', pantsSize: 'L' },
    ],
  };
  if (agreement)
    input.packageAgreement = {
      accepted: true,
      pricePerMember: 100000,
      depositPercent: 30,
      holdHours: 24,
      detailsVersion: 0,
      updatedAt: ids.updated,
    };
  return input;
}
function futureDay(offset) {
  return new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
}
test('yearbook displayed stage uses only confirmed shoot interval', () => {
  const now = Date.parse('2026-12-01T03:00:00Z'),
    row = { intake_status: 'approved', lifecycle: 'confirmed' },
    schedule = { start_at: '2026-12-01T02:00:00Z', end_at: '2026-12-01T04:00:00Z' };
  assert.equal(yearbookStage(row, schedule, null, now), 'active');
  assert.equal(yearbookStage(row, null, null, now), 'confirmed');
  assert.equal(yearbookStage({ ...row, lifecycle: 'delivered' }, schedule, null, now), 'delivered');
  assert.equal(
    yearbookStage({ ...row, intake_status: 'cancelled' }, schedule, null, now),
    'cancelled',
  );
  assert.equal(yearbookStage(row, schedule, null, Date.parse(schedule.end_at)), 'editing');
});
test('consultation roster is initialized once, edited before class, and intake retries do not duplicate', async () => {
  const input = payload(futureDay(8)),
    created = await call('/bookings', { body: input, key: 'create-consultation-1' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.data._id;
  assert.equal(
    (await call('/bookings', { body: input, key: 'create-consultation-1' })).status,
    200,
  );
  assert.equal(
    (await call('/bookings', { body: { ...input, members: 3 }, key: 'create-consultation-1' }))
      .status,
    409,
  );
  const before = await details(id);
  assert.equal(before.workflow.members.length, 2);
  assert.equal(before.workflow.resources, null);
  const assigned = await action(id, 'photographer.assign', { photographerIds: [ids.photo] });
  assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
  assert.equal(assigned.body.data.workflow.members.length, 2);
  assert.equal(
    (
      await call('/bookings/' + id + '/review', {
        user: 'admin',
        method: 'PATCH',
        body: { status: 'approved', note: 'Duyệt tư vấn' },
      })
    ).status,
    200,
  );
  const quote = {
    lines: [{ label: 'Gói', quantity: 2, unitPrice: 100000 }],
    depositRequired: 60000,
    proposedSchedule: {
      shootDate: futureDay(8),
      startTime: '09:00',
      endTime: '11:00',
      location: 'Studio',
    },
    delivery: { targetDays: 14 },
    terms: ['Điều khoản'],
    editingTerms: ['Chỉnh ảnh'],
  };
  const proposed = await action(id, 'quote.propose', { quote });
  assert.equal(proposed.status, 200, JSON.stringify(proposed.body));
  assert.equal((await action(id, 'quote.accept', {}, 'customer')).status, 200);
  const approved = await db.readSql((unit) =>
    unit.rows("SELECT * FROM email_outbox WHERE order_id=? AND kind='service_approved'", [id]),
  );
  assert.equal(approved.length, 1);
  const approvalPayload = db.readJson(approved[0].payload, {}).message;
  assert.match(approvalPayload.text, /liên hệ tư vấn/);
  assert.equal(approvalPayload.to[0], 'customer@example.test');
  assert.equal(await email.processSqlEmail(approved[0].id), 'handled');
  assert.equal(
    (
      await db.readSql((unit) =>
        unit.one('SELECT status FROM email_outbox WHERE id=?', [approved[0].id]),
      )
    ).status,
    'sent',
  );
  const current = await details(id),
    member = current.workflow.members[0];
  const replaced = await call('/bookings/' + id + '/workflow/members', {
    key: 'replace-members-1',
    body: {
      expectedVersion: current.workflow.version,
      members: [{ ...member, name: 'Đã chỉnh sửa' }],
    },
  });
  assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
  assert.equal(replaced.body.data.workflow.members.length, 1);
  const snapshot = await db.readSql((unit) =>
    unit.one(
      'SELECT intake_students_snapshot,class_id,member_roster_history FROM yearbook_orders WHERE order_id=?',
      [id],
    ),
  );
  assert.equal(
    JSON.parse(
      typeof snapshot.intake_students_snapshot === 'string'
        ? snapshot.intake_students_snapshot
        : JSON.stringify(snapshot.intake_students_snapshot),
    ).length,
    2,
  );
  assert.equal(snapshot.class_id, null);
  const opened = await action(id, 'member-link.open', {}, 'customer');
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const token = opened.body.data.workflow.memberEntry.token;
  assert.equal((await call('/public/member-intake/' + token, { user: null })).status, 401);
  const submission = {
    requestId: 'member-request-1',
    name: 'Học sinh tự nhập',
    height: 165,
    weight: 55,
    pantsSize: 'M',
    shirtSize: 'L',
  };
  assert.equal(
    (await call('/public/member-intake/' + token, { user: 'other', body: submission })).status,
    201,
  );
  assert.equal(
    (await call('/public/member-intake/' + token, { user: 'other', body: submission })).status,
    201,
  );
  assert.equal(
    (
      await call('/public/member-intake/' + token, {
        user: 'other',
        body: { ...submission, name: 'Nội dung khác' },
      })
    ).status,
    409,
  );
  assert.equal((await details(id)).workflow.members.length, 2);
  assert.equal((await action(id, 'member-link.close', {}, 'customer')).status, 200);
  assert.equal((await call('/bookings/' + id + '/workflow', { user: 'other' })).status, 404);
});
test('package confirmation links the existing roster and preserves financial/delivery transitions', async () => {
  const created = await call('/bookings', {
    body: payload(futureDay(10), true),
    key: 'create-package-1',
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.data._id;
  assert.equal(
    (
      await call('/bookings/' + id + '/review', {
        user: 'admin',
        method: 'PATCH',
        body: { status: 'approved', note: 'Giữ lịch' },
      })
    ).status,
    409,
  );
  assert.equal(
    (await action(id, 'photographer.assign', { photographerIds: [ids.photo] })).status,
    200,
  );
  const reviewed = await call('/bookings/' + id + '/review', {
    user: 'admin',
    method: 'PATCH',
    body: { status: 'approved', note: 'Giữ lịch' },
  });
  assert.equal(reviewed.status, 200, JSON.stringify(reviewed.body));
  const current = await details(id),
    body = {
      expectedVersion: current.workflow.version,
      action: 'payment.record',
      kind: 'deposit',
      amount: 60000,
      method: 'cash',
    };
  const same = await Promise.all([
    call('/bookings/' + id + '/workflow/actions', { user: 'admin', key: 'same-deposit-1', body }),
    call('/bookings/' + id + '/workflow/actions', { user: 'admin', key: 'same-deposit-1', body }),
  ]);
  assert.deepEqual(
    same.map((x) => x.status),
    [200, 200],
    JSON.stringify(same),
  );
  let result = await details(id);
  assert.equal(result.workflow.lifecycle, 'confirmed');
  assert.equal(result.workflow.payments.netReceived, 60000);
  assert.equal(result.workflow.members.length, 2);
  assert.ok(result.workflow.resources.scheduleId);
  const rows = await db.readSql((unit) =>
    unit.rows('SELECT id,class_id FROM studentYearbook WHERE order_id=?', [id]),
  );
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.class_id));
  assert.equal((await action(id, 'progress.update', { status: 'shooting' }, 'photo')).status, 200);
  assert.equal((await details(id)).workflow.orderStage, 'confirmed');
  assert.equal((await action(id, 'progress.update', { status: 'editing' }, 'photo')).status, 200);
  assert.equal(
    (
      await action(
        id,
        'progress.update',
        { status: 'delivered', deliveryUrl: 'https://example.com/delivery-v1' },
        'photo',
      )
    ).status,
    200,
  );
  result = await details(id);
  assert.equal(result.workflow.deliveryHistory.length, 1);
  assert.equal(result.workflow.progress.deliveryVersion, 1);
  assert.equal(
    (await action(id, 'revision.request', { deliveryVersion: 1, note: 'Chỉnh ảnh' }, 'customer'))
      .status,
    200,
  );
  assert.equal((await action(id, 'progress.update', { status: 'editing' }, 'photo')).status, 200);
  assert.equal(
    (
      await action(
        id,
        'progress.update',
        { status: 'delivered', deliveryUrl: 'https://example.com/delivery-v2' },
        'photo',
      )
    ).status,
    200,
  );
  assert.equal(
    (await action(id, 'delivery.accept', { deliveryVersion: 2 }, 'customer')).status,
    200,
  );
  assert.equal((await details(id)).workflow.lifecycle, 'accepted');
  assert.equal(
    (await action(id, 'payment.record', { kind: 'balance', amount: 140000, method: 'cash' }))
      .status,
    200,
  );
  result = await details(id);
  assert.equal(result.workflow.lifecycle, 'completed');
  assert.equal(result.workflow.deliveryHistory.length, 2);
  assert.equal(result.workflow.payments.totalDue, 0);
  assert.equal(
    (await action(id, 'feedback.submit', { rating: 5, comment: 'Hài lòng' }, 'customer')).status,
    200,
  );
  assert.equal((await action(id, 'feedback.submit', { rating: 4 }, 'customer')).status, 409);
});
test('expired package holds cancel without losing partial deposit and permit only justified refund', async () => {
  const created = await call('/bookings', {
    body: payload(futureDay(12), true),
    key: 'create-expiring-package',
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.data._id;
  assert.equal(
    (await action(id, 'photographer.assign', { photographerIds: [ids.photo] })).status,
    200,
  );
  assert.equal(
    (
      await call('/bookings/' + id + '/review', {
        user: 'admin',
        method: 'PATCH',
        body: { status: 'approved', note: 'Giữ lịch' },
      })
    ).status,
    200,
  );
  assert.equal(
    (await action(id, 'payment.record', { kind: 'deposit', amount: 10000, method: 'cash' })).status,
    200,
  );
  await db.transaction((unit) =>
    unit.update('yearbook_orders', 'order_id', id, {
      package_reservation_expires_at: new Date(Date.now() - 1000),
    }),
  );
  assert.equal(await expireYearbookBookings(), 1);
  const result = await details(id);
  assert.equal(result.booking.status, 'cancelled');
  assert.equal(result.workflow.packageReservation.status, 'expired');
  assert.equal(result.workflow.payments.refundDue, 10000);
  assert.equal(
    (await action(id, 'payment.record', { kind: 'refund', amount: 10001, method: 'cash' })).status,
    409,
  );
  assert.equal(
    (await action(id, 'payment.record', { kind: 'refund', amount: 10000, method: 'cash' })).status,
    200,
  );
  assert.equal((await details(id)).workflow.payments.netReceived, 0);
});

test('delivery and approval emails are atomic, version-bound and retried with the original provider key', async () => {
  const rows = await db.readSql((unit) => unit.rows('SELECT * FROM email_outbox ORDER BY id'));
  assert.equal(rows.filter((row) => row.kind === 'service_approved').length, 3);
  const deliveries = rows.filter((row) => row.kind === 'photos_delivered');
  assert.equal(deliveries.length, 2);
  const [old, current] = deliveries;
  let sends = 0;
  assert.equal(
    await email.processSqlEmail(old.id, async () => {
      sends++;
      return 'unexpected';
    }),
    'handled',
  );
  assert.equal(sends, 0);
  assert.equal(
    (await db.readSql((unit) => unit.one('SELECT status FROM email_outbox WHERE id=?', [old.id])))
      .status,
    'skipped',
  );
  const first = db.readJson(current.payload, {}).message;
  assert.match(first.text, /phiên bản 2/);
  assert.match(first.text, /\/account\/bookings\/\d+\/delivery/);
  assert.doesNotMatch(first.text, /example.com\/delivery|drive.google/);
  assert.equal(
    await email.processSqlEmail(current.id, async (_payload, key) => {
      assert.equal(key, current.dedupe_key);
      sends++;
      throw new Error('timeout after provider accepted');
    }),
    'retry',
  );
  const retry = await db.readSql((unit) =>
    unit.one('SELECT * FROM email_outbox WHERE id=?', [current.id]),
  );
  assert.equal(retry.status, 'pending');
  assert.equal(retry.delivery_uncertain, 1);
  assert.ok(retry.first_attempt_at);
  await db.transaction((unit) =>
    unit.update('email_outbox', 'id', current.id, { next_attempt_at: new Date(0) }),
  );
  const transport = async (payload, key) => {
    sends++;
    assert.deepEqual(payload, first);
    assert.equal(key, current.dedupe_key);
    return 'provider-fixed-id';
  };
  const concurrent = await Promise.all([
    email.processSqlEmail(current.id, transport),
    email.processSqlEmail(current.id, transport),
  ]);
  assert.deepEqual(concurrent.sort(), ['handled', 'idle']);
  assert.equal(sends, 2);
  const sent = await db.readSql((unit) =>
    unit.one('SELECT * FROM email_outbox WHERE id=?', [current.id]),
  );
  assert.equal(sent.status, 'sent');
  assert.equal(+sent.first_attempt_at, +retry.first_attempt_at);
  assert.equal(sent.attempts, 2);
  await db.transaction((unit) =>
    email.enqueueServiceEmail(unit, current.order_id, 'photos_delivered', 2),
  );
  assert.equal(
    (
      await db.readSql((unit) =>
        unit.rows("SELECT id FROM email_outbox WHERE kind='photos_delivered'"),
      )
    ).length,
    2,
  );
  await assert.rejects(
    db.transaction(async (unit) => {
      await email.enqueueServiceEmail(unit, current.order_id, 'photos_delivered', 99);
      throw new Error('rollback business change');
    }),
    /rollback/,
  );
  assert.equal(
    (
      await db.readSql((unit) =>
        unit.rows("SELECT id FROM email_outbox WHERE kind='photos_delivered'"),
      )
    ).length,
    2,
  );
  for (const job of rows.filter(
    (row) => row.kind === 'service_approved' && row.status === 'pending',
  )) {
    await email.processSqlEmail(job.id, async () => {
      throw new Error('Stale deposit approvals must not send');
    });
    assert.equal(
      (await db.readSql((unit) => unit.one('SELECT status FROM email_outbox WHERE id=?', [job.id])))
        .status,
      'skipped',
    );
  }
});

test('MySQL verification sends only to the requested address and confirms once for the same account', async () => {
  let r = await call('/auth/email/request', {
    user: 'other',
    body: { email: 'other@example.test' },
  });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  assert.equal(
    (await call('/auth/email/request', { user: 'other', body: { email: 'other@example.test' } }))
      .status,
    429,
  );
  const job = await db.readSql((unit) =>
    unit.one("SELECT * FROM email_outbox WHERE kind='verify_email' AND user_id=?", [ids.other]),
  );
  let token;
  await email.processSqlEmail(job.id, async (message) => {
    assert.deepEqual(message.to, ['other@example.test']);
    token = message.text.match(/#token=([a-f0-9]{64})/)[1];
    return 'verified-message';
  });
  assert.ok(token);
  assert.equal(
    (await call('/auth/email/confirm', { user: 'customer', body: { token } })).status,
    400,
  );
  r = await call('/auth/email/confirm', { user: 'other', body: { token } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(r.body.data.emailVerifiedAt);
  assert.equal((await call('/auth/email/confirm', { user: 'other', body: { token } })).status, 400);
});

test('email guards reject real sending on test databases and preserve disabled/recipient/retry gates', async () => {
  process.env.EMAIL_MODE = 'resend';
  assert.throws(() => email.sqlEmailConfig(), /cannot send real email/);
  process.env.EMAIL_MODE = 'test';
  const job = await db.readSql((unit) =>
    unit.one("SELECT * FROM email_outbox WHERE kind='photos_delivered' ORDER BY id DESC LIMIT 1"),
  );
  await db.transaction((unit) =>
    unit.update('email_outbox', 'id', job.id, {
      status: 'pending',
      next_attempt_at: new Date(0),
      delivery_uncertain: true,
      first_attempt_at: new Date(Date.now() - 24 * 3600000),
    }),
  );
  let calls = 0;
  await email.processSqlEmail(job.id, async () => {
    calls++;
    return 'unexpected';
  });
  assert.equal(calls, 0);
  assert.equal(
    (await db.readSql((unit) => unit.one('SELECT status FROM email_outbox WHERE id=?', [job.id])))
      .status,
    'delivery_unknown',
  );
  await db.transaction(async (unit) => {
    await unit.update('email_outbox', 'id', job.id, {
      status: 'pending',
      next_attempt_at: new Date(0),
      delivery_uncertain: false,
      first_attempt_at: null,
    });
    await unit.update('users', 'id', ids.customer, { email: 'changed@example.test' });
  });
  await email.processSqlEmail(job.id, async () => {
    calls++;
    return 'unexpected';
  });
  assert.equal(calls, 0);
  assert.equal(
    (await db.readSql((unit) => unit.one('SELECT status FROM email_outbox WHERE id=?', [job.id])))
      .status,
    'skipped',
  );
  process.env.EMAIL_ENABLED = 'false';
  assert.equal(await email.processSqlEmail(job.id), 'idle');
  await db.transaction((unit) =>
    email.enqueueServiceEmail(unit, job.order_id, 'photos_delivered', 100),
  );
  assert.equal(
    (
      await db.readSql((unit) =>
        unit.rows("SELECT id FROM email_outbox WHERE kind='photos_delivered'"),
      )
    ).length,
    2,
  );
  process.env.EMAIL_ENABLED = 'true';
});

let noticeOrder;
const notices = (id, kind) =>
  db.readSql((unit) =>
    unit.rows('SELECT * FROM email_outbox WHERE order_id=? AND kind=? ORDER BY id', [id, kind]),
  );

test('official yearbook schedule email starts after enough deposit, includes Vietnam schedule/crew and is deduplicated', async () => {
  await db.transaction((unit) =>
    unit.update('users', 'id', ids.customer, {
      email: 'customer@example.test',
      email_verified_at: new Date(),
    }),
  );
  const created = await call('/bookings', {
    body: payload(futureDay(45), true),
    key: 'notice-create-package',
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  noticeOrder = created.body.data._id;
  assert.equal(
    (await action(noticeOrder, 'photographer.assign', { photographerIds: [ids.photo] })).status,
    200,
  );
  const reviewed = await call('/bookings/' + noticeOrder + '/review', {
    user: 'admin',
    method: 'PATCH',
    body: { status: 'approved', note: 'Giữ lịch tạm' },
  });
  assert.equal(reviewed.status, 200, JSON.stringify(reviewed.body));
  assert.equal((await notices(noticeOrder, 'schedule_confirmed')).length, 0);
  assert.equal(
    (
      await action(noticeOrder, 'payment.record', {
        kind: 'deposit',
        amount: 10000,
        method: 'cash',
      })
    ).status,
    200,
  );
  assert.equal((await notices(noticeOrder, 'schedule_confirmed')).length, 0);
  const current = await details(noticeOrder);
  const body = {
    action: 'payment.record',
    expectedVersion: current.workflow.version,
    kind: 'deposit',
    amount: 50000,
    method: 'cash',
  };
  for (let i = 0; i < 2; i++) {
    const r = await call('/bookings/' + noticeOrder + '/workflow/actions', {
      user: 'admin',
      key: 'notice-final-deposit',
      body,
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  const rows = await notices(noticeOrder, 'schedule_confirmed');
  assert.equal(rows.length, 1);
  const message = db.readJson(rows[0].payload, {}).message;
  assert.match(message.text, /chốt chính thức|giờ Việt Nam/);
  assert.match(message.text, /09:00:00|9:00:00/);
  assert.match(message.text, /Địa điểm: Studio/);
  assert.match(message.text, /yearbook.photo/);
  assert.deepEqual(message.to, ['customer@example.test']);
});

test('yearbook changed/cancelled notices wait for acceptance and skip superseded schedule emails', async () => {
  const id = noticeOrder;
  let r = await action(
    id,
    'change.request',
    { kind: 'change', note: 'Đổi địa điểm <b>đã thống nhất</b>' },
    'customer',
  );
  assert.equal(r.status, 200, JSON.stringify(r.body));
  let request = (await details(id)).workflow.changeRequest;
  assert.equal((await notices(id, 'order_changed')).length, 0);
  const proposed = {
    schedule: {
      shootDate: futureDay(46),
      startTime: '10:00',
      endTime: '12:00',
      location: 'Địa điểm mới',
    },
  };
  r = await action(id, 'change.propose', {
    requestId: request._id,
    proposed,
    finalPayable: 200000,
    terms: ['Đồng ý lịch mới'],
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await notices(id, 'order_changed')).length, 0);
  const current = await details(id);
  const body = {
    action: 'change.accept',
    expectedVersion: current.workflow.version,
    requestId: request._id,
  };
  assert.equal(
    (
      await call('/bookings/' + id + '/workflow/actions', {
        user: 'other',
        key: 'notice-wrong-owner',
        body,
      })
    ).status,
    404,
  );
  for (let i = 0; i < 2; i++) {
    r = await call('/bookings/' + id + '/workflow/actions', {
      user: 'customer',
      key: 'notice-accept-change',
      body,
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  const changed = await notices(id, 'order_changed');
  assert.equal(changed.length, 1);
  assert.match(db.readJson(changed[0].payload, {}).message.text, /Địa điểm mới/);
  assert.match(db.readJson(changed[0].payload, {}).message.html, /&lt;b&gt;/);
  assert.doesNotMatch(db.readJson(changed[0].payload, {}).message.html, /<b>đã thống nhất/);
  const confirmation = (await notices(id, 'schedule_confirmed'))[0];
  let sends = 0;
  await email.processSqlEmail(confirmation.id, async () => {
    sends++;
    return 'unexpected';
  });
  assert.equal(sends, 0);
  assert.equal(
    (
      await db.readSql((unit) =>
        unit.one('SELECT status FROM email_outbox WHERE id=?', [confirmation.id]),
      )
    ).status,
    'skipped',
  );
  r = await action(
    id,
    'change.request',
    { kind: 'cancel', note: 'Lớp không thể tham gia' },
    'customer',
  );
  assert.equal(r.status, 200, JSON.stringify(r.body));
  request = (await details(id)).workflow.changeRequest;
  r = await action(id, 'change.propose', {
    requestId: request._id,
    proposed: {},
    finalPayable: 0,
    terms: ['Hoàn theo đối soát'],
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await notices(id, 'order_cancelled')).length, 0);
  r = await action(
    id,
    'change.accept',
    { requestId: request._id },
    'customer',
    'notice-accept-cancel',
  );
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const cancelled = await notices(id, 'order_cancelled');
  assert.equal(cancelled.length, 1);
  await email.processSqlEmail(changed[0].id, async () => {
    sends++;
    return 'unexpected';
  });
  assert.equal(sends, 0);
  await email.processSqlEmail(cancelled[0].id, async (message) => {
    sends++;
    assert.match(message.text, /Lớp không thể tham gia/);
    return 'cancel-notice';
  });
  assert.equal(sends, 1);
  await assert.rejects(
    db.transaction(async (unit) => {
      await email.enqueueOrderStateEmail(unit, id, 'order_cancelled', 'rollback-notice');
      throw new Error('rollback notice');
    }),
    /rollback notice/,
  );
  assert.equal((await notices(id, 'order_cancelled')).length, 1);
});

test('consultation manual resource confirmation sends once; declined proposals do not send effective-change notices', async () => {
  const created = await call('/bookings', {
    body: payload(futureDay(70)),
    key: 'notice-manual-consultation',
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.data._id;
  assert.equal(
    (await action(id, 'photographer.assign', { photographerIds: [ids.photo] })).status,
    200,
  );
  assert.equal(
    (
      await call('/bookings/' + id + '/review', {
        user: 'admin',
        method: 'PATCH',
        body: { status: 'approved', note: 'Duyệt tư vấn' },
      })
    ).status,
    200,
  );
  const quote = {
    lines: [{ label: 'Gói tư vấn', quantity: 2, unitPrice: 100000 }],
    depositRequired: 60000,
    proposedSchedule: {
      shootDate: futureDay(70),
      startTime: '09:00',
      endTime: '11:00',
      location: 'Sân trường',
    },
    delivery: { targetDays: 14 },
    terms: ['Điều khoản'],
    editingTerms: ['Chỉnh ảnh'],
  };
  let r = await action(id, 'quote.propose', { quote });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await action(id, 'quote.accept', {}, 'customer')).status, 200);
  assert.equal((await notices(id, 'schedule_confirmed')).length, 0);
  assert.equal(
    (await action(id, 'payment.record', { kind: 'deposit', amount: 60000, method: 'cash' })).status,
    200,
  );
  assert.equal((await notices(id, 'schedule_confirmed')).length, 0);
  const current = await details(id);
  const body = {
    action: 'resources.confirm',
    expectedVersion: current.workflow.version,
    photographerIds: [ids.photo],
  };
  for (let i = 0; i < 2; i++) {
    r = await call('/bookings/' + id + '/workflow/actions', {
      user: 'admin',
      key: 'notice-manual-confirm',
      body,
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  const rows = await notices(id, 'schedule_confirmed');
  assert.equal(rows.length, 1);
  r = await action(id, 'change.request', { kind: 'change', note: 'Đề nghị đổi lịch' }, 'customer');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const change = (await details(id)).workflow.changeRequest;
  r = await action(id, 'change.propose', {
    requestId: change._id,
    proposed: { schedule: { ...quote.proposedSchedule, shootDate: futureDay(71) } },
    finalPayable: 200000,
    terms: ['Lịch đề xuất'],
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(
    (await action(id, 'change.decline', { requestId: change._id }, 'customer')).status,
    200,
  );
  assert.equal((await notices(id, 'order_changed')).length, 0);
  let sent = 0;
  await email.processSqlEmail(rows[0].id, async (message) => {
    sent++;
    assert.match(message.text, /Sân trường/);
    return 'manual-confirmation';
  });
  assert.equal(sent, 1);
});
