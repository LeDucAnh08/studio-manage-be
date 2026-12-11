const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const mysql = require('mysql2/promise');
const express = require('express');
const jwt = require('jsonwebtoken');
require('ts-node/register/transpile-only');
const db = require('../src/mysql/database');
const migrations = require('../src/mysql/migrations');
const { sqlPrintOrderRoutes, expireSqlPrintOrders } = require('../src/mysql/printOrders');
const { sqlError } = require('../src/mysql/http');
const root = path.resolve(__dirname, '../..');
const database = 'studio_mysql_test_' + crypto.randomBytes(8).toString('hex');
const media = path.join(root, '.tmp', database);
let connection,
  server,
  base,
  users = {},
  options = {},
  file;
before(async () => {
  fs.mkdirSync(media, { recursive: true });
  process.env.PRIVATE_DELIVERY_DIR = media;
  process.env.PRINT_MEDIA_DIR = media;
  const state = JSON.parse(
    fs.readFileSync(path.join(root, '.workflow-tools/mysql-local/instance.json')),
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
  await connection.query('CREATE DATABASE `' + database + '`');
  await connection.changeUser({ database });
  const unit = new db.SqlUnit(connection);
  await migrations.applyFreshSchema(unit);
  await migrations.upgradeSaleSchema(unit);
  // The local email work and upstream printing both shipped a migration 004.
  // Both must coexist without overwriting the existing email receipt.
  await migrations.upgradeEmailSchema(unit);
  await migrations.upgradePrintSchema(unit);
  await migrations.upgradePrintSchema(unit);
  Object.assign(process.env, {
    NODE_ENV: 'test',
    MYSQL_HOST: '127.0.0.1',
    MYSQL_PORT: String(state.port),
    MYSQL_DATABASE: database,
    MYSQL_USER: 'root',
    MYSQL_PASSWORD: state.rootPassword,
    MYSQL_SSL: 'true',
    MYSQL_SSL_CA: ca,
    JWT_SECRET: 'mysql-print-test-secret-32-characters',
    EMAIL_ENABLED: 'false',
    SEPAY_ENABLED: 'true',
    SEPAY_MODE: 'sandbox',
    MYSQL_PAYMENT_TEST_DATABASE: database,
    PAYMENT_BANK_CODE: 'MBBank',
    SEPAY_BANK_GATEWAY: 'MBBank',
    PAYMENT_BANK_NAME: 'Test bank',
    PAYMENT_ACCOUNT_NUMBER: '123456789',
    PAYMENT_ACCOUNT_NAME: 'Test account',
  });
  process.env.CLIENT_WORKFLOW_ENABLED = 'true';
  process.env.SEPAY_WEBHOOK_SECRET = 'mysql-print-test-webhook-secret-32-characters';
  await db.initializeSql();
  await db.transaction(async (u) => {
    const now = new Date();
    for (const [name, role] of [
      ['admin', 0],
      ['sale', 7],
      ['customer', 6],
      ['other', 6],
      ['inactive', 6],
      ['photographer', 3],
    ]) {
      users[name] = await u.insert('users', {
        role_id: role,
        username: 'print_test_' + name,
        name,
        password_hash: 'test-only',
        is_active: name !== 'inactive',
        created_at: now,
        updated_at: now,
      });
    }
    for (const kind of ['materials', 'sizes', 'frames', 'glasses'])
      options[kind] = await u.insert('print_' + kind, {
        name: 'Test ' + kind,
        extra_price: kind === 'materials' ? 10000 : 0,
        created_at: now,
        updated_at: now,
      });
    file = await u.insert('print_uploaded_files', {
      owner_id: users.customer,
      original_name: 'test.jpg',
      mime_type: 'image/jpeg',
      width: 1000,
      height: 1000,
      size_bytes: 100,
      storage_id: 'test-no-disk',
      thumb_storage_id: 'test-no-disk-thumb',
      created_at: now,
      updated_at: now,
    });
  });
  const app = express();
  app.use('/payments', require('../src/mysql/sepay').paymentRoutes());
  app.use(express.json());
  app.use('/print', sqlPrintOrderRoutes());
  app.use(sqlError);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = 'http://127.0.0.1:' + server.address().port;
});
after(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
  await db.closeSql();
  if (connection) {
    assert.match(database, /^studio_mysql_test_[a-f0-9]{16}$/);
    await connection.query('DROP DATABASE `' + database + '`');
    await connection.end();
  }
  // Only remove direct fixture files from this unique directory.
  if (fs.existsSync(media)) {
    for (const name of fs.readdirSync(media)) fs.unlinkSync(path.join(media, name));
    fs.rmdirSync(media);
  }
});
async function call(
  route,
  user = 'admin',
  body,
  method = body ? 'POST' : 'GET',
  key = crypto.randomUUID(),
) {
  const response = await fetch(base + '/print' + route, {
    method,
    headers: {
      Authorization: 'Bearer ' + jwt.sign({ id: users[user] }, process.env.JWT_SECRET),
      'Content-Type': 'application/json',
      'Idempotency-Key': key,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() };
}
const checkout = (clientId) => ({
  clientId,
  source: 'standalone',
  deliveryMethod: 'pickup',
  shipping: { recipientName: 'Test', phone: '0901234567' },
  items: [
    {
      uploadFileId: file,
      materialId: options.materials,
      sizeId: options.sizes,
      frameId: options.frames,
      glassId: options.glasses,
      quantity: 1,
    },
  ],
});
test('active customer lookup uses current roles; ownership and checkout retries survive', async () => {
  for (const role of ['admin', 'sale']) {
    const key = crypto.randomUUID(),
      body = checkout(users.customer);
    const first = await call('/', role, body, 'POST', key);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const retry = await call('/', role, body, 'POST', key);
    assert.equal(retry.status, 201, JSON.stringify(retry.body));
    assert.equal(retry.body.data._id, first.body.data._id);
  }
  for (const target of ['inactive', 'photographer'])
    assert.equal((await call('/', 'sale', checkout(users[target]))).status, 400);
  const own = await call('/', 'customer', checkout(users.other));
  assert.equal(own.status, 201, JSON.stringify(own.body));
  const row = await db.readSql((u) =>
    u.one('SELECT client_id FROM print_orders WHERE id=?', [own.body.data._id]),
  );
  assert.equal(String(row.client_id), users.customer);
  assert.equal((await call('/', 'inactive', checkout(users.customer))).status, 401);
});

test('development simulation pays a print order once and records its actual actor', async () => {
  const values = {NODE_ENV:'development',SEPAY_DEMO_UI:'true',SEPAY_TEST_ON_MAIN_DB:'true',SEPAY_TEST_ON_MYSQL:db.sqlIdentity().fingerprint};
  const saved = Object.fromEntries(Object.keys(values).map(key => [key,process.env[key]]));
  Object.assign(process.env,values);
  try {
    const created = await call('/', 'admin', checkout(users.customer));
    assert.equal(created.status,201,JSON.stringify(created.body));
    const order = created.body.data;
    assert.equal(order.activePayment.demoSimulation,true);
    const pay = async (user) => {
      const response = await fetch(base+'/payments/sepay/sandbox/simulate', {
        method:'POST', headers:{Authorization:'Bearer '+jwt.sign({id:users[user]},process.env.JWT_SECRET),'Content-Type':'application/json','Idempotency-Key':'print-simulation-0001'},
        body:JSON.stringify({reference:order.activePayment.reference}),
      });
      return {status:response.status,body:await response.json()};
    };
    assert.equal((await pay('other')).status,404);
    assert.equal((await pay('sale')).status,403);
    assert.equal((await call('/'+order._id,'sale')).body.data.activePayment.demoSimulation,false);
    const results = await Promise.all([pay('customer'),pay('customer')]);
    for (const result of results) assert.equal(result.status,200,JSON.stringify(result.body));
    const updated = await call('/'+order._id,'customer');
    assert.equal(updated.body.data.status,'paid');
    const audit = await db.readSql(u => u.rows("SELECT * FROM print_order_status_history WHERE print_order_id=? AND note LIKE 'Giả lập%'",[order._id]));
    assert.equal(audit.length,1); assert.equal(String(audit[0].updated_by),users.customer);
    assert.equal((await db.readSql(u => u.rows('SELECT id FROM finance_transactions WHERE print_order_id=?',[order._id]))).length,1);
  } finally {
    for (const [key,value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
async function giftOrder(states = ['received'], expired = false) {
  return db.transaction(async (u) => {
    const now = new Date();
    const ent = await u.insert('print_gift_entitlements', {
      client_id: users.customer,
      source_type: 'concept',
      source_order_id: String(100000 + Math.floor(Math.random() * 100000000)),
      package_id: 1,
      package_name: 'Test',
      total_quantity: 5,
      used_quantity: 2,
      created_at: now,
      updated_at: now,
    });
    const id = await u.insert('print_orders', {
      order_code: crypto.randomUUID(),
      client_id: users.customer,
      created_by: users.admin,
      source: 'album',
      entitlement_id: ent,
      status: states.at(-1) || 'received',
      payment_status: 'free',
      pricing: db.json({ freeImagesUsed: 2 }),
      checkout_key: crypto.randomUUID(),
      fingerprint: 'test',
      expires_at: expired ? new Date(Date.now() - 1000) : null,
      created_at: now,
      updated_at: now,
    });
    let previous = '';
    for (const next of states) {
      await u.insert('print_order_status_history', {
        print_order_id: id,
        old_status: previous,
        new_status: next,
        updated_by: users.admin,
        at: now,
      });
      previous = next;
    }
    return { id, ent };
  });
}
const used = (ent) =>
  db.readSql(async (u) =>
    Number(
      (await u.one('SELECT used_quantity FROM print_gift_entitlements WHERE id=?', [ent]))
        .used_quantity,
    ),
  );
test('production history prevents gift release through issue and reset stages', async () => {
  for (const reset of [false, true]) {
    const { id, ent } = await giftOrder();
    for (const status of ['printing', 'issue', ...(reset ? ['received'] : [])])
      assert.equal((await call('/' + id + '/status', 'admin', { status }, 'PATCH')).status, 200);
    const result = await call(
      '/' + id + (reset ? '/cancel' : '/status'),
      'admin',
      reset ? {} : { status: 'cancelled' },
      reset ? 'POST' : 'PATCH',
    );
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(await used(ent), 2);
  }
});
test('preproduction cancellation, retry and concurrent requests release exactly once', async () => {
  const { id, ent } = await giftOrder();
  const results = await Promise.all([
    call('/' + id + '/cancel', 'customer', {}),
    call('/' + id + '/status', 'admin', { status: 'cancelled' }, 'PATCH'),
  ]);
  assert.ok(results.some((r) => r.status === 200));
  assert.equal(await used(ent), 0);
  await call('/' + id + '/status', 'admin', { status: 'cancelled' }, 'PATCH');
  assert.equal(await used(ent), 0);
});
test('missing history rolls back cancellation instead of guessing unused credits', async () => {
  const { id, ent } = await giftOrder([]);
  const response = await call('/' + id + '/status', 'admin', { status: 'cancelled' }, 'PATCH');
  assert.equal(response.status, 409);
  assert.equal(await used(ent), 2);
  assert.equal(
    (await db.readSql((u) => u.one('SELECT status FROM print_orders WHERE id=?', [id]))).status,
    'received',
  );
});
test('expiry returns unused gift once', async () => {
  const { id, ent } = await giftOrder(['awaiting_payment'], true);
  await Promise.all([expireSqlPrintOrders(), expireSqlPrintOrders()]);
  assert.equal(await used(ent), 0);
  assert.equal(
    (await db.readSql((u) => u.one('SELECT status FROM print_orders WHERE id=?', [id]))).status,
    'cancelled',
  );
});
test('yearbook and concept context use accepted snapshot, not current catalog; existing entitlement survives', async () => {
  for (const service of ['concept', 'yearbook'])
    for (const gift of [undefined, null, { enabled: false }, { enabled: true, quantity: 3 }]) {
      const id = await db.transaction(async (u) => {
        const now = new Date(),
          end = new Date(Date.now() + 3600000),
          catalogGift = { enabled: true, quantity: 99 };
        const id = await u.insert('orders', {
          service_type: service,
          client_id: users.customer,
          created_at: now,
          updated_at: now,
        });
        const snapshot = db.json({
          name: 'Accepted package',
          ...(gift !== undefined ? { printGift: gift } : {}),
        });
        if (service === 'yearbook') {
          const pkg = await u.insert('yearbook_packages', {
            name: 'Current package',
            price_per_member: 100,
            print_gift: db.json(catalogGift),
            created_at: now,
            updated_at: now,
          });
          await u.insert('yearbook_orders', {
            order_id: id,
            package_id: pkg,
            package_snapshot: snapshot,
            intake_students_snapshot: '[]',
            members_count: 1,
            requested_start_at: now,
            requested_end_at: end,
            location: 'Test',
            intake_status: 'approved',
            lifecycle: 'accepted',
            delivery_version: 1,
          });
          const quote = await u.insert('quotes', {
            order_id: id,
            version: 1,
            is_current: true,
            deposit_required: 300,
          });
          await u.insert('quote_lines', {
            quote_id: quote,
            position: 0,
            label: 'Accepted quote',
            quantity: 1,
            unit_price: 1000,
          });
          await u.insert('payments', {
            order_id: id,
            kind: 'balance',
            amount: 1000,
            received_at: now,
          });
        } else {
          const pkg = await u.insert('concepts', {
            name: 'Current concept',
            price: 1000,
            duration_minutes: 60,
            max_people: 1,
            retouch_quota: 1,
            extra_photo_price: 1,
            costume_count: 0,
            content: db.json({ printGift: catalogGift }),
            created_at: now,
            updated_at: now,
          });
          await u.insert('concept_orders', {
            order_id: id,
            concept_id: pkg,
            snapshot,
            people: 1,
            start_at: now,
            end_at: end,
            original_start_at: now,
            status: 'completed',
            reservation_expires_at: now,
            wardrobe_status: 'returned',
          });
        }
        await u.insert('payment_requests', {
          order_id: id,
          kind: 'balance',
          reference: crypto.randomUUID(),
          amount: 1000,
          status: 'paid',
          created_at: now,
        });
        await u.insert('albums', {
          order_id: id,
          service_type: service,
          title: 'Final',
          status: service === 'concept' ? 'completed' : 'closed',
          delivery_version: 1,
          created_at: now,
          updated_at: now,
        });
        const photo = await u.insert('uploaded_delivery_files', {
          order_id: id,
          uploaded_by: users.admin,
          upload_key: crypto.randomUUID(),
          sha256: 'a'.repeat(64),
          name: 'final.jpg',
          width: 1000,
          height: 1000,
          bytes: 100,
          created_at: now,
          updated_at: now,
        });
        const delivery = await u.insert('deliveries', {
          order_id: id,
          version: 1,
          delivered_at: now,
          accepted_at: now,
        });
        await u.insert('delivery_items', {
          delivery_id: delivery,
          uploaded_file_id: photo,
          position: 0,
        });
        const bytes = await require('sharp')({
          create: { width: 1000, height: 1000, channels: 3, background: '#abcdef' },
        })
          .jpeg()
          .toBuffer();
        fs.writeFileSync(path.join(media, photo + '.jpg'), bytes);
        return id;
      });
      const route = '/albums/' + service + '/' + id + '/context';
      const response = await call(route, 'customer');
      assert.equal(response.status, 200, JSON.stringify(response.body));
      assert.deepEqual(response.body.data.printGift, gift);
      assert.equal(response.body.data.eligible, true, JSON.stringify(response.body));
      const body = {
        ...checkout(users.customer),
        source: 'album',
        albumServiceType: service,
        sourceOrderId: id,
        confirmExtra: true,
      };
      body.items[0].sourcePhotoId = response.body.data.photos[0].id;
      const quote = await call('/quote', 'customer', body);
      assert.equal(quote.status, 200, JSON.stringify(quote.body));
      assert.equal(quote.body.data.freeImagesUsed, gift?.enabled ? 1 : 0);
      const key = crypto.randomUUID();
      const created = await call('/', 'customer', body, 'POST', key);
      assert.equal(created.status, 201, JSON.stringify(created.body));
      assert.equal(created.body.data.pricing.freeImagesUsed, gift?.enabled ? 1 : 0);
      const retry = await call('/', 'customer', body, 'POST', key);
      assert.equal(retry.status, 201, JSON.stringify(retry.body));
      assert.equal(retry.body.data._id, created.body.data._id);
      // Replace only fixture entitlement to verify pre-existing grants remain authoritative.
      await db.transaction((u) =>
        u.execute('DELETE FROM print_gift_entitlements WHERE source_type=? AND source_order_id=?', [
          service,
          id,
        ]),
      );
      await db.transaction((u) =>
        u.insert('print_gift_entitlements', {
          client_id: users.customer,
          source_type: service,
          source_order_id: id,
          package_id: 1,
          package_name: 'Previously granted',
          total_quantity: 7,
          used_quantity: 2,
          created_at: new Date(),
          updated_at: new Date(),
        }),
      );
      const saved = await call(route, 'customer');
      assert.equal(saved.body.data.entitlement.totalQuantity, 7);
      assert.equal(saved.body.data.entitlement.usedQuantity, 2);
    }
});
