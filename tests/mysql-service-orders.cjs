const {test,before,after}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const mysql=require('mysql2/promise');
const express=require('express');
const jwt=require('jsonwebtoken');
require('ts-node/register/transpile-only');
const db=require('../src/mysql/database');
const {applyFreshSchema}=require('../src/mysql/migrations');
const rentalStore=require('../src/mysql/rentalStore');
const rentalApi=require('../src/mysql/rentals');
const conceptStore=require('../src/mysql/conceptOrderStore');
const conceptApi=require('../src/mysql/conceptOrders');
const {ingestSePayPayload,authenticateSePay}=require('../src/mysql/sepay');
const {createSqlApp}=require('../src/mysql/app');
const {sqlError}=require('../src/mysql/http');
const root=path.resolve(__dirname,'../..');
const database='studio_mysql_test_'+crypto.randomBytes(8).toString('hex');
let connection,server,base,users,costume,concept,photographer,otherPhotographer;
before(async()=>{
  const state=JSON.parse(fs.readFileSync(path.join(root,'.workflow-tools/mysql-local/instance.json'),'utf8'));
  assert.equal(state.kind,'studio-project-mysql-local');assert.equal(state.root,root);assert.match(database,/^studio_mysql_test_[a-f0-9]{16}$/);
  const ca=fs.readFileSync(path.join(root,'.workflow-tools/mysql-local/data/ca.pem'),'utf8');
  connection=await mysql.createConnection({host:'127.0.0.1',port:state.port,user:'root',password:state.rootPassword,ssl:{ca,rejectUnauthorized:true}});
  await connection.query('CREATE DATABASE `'+database+'` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci');await connection.changeUser({database});await applyFreshSchema(new db.SqlUnit(connection));
  Object.assign(process.env,{NODE_ENV:'test',MYSQL_HOST:'127.0.0.1',MYSQL_PORT:String(state.port),MYSQL_DATABASE:database,MYSQL_USER:'root',MYSQL_PASSWORD:state.rootPassword,MYSQL_SSL:'true',MYSQL_SSL_CA:ca,JWT_SECRET:'mysql-service-order-test-secret-32-characters',EMAIL_ENABLED:'false',SEPAY_ENABLED:'true',SEPAY_MODE:'sandbox',CLIENT_WORKFLOW_ENABLED:'true',SEPAY_WEBHOOK_SECRET:'mysql-test-webhook-secret-32-characters',MYSQL_PAYMENT_TEST_DATABASE:database,PAYMENT_BANK_CODE:'MBBank',SEPAY_BANK_GATEWAY:'MBBank',PAYMENT_BANK_NAME:'Test bank',PAYMENT_ACCOUNT_NUMBER:'123456789',PAYMENT_ACCOUNT_NAME:'Test account',RENTAL_MIN_LEAD_HOURS:'0',RENTAL_TURNAROUND_DAYS:'1'});
  await db.initializeSql();
  await db.transaction(async unit=>{
    users={};for(const [name,role]of[['admin',0],['owner',6],['other',6],['photo',3],['photo2',3]]){const id=await unit.insert('users',{role_id:role,username:'mysql_test_'+name,name:'Test '+name,password_hash:'not-a-real-password',is_active:true,created_at:new Date(),updated_at:new Date()});users[name]={_id:id,sqlId:id,roles:[role],username:'mysql_test_'+name,isActive:true};}
    costume=await unit.insert('costumes',{name:'Test rental',gender:'unisex',item_kind:'clothing',is_rental_item:true,rental_price:100,rental_daily_price:100,rental_security_deposit:50,created_at:new Date(),updated_at:new Date()});
    await unit.insert('costume_inventory',{costume_id:costume,size:'M',condition:'good',quantity:5});
    concept=await unit.insert('concepts',{name:'Test concept',price:900000,duration_minutes:60,max_people:1,retouch_quota:10,extra_photo_price:70000,costume_count:0,active:true,version:0,created_at:new Date(),updated_at:new Date()});
    for(const name of['photo','photo2']){const profile=await unit.insert('photographer_profiles',{photographer_id:users[name].sqlId,published:false,revision:0,published_revision:0,created_at:new Date(),updated_at:new Date()});const content=await unit.insert('photographer_profile_contents',{profile_id:profile,revision:0,state:'legacy_published',content:JSON.stringify({bio:'Test',portraitUrl:'/test.webp'}),updated_at:new Date()});await unit.update('photographer_profiles','id',profile,{published:true,published_content_id:content});await unit.execute('INSERT INTO photographer_concepts (profile_id,concept_id) VALUES (?,?)',[profile,concept]);}
    photographer=users.photo;otherPhotographer=users.photo2;
  });
  const app=express();app.use(createSqlApp());app.use(express.json());app.use('/rentals',rentalApi.rentalRoutes());app.use('/concept-orders',conceptApi.conceptOrderRoutes());app.use('/concepts',conceptApi.conceptDiscoveryRoutes());app.use(sqlError);
  server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));base='http://127.0.0.1:'+server.address().port;
});
after(async()=>{if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}await db.closeSql();if(connection){assert.match(database,/^studio_mysql_test_[a-f0-9]{16}$/);await connection.query('DROP DATABASE `'+database+'`');await connection.end();}});
const token=user=>jwt.sign({id:user._id},process.env.JWT_SECRET);
async function call(route,user=users.owner,body,key='order-test-'+crypto.randomBytes(8).toString('hex')){const response=await fetch(base+route,{method:body?'POST':'GET',headers:{...(user?{Authorization:'Bearer '+token(user)}:{}),...(body?{'Content-Type':'application/json','Idempotency-Key':key}:{})},...(body?{body:JSON.stringify(body)}:{})});return {status:response.status,body:await response.json()};}
const futureDay=days=>rentalStore.dayString(Date.now()+days*86400000);
const rentalBody=(days=3,overrides={})=>({contactName:'Test owner',phone:'0901234567',note:'',receiveDate:futureDay(days),returnDate:futureDay(days+2),termsAccepted:true,policyVersion:rentalStore.rentalPolicy().version,lines:[{costumeId:costume,size:'M',quantity:1}],...overrides});
const conceptBody=(days=3,photo=photographer)=>({packageId:concept,packageVersion:0,accepted:true,startAt:futureDay(days)+'T09:00:00+07:00',people:1,contactName:'Test owner',phone:'0901234567',references:[],brief:'',wardrobeMeasurements:[],photographerId:photo._id});
const rentalAction=(id,user,body,key)=>call('/rentals/'+id+'/actions',user,body,key);

