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
  users={};const password=await bcrypt.hash('SaleTest123!',4);for(const[name,role]of[['admin',0],['sale',7],['sale2',7],['client',6],['other',6],['photo',3]]){const id=await u.insert('users',{role_id:role,username:'test.'+name,name:name,password_hash:password,is_active:1,created_at:new Date(),updated_at:new Date()});users[name]={_id:id,sqlId:id,roles:[role],username:'test.'+name,isActive:true};}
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

if (process.env.RUN_SALE_BROWSER === 'true') test('Chrome desktop/mobile: Sale prepares with existing form and the customer confirms into a real SQL order',async()=>{
 const {chromium,expect}=require('@playwright/test');const browser=await chromium.launch({channel:'chrome',headless:true});const errors=[];
 const out=path.join(root,'.workflow-tools/sale-role-browser');fs.mkdirSync(out,{recursive:true});
 async function contextFor(name){const context=await browser.newContext({viewport:{width:1440,height:1000}});const user=users[name],token=jwt.sign({id:user._id},process.env.JWT_SECRET,{expiresIn:'30m'});await context.addInitScript(({user,token})=>{localStorage.setItem('token',token);localStorage.setItem('user',JSON.stringify(user));},{user,token});await context.route('**/api/**',async route=>{const url=new URL(route.request().url());const response=await route.fetch({url:base+url.pathname+url.search});await route.fulfill({response});});const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));return{context,page};}
 try{
  const {page:sale}=await contextFor('sale');await sale.goto('http://127.0.0.1:4001/');await expect(sale.getByRole('heading',{name:'Công việc Sale',exact:true})).toBeVisible();await expect(sale.getByRole('link',{name:'Tài chính',exact:true})).toHaveCount(0);
  await sale.goto('http://127.0.0.1:4001/sales/order-proposals');await sale.getByLabel('Khách hàng',{exact:true}).selectOption(users.client._id);await sale.getByRole('button',{name:'Soạn yêu cầu',exact:true}).click();
  await expect(sale.getByRole('heading',{name:'Chọn gói chụp phù hợp',exact:true})).toBeVisible();await sale.getByRole('button',{name:'Chọn gói',exact:true}).first().click();await sale.getByRole('button',{name:/Tiếp tục/}).click();
  await sale.getByLabel('Tên lớp / nhóm',{exact:true}).fill('12A1 Sale UI');await sale.getByLabel('Trường',{exact:true}).fill('Trường kiểm thử');await sale.getByLabel('Họ tên người liên hệ',{exact:true}).fill('Khách thử');await sale.getByLabel('Số điện thoại',{exact:true}).fill('0901234567');await sale.getByLabel('Số thành viên dự kiến',{exact:true}).fill('1');await sale.getByLabel('Địa điểm mong muốn',{exact:true}).fill('Sân trường');await sale.getByLabel('Ngày bắt đầu mong muốn',{exact:true}).fill(day(60));await sale.getByRole('button',{name:'Nhập thông tin học sinh',exact:true}).click();await sale.getByLabel('Họ tên học sinh 1',{exact:true}).fill('Nguyễn An UI');await sale.getByRole('button',{name:'Xem lại yêu cầu',exact:true}).click();await sale.getByRole('checkbox',{name:/Tôi đồng ý giá gói/}).check();await sale.getByRole('button',{name:'Gửi yêu cầu tới Yume',exact:true}).click();
  await expect(sale).toHaveURL(/\/sales\/order-proposals\/\d+$/);const id=new URL(sale.url()).pathname.split('/').pop();await sale.getByRole('button',{name:'Gửi khách xác nhận',exact:true}).click();await expect(sale.getByText('Chờ khách xác nhận',{exact:false}).first()).toBeVisible();await sale.screenshot({path:path.join(out,'sale-desktop.png'),fullPage:true});
  const {page:client}=await contextFor('client');await client.goto('http://127.0.0.1:4001/account/order-proposals/'+id);await expect(client.getByRole('checkbox',{name:/Tôi đã kiểm tra/})).toBeVisible();await client.setViewportSize({width:390,height:900});assert(await client.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));await client.screenshot({path:path.join(out,'customer-mobile.png'),fullPage:true});await client.getByRole('checkbox',{name:/Tôi đã kiểm tra/}).check();await client.getByRole('button',{name:'Xác nhận và đặt dịch vụ',exact:true}).click();await expect(client).toHaveURL(/\/account\/bookings\/\d+$/);await expect(client.getByRole('heading',{name:/12A1 Sale UI/})).toBeVisible();assert.deepEqual(errors,[]);
 }finally{await browser.close();}
});
