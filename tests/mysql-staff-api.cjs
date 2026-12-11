const { test, before, after } = require('node:test'),
  assert = require('node:assert/strict');
const fs = require('node:fs'),
  path = require('node:path'),
  crypto = require('node:crypto');
const mysql = require('mysql2/promise');
require('ts-node/register/transpile-only');
const db = require('../src/mysql/database'),
  { applyFreshSchema } = require('../src/mysql/migrations'),
  { createSqlApp } = require('../src/mysql/app');
const root = path.resolve(__dirname, '../..'),
  database = 'studio_mysql_test_' + crypto.randomBytes(8).toString('hex');
let connection,
  server,
  base,
  ids = {},
  tokens = {},
  gas = [];
const day = (n) => new Date(Date.now() + n * 86400000 + 25200000).toISOString().slice(0, 10);
async function call(method, url, who = 'admin', body, expected = 200, headers = {}) {
  const response = await fetch(base + '/api' + url, {
    method,
    headers: {
      ...(who ? { Authorization: 'Bearer ' + tokens[who] } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const value = await response.json();
  assert.equal(response.status, expected, `${method} ${url}: ${value.message}`);
  return value;
}
const cls = (name) =>
  call(
    'POST',
    '/customers',
    'admin',
    {
      className: name,
      school: 'Trường kiểm thử',
      contactName: 'Đại diện lớp',
      contactPhone: '0901234567',
      contactAddress: 'Sân trường',
    },
    201,
  ).then((r) => r.data);
before(async () => {
  const state = JSON.parse(
    fs.readFileSync(path.join(root, '.workflow-tools/mysql-local/instance.json'), 'utf8'),
  );
  assert.equal(state.kind, 'studio-project-mysql-local');
  assert.equal(state.root, root);
  assert.match(database, /^studio_mysql_test_[a-f0-9]{16}$/);
  const ca = fs.readFileSync(path.join(root, '.workflow-tools/mysql-local/data/ca.pem'), 'utf8');
  connection = await mysql.createConnection({
    host: '127.0.0.1',
    port: state.port,
    user: 'root',
    password: state.rootPassword,
    ssl: { ca, rejectUnauthorized: true },
  });
  await connection.query(
    'CREATE DATABASE `' + database + '` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci',
  );
  await connection.changeUser({ database });
  await applyFreshSchema(new db.SqlUnit(connection));
  Object.assign(process.env, {
    DB_ENGINE: 'mysql',
    NODE_ENV: 'test',
    MYSQL_HOST: '127.0.0.1',
    MYSQL_PORT: String(state.port),
    MYSQL_DATABASE: database,
    MYSQL_USER: 'root',
    MYSQL_PASSWORD: state.rootPassword,
    MYSQL_SSL: 'true',
    MYSQL_SSL_CA: ca,
    MYSQL_PAYMENT_TEST_DATABASE: database,
    JWT_SECRET: 'mysql-staff-contract-test-secret-32-characters',
    EMAIL_ENABLED: 'false',
    SEPAY_ENABLED: 'true',
    SEPAY_MODE: 'sandbox',
    SEPAY_WEBHOOK_SECRET: 'mysql-staff-test-webhook-secret-32-characters',
    PAYMENT_BANK_CODE: 'MBBank',
    SEPAY_BANK_GATEWAY: 'MBBank',
    PAYMENT_BANK_NAME: 'Test bank',
    PAYMENT_ACCOUNT_NUMBER: '123456789',
    PAYMENT_ACCOUNT_NAME: 'Test account',
    BACKGROUND_JOBS_MODE: 'legacy',
    CLIENT_WORKFLOW_ENABLED: 'true',
  });
  delete process.env.MONGO_URI;
  delete process.env.MYSQL_MAINTENANCE_MODE;
  await db.initializeSql();
  const password = await require('bcryptjs').hash('Staff-Test-123!', 4);
  await db.transaction(async (u) => {
    for (const [name, role] of [
      ['admin', 0],
      ['photo', 3],
      ['photo2', 3],
      ['owner', 6],
    ])
      ids[name] = await u.insert('users', {
        role_id: role,
        username: 'staff.test.' + name,
        name: 'Kiểm thử ' + name,
        password_hash: password,
        is_active: true,
        created_at: new Date(),
        updated_at: new Date(),
      });
  });
  const app = createSqlApp();
  app.post('/fixture/gas', (req, res) => {
    gas.push(req.body);
    res.json({
      ok: true,
      folderId: 'staff_fixture_folder',
      folderUrl: 'https://drive.google.com/drive/folders/staff_fixture_folder',
    });
  });
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
  process.env.GAS_WEBHOOK_URL = base + '/fixture/gas';
  process.env.GAS_WEBHOOK_SECRET = 'fixture-only';
  for (const who of Object.keys(ids)) {
    const result = await call('POST', '/auth/login', null, {
      username: 'staff.test.' + who,
      password: 'Staff-Test-123!',
    });
    tokens[who] = result.data.token;
  }
});
after(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  await db.closeSql();
  if (connection) {
    assert.match(database, /^studio_mysql_test_[a-f0-9]{16}$/);
    await connection.query('DROP DATABASE `' + database + '`');
    await connection.end();
  }
});

test('class and legacy student CRUD preserve DTOs, validation and permissions', async () => {
  const c = await cls('Lớp CRUD');
  await call('POST', '/customers', 'photo', { className: 'No' }, 403);
  const student = (
    await call(
      'POST',
      '/students',
      'admin',
      {
        customer: c._id,
        name: 'Nguyễn Minh An',
        gender: 'male',
        height: 170,
        weight: 60,
        shirtSize: 'M',
        pantsSize: 'M',
      },
      201,
    )
  ).data;
  assert.equal(student.customer, c._id);
  assert.equal(student.height, 170);
  await call('PUT', '/students/' + student._id, 'admin', { height: -1 }, 400);
  const updated = (
    await call('PUT', '/students/' + student._id, 'admin', { height: 172, notes: 'Đã cập nhật' })
  ).data;
  assert.equal(updated.height, 172);
  const roster = (await call('GET', '/customers/' + c._id + '/students')).data;
  assert.equal(roster.source, 'legacy');
  assert.equal(roster.students.length, 1);
  await call('PUT', '/customers/' + c._id, 'admin', { className: 'Lớp đã sửa' });
  assert.equal((await call('GET', '/customers/' + c._id)).data.className, 'Lớp đã sửa');
  await call('DELETE', '/students/' + student._id);
  await call('GET', '/students/' + student._id, 'admin', undefined, 404);
  await call('DELETE', '/customers/' + c._id);
});
test('new class intake links work with a session, reject wrong/revoked tokens and accept student input', async () => {
  const c = await cls('Lớp nhập liên kết'),
    link = (await call('GET', '/customers/' + c._id + '/public-link')).data;
  await call('GET', '/public/customers/' + c._id + '?access=' + link.token, null, undefined, 401);
  await call('GET', '/public/customers/' + c._id + '?access=wrong', 'owner', undefined, 404);
  await call('GET', '/public/customers/' + c._id + '?access=' + link.token, 'owner');
  await db.transaction((u) =>
    u.update('classYearbook', 'id', c._id, {
      access_token_hash: require('../src/mysql/commands').digest(link.token),
    }),
  );
  await call('GET', '/public/customers/' + c._id + '?access=' + link.token, 'owner');
  const input = {
    customer: c._id,
    access: link.token,
    name: 'Học sinh tự nhập',
    gender: 'female',
    height: 160,
    weight: 50,
    shirtSize: 'S',
    pantsSize: 'S',
    contact: '0901234567',
  };
  await call('POST', '/public/students', 'owner', { ...input, height: 999 }, 400);
  await call('POST', '/public/students', 'owner', input, 201);
  const publicCount = await call(
    'GET',
    '/public/students?customer=' + c._id + '&access=' + link.token,
    'owner',
  );
  assert.deepEqual(publicCount.data, []);
  assert.equal(publicCount.pagination.total, 1);
  const roster = (await call('GET', '/customers/' + c._id + '/students')).data.students;
  assert.equal(roster.length, 1);
  assert.equal(roster[0].name, input.name);
  await call('GET', '/customers/' + c._id + '/public-link');
  await call(
    'GET',
    '/public/customers/' + c._id + '?access=' + link.token,
    'owner',
    undefined,
    404,
  );
});
test('catalog CRUD uses MySQL, keeps inventory and refuses deletion of referenced types', async () => {
  const type = (
    await call('POST', '/costume-types', 'admin', { name: 'Loại kiểm thử', description: '' }, 201)
  ).data;
  const item = {
    name: 'Trang phục hợp đồng API',
    gender: 'unisex',
    type: type._id,
    itemKind: 'clothing',
    isRentalItem: true,
    rentalPrice: 100000,
    rentalDailyPrice: 50000,
    inventory: [{ size: 'M', quantity: 6, condition: 'good' }],
  };
  const costume = (await call('POST', '/costumes', 'admin', item, 201)).data;
  ids.costume = costume._id;
  assert.equal(costume.inventory[0].quantity, 6);
  await call('DELETE', '/costume-types/' + type._id, 'admin', undefined, 409);
  const updated = (
    await call('PUT', '/costumes/' + costume._id, 'admin', { ...item, rentalDailyPrice: 55000 })
  ).data;
  assert.equal(updated.rentalDailyPrice, 55000);
  const p = (
    await call(
      'POST',
      '/packages',
      'admin',
      {
        name: 'Gói API',
        pricePerMember: 165000,
        duration: 'half_day',
        depositPercent: 30,
        depositHoldHours: 24,
        costumes: [type._id],
      },
      201,
    )
  ).data;
  ids.package = p._id;
  await call('PUT', '/packages/' + p._id, 'admin', { pricePerMember: 170000 });
  assert.equal((await call('GET', '/packages/' + p._id)).data.pricePerMember, 170000);
});
test('finance CRUD and reports remain protected; posted order payments cannot be edited directly', async () => {
  const category = (
    await call('POST', '/categories', 'admin', { name: 'Chi phí API', type: 'expense' }, 201)
  ).data;
  const tx = (
    await call(
      'POST',
      '/transactions',
      'admin',
      {
        type: 'expense',
        amount: 80000,
        categoryId: category._id,
        date: new Date().toISOString(),
        description: 'Chi phí thử',
      },
      201,
    )
  ).data;
  await call('GET', '/transactions', 'photo', undefined, 403);
  await call('PUT', '/transactions/' + tx._id, 'admin', { amount: 90000 });
  assert.equal((await call('GET', '/transactions/' + tx._id)).data.amount, 90000);
  await call('GET', '/reports/finance?view=cash');
  await call('GET', '/reports/inventory');
  await call('GET', '/transactions/summary');
  await call('DELETE', '/transactions/' + tx._id);
  await call('DELETE', '/categories/' + category._id);
  const { rentalPolicy } = require('../src/mysql/rentalStore');
  const order = (
    await call(
      'POST',
      '/rentals',
      'owner',
      {
        contactName: 'Khách thuê test',
        phone: '0901234567',
        receiveDate: day(20),
        returnDate: day(22),
        termsAccepted: true,
        policyVersion: rentalPolicy().version,
        lines: [{ costumeId: ids.costume, size: 'M', quantity: 1 }],
      },
      201,
      { 'Idempotency-Key': 'staff-api-rental-0001' },
    )
  ).data;
  await call(
    'POST',
    '/rentals/' + order._id + '/actions',
    'admin',
    {
      action: 'payment.record',
      expectedVersion: 0,
      kind: 'deposit',
      amount: order.quote.deposit,
      method: 'cash',
      reference: 'staff-contract-payment',
    },
    200,
    { 'Idempotency-Key': 'staff-api-payment-0001' },
  );
  const posted = await db.readSql((u) =>
    u.one('SELECT id FROM finance_transactions WHERE order_id=? AND payment_id IS NOT NULL', [
      order._id,
    ]),
  );
  await call('PUT', '/transactions/' + posted.id, 'admin', { amount: 1 }, 409);
  await call('DELETE', '/transactions/' + posted.id, 'admin', undefined, 409);
});
test('standalone schedule CRUD persists crew, stock, Drive/Sheet response and a downloadable contract', async () => {
  const c = await cls('Lớp lịch chụp'),
    input = {
      customer: c._id,
      package: ids.package,
      shootDate: day(8),
      startTime: '09:00',
      endTime: '12:00',
      location: 'Sân trường',
      leadPhotographer: ids.photo,
      supportPhotographers: [],
      bookedBy: ids.admin,
      status: 'confirmed',
      costumes: [ids.costume],
      costumeReservations: [
        { costume: ids.costume, size: 'M', quantity: 2, receiveDate: day(8), returnDate: day(8) },
      ],
    };
  const schedule = (await call('POST', '/schedules', 'admin', input, 201)).data;
  assert.equal(schedule.driveFolderId, 'staff_fixture_folder');
  assert(gas.some((event) => event.scheduleId === schedule._id));
  const mine = (await call('GET', `/schedules/mine/calendar?from=${day(8)}&to=${day(8)}`, 'photo'))
    .data;
  assert(mine.some((row) => row._id === schedule._id));
  await call('GET', '/schedules/' + schedule._id, 'photo2', undefined, 404);
  await call('POST', '/schedules', 'admin', input, 409);
  const pdf = await fetch(base + '/api/schedules/' + schedule._id + '/contract', {
    headers: { Authorization: 'Bearer ' + tokens.admin },
  });
  assert.equal(pdf.status, 200);
  assert.equal(
    Buffer.from(await pdf.arrayBuffer())
      .subarray(0, 5)
      .toString(),
    '%PDF-',
  );
  const changed = (
    await call('PUT', '/schedules/' + schedule._id, 'admin', {
      ...input,
      leadPhotographer: ids.photo2,
    })
  ).data;
  assert.equal(changed.leadPhotographer._id, ids.photo2);
  await call('GET', '/schedules/' + schedule._id, 'photo', undefined, 404);
  await call('DELETE', '/schedules/' + schedule._id);
  await call('GET', '/schedules/' + schedule._id, 'admin', undefined, 404);
});