test('catalog stock batching matches checkout stock for overdue, cleaning, duplicate phases, expiry and unknown legacy sizes',async()=>{
  let items;
  await db.transaction(async u=>{
    const now=new Date(),a=await u.insert('costumes',{name:'Catalog stock A',gender:'unisex',item_kind:'clothing',is_rental_item:1,rental_price:100,rental_daily_price:100,created_at:now,updated_at:now}),b=await u.insert('costumes',{name:'Catalog stock B',gender:'unisex',item_kind:'clothing',is_rental_item:1,rental_price:100,rental_daily_price:100,created_at:now,updated_at:now});items=[a,b];
    for(const id of items)for(const size of ['S','M'])await u.insert('costume_inventory',{costume_id:id,size,condition:'good',quantity:10});
    for(const spec of [{status:'confirmed',from:60,to:61,quantity:2,duplicate:true},{status:'confirmed',from:63,to:64,quantity:3},{status:'checked_out',from:-4,to:-2,quantity:2},{status:'returned',from:-3,to:-1,quantity:2,good:1},{status:'awaiting_deposit',from:5,to:7,quantity:2,expires:1},{status:'awaiting_deposit',from:5,to:7,quantity:4,expires:-1}]){
      const id=await u.insert('orders',{service_type:'rental',client_id:users.owner.sqlId,created_at:now,updated_at:now});
      await u.insert('rental_orders',{order_id:id,pricing_mode:'daily',auto_checkout:1,status:spec.status,requested_receive_date:futureDay(spec.from),requested_return_date:futureDay(spec.to),checked_out_at:['checked_out','returned'].includes(spec.status)?new Date(futureDay(spec.from)+'T09:00:00+07:00'):null,returned_at:spec.status==='returned'?new Date(futureDay(spec.to)+'T09:00:00+07:00'):null});
      const quote=await u.insert('quotes',{order_id:id,version:1,is_current:1,deposit_required:30,deposit_kind:'advance',pricing_mode:'daily',rental_days:spec.to-spec.from+1,turnaround_days:2,fee:100,receive_date:futureDay(spec.from),return_date:futureDay(spec.to),accepted_at:now});
      await u.insert('quote_lines',{quote_id:quote,position:0,label:'Stock test',costume_id:a,size:'M',quantity:spec.quantity,unit_price:100});
      for(let n=0;n<(spec.duplicate?2:1);n++)await u.insert('costume_reservations',{order_id:id,costume_id:a,size:'M',quantity:spec.quantity,receive_date:futureDay(spec.from),return_date:futureDay(spec.to),phase:'rental',status:spec.expires?'held':'confirmed',expires_at:spec.expires?new Date(+now+spec.expires*3600000):null});
      if(spec.status==='returned')await u.insert('rental_returns',{order_id:id,costume_id:a,size:'M',good:spec.good,damaged:1,lost:0});
    }
    const cls=await u.insert('classYearbook',{class_name:'Legacy stock unknown',contact_name:'Test',contact_phone:'0901234567',contact_address:'Test',created_at:now,updated_at:now});
    const schedule=await u.insert('schedules',{class_id:cls,shoot_date:futureDay(61),status:'confirmed',created_at:now,updated_at:now});await u.execute('INSERT INTO schedule_costumes(schedule_id,costume_id) VALUES (?,?)',[schedule,b]);
  });
  for(const [from,to]of [[0,1],[5,7],[60,64],[61,61]])await db.readSql(async u=>{
    const start=rentalStore.calendarDay(futureDay(from)),end=rentalStore.calendarDay(futureDay(to)),original=u.rows.bind(u);let queries=0;u.rows=async(...args)=>{queries++;return original(...args);};
    const batch=await rentalStore.rentalCatalogStock(u,items,start,end);assert(queries<=4,'Stock query count must not grow per item/size');u.rows=original;
    for(const id of items)for(const size of ['S','M']){const expected=await rentalStore.rentalStockAvailable(u,id,size,start,end);assert.equal(batch.get(id)?.[size]||0,expected,`${from}..${to}: ${id}/${size}`);}
  });
});

