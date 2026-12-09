const {test,before,after}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');const path=require('node:path');const crypto=require('node:crypto');
const mysql=require('mysql2/promise');const jwt=require('jsonwebtoken');const bcrypt=require('bcryptjs');
process.env.TS_NODE_PROJECT=path.resolve(__dirname,'../tsconfig.json');require('ts-node/register/transpile-only');
const db=require('../src/mysql/database');const {applyFreshSchema,upgradeSaleSchema}=require('../src/mysql/migrations');
const {createSqlApp}=require('../src/mysql/app');
const root=path.resolve(__dirname,'../..');const database='studio_mysql_test_'+crypto.randomBytes(8).toString('hex');
let connection,server,base,users,pkg,concept,costume,updated;
before(async()=>{
 const state=JSON.parse(fs.readFileSync(path.join(root,'.workflow-tools/mysql-local/instance.json'),'utf8'));
 assert.equal(state.kind,'studio-project-mysql-local');assert.equal(state.root,root);
 const ca=fs.readFileSync(path.join(root,'.workflow-tools/mysql-local/data/ca.pem'),'utf8');
 connection=await mysql.createConnection({host:'127.0.0.1',port:state.port,user:'root',password:state.rootPassword,ssl:{ca,rejectUnauthorized:true}});
 await connection.query('CREATE DATABASE `'+database+'` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci');await connection.changeUser({database});
 await applyFreshSchema(new db.SqlUnit(connection));await upgradeSaleSchema(new db.SqlUnit(connection));await upgradeSaleSchema(new db.SqlUnit(connection));
 Object.assign(process.env,{NODE_ENV:'test',DB_ENGINE:'mysql',MYSQL_HOST:'127.0.0.1',MYSQL_PORT:String(state.port),MYSQL_DATABASE:database,MYSQL_USER:'root',MYSQL_PASSWORD:state.rootPassword,MYSQL_SSL:'true',MYSQL_SSL_CA:ca,JWT_SECRET:'sale-test-secret-over-32-characters',EMAIL_ENABLED:'false',SEPAY_ENABLED:'true',SEPAY_MODE:'sandbox',SEPAY_WEBHOOK_SECRET:'mysql-sale-test-webhook-secret-32-characters',PAYMENT_BANK_CODE:'MBBank',SEPAY_BANK_GATEWAY:'MBBank',PAYMENT_BANK_NAME:'Test bank',PAYMENT_ACCOUNT_NUMBER:'123456789',PAYMENT_ACCOUNT_NAME:'Test account',CLIENT_PORTAL_ENABLED:'true',CLIENT_WORKFLOW_ENABLED:'true',RENTAL_MIN_LEAD_HOURS:'0',MYSQL_PAYMENT_TEST_DATABASE:database});
 await db.initializeSql();
 await db.transaction(async u=>{
  users={};const password=await bcrypt.hash('SaleTest123!',4);for(const[name,role]of[['admin',0],['manager',1],['sale',7],['sale2',7],['client',6],['other',6],['photo',3]]){const id=await u.insert('users',{role_id:role,username:'test.'+name,name:name,password_hash:password,is_active:1,created_at:new Date(),updated_at:new Date()});users[name]={_id:id,sqlId:id,roles:[role],username:'test.'+name,isActive:true};}
  updated=new Date();pkg=await u.insert('yearbook_packages',{name:'Gói Sale',price_per_member:100000,deposit_percent:30,deposit_hold_hours:24,delivery_days:14,students_per_crew:50,details_version:0,details:'{}',duration:'half_day',created_at:updated,updated_at:updated});
  costume=await u.insert('costumes',{name:'Áo thử',gender:'unisex',item_kind:'clothing',is_rental_item:1,rental_price:100,rental_daily_price:100,rental_security_deposit:0,created_at:updated,updated_at:updated});await u.insert('costume_inventory',{costume_id:costume,size:'M',condition:'good',quantity:10});
  concept=await u.insert('concepts',{name:'Concept thử',price:900000,duration_minutes:60,max_people:1,retouch_quota:10,extra_photo_price:70000,costume_count:0,active:true,version:0,created_at:updated,updated_at:updated});
  const profile=await u.insert('photographer_profiles',{photographer_id:users.photo.sqlId,published:0,revision:0,published_revision:0,created_at:updated,updated_at:updated});const content=await u.insert('photographer_profile_contents',{profile_id:profile,revision:0,state:'legacy_published',content:JSON.stringify({bio:'Test',portraitUrl:'/test.webp'}),updated_at:updated});await u.update('photographer_profiles','id',profile,{published:1,published_content_id:content});await u.execute('INSERT INTO photographer_concepts(profile_id,concept_id) VALUES (?,?)',[profile,concept]);
 });
 server=createSqlApp().listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));base='http://127.0.0.1:'+server.address().port;
});
after(async()=>{if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}await db.closeSql();if(connection){assert.match(database,/^studio_mysql_test_[a-f0-9]{16}$/);await connection.query('DROP DATABASE `'+database+'`');await connection.end();}});
async function call(route,user='sale',body,method=body?'POST':'GET'){const response=await fetch(base+'/api'+route,{method,headers:{Authorization:'Bearer '+jwt.sign({id:users[user]._id},process.env.JWT_SECRET),'Content-Type':'application/json','Idempotency-Key':'sale-test-'+crypto.randomBytes(8).toString('hex')},...(body?{body:JSON.stringify(body)}:{})});return {status:response.status,...response.headers.get('content-type')?.includes('application/json')?await response.json():{message:'Not found'}};}
const day=n=>new Date(Date.now()+n*86400000).toISOString().slice(0,10);
const yearbook=()=>({packageId:pkg,contactName:'Khách thử',phone:'0901234567',members:1,className:'12A1',school:'Trường thử',startAt:day(30)+'T07:00:00+07:00',endAt:day(30)+'T13:00:00+07:00',location:'Sân trường',students:[],packageAgreement:{accepted:true,pricePerMember:100000,depositPercent:30,holdHours:24,detailsVersion:0,updatedAt:updated.toISOString()}});
async function proposal(serviceType='yearbook',payload=yearbook()){const r=await call('/sales/order-proposals','sale',{clientId:users.client._id,serviceType,payload});assert.equal(r.status,201,JSON.stringify(r));return r.data;}
async function action(item,operation,body={},user='sale'){return call('/sales/order-proposals/'+item._id+'/'+operation,user,{expectedVersion:item.version,...body});}
test('Sale 7 logs in; retired IDs stay absent; financial and account APIs reject Sale',async()=>{
 const response=await fetch(base+'/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:users.sale.username,password:'SaleTest123!'})});assert.equal(response.status,200);assert.deepEqual((await response.json()).data.user.roles,[7]);
 const [roles]=await connection.query('SELECT id FROM roles ORDER BY id');assert(roles.some(r=>r.id===7));assert(!roles.some(r=>[2,4,5].includes(r.id)));
 for(const route of ['/users','/transactions','/reports','/categories','/payment-receipts']){const r=await call(route);assert([403,404].includes(r.status),route+': '+r.status);}
 assert.equal((await call('/sales/order-proposals/dashboard')).status,200);
 assert.equal((await call('/sales/order-proposals/customers','photo')).status,403);
 const customers=await call('/sales/order-proposals/customers');assert.equal(customers.status,200);assert(customers.data.every(c=>!['sale','photo'].includes(c.name)));
});
test('Draft and sent request hold no resources; only the chosen customer confirms; concurrent confirmations create one order',async()=>{
 const p=await proposal();assert.equal((await call('/sales/order-proposals/'+p._id,'client')).status,404);
 const before=await db.readSql(async u=>u.one('SELECT COUNT(*) AS n FROM orders'));
 assert.equal((await action(p,'send')).status,200);assert.equal((await call('/sales/order-proposals/'+p._id,'other')).status,404);
 assert.equal((await action(p,'confirm',{accepted:true})).status,403);assert.equal((await action(p,'confirm',{accepted:false},'client')).status,400);
 assert.equal(Number((await db.readSql(u=>u.one('SELECT COUNT(*) AS n FROM orders'))).n),Number(before.n));
 const results=await Promise.all([action(p,'confirm',{accepted:true},'client'),action(p,'confirm',{accepted:true},'client')]);assert(results.every(r=>r.status===200),JSON.stringify(results));assert.equal(results[0].data.orderPath,results[1].data.orderPath);
 assert.equal(Number((await db.readSql(u=>u.one('SELECT COUNT(*) AS n FROM orders'))).n),Number(before.n)+1);
 const id=results[0].data.orderPath.split('/').pop();assert.equal((await call('/bookings/'+id+'/workflow')).status,200);assert.equal((await call('/workflows')).status,200);
 assert.equal((await call('/bookings/'+id+'/workflow/actions','sale',{action:'payment.record',expectedVersion:0,kind:'deposit',amount:30000,method:'cash'})).status,403);
 const ev=await db.readSql(u=>u.one("SELECT * FROM order_events WHERE action='sale-proposal.confirm' AND order_id=?",[id]));assert.equal(String(ev.actor_id),users.client.sqlId);assert.match(ev.message,/Người soạn/);
});
test('New revision invalidates old confirmation; customer may request edits and cannot change payload or client',async()=>{
 const p=await proposal();await action(p,'send');const saved=await action(p,'save',{payload:{...yearbook(),className:'12A2'}},'sale2');assert.equal(saved.status,200);assert.equal(saved.data.version,1);
 assert.equal((await action(p,'confirm',{accepted:true},'client')).status,404);
 assert.equal((await action(saved.data,'send')).status,200);
 assert.equal((await action(p,'confirm',{accepted:true},'client')).status,409);
 assert.equal((await action(saved.data,'decline',{note:'Đổi ngày chụp'},'client')).data.status,'declined');
 assert.equal((await action(saved.data,'save',{payload:yearbook()},'client')).status,403);
 const state=await call('/sales/order-proposals/'+p._id);assert.equal(state.data.revisions[1].payload.className,'12A1');
});
test('Changed prices cannot be silently accepted and leave no partial order',async()=>{
 const p=await proposal();await action(p,'send');await connection.query('UPDATE yearbook_packages SET price_per_member=price_per_member+1 WHERE id=?',[pkg]);
 const r=await action(p,'confirm',{accepted:true},'client');assert.equal(r.status,409);assert.match(r.message,/thay đổi/);
 await connection.query('UPDATE yearbook_packages SET price_per_member=100000 WHERE id=?',[pkg]);
});
test('Concept and rental proposals use original checkout, ownership and payment gates',async()=>{
 const {rentalPolicy}=require('../src/mysql/rentalStore');
 for(const [serviceType,payload]of[
  ['concept',{packageId:concept,packageVersion:0,accepted:true,startAt:day(20)+'T09:00:00+07:00',people:1,contactName:'Khách thử',phone:'0901234567',references:[],brief:'',wardrobeMeasurements:[],photographerId:users.photo._id}],
  ['rental',{contactName:'Khách thử',phone:'0901234567',note:'',receiveDate:day(10),returnDate:day(12),termsAccepted:true,policyVersion:rentalPolicy().version,lines:[{costumeId:costume,size:'M',quantity:1}]}],
 ]){
  const p=await proposal(serviceType,payload);const sent=await action(p,'send');assert.equal(sent.status,200,JSON.stringify(sent));const confirmed=await action(p,'confirm',{accepted:true},'client');assert.equal(confirmed.status,200,JSON.stringify(confirmed));
  const id=confirmed.data.orderPath.split('?')[0].split('/').pop();const prefix=serviceType==='concept'?'/concept-orders/':'/rentals/';assert.equal((await call(prefix+id)).status,200);
  if(serviceType==='concept'){assert.equal((await call(prefix+id+'/shot','sale',{expectedVersion:0})).status,403);assert.equal((await call(prefix+id+'/refund','sale',{expectedVersion:0,amount:1})).status,403);}
  else{const r=await call(prefix+id+'/actions','sale',{action:'handover',expectedVersion:0});assert.equal(r.status,409);assert.equal((await call(prefix+id+'/actions','sale',{action:'payment.record',expectedVersion:0})).status,403);}
 }
});
test('Admin and Sale directly create a customer-owned order from a checked draft', async () => {
  for (const operator of ['admin', 'manager', 'sale']) {
    const draft = await proposal();
    assert.equal(typeof draft.previewFingerprint, 'string');
    assert.equal(draft.previewSummary.total, 100000);
    assert.equal((await action(draft, 'complete', {}, operator)).status, 400);
    assert.equal((await action(draft, 'complete', { accepted: true, summaryFingerprint: 'stale' }, operator)).status, 409);
    assert([403, 404].includes((await action(draft, 'complete', { accepted: true }, 'client')).status));
    const result = await action(draft, 'complete', {
      accepted: true, summaryFingerprint: draft.previewFingerprint, clientId: users.other._id,
    }, operator);
    assert.equal(result.status, 200, JSON.stringify(result));
    assert.equal(result.data.status, 'confirmed');
    const id = result.data.orderPath.split('/').pop();
    const order = await db.readSql(unit => unit.one('SELECT client_id FROM orders WHERE id=?', [id]));
    assert.equal(String(order.client_id), users.client.sqlId);
    const event = await db.readSql(unit => unit.one("SELECT actor_id,message FROM order_events WHERE order_id=? AND action='sale-proposal.complete'", [id]));
    assert.equal(String(event.actor_id), users[operator].sqlId);
    assert.match(event.message, /tạo đơn đặt hộ/);
    const replay = await action(draft, 'complete', { accepted: true, summaryFingerprint: draft.previewFingerprint }, operator);
    assert.equal(replay.data.orderPath, result.data.orderPath);
  }
});

test('Concurrent operator completions create one immutable revision and one order', async () => {
  const draft = await proposal();
  const body = { accepted: true, summaryFingerprint: draft.previewFingerprint };
  const results = await Promise.all([action(draft, 'complete', body, 'sale'), action(draft, 'complete', body, 'admin')]);
  assert(results.every(result => result.status === 200), JSON.stringify(results));
  assert(results[0].data.orderPath);
  assert.equal(results[0].data.orderPath, results[1].data.orderPath);
  const revisions = await db.readSql(unit => unit.rows('SELECT order_id FROM sales_proposal_revisions WHERE proposal_id=?', [draft._id]));
  assert.equal(revisions.length, 1);
  assert(revisions[0].order_id);
});

test('Operator completion rejects changed prices and inactive customers without partial writes', async () => {
  const draft = await proposal();
  const body = { accepted: true, summaryFingerprint: draft.previewFingerprint };
  await connection.query('UPDATE yearbook_packages SET price_per_member=100001 WHERE id=?', [pkg]);
  try {
    assert.equal((await action(draft, 'complete', body)).status, 409);
  } finally { await connection.query('UPDATE yearbook_packages SET price_per_member=100000 WHERE id=?', [pkg]); }
  await connection.query('UPDATE users SET is_active=0 WHERE id=?', [users.client.sqlId]);
  try {
    assert.equal((await action(draft, 'complete', body)).status, 409);
  } finally { await connection.query('UPDATE users SET is_active=1 WHERE id=?', [users.client.sqlId]); }
  const revisions = await db.readSql(unit => unit.rows('SELECT id FROM sales_proposal_revisions WHERE proposal_id=?', [draft._id]));
  assert.equal(revisions.length, 0);
  assert.equal((await call('/sales/order-proposals/' + draft._id)).data.status, 'draft');
});

test('Operator-created concept and rental orders retain ownership, resource checks and audit identity', async () => {
  const { rentalPolicy } = require('../src/mysql/rentalStore');
  for (const [serviceType, payload] of [
    ['concept', { packageId: concept, packageVersion: 0, accepted: true, startAt: day(40) + 'T09:00:00+07:00', people: 1, contactName: 'Khách thử', phone: '0901234567', references: [], brief: '', wardrobeMeasurements: [], photographerId: users.photo._id }],
    ['rental', { contactName: 'Khách thử', phone: '0901234567', note: '', receiveDate: day(15), returnDate: day(16), termsAccepted: true, policyVersion: rentalPolicy().version, lines: [{ costumeId: costume, size: 'M', quantity: 1 }] }],
  ]) {
    const draft = await proposal(serviceType, payload);
    const result = await action(draft, 'complete', { accepted: true, summaryFingerprint: draft.previewFingerprint });
    assert.equal(result.status, 200, JSON.stringify(result));
    const id = result.data.orderPath.split('?')[0].split('/').pop();
    const order = await db.readSql(unit => unit.one('SELECT client_id FROM orders WHERE id=?', [id]));
    assert.equal(String(order.client_id), users.client.sqlId);
    const events = await db.readSql(unit => unit.rows('SELECT actor_id,message FROM order_events WHERE order_id=? AND actor_id IS NOT NULL', [id]));
    assert(events.length > 0);
    assert(events.every(event => String(event.actor_id) === users.sale.sqlId));
    if (serviceType === 'rental') assert(events.some(event => event.message.includes('Nhân viên tạo đơn đặt hộ')));
    const duplicate = await proposal(serviceType, { ...payload, ...(serviceType === 'rental' ? { lines: [{ costumeId: costume, size: 'M', quantity: 100 }] } : {}) });
    const failed = await action(duplicate, 'complete', { accepted: true, summaryFingerprint: duplicate.previewFingerprint });
    assert.equal(failed.status, 409, JSON.stringify(failed));
    const revisions = await db.readSql(unit => unit.rows('SELECT id FROM sales_proposal_revisions WHERE proposal_id=?', [duplicate._id]));
    assert.equal(revisions.length, 0);
  }
});

test('Only active operators can delete unconverted proposals and all their saved revisions', async () => {
  for (const [operator, status] of [['admin', 'draft'], ['manager', 'sent'], ['sale', 'declined'], ['sale', 'withdrawn']]) {
    const draft = await proposal();
    let current = draft;
    if (status !== 'draft') {
      await action(draft, 'send');
      if (status === 'declined') await action(draft, 'decline', { note: 'Đổi nội dung' }, 'client');
      if (status === 'withdrawn') current = (await action(draft, 'withdraw')).data;
    }
    const route = '/sales/order-proposals/' + draft._id;
    for (const user of ['client', 'other', 'photo'])
      assert.equal((await call(route, user, { expectedVersion: current.version }, 'DELETE')).status, 403);
    for (const expectedVersion of [undefined, String(current.version), current.version + 1])
      assert.equal((await call(route, operator, { expectedVersion }, 'DELETE')).status, 409);
    assert.equal((await call(route, operator, { expectedVersion: current.version }, 'DELETE')).status, 200);
    assert.equal((await call(route)).status, 404);
    assert.equal(Number((await db.readSql(u => u.one('SELECT COUNT(*) AS n FROM sales_proposal_revisions WHERE proposal_id=?', [draft._id]))).n), 0);
  }
  const draft = await proposal();
  const saved = await action(draft, 'save', { payload: yearbook() });
  assert.equal((await call('/sales/order-proposals/' + draft._id, 'sale', { expectedVersion: draft.version }, 'DELETE')).status, 409);
  assert.equal((await call('/sales/order-proposals/' + saved.data._id)).data.version, saved.data.version);
});

test('Deleting a converted proposal is rejected and preserves its official order and snapshot', async () => {
  const draft = await proposal();
  const completed = await action(draft, 'complete', { accepted: true, summaryFingerprint: draft.previewFingerprint });
  assert.equal(completed.status, 200);
  const route = '/sales/order-proposals/' + draft._id;
  assert.equal((await call(route, 'admin', { expectedVersion: draft.version }, 'DELETE')).status, 409);
  const stored = await call(route);
  assert.equal(stored.data.orderPath, completed.data.orderPath);
  assert.equal(stored.data.revisions.length, 1);
  const orderId = stored.data.orderPath.split('/').pop();
  assert.equal((await call('/bookings/' + orderId + '/workflow')).status, 200);
});

test('Concurrent deletion and creation leave either one complete order or no request and no order', async () => {
  const draft = await proposal();
  const before = Number((await db.readSql(u => u.one('SELECT COUNT(*) AS n FROM orders'))).n);
  const [removed, completed] = await Promise.all([
    call('/sales/order-proposals/' + draft._id, 'manager', { expectedVersion: draft.version }, 'DELETE'),
    action(draft, 'complete', { accepted: true, summaryFingerprint: draft.previewFingerprint }),
  ]);
  const after = Number((await db.readSql(u => u.one('SELECT COUNT(*) AS n FROM orders'))).n);
  if (removed.status === 200) {
    assert.equal(completed.status, 404, JSON.stringify(completed));
    assert.equal(after, before);
    assert.equal((await call('/sales/order-proposals/' + draft._id)).status, 404);
  } else {
    assert.equal(removed.status, 409, JSON.stringify(removed));
    assert.equal(completed.status, 200, JSON.stringify(completed));
    assert.equal(after, before + 1);
    assert.equal((await call('/sales/order-proposals/' + draft._id)).data.status, 'confirmed');
  }
});

test('Disabled Sale cannot continue with an old token',async()=>{await connection.query('UPDATE users SET is_active=0 WHERE id=?',[users.sale2.sqlId]);assert.equal((await call('/sales/order-proposals','sale2')).status,401);});

test('Sale assigns crew, approves yearbook and edits roster only within the existing gate',async()=>{
 const p=await proposal('yearbook',{...yearbook(),startAt:day(50)+'T07:00:00+07:00',endAt:day(50)+'T13:00:00+07:00'});assert.equal((await action(p,'send')).status,200);const confirmed=await action(p,'confirm',{accepted:true},'client');assert.equal(confirmed.status,200,JSON.stringify(confirmed));const id=confirmed.data.orderPath.split('/').pop();
 let current=await call('/bookings/'+id+'/workflow');
 const run=async(body)=>{const response=await call('/bookings/'+id+'/workflow/actions','sale',{expectedVersion:current.data.workflow.version,...body});if(response.status===200)current=response;return response;};
 let response=await run({action:'photographer.assign',photographerId:users.photo._id});assert.equal(response.status,200,JSON.stringify(response));
 response=await run({action:'package.approve'});assert.equal(response.status,200,JSON.stringify(response));assert.equal(response.data.workflow.lifecycle,'awaiting_deposit');
 const roster=()=>call('/bookings/'+id+'/workflow/members','sale',{expectedVersion:current.data.workflow.version,members:[{name:'Học sinh Sale',contact:'0901234567',height:165,weight:50,pantsSize:'M',shirtSize:'L'}]});
 assert.equal((await roster()).status,409);
 await connection.query("UPDATE yearbook_orders SET lifecycle='confirmed',package_reservation_status='confirmed' WHERE order_id=?",[id]);
 response=await roster();assert.equal(response.status,200,JSON.stringify(response));current=response;
 assert.equal(response.data.workflow.members[0].name,'Học sinh Sale');
 await connection.query("UPDATE yearbook_orders SET lifecycle='shooting' WHERE order_id=?",[id]);assert.equal((await roster()).status,409);
 assert.equal((await call('/bookings/'+id+'/workflow/actions','sale',{action:'progress.update',status:'editing',expectedVersion:current.data.workflow.version})).status,403);
 for(const route of ['/packages','/costumes','/costume-types','/schedules','/customers','/users/coordinators','/photographers/availability?startAt='+encodeURIComponent(day(70)+'T07:00:00+07:00')+'&endAt='+encodeURIComponent(day(70)+'T13:00:00+07:00')])assert.equal((await call(route)).status,200,route);
 assert.equal((await call('/costumes','sale',{name:'Không được sửa'})).status,403);
});

if (process.env.RUN_SALE_BROWSER === 'true') test('Chrome desktop/mobile staff creates a real SQL order from the admin form', async () => {
  const { chromium, expect } = require('@playwright/test');
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const errors = [];
  const frontend = process.env.SALE_BROWSER_BASE_URL || 'http://127.0.0.1:4001';
  const out = path.join(root, '.workflow-tools/sale-role-browser');
  fs.mkdirSync(out, { recursive: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const user = users.sale;
    const token = jwt.sign({ id: user._id }, process.env.JWT_SECRET, { expiresIn: '30m' });
    await context.addInitScript(({ user, token, origin }) => {
      if (location.origin !== origin) return;
      localStorage.setItem('token', token);
      localStorage.setItem('user', JSON.stringify(user));
    }, { user, token, origin: new URL(frontend).origin });
    await context.route('**/api/**', async route => {
      const url = new URL(route.request().url());
      const response = await route.fetch({ url: base + url.pathname + url.search });
      await route.fulfill({ response });
    });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(frontend + '/workflow-bookings');
    await page.getByRole('button', { name: 'Tạo đơn', exact: true }).click();
    await page.getByRole('combobox', { name: 'Khách hàng', exact: true }).selectOption(users.client._id);
    await page.getByRole('button', { name: 'Tiếp tục', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Tạo đơn chụp kỉ yếu', exact: true })).toBeVisible();
    await page.getByRole('combobox', { name: 'Gói dịch vụ', exact: true }).selectOption(pkg);
    await page.getByRole('textbox', { name: 'Lớp / nhóm', exact: true }).fill('12A1 Sale UI');
    await page.getByRole('textbox', { name: 'Trường', exact: true }).fill('Trường kiểm thử');
    await page.getByRole('textbox', { name: 'Họ tên người liên hệ', exact: true }).fill('Khách thử');
    await page.getByRole('textbox', { name: 'Số điện thoại', exact: true }).fill('0901234567');
    await page.getByRole('textbox', { name: 'Số thành viên dự kiến', exact: true }).fill('1');
    await page.getByRole('textbox', { name: 'Địa điểm chụp', exact: true }).fill('Sân trường');
    await page.getByLabel(/^Ngày chụp/).fill(day(60));
    await page.locator('summary').filter({ hasText: /^Danh sách học sinh$/ }).click();
    await page.getByRole('textbox', { name: 'Họ tên học sinh 1', exact: true }).fill('Nguyễn An UI');
    await page.getByRole('checkbox', { name: /Đã kiểm tra giá gói/ }).check();
    await page.getByRole('button', { name: 'Lưu yêu cầu', exact: true }).click();
    await expect(page).toHaveURL(/\/sales\/order-proposals\/\d+$/);
    await expect(page.getByText('100.000 đ').first()).toBeVisible();
    await page.screenshot({ path: path.join(out, 'staff-review-desktop.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 900 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.getByRole('checkbox', { name: /xác nhận tạo đơn đặt hộ/ }).check();
    await page.screenshot({ path: path.join(out, 'staff-review-mobile.png'), fullPage: true });
    await page.getByRole('button', { name: 'Tạo đơn chính thức', exact: true }).click();
    await expect(page).toHaveURL(/\/workflow-bookings\/\d+$/);
    await expect(page.getByRole('heading', { name: /12A1 Sale UI/ }).first()).toBeVisible();
    const orderId = new URL(page.url()).pathname.split('/').pop();
    const order = await db.readSql(unit => unit.one('SELECT client_id FROM orders WHERE id=?', [orderId]));
    assert.equal(String(order.client_id), users.client.sqlId);
    const event = await db.readSql(unit => unit.one("SELECT actor_id FROM order_events WHERE order_id=? AND action='sale-proposal.complete'", [orderId]));
    assert.equal(String(event.actor_id), users.sale.sqlId);
    const discarded = await proposal();
    await page.goto(frontend + '/workflow-bookings?tab=proposals');
    await page.locator('a[href="/sales/order-proposals/' + discarded._id + '"]').click();
    await page.getByRole('button', { name: 'Xóa yêu cầu', exact: true }).click();
    await expect(page.getByRole('dialog')).toContainText(discarded.clientName);
    await page.getByRole('button', { name: 'Giữ lại', exact: true }).click();
    assert.equal((await call('/sales/order-proposals/' + discarded._id)).status, 200);
    await page.getByRole('button', { name: 'Xóa yêu cầu', exact: true }).click();
    await page.screenshot({ path: path.join(out, 'delete-request-mobile.png'), fullPage: true });
    await page.getByRole('button', { name: 'Xóa vĩnh viễn', exact: true }).click();
    await expect(page).toHaveURL(/\/workflow-bookings\?tab=proposals$/);
    await expect(page.locator('a[href="/sales/order-proposals/' + discarded._id + '"]')).toHaveCount(0);
    assert.equal((await call('/sales/order-proposals/' + discarded._id)).status, 404);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
