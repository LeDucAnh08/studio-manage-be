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
const migrations=require('../src/mysql/migrations');
const accounts=require('../src/mysql/accounts');
const {catalogRoutes}=require('../src/mysql/catalogRoutes');
const catalog=require('../src/mysql/catalog');
const {portfolioRoutes}=require('../src/mysql/portfolio');
const {sqlError}=require('../src/mysql/http');
const root=path.resolve(__dirname,'../..');
const local=path.join(root,'.workflow-tools/mysql-local');
const database='studio_mysql_test_'+crypto.randomBytes(8).toString('hex');
const mediaRoot=path.join(root,'.workflow-tools/mysql-test-media',database);
let admin,server;
let base;
before(async()=>{
  assert.match(database,/^studio_mysql_test_[a-f0-9]{16}$/);
  const state=JSON.parse(fs.readFileSync(path.join(local,'instance.json'),'utf8'));
  assert.equal(state.kind,'studio-project-mysql-local');
  assert.equal(state.root,root);
  const ca=fs.readFileSync(path.join(local,'data/ca.pem'),'utf8');
  admin=await mysql.createConnection({host:'127.0.0.1',port:state.port,user:'root',password:state.rootPassword,ssl:{ca,rejectUnauthorized:true}});
  await admin.query('CREATE DATABASE `'+database+'` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci');
  await admin.changeUser({database});
  await migrations.applyFreshSchema(new db.SqlUnit(admin));
  Object.assign(process.env,{MYSQL_HOST:'127.0.0.1',MYSQL_PORT:String(state.port),MYSQL_DATABASE:database,MYSQL_USER:'root',MYSQL_PASSWORD:state.rootPassword,MYSQL_SSL:'true',MYSQL_SSL_CA:ca,JWT_SECRET:'mysql-foundation-test-secret-32-characters',EMAIL_ENABLED:'false',SEPAY_ENABLED:'false',PORTFOLIO_UPLOAD_DIR:mediaRoot});
  await db.initializeSql();
  const app=express();app.use(express.json());
  const routes=accounts.accountsRoutes();
  app.use('/api/auth',routes.auth);app.use('/api/users',routes.users);app.use('/api/roles',routes.roles);app.use('/api/account-requests',routes.accountRequests);
  const catalogs=catalogRoutes();
  app.use('/api/costume-types',catalogs.types);app.use('/api/costumes',catalogs.costumes);app.use('/api/packages',catalogs.packages);app.use('/api/concepts',catalogs.concepts);app.use('/api/photographers',portfolioRoutes());app.use(sqlError);
  server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));base='http://127.0.0.1:'+server.address().port;
});
after(async()=>{
  if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  await db.closeSql();
  if(admin){assert.match(database,/^studio_mysql_test_[a-f0-9]{16}$/);await admin.query('DROP DATABASE `'+database+'`');await admin.end();}
  const allowed=path.resolve(root,'.workflow-tools/mysql-test-media');
  assert.equal(path.dirname(path.resolve(mediaRoot)),allowed);
  assert.equal(path.basename(mediaRoot),database);
  if(fs.existsSync(mediaRoot))fs.rmSync(mediaRoot,{recursive:true});
});
async function call(route,{token,body,method=body?'POST':'GET'}={}){
  const response=await fetch(base+route,{method,headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},...(body?{body:JSON.stringify(body)}:{})});
  return {status:response.status,body:await response.json()};
}
test('SQL splitter preserves semicolons in quoted values and ignores comments',()=>{
  assert.deepEqual(migrations.splitSql("-- ignored;\nSELECT 'a;b'; /* ignored; */ SELECT `x;y`; SELECT 'it''s;ok';"),["SELECT 'a;b'","SELECT `x;y`","SELECT 'it''s;ok'"]);
  assert.throws(()=>migrations.splitSql("SELECT 'unclosed"));
});
test('ID and money values reject unsafe coercion',()=>{
  assert.equal(db.entityId('18446744073709551615'),'18446744073709551615');assert.throws(()=>db.entityId('18446744073709551616'));
  assert.equal(db.entityId('abcdef0123456789abcdef01'),'abcdef0123456789abcdef01');assert.throws(()=>db.entityId('01'));
  assert.equal(db.integer('900000'),900000);assert.throws(()=>db.integer('9007199254740993'));
    assert.equal(db.integer('900000.00'),900000);assert.throws(()=>db.integer('900000.01'));assert.throws(()=>db.integer('9007199254740993.00'));assert.throws(()=>db.integer('1e3'));
});
test('failed transaction rolls back business changes',async()=>{
  await assert.rejects(db.transaction(async unit=>{await unit.insert('costume_types',{name:'Rolled back',created_at:new Date(),updated_at:new Date()});throw new Error('rollback');}));
  assert.equal(Number((await db.readSql(unit=>unit.one('SELECT COUNT(*) AS n FROM costume_types'))).n),0);
});
test('resource lock serializes concurrent writers without lost increments',async()=>{
  const before=BigInt((await db.readSql(unit=>unit.one('SELECT CAST(version AS CHAR) AS n FROM resource_locks'))).n);
  await Promise.all(Array.from({length:3},()=>db.transaction(async unit=>{await unit.one('SELECT version FROM resource_locks WHERE name=? FOR UPDATE',['studio-resources']);},true)));
  const after=BigInt((await db.readSql(unit=>unit.one('SELECT CAST(version AS CHAR) AS n FROM resource_locks'))).n);
  assert.equal(after-before,3n);
});
test('commit transport errors never rerun work and report an unknown outcome',async()=>{
  const pool=db.sqlPool(),original=pool.getConnection;
  let workCount=0,commitCount=0;
  pool.getConnection=async()=>({query:async()=>{},beginTransaction:async()=>{},commit:async()=>{commitCount++;throw Object.assign(new Error('transport'),{code:'EPIPE'});},rollback:async()=>{},release:()=>{}});
  try{await assert.rejects(db.transaction(async()=>{workCount++;}),e=>e.code==='COMMIT_UNKNOWN');assert.equal(workCount,1);assert.equal(commitCount,1);}finally{pool.getConnection=original;}
});
test('a stalled SQL command destroys its connection instead of waiting forever',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let destroyed=false;
  const unit=new db.SqlUnit({execute:()=>new Promise(()=>{}),destroy:()=>{destroyed=true;}});
  const result=assert.rejects(unit.rows('SELECT 1'),error=>error.code==='SQL_TIMEOUT'&&error.status===503);
  t.mock.timers.tick(30001);
  await result;
  assert.equal(destroyed,true);
});
test('an idle SQL connection is retired and the next request reconnects',async()=>{
  const pool=db.sqlPool().pool,previous=pool.config.idleTimeout;
  pool.config.idleTimeout=25;
  try{
    const first=await db.readSql(unit=>unit.one('SELECT CONNECTION_ID() AS id'));
    await new Promise(resolve=>setTimeout(resolve,1250));
    const second=await db.readSql(unit=>unit.one('SELECT CONNECTION_ID() AS id'));
    assert.notEqual(second.id,first.id);
    assert.equal(Number((await db.readSql(unit=>unit.one('SELECT 1 AS healthy'))).healthy),1);
  }finally{pool.config.idleTimeout=previous;}
});
test('SQL authentication preserves legacy JWT aliases and password hashes',async()=>{
  const registered=await call('/api/auth/register',{body:{username:'mysql.customer',name:'Khách kiểm thử',password:'test-password-123'}});assert.equal(registered.status,201);
  const login=await call('/api/auth/login',{body:{username:'MYSQL.CUSTOMER',password:'test-password-123'}});assert.equal(login.status,200);assert.deepEqual(login.body.data.user.roles,[6]);assert.equal(login.body.data.user.sqlId,undefined);assert.equal(login.body.data.user.password_hash,undefined);
  const id=login.body.data.user._id,legacy='abcdef0123456789abcdef01';
  await db.transaction(unit=>unit.remember('users',legacy,'users',id));
  const oldToken=jwt.sign({id:legacy},process.env.JWT_SECRET);
  const me=await call('/api/auth/me',{token:oldToken});assert.equal(me.status,200);assert.equal(me.body.data.user._id,legacy);
  assert.equal((await call('/api/auth/me',{token:jwt.sign({id:legacy.toUpperCase()},process.env.JWT_SECRET)})).status,200);
  await db.transaction(unit=>unit.update('users','id',id,{is_active:0}));
  assert.equal((await call('/api/auth/me',{token:oldToken})).status,401);
});
test('roles are singular; admin cannot promote or edit superadmin',async()=>{
  const bcrypt=require('bcryptjs');const hash=await bcrypt.hash('test-password-123',12);
  const ids=await db.transaction(async unit=>{
    const add=(username,role_id)=>unit.insert('users',{username,password_hash:hash,role_id,is_active:1,created_at:new Date(),updated_at:new Date()});
    return {admin:await add('mysql.admin',1),superadmin:await add('mysql.root',0)};
  });
  const token=jwt.sign({id:ids.admin},process.env.JWT_SECRET);
  const body={username:'mysql.photo',password:'test-password-123',roles:[1,3],isActive:true};
  assert.equal((await call('/api/users',{token,body})).status,400);
  assert.equal((await call('/api/users',{token,body:{...body,roles:[0]}})).status,403);
  const created=await call('/api/users',{token,body:{...body,roles:[3]}});assert.equal(created.status,201);assert.deepEqual(created.body.data.roles,[3]);
  assert.equal((await call('/api/users/'+ids.superadmin,{token,method:'PUT',body:{username:'mysql.root',roles:[1],isActive:true}})).status,403);
  assert.equal((await call('/api/account-requests',{body:{username:'legacy.staff'}})).status,410);
  const managed=await call('/api/users/photographers/manage',{token});assert.equal(managed.status,200);assert.deepEqual(managed.body.data.find(user=>user.username==='mysql.photo').scheduleStats,{total:0,upcoming:0,completed:0});
});
test('a revoked admin waiting for an account lock cannot commit a privileged write',async()=>{
  const id=await db.transaction(unit=>unit.insert('users',{username:'mysql.revoked',role_id:1,password_hash:'unused-test-hash',is_active:1,created_at:new Date(),updated_at:new Date()}));
  const stale={_id:id,sqlId:id,username:'mysql.revoked',roles:[1],isActive:true};
  const connection=await db.sqlPool().getConnection();await connection.beginTransaction();await connection.execute('SELECT id FROM users WHERE id=? FOR UPDATE',[id]);
  let entering;const entered=new Promise(resolve=>{entering=resolve;});
  const waiting=db.transaction(async unit=>{entering();await accounts.lockActor(unit,stale,[0,1]);await unit.insert('costume_types',{name:'must-not-commit',created_at:new Date(),updated_at:new Date()});});
  const rejected=assert.rejects(waiting,error=>error.status===403);
  try{await entered;await connection.execute('UPDATE users SET is_active=0 WHERE id=?',[id]);await connection.commit();await rejected;}finally{connection.release();}
  assert.equal(Number((await db.readSql(unit=>unit.one("SELECT COUNT(*) AS total FROM costume_types WHERE name='must-not-commit'"))).total),0);
});
test('concept minimum is three Vietnam calendar days, not 72 hours',()=>{
  const now=new Date('2026-12-01T11:00:00Z');
  assert.throws(()=>catalog.conceptRange({durationMinutes:60},'2026-12-03T09:00:00+07:00',now));
  assert.equal(catalog.conceptRange({durationMinutes:60},'2026-12-04T09:00:00+07:00',now).start.toISOString(),'2026-12-04T02:00:00.000Z');
  assert.throws(()=>catalog.conceptRange({durationMinutes:90},'2026-12-04T18:00:00+07:00',now));
  assert.equal(catalog.conceptRange({durationMinutes:60},'2026-12-04T18:00:00+07:00',now).end.toISOString(),'2026-12-04T12:00:00.000Z');
  assert.equal(catalog.conceptRange({durationMinutes:60},'2026-12-02T09:00:00+07:00',now,false).start.toISOString(),'2026-12-02T02:00:00.000Z');
});
test('catalog writes are idempotent, versioned and remain in concepts',async()=>{
  const login=await call('/api/auth/login',{body:{username:'mysql.admin',password:'test-password-123'}}),token=login.body.data.token;
  const input={name:'Chân dung kiểm thử',description:'Test',active:true,price:900000,durationMinutes:60,maxPeople:1,retouchQuota:10,extraPhotoPrice:70000,costumeCount:1,costumeTypes:[]};
  const options={method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token,'Idempotency-Key':'catalog-create-1'},body:JSON.stringify(input)};
  assert.equal((await fetch(base+'/api/concepts/concept',options)).status,200);
  assert.equal((await fetch(base+'/api/concepts/concept',options)).status,200);
  const result=await call('/api/concepts',{token});assert.equal(result.body.data.concepts.length,1);assert.equal(result.body.data.packages.length,1);assert.equal(result.body.data.packages[0].price,900000);
  const row=result.body.data.concepts[0];
  const stale=await fetch(base+'/api/concepts/concept',{...options,headers:{...options.headers,'Idempotency-Key':'catalog-stale-1'},body:JSON.stringify({...input,id:row._id,version:0})});assert.equal(stale.status,409);
  assert.equal((await call('/api/concepts/settings',{token,body:{}})).status,410);
  const oldPackage='abcdef0123456789abcdef02';
  await db.transaction(unit=>unit.remember('concept_details',oldPackage,'concepts',row._id));
  await assert.rejects(db.readSql(unit=>catalog.loadConceptPackage(unit,oldPackage)),e=>e.status===409);
});
test('inventory edit cannot release already committed reservations',async()=>{
  const login=await call('/api/auth/login',{body:{username:'mysql.admin',password:'test-password-123'}}),token=login.body.data.token;
  const input={name:'Áo kiểm thử',gender:'unisex',itemKind:'clothing',isRentalItem:true,rentalDailyPrice:100000,inventory:[{size:'M',condition:'good',quantity:2}]};
  const created=await call('/api/costumes',{token,body:input});assert.equal(created.status,201,JSON.stringify(created.body));
  const id=created.body.data._id;
  await db.transaction(async unit=>{
    const customer=await unit.one("SELECT id FROM users WHERE username='mysql.customer'");
    const order=await unit.insert('orders',{service_type:'rental',client_id:customer.id,created_at:new Date(),updated_at:new Date()});
    await unit.execute("INSERT INTO rental_orders (order_id,status) VALUES (?,'confirmed')",[order]);
    const day=catalog.vietnamDate(new Date());
    await unit.insert('costume_reservations',{order_id:order,costume_id:id,size:'M',quantity:2,receive_date:day,return_date:day,phase:'rental',status:'confirmed'});
  });
  const reduced=await call('/api/costumes/'+id,{token,method:'PUT',body:{inventory:[{size:'M',condition:'good',quantity:1}]}});assert.equal(reduced.status,409);
  const listed=await call('/api/costumes',{token});assert.equal(listed.body.data.find(x=>x._id===id).inventory[0].quantity,2);
});
test('source compatibility migration permits zero finance and staged retouch versions',async()=>{
  await db.transaction(async unit=>{
    const user=await unit.one("SELECT id FROM users WHERE username='mysql.customer'"),concept=await unit.one('SELECT id FROM concepts LIMIT 1');
    const order=await unit.insert('orders',{service_type:'concept',client_id:user.id,created_at:new Date(),updated_at:new Date()});
    await unit.execute("INSERT INTO concept_orders (order_id,concept_id,snapshot,people,start_at,end_at,original_start_at,status,reservation_expires_at,wardrobe_status) VALUES (?,?,'{}',1,'2026-12-20 02:00:00','2026-12-20 03:00:00','2026-12-20 02:00:00','confirmed','2026-12-20 01:00:00','pending')",[order,concept.id]);
    const album=await unit.insert('albums',{order_id:order,service_type:'concept',title:'Test',status:'draft',created_at:new Date(),updated_at:new Date()});
    await unit.insert('album_photos',{album_id:album,version:-1,drive_id:'staged',drive_metadata:'{}',position:0,created_at:new Date(),updated_at:new Date()});
    await assert.rejects(unit.insert('album_photos',{album_id:album,version:-2,drive_id:'invalid',drive_metadata:'{}',position:1,created_at:new Date(),updated_at:new Date()}));
    const revision=await unit.insert('revision_requests',{order_id:order,kind:'paid',status:'awaiting_payment',amount:100,accepted_at:new Date()});
    await unit.insert('revision_items',{revision_id:revision,is_general:true,note:'Điều chỉnh chung',position:0});
    await assert.rejects(unit.insert('revision_items',{revision_id:revision,is_general:false,note:'Missing source',position:1}));
    const category=await unit.insert('finance_categories',{name:'Test',type:'income',created_at:new Date(),updated_at:new Date()});
    await unit.insert('finance_transactions',{category_id:category,type:'income',amount:0,transaction_at:new Date(),created_at:new Date(),updated_at:new Date()});
  });
});
test('portfolio pending snapshots stay immutable and private; approval preserves newer drafts',async()=>{
  const login=await call('/api/auth/login',{body:{username:'mysql.photo',password:'test-password-123'}}),token=login.body.data.token,owner=login.body.data.user._id;
  const adminLogin=await call('/api/auth/login',{body:{username:'mysql.admin',password:'test-password-123'}}),adminToken=adminLogin.body.data.token;
  const initial=await call('/api/photographers/me/portfolio',{token});assert.equal(initial.status,200,JSON.stringify(initial.body));
  const image=await require('sharp')({create:{width:2,height:2,channels:3,background:'white'}}).webp().toBuffer();
  const seeded=await db.transaction(async unit=>{
    const user=await unit.one('SELECT id FROM users WHERE username=?',['mysql.photo']),concept=await unit.one('SELECT id FROM concepts LIMIT 1'),profile=await unit.one('SELECT id FROM photographer_profiles WHERE photographer_id=?',[user.id]);
    await unit.execute('INSERT INTO photographer_concepts(profile_id,concept_id) VALUES (?,?)',[profile.id,concept.id]);
    const content=await unit.insert('photographer_profile_contents',{profile_id:profile.id,revision:0,state:'legacy_published',content:JSON.stringify({bio:'Legacy public',portraitUrl:'https://example.com/legacy.webp'}),updated_at:new Date()});
    await unit.insert('photographer_portfolio_images',{content_id:content,concept_id:concept.id,url:'https://example.com/legacy.webp',permitted:true,position:0});
    await unit.update('photographer_profiles','id',profile.id,{published:true,published_content_id:content,published_revision:0});
    return {concept:concept.id};
  });
  async function save(operation,revision,bio,url,upload=false){
    const form=new FormData();form.append('content',JSON.stringify({revision,content:{bio,portraitUrl:url,portfolio:[{concept:seeded.concept,url,caption:'Test',permitted:true}]}}));
    if(upload)form.append('images',new Blob([image],{type:'image/webp'}),'test.webp');
    const response=await fetch(base+'/api/photographers/me/portfolio'+operation,{method:operation?'POST':'PUT',headers:{Authorization:'Bearer '+token},body:form});return {status:response.status,body:await response.json()};
  }
  const submitted=await save('/publish',0,'Submitted snapshot','upload:0',true);assert.equal(submitted.status,200,JSON.stringify(submitted.body));assert.equal(submitted.body.data.reviewStatus,'pending_review');
  const pending=submitted.body.data,pendingUrl=pending.content.portraitUrl;
  assert.equal((await call('/api/photographers/'+owner+'/portfolio',{token})).body.data.bio,'Legacy public');
  assert.equal((await fetch(base+pendingUrl)).status,404);
  assert.equal((await fetch(base+pendingUrl,{headers:{Authorization:'Bearer '+adminToken}})).status,200);
  assert.equal((await save('/submit',pending.revision,'Retry while pending',pendingUrl)).status,409);
  const draft=await save('',pending.revision,'A newer draft',pendingUrl);assert.equal(draft.status,200,JSON.stringify(draft.body));
  const review=await call('/api/photographers/portfolio-reviews/'+pending.pendingContentId,{token:adminToken});assert.equal(review.status,200);assert.equal(review.body.data.content.bio,'Submitted snapshot');
  assert.equal((await call('/api/photographers/portfolio-reviews/'+pending.pendingContentId+'/approve',{token,body:{expectedRevision:pending.pendingRevision}})).status,403);
  const decisions=await Promise.all([call('/api/photographers/portfolio-reviews/'+pending.pendingContentId+'/approve',{token:adminToken,body:{expectedRevision:pending.pendingRevision}}),call('/api/photographers/portfolio-reviews/'+pending.pendingContentId+'/approve',{token:adminToken,body:{expectedRevision:pending.pendingRevision}})]);
  assert.deepEqual(decisions.map(r=>r.status).sort(),[200,409]);
  const after=await call('/api/photographers/me/portfolio',{token});assert.equal(after.body.data.content.bio,'A newer draft');assert.equal(after.body.data.hasDraft,true);
  assert.equal((await call('/api/photographers/'+owner+'/portfolio',{token})).body.data.bio,'Submitted snapshot');
  assert.equal((await fetch(base+pendingUrl)).status,200);
  const resubmit=await save('/submit',after.body.data.revision,'Rejected snapshot',pendingUrl);assert.equal(resubmit.status,200);
  const reviewId=resubmit.body.data.pendingContentId,expectedRevision=resubmit.body.data.pendingRevision;
  assert.equal((await call('/api/photographers/portfolio-reviews/'+reviewId+'/reject',{token:adminToken,body:{expectedRevision,reviewNote:'  '}})).status,400);
  assert.equal((await call('/api/photographers/portfolio-reviews/'+reviewId+'/reject',{token:adminToken,body:{expectedRevision,reviewNote:'Bổ sung giới thiệu'}})).status,200);
  assert.equal((await call('/api/photographers/'+owner+'/portfolio',{token})).body.data.bio,'Submitted snapshot');
  const ownerFolder=path.join(mediaRoot,owner),beforeFiles=new Set(fs.readdirSync(ownerFolder));
  const originalTransaction=db.transaction;
  db.transaction=async()=>{throw new db.SqlProblem(503,'Commit result unknown','COMMIT_UNKNOWN');};
  try{const uncertain=await save('',resubmit.body.data.revision,'Uncertain upload','upload:0',true);assert.equal(uncertain.status,503);}finally{db.transaction=originalTransaction;}
  const retained=fs.readdirSync(ownerFolder).filter(file=>!beforeFiles.has(file));assert.equal(retained.length,1,'An upload with uncertain commit outcome must remain for reconciliation');
});
test('immutable baseline upgrade is checkpointed and source-field verification catches equal-count drift',async()=>{
  const extra='studio_mysql_test_'+crypto.randomBytes(8).toString('hex');assert.match(extra,/^studio_mysql_test_[a-f0-9]{16}$/);let created=false;
  try{
    await admin.query('CREATE DATABASE `'+extra+'` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci');created=true;await admin.changeUser({database:extra});await admin.query("SET SESSION time_zone='+00:00'");
    const unit=new db.SqlUnit(admin),baseline=migrations.migrationSource('001-initial-schema.sql');assert.equal(baseline.sha256,'3b7a1bdd3aea025e2be197b0a8bbdba47b1d2d137b1890424b71cb51a1994248');for(const statement of baseline.statements)await admin.query(statement);
    await migrations.upgradeEmptyBaseline(unit);await migrations.upgradeEmptyBaseline(unit);
    const {ImportPlan,loadImportPlan,verifyImportPlan,importedRowCount}=require('../src/mysql/importPlan');const plan=new ImportPlan(),now=new Date();
    plan.add('users',{_id:'1234567890abcdef12345678'},'users',{role_id:6,username:'source-case',name:'Tên gốc',password_hash:'hash-preserved',is_active:true,created_at:now,updated_at:now});
    plan.add('projectmetadata',{_id:'source-seed'},'seed_markers',{marker_key:'source-seed',payload:'{"completed":true}',completed_at:now},'',null);
    const managed=['codex:mysql:schema:002','codex:mysql:import:'+'a'.repeat(64)];
    const stray=await unit.insert('finance_categories',{name:'Unexpected pre-existing data',type:'income',created_at:now,updated_at:now});await assert.rejects(loadImportPlan(unit,plan),/non-baseline data/);await unit.execute('DELETE FROM finance_categories WHERE id=?',[stray]);
    await admin.beginTransaction();await loadImportPlan(unit,plan);await assert.rejects(verifyImportPlan(unit,plan),/row count mismatch/);assert.equal((await verifyImportPlan(unit,plan,managed)).verified,true);
    await unit.execute('INSERT INTO seed_markers(marker_key,payload) VALUES (?,?)',[managed[1],'{}']);assert.equal((await verifyImportPlan(unit,plan,managed)).verified,true);assert.equal(await importedRowCount(unit,'seed_markers',managed),1);
    await unit.execute('INSERT INTO seed_markers(marker_key,payload) VALUES (?,?)',['unexpected-marker','{}']);await assert.rejects(verifyImportPlan(unit,plan,managed),/row count mismatch/);await unit.execute('DELETE FROM seed_markers WHERE marker_key=?',['unexpected-marker']);
    await unit.execute('UPDATE users SET name=? WHERE username=?',['TÊN GỐC','source-case']);await assert.rejects(verifyImportPlan(unit,plan,managed),/Source field reconciliation mismatch/);await admin.rollback();
  }finally{if(created){assert.match(extra,/^studio_mysql_test_[a-f0-9]{16}$/);await admin.query('DROP DATABASE `'+extra+'`');}await admin.changeUser({database});}
});