test('day slot batching matches canonical availability at buffer, absence, legacy-calendar and hold boundaries',async()=>{
  const dates=[futureDay(70),futureDay(71)],at=(date,hour)=>new Date(date+'T'+String(hour).padStart(2,'0')+':00:00+07:00');
  await db.transaction(async u=>{
    const now=new Date(),cls=await u.insert('classYearbook',{class_name:'Calendar parity',contact_name:'Test',contact_phone:'0901234567',contact_address:'Test',created_at:now,updated_at:now});
    await u.insert('photographer_unavailability',{photographer_id:photographer.sqlId,start_at:at(dates[0],14),end_at:at(dates[0],15),note:'Exact absence, no buffer',created_at:now,updated_at:now});
    const schedule=await u.insert('schedules',{class_id:cls,shoot_date:dates[0],start_at:null,end_at:null,status:'confirmed',created_at:now,updated_at:now});await u.execute('INSERT INTO schedule_crew(schedule_id,user_id,role) VALUES (?,?,?)',[schedule,otherPhotographer.sqlId,'lead']);
    const other=await u.insert('concepts',{name:'Other studio concept',price:800000,duration_minutes:60,max_people:1,retouch_quota:5,extra_photo_price:50000,costume_count:0,active:1,created_at:now,updated_at:now});
    const order=await u.insert('orders',{service_type:'concept',client_id:users.owner.sqlId,created_at:now,updated_at:now});
    await u.execute("INSERT INTO concept_orders(order_id,concept_id,snapshot,people,start_at,end_at,original_start_at,status,reservation_status,reservation_expires_at,wardrobe_status) VALUES (?,?,?,1,?,?,?,'confirmed','transferred',?,'pending')",[order,other,JSON.stringify({price:800000,durationMinutes:60,deposit:240000}),at(dates[0],11),at(dates[0],12),at(dates[0],11),now]);
    const pkg=await u.insert('yearbook_packages',{name:'Hold parity',price_per_member:100000,created_at:now,updated_at:now});
    for(const [person,status,expires,hour]of[[photographer,'held',new Date(+now+3600000),10],[otherPhotographer,'held',new Date(+now-3600000),12],[otherPhotographer,'released',new Date(+now+3600000),14]]){
      const id=await u.insert('orders',{service_type:'yearbook',client_id:users.owner.sqlId,created_at:now,updated_at:now});
      await u.execute("INSERT INTO yearbook_orders(order_id,package_id,package_snapshot,intake_students_snapshot,members_count,requested_start_at,requested_end_at,location,intake_status) VALUES (?,?,?,'[]',1,?,?,?,'approved')",[id,pkg,'{}',at(dates[1],hour),at(dates[1],hour+1),'Test']);
      await u.insert('order_crew',{order_id:id,user_id:person.sqlId,role:'photographer',phase:'package_hold',status,start_at:at(dates[1],hour),end_at:at(dates[1],hour+1),expires_at:expires});
    }
    await u.remember('users','abcdef123456abcdef123456','users',photographer.sqlId);
    const profile=await u.one('SELECT published_content_id FROM photographer_profiles WHERE photographer_id=?',[photographer.sqlId]);
    await u.insert('photographer_portfolio_images',{content_id:profile.published_content_id,concept_id:concept,url:'/fixture/allowed.webp',caption:'Public',permitted:true,position:0});
    await u.insert('photographer_portfolio_images',{content_id:profile.published_content_id,concept_id:concept,url:'/fixture/private.webp',caption:'Not permitted',permitted:false,position:1});
  });
  for(const date of dates)await db.readSql(async u=>{
    const original=u.rows.bind(u);let queries=0;u.rows=async(...args)=>{queries++;return original(...args);};
    const actual=await conceptStore.availableConceptSlots(u,concept,{durationMinutes:60},date);assert(queries<=9,'Whole-day availability must use bounded queries');u.rows=original;
    const expected=[];for(let minutes=540;minutes+60<=1140;minutes+=30){const start=new Date(date+'T'+String(Math.floor(minutes/60)).padStart(2,'0')+':'+String(minutes%60).padStart(2,'0')+':00+07:00'),end=new Date(+start+3600000);if(!await conceptStore.studioAvailable(u,start,end))continue;const people=(await conceptStore.availableConceptPhotographers(u,concept,start,end)).map(({sqlId,...row})=>row);if(people.length)expected.push({startAt:start.toISOString(),endAt:end.toISOString(),photographers:people});}
    assert.deepEqual(actual,expected);assert(actual.length>0);assert(!actual.some(slot=>slot.photographers.some(person=>person.portfolio.some(image=>image.url.includes('private')))));
  });
  assert.deepEqual(await db.readSql(u=>conceptStore.availableConceptSlots(u,concept,{durationMinutes:60},futureDay(1))),[]);
});

