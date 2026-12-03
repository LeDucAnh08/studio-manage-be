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
  Object.assign(process.env, {
    MYSQL_HOST: '127.0.0.1',
    MYSQL_PORT: String(state.port),
    MYSQL_DATABASE: database,
    MYSQL_USER: 'root',
    MYSQL_PASSWORD: state.rootPassword,
    MYSQL_SSL: 'true',
    MYSQL_SSL_CA: ca,
    JWT_SECRET: 'yearbook-integration-secret-over-32',
    EMAIL_ENABLED: 'false',
    SEPAY_ENABLED: 'false',
    CLIENT_PORTAL_ENABLED: 'true',
  });
  await db.initializeSql();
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
