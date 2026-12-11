const {test,before,after}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const mysql=require('mysql2/promise');
require('ts-node/register/transpile-only');
const db=require('../src/mysql/database');
const {applyFreshSchema}=require('../src/mysql/migrations');
const {ImportPlan,loadImportPlan}=require('../src/mysql/importPlan');
const {addAlbumImport}=require('../src/mysql/albumImport');
const {addMoneyImport}=require('../src/mysql/moneyImport');
const {resolveRevision}=require('../src/mysql/albumStore');
const root=path.resolve(__dirname,'../..'),database='studio_mysql_test_'+crypto.randomBytes(8).toString('hex');
let connection,unit;
before(async()=>{const state=JSON.parse(fs.readFileSync(path.join(root,'.workflow-tools/mysql-local/instance.json'),'utf8'));assert.equal(state.kind,'studio-project-mysql-local');assert.equal(state.root,root);const ca=fs.readFileSync(path.join(root,'.workflow-tools/mysql-local/data/ca.pem'),'utf8');connection=await mysql.createConnection({host:'127.0.0.1',port:state.port,user:'root',password:state.rootPassword,ssl:{ca,rejectUnauthorized:true}});assert.match(database,/^studio_mysql_test_[a-f0-9]{16}$/);await connection.query('CREATE DATABASE `'+database+'` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci');await connection.changeUser({database});unit=new db.SqlUnit(connection);await applyFreshSchema(unit);});
after(async()=>{if(connection){assert.match(database,/^studio_mysql_test_[a-f0-9]{16}$/);await connection.query('DROP DATABASE `'+database+'`');await connection.end();}});
const oid=n=>Number(n).toString(16).padStart(24,'0');
const at=new Date('2026-11-01T00:00:00Z');
function fixture(){
  const plan=new ImportPlan();
  const user=plan.add('users',{_id:oid(1)},'users',{username:'import.owner',role_id:6,password_hash:'unused-fixture-hash',is_active:true,created_at:at,updated_at:at});
  const concept=plan.add('concepts',{_id:oid(2)},'concepts',{name:'Import concept',price:1000,duration_minutes:60,max_people:1,retouch_quota:2,extra_photo_price:100,created_at:at,updated_at:at});
  const order=plan.add('conceptorders',{_id:oid(3)},'orders',{service_type:'concept',client_id:user,created_at:at,updated_at:at});
  plan.add('conceptorders',{_id:oid(3)},'concept_orders',{order_id:order,concept_id:concept,snapshot:'{}',people:1,start_at:at,end_at:new Date(+at+3600000),original_start_at:at,status:'shot',reservation_expires_at:at,wardrobe_status:'pending'},'','order_id');
  const drive=(id,version,name)=>({_id:oid(id),album:oid(4),kind:'concept_drive',deliveryVersion:version,drive:{id:'drive-'+id+'123456789',name,mimeType:'image/jpeg',version:'4',checksum:'current-source-checksum',folderId:'folder123456789'},order:0,available:true,selected:version===0,note:'current note',createdAt:at,updatedAt:at});
  const uuid='82a5d805-26a5-4053-a750-e929ba0aadad',paidId='ee2bdd22-5719-4263-a8ef-0fca3566f8d6';
  const snapshot={format:'studio-mongo-snapshot/v1',capturedAt:at.toISOString(),database:'fixture',sourceFingerprint:'fixture',collections:{
    albums:[{_id:oid(4),service:'concept',order:oid(3),title:'Imported',status:'delivered',version:9,limit:2,selectionRound:1,extraAmount:0,deliveryVersion:1,allowDownload:true,folders:['https://drive.google.com/drive/folders/folder123456789'],selections:[{round:1,at,extra:0,photos:[{photoId:oid(5),driveId:'drive-5123456789',name:'captured-original.jpg',note:'immutable captured note',checksum:'captured-checksum'}]}],deliveries:[{version:1,at,source:'local'}],feedbackRounds:[{id:uuid,round:1,version:1,at,items:[{photoId:oid(7),note:'Drive revision',resolved:false},{photoId:oid(8),note:'Local revision',resolved:true},{photoId:'general',note:'General',resolved:false}]}],paidRequests:[{id:paidId,version:1,at,status:'awaiting_payment',amount:100,terms:'Captured terms',reference:'REVISIONREFERENCE',acceptedAt:at,items:[{photoId:'general',note:'Paid request',resolved:false}]}],commands:[{key:'imported-command-0001',fingerprint:'captured-fingerprint'}],createdAt:at,updatedAt:at}],
    photos:[drive(5,0,'current-original.jpg'),drive(6,-1,'staged.jpg'),drive(7,1,'retouched.jpg'),{_id:oid(8),album:oid(4),kind:'concept_upload',order:oid(3),originalPhotoId:oid(5),uploadedBy:oid(1),uploadKey:'fixture-upload-key',sha256:'a'.repeat(64),name:'local.jpg',width:2,height:2,bytes:100,publishedVersions:[1],createdAt:at,updatedAt:at}],
    conceptorders:[{_id:oid(3),paymentRequests:[{_id:oid(9),kind:'revision',reference:'REVISIONREFERENCE',amount:100,status:'pending',createdAt:at,expiresAt:new Date(+at+86400000)}],payments:[]}],bookingworkflows:[],bookings:[],rentalorders:[],feedbacks:[],bookingalbumselections:[]}};
  return {plan,snapshot,uuid,paidId};
}
test('normalized album import preserves aliases, original snapshots, version -1 and typed revision/payment links',async()=>{
  const {plan,snapshot,uuid,paidId}=fixture();addAlbumImport(plan,snapshot);addMoneyImport(plan,snapshot);const rows=plan.ordered();assert.equal(rows.filter(r=>r.table==='album_photos').length,3);assert.equal(rows.filter(r=>r.table==='revision_items').length,4);
  await connection.beginTransaction();try{await loadImportPlan(unit,plan);await connection.commit();}catch(error){await connection.rollback();throw error;}
  const order=await unit.resolve('orders',oid(3));const revision=await resolveRevision(unit,uuid,order);assert.equal(await unit.external('revision_requests',revision),uuid);const paid=await unit.one('SELECT * FROM revision_requests WHERE id=?',[await resolveRevision(unit,paidId,order)]);assert.ok(paid.payment_request_id);assert.equal(paid.status,'awaiting_payment');
  const selection=await unit.one('SELECT * FROM album_selections');assert.equal(selection.name_snapshot,'captured-original.jpg');assert.equal(selection.note,'immutable captured note');assert.equal(selection.checksum_snapshot,'captured-checksum');assert.equal((await unit.one('SELECT version FROM album_photos WHERE version=-1')).version,-1);
  const items=await unit.rows('SELECT * FROM revision_items WHERE revision_id=? ORDER BY position',[revision]);assert.ok(items[0].album_photo_id);assert.ok(items[1].uploaded_file_id);assert.equal(items[2].is_general,1);assert.equal(items[0].resolved,0);assert.equal(items[1].resolved,1);
  const upload=await unit.resolve('uploaded_delivery_files',oid(8));assert.equal(await unit.external('uploaded_delivery_files',upload),oid(8));assert.equal((await unit.one('SELECT source FROM deliveries')).source,'local');const command=await unit.one("SELECT * FROM command_receipts WHERE scope='concept_album'");assert.equal(command.dedupe_key,oid(3)+':imported-command-0001');assert.equal(command.fingerprint,'captured-fingerprint');
});
test('import rejects cross-order photos and missing historical publication instead of inventing source state',()=>{
  let f=fixture();f.snapshot.collections.photos[3].order=oid(999);assert.throws(()=>addAlbumImport(f.plan,f.snapshot),/crosses order/);
  f=fixture();f.snapshot.collections.albums[0].deliveries=[];assert.throws(()=>addAlbumImport(f.plan,f.snapshot),/missing from immutable delivery/);
  f=fixture();f.snapshot.collections.albums[0].feedbackRounds[0].items[0].photoId=oid(6);assert.throws(()=>addAlbumImport(f.plan,f.snapshot),/different immutable delivery/);
});