test('SePay partial/full receipts commit money and rental confirmation once; conflicting replay retains evidence',async()=>{
  const created=await call('/rentals',users.owner,rentalBody(25)),order=created.body.data;assert.equal(created.status,201);
  const request=await db.readSql(unit=>unit.one('SELECT * FROM payment_requests WHERE order_id=?',[order._id]));
  const now=new Date(),date=new Date(+now+25200000).toISOString().slice(0,19).replace('T',' '),amount=Number(request.amount),first=Math.floor(amount/2);
  const receipt=(id,value)=>({id,gateway:'MBBank',accountNumber:process.env.PAYMENT_ACCOUNT_NUMBER,content:request.reference,code:request.reference,transferAmount:value,transferType:'in',transactionDate:date,referenceCode:'TEST-BANK-'+id});
  const raw=Buffer.from(JSON.stringify(receipt(90001,first))),timestamp=String(Math.floor(+now/1000)),signature='sha256='+crypto.createHmac('sha256',process.env.SEPAY_WEBHOOK_SECRET).update(timestamp+'.').update(raw).digest('hex');
  authenticateSePay(raw,signature,timestamp,+now);assert.throws(()=>authenticateSePay(Buffer.concat([raw,Buffer.from(' ')]),signature,timestamp,+now),e=>e.status===401);
  const one=await ingestSePayPayload(receipt(90001,first));await ingestSePayPayload(receipt(90001,first));
  let stored=await db.readSql(unit=>unit.one('SELECT status FROM rental_orders WHERE order_id=?',[order._id]));assert.equal(stored.status,'awaiting_deposit');
  await ingestSePayPayload(receipt(90002,amount-first));
  stored=await db.readSql(unit=>unit.one('SELECT status FROM rental_orders WHERE order_id=?',[order._id]));assert.equal(stored.status,'confirmed');
  const ledger=await db.readSql(unit=>unit.one('SELECT COUNT(*) AS count,SUM(amount) AS amount FROM payments WHERE order_id=?',[order._id]));assert.equal(Number(ledger.count),2);assert.equal(Number(ledger.amount),amount);
  const finance=await db.readSql(unit=>unit.one('SELECT COUNT(*) AS count,SUM(amount) AS amount FROM finance_transactions WHERE order_id=?',[order._id]));assert.equal(Number(finance.count),2);assert.equal(Number(finance.amount),amount);
  await ingestSePayPayload(receipt(90001,first+1));const conflict=await db.readSql(unit=>unit.one('SELECT has_conflict,status,conflicts FROM sepay_receipts WHERE id=?',[one]));assert.equal(Number(conflict.has_conflict),1);assert.equal(conflict.status,'applied');assert.equal(db.readJson(conflict.conflicts,[]).length,1);
});
test('stock sweep uses maximum simultaneous occupancy, not sum across disjoint days',()=>{
  assert.equal(rentalStore.availableStockForPeriod(2,[{quantity:1,receiveDate:'2026-12-01',returnDate:'2026-12-01'},{quantity:1,receiveDate:'2026-12-03',returnDate:'2026-12-03'}],'2026-12-01','2026-12-03'),1);
  assert.equal(rentalStore.availableStockForPeriod(2,[{quantity:1,receiveDate:'2026-12-01',returnDate:'2026-12-02'},{quantity:1,receiveDate:'2026-12-02',returnDate:'2026-12-03'}],'2026-12-01','2026-12-03'),0);
  assert.throws(()=>rentalStore.rentalPeriod('2026-02-30','2026-03-02',false));assert.equal(rentalStore.rentalPeriod('2026-12-01','2026-12-03',false).rentalDays,3);
});
test('rental checkout takes 30% inclusive-day advance and retries before changed price/date validation',async()=>{
  const body=rentalBody(),key='rental-create-replay-0001',first=await call('/rentals',users.owner,body,key);assert.equal(first.status,201,JSON.stringify(first.body));const order=first.body.data;assert.equal(order.quote.fee,300);assert.equal(order.quote.deposit,90);assert.equal(order.quote.depositKind,'advance');assert.equal(order.quote.rentalDays,3);assert.equal(order.quote.lines[0].unitPrice,100);assert.equal(order.readyForHandover,false);
  await db.transaction(unit=>unit.update('costumes','id',costume,{rental_daily_price:999}));const replay=await call('/rentals',users.owner,body,key);assert.equal(replay.status,200);assert.equal(replay.body.data._id,order._id);assert.equal(replay.body.data.quote.fee,300);assert.equal((await call('/rentals',users.owner,{...body,note:'different'},key)).status,409);assert.equal((await call('/rentals/'+order._id,users.other)).status,404);await db.transaction(unit=>unit.update('costumes','id',costume,{rental_daily_price:100}));
  const partial=await rentalAction(order._id,users.admin,{action:'payment.record',expectedVersion:0,kind:'deposit',amount:1,method:'cash',reference:'cash-partial-1'});assert.equal(partial.status,200,JSON.stringify(partial.body));assert.equal(partial.body.data.changesLocked,true);assert.equal((await rentalAction(order._id,users.owner,{action:'withdraw',expectedVersion:1})).status,409);
});
test('legacy security deposit survives manual quote, handover, return, settlement and refund gates',async()=>{
  const id=await db.transaction(async unit=>{const now=new Date(),id=await unit.insert('orders',{service_type:'rental',client_id:users.owner.sqlId,contact_name:'Legacy',phone:'0901234567',version:0,created_at:now,updated_at:now});await unit.execute("INSERT INTO rental_orders (order_id,service_type,pricing_mode,auto_checkout,status) VALUES (?,'rental','period',0,'requested')",[id]);return id;});
  let response=await rentalAction(id,users.admin,{action:'quote.propose',expectedVersion:0,lines:[{costumeId:costume,size:'M',quantity:1,unitPrice:100}],receiveDate:futureDay(0),returnDate:futureDay(1),deposit:50,terms:['Legacy refundable deposit']});assert.equal(response.status,200,JSON.stringify(response.body));
  response=await rentalAction(id,users.owner,{action:'quote.accept',expectedVersion:1,quoteVersion:1});assert.equal(response.status,200);response=await rentalAction(id,users.admin,{action:'payment.record',expectedVersion:2,kind:'deposit',amount:50,method:'cash',reference:'legacy-deposit'});assert.equal(response.status,200,JSON.stringify(response.body));assert.equal(response.body.data.status,'ready_to_confirm');
  response=await rentalAction(id,users.admin,{action:'resources.confirm',expectedVersion:3});assert.equal(response.status,200,JSON.stringify(response.body));assert.equal((await rentalAction(id,users.admin,{action:'handover',expectedVersion:4})).status,409);
  response=await rentalAction(id,users.admin,{action:'payment.record',expectedVersion:4,kind:'balance',amount:100,method:'cash',reference:'legacy-balance'});assert.equal(response.status,200);assert.equal(response.body.data.readyForHandover,true);response=await rentalAction(id,users.admin,{action:'handover',expectedVersion:5});assert.equal(response.status,200,JSON.stringify(response.body));
  response=await rentalAction(id,users.admin,{action:'return',expectedVersion:6,lines:[{costumeId:costume,size:'M',good:1,damaged:0,lost:0}]});assert.equal(response.status,200,JSON.stringify(response.body));response=await rentalAction(id,users.admin,{action:'settlement.propose',expectedVersion:7,charges:[],note:'No charges'});assert.equal(response.status,200);assert.equal(response.body.data.settlement.total,100);response=await rentalAction(id,users.owner,{action:'settlement.accept',expectedVersion:8,settlementVersion:1});assert.equal(response.status,200);assert.equal(response.body.data.payment.refundDue,50);response=await rentalAction(id,users.admin,{action:'payment.record',expectedVersion:9,kind:'refund',amount:50,method:'cash',reference:'legacy-refund'});assert.equal(response.status,200,JSON.stringify(response.body));assert.equal(response.body.data.status,'completed');assert.equal(response.body.data.payment.netReceived,100);
});
test('concurrent rental checkout admits one last-stock hold; overdue checked-out stock stays blocked',async()=>{
  const scarce=await db.transaction(async unit=>{const id=await unit.insert('costumes',{name:'Last item',gender:'unisex',item_kind:'clothing',is_rental_item:true,rental_price:100,rental_daily_price:100,created_at:new Date(),updated_at:new Date()});await unit.insert('costume_inventory',{costume_id:id,size:'M',condition:'good',quantity:1});return id;});
  const body=rentalBody(10,{lines:[{costumeId:scarce,size:'M',quantity:1}]}),results=await Promise.all([call('/rentals',users.owner,body),call('/rentals',users.other,body)]);assert.deepEqual(results.map(r=>r.status).sort(),[201,409]);
  const winner=results.find(r=>r.status===201).body.data._id;await db.transaction(async unit=>{const id=await unit.resolve('orders',winner,['rentalorders']);await unit.update('rental_orders','order_id',id,{status:'checked_out',checked_out_at:new Date(),reservation_status:'confirmed'});await unit.execute('UPDATE quotes SET receive_date=?,return_date=? WHERE order_id=?',[futureDay(-4),futureDay(-2),id]);await unit.execute("UPDATE costume_reservations SET receive_date=?,return_date=?,status='confirmed' WHERE order_id=?",[futureDay(-4),futureDay(-2),id]);},true);
  assert.equal(await db.readSql(unit=>rentalStore.rentalStockAvailable(unit,scarce,'M',rentalStore.calendarDay(futureDay(20)),rentalStore.calendarDay(futureDay(22)))),0);
});
test('concept calendar enforces three Vietnam days and global studio exclusion across photographers',async()=>{
  const bad=await call('/concept-orders',users.owner,conceptBody(2));assert.equal(bad.status,400);const body=conceptBody(3),key='concept-replay-0001',created=await call('/concept-orders',users.owner,body,key);assert.equal(created.status,201,JSON.stringify(created.body));assert.equal(created.body.data.snapshot.deposit,270000);assert.equal(created.body.data.wardrobeMeasurements.length,0);assert.equal((await call('/concept-orders',users.owner,body,key)).status,200);assert.equal((await call('/concept-orders',users.other,conceptBody(3,otherPhotographer))).status,409);assert.equal((await call('/concept-orders/'+created.body.data._id,users.other)).status,404);
  const available=await call('/concepts/availability?packageId='+concept+'&day='+futureDay(2),users.owner);assert.equal(available.status,200);assert.equal(available.body.data.slots.length,0);
  // Existing live hold may approach its shoot date: confirmation does not reapply +3.
  await db.transaction(async unit=>{const id=await unit.resolve('orders',created.body.data._id,['conceptorders']),start=new Date(futureDay(2)+'T09:00:00+07:00'),end=new Date(+start+3600000);await unit.update('concept_orders','order_id',id,{start_at:start,end_at:end});await unit.execute("UPDATE order_crew SET start_at=?,end_at=? WHERE order_id=? AND role='photographer'",[start,end,id]);const order=await conceptStore.loadConceptOrder(unit,id,undefined,true);await conceptStore.confirmConceptOrder(unit,order);await conceptStore.saveConceptOrder(unit,order);},true);
  const current=await call('/concept-orders/'+created.body.data._id);assert.equal(current.body.data.status,'confirmed');assert.ok(current.body.data.schedule);const staff=await call('/concept-orders/'+created.body.data._id,photographer);assert.equal(staff.status,200);assert.equal(staff.body.data.payments,undefined);assert.equal(staff.body.data.snapshot.price,undefined);assert.deepEqual(staff.body.data.paymentRequests,[]);
});
test('composed SQL API enforces sessions, scopes the unified feed and serves real analytics/catalog data',async()=>{
  assert.equal((await call('/api/public/portfolio-stats',null)).status,200);
  assert.equal((await call('/api/public/packages',null)).status,401);
  assert.equal((await call('/api/auth/me',users.owner)).status,200);
  const admin=await call('/api/dashboard',users.admin);assert.equal(admin.status,200);assert.equal(admin.body.data.users.total,5);
  const denied=await call('/api/reports/finance',users.photo);assert.equal(denied.status,403);
  const report=await call('/api/reports/finance?view=cash',users.admin);assert.equal(report.status,200);assert.ok(report.body.data.cash.length>0);
  const inventory=await call('/api/reports/inventory',users.admin);assert.equal(inventory.status,200);assert.ok(inventory.body.data.rows.some(row=>row.costumeId===costume));
  const feed=await call('/api/workflows/shoot-orders',users.admin);assert.equal(feed.status,200);assert.ok(feed.body.data.some(row=>row.service==='concept'));
  assert.equal((await call('/api/workflows/shoot-orders',users.owner)).status,403);assert.equal((await call('/api/workflows',users.owner)).status,200);
  const personal=await call('/api/workflows/photographer-orders',users.photo);assert.equal(personal.status,200);assert.ok(personal.body.data.every(row=>!('conceptNetReceived' in row)));
  assert.equal((await call('/api/dashboard/photographer',users.photo)).status,200);
  assert.equal((await call('/api/concepts/manage',users.admin)).body.data.capabilities.conceptServicesInline,true);
  process.env.MYSQL_MAINTENANCE_MODE='true';try{assert.equal((await call('/api/health',null)).status,200);assert.equal((await call('/api/public/packages',users.owner)).status,503);assert.equal((await call('/api/auth/register',null,{username:'freeze-test',password:'password123'})).status,503);}finally{delete process.env.MYSQL_MAINTENANCE_MODE;}
});
test('maintenance webhook authenticates raw body, fsyncs a private journal and replays once with target/integrity checks',async()=>{
  const sepay=require('../src/mysql/sepay');process.env.MYSQL_WEBHOOK_TEST_ISOLATION='true';
  const directory=path.join(root,'.workflow-tools/mysql-test-journal',database);assert.match(database,/^studio_mysql_test_[a-f0-9]{16}$/);
  try{
    const now=new Date(),timestamp=String(Math.floor(+now/1000)),payload={id:999001,gateway:'MBBank',accountNumber:process.env.PAYMENT_ACCOUNT_NUMBER,content:'JOURNAL FIXTURE',code:'',transferAmount:100,transferType:'out',transactionDate:new Date(+now+25200000).toISOString().slice(0,19).replace('T',' '),referenceCode:'TEST-JOURNAL-1'},raw=Buffer.from(JSON.stringify(payload));
    const signature='sha256='+crypto.createHmac('sha256',process.env.SEPAY_WEBHOOK_SECRET).update(timestamp+'.').update(raw).digest('hex');
    process.env.MYSQL_MAINTENANCE_MODE='true';
    const response=await fetch(base+'/api/payments/sepay/webhook',{method:'POST',headers:{'Content-Type':'application/json','X-SePay-Signature':signature,'X-SePay-Timestamp':timestamp},body:raw});assert.equal(response.status,200);
    assert.equal(await db.readSql(u=>u.one('SELECT id FROM sepay_receipts WHERE provider_transaction_id=?',['999001'])),null);
    const names=fs.readdirSync(directory).filter(name=>name.endsWith('.json'));assert.equal(names.length,1);
    delete process.env.MYSQL_MAINTENANCE_MODE;assert.equal(await sepay.replayWebhookJournal(),1);assert.equal(await sepay.replayWebhookJournal(),0);
    assert.equal((await db.readSql(u=>u.one('SELECT status FROM sepay_receipts WHERE provider_transaction_id=?',['999001']))).status,'ignored');
    payload.id=999002;payload.referenceCode='TEST-JOURNAL-2';const other=Buffer.from(JSON.stringify(payload)),signed='sha256='+crypto.createHmac('sha256',process.env.SEPAY_WEBHOOK_SECRET).update(timestamp+'.').update(other).digest('hex');
    const hash=await sepay.journalWebhook(other,signed,timestamp),file=path.join(directory,hash+'.json'),saved=JSON.parse(fs.readFileSync(file,'utf8'));saved.mode='live';fs.writeFileSync(file,JSON.stringify(saved));
    await assert.rejects(sepay.replayWebhookJournal(),error=>error.status===503);assert.equal(await db.readSql(u=>u.one('SELECT id FROM sepay_receipts WHERE provider_transaction_id=?',['999002'])),null);
  }finally{delete process.env.MYSQL_WEBHOOK_TEST_ISOLATION;delete process.env.MYSQL_MAINTENANCE_MODE;assert.equal(path.dirname(directory),path.join(root,'.workflow-tools/mysql-test-journal'));fs.rmSync(directory,{recursive:true,force:true});}
});
test('SePay concept and yearbook deposits confirm their service resources atomically; failed confirmation keeps a review receipt without credit',async()=>{
  const now=new Date();
  const receipt=(id,reference,amount)=>({id,gateway:'MBBank',accountNumber:process.env.PAYMENT_ACCOUNT_NUMBER,content:reference,code:reference,transferAmount:amount,transferType:'in',transactionDate:new Date(Date.now()+25200000).toISOString().slice(0,19).replace('T',' '),referenceCode:'SERVICE-BANK-'+id});
  let created=await call('/concept-orders',users.owner,conceptBody(31));assert.equal(created.status,201,JSON.stringify(created.body));const conceptId=created.body.data._id;
  let request=await db.readSql(u=>u.one('SELECT * FROM payment_requests WHERE order_id=?',[conceptId]));await ingestSePayPayload(receipt(999101,request.reference,Number(request.amount)));
  assert.equal((await db.readSql(u=>u.one('SELECT status FROM concept_orders WHERE order_id=?',[conceptId]))).status,'confirmed');assert.ok(await db.readSql(u=>u.one('SELECT id FROM schedules WHERE order_id=?',[conceptId])));
  const pkg=await db.transaction(u=>u.insert('yearbook_packages',{name:'SePay yearbook test',price_per_member:100000,deposit_percent:30,deposit_hold_hours:24,delivery_days:14,students_per_crew:50,details:'{}',details_version:0,created_at:now,updated_at:now}));
  const body={packageId:pkg,members:2,contactName:'Đại diện kiểm thử',phone:'0901234567',className:'12M',school:'Trường kiểm thử',startAt:futureDay(32)+'T09:00:00+07:00',endAt:futureDay(32)+'T11:00:00+07:00',location:'Studio',students:[],packageAgreement:{accepted:true,pricePerMember:100000,depositPercent:30,holdHours:24,detailsVersion:0,updatedAt:now.toISOString()}};
  created=await call('/api/bookings',users.owner,body);assert.equal(created.status,201,JSON.stringify(created.body));const yearbookId=created.body.data._id;
  const current=await call('/api/bookings/'+yearbookId+'/workflow',users.admin);
  const assigned=await call('/api/bookings/'+yearbookId+'/workflow/actions',users.admin,{action:'photographer.assign',expectedVersion:current.body.data.workflow.version,photographerIds:[photographer.sqlId]});assert.equal(assigned.status,200,JSON.stringify(assigned.body));
  const approval=await fetch(base+'/api/bookings/'+yearbookId+'/review',{method:'PATCH',headers:{Authorization:'Bearer '+token(users.admin),'Content-Type':'application/json'},body:JSON.stringify({status:'approved',note:'Test giữ lịch'})});assert.equal(approval.status,200,await approval.text());
  request=await db.readSql(u=>u.one('SELECT * FROM payment_requests WHERE order_id=?',[yearbookId]));await ingestSePayPayload(receipt(999102,request.reference,Number(request.amount)));
  const yearbook=await db.readSql(u=>u.one('SELECT lifecycle,class_id FROM yearbook_orders WHERE order_id=?',[yearbookId]));assert.equal(yearbook.lifecycle,'confirmed');assert.ok(yearbook.class_id);assert.ok(await db.readSql(u=>u.one('SELECT id FROM schedules WHERE order_id=?',[yearbookId])));
  const feed=await call('/api/workflows/shoot-orders',users.admin);assert.equal(feed.status,200,JSON.stringify(feed.body));const entry=feed.body.data.find(row=>row._id===yearbookId);assert.ok(entry);assert.equal(entry.payment.netReceived,60000);assert.equal(entry.payment.totalDue,140000);
  created=await call('/concept-orders',users.owner,conceptBody(33));assert.equal(created.status,201,JSON.stringify(created.body));const conflictId=created.body.data._id;
  await db.transaction(async u=>{const start=new Date(futureDay(33)+'T09:00:00+07:00'),end=new Date(+start+3600000),schedule=await u.insert('schedules',{class_id:yearbook.class_id,shoot_date:futureDay(33),start_at:start,end_at:end,status:'confirmed',created_at:now,updated_at:now});await u.execute('INSERT INTO schedule_crew (schedule_id,user_id,role) VALUES (?,?,?)',[schedule,photographer.sqlId,'lead']);});
  request=await db.readSql(u=>u.one('SELECT * FROM payment_requests WHERE order_id=?',[conflictId]));const review=await ingestSePayPayload(receipt(999103,request.reference,Number(request.amount)));
  assert.equal((await db.readSql(u=>u.one('SELECT status FROM sepay_receipts WHERE id=?',[review]))).status,'review');
  assert.equal(Number((await db.readSql(u=>u.one('SELECT COUNT(*) AS count FROM payments WHERE order_id=?',[conflictId]))).count),0);assert.equal(Number((await db.readSql(u=>u.one('SELECT COUNT(*) AS count FROM finance_transactions WHERE order_id=?',[conflictId]))).count),0);
});
