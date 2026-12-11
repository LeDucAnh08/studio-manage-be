const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const path=require('node:path');
const sharp=require('sharp');
require('ts-node/register/transpile-only');
const transport=require('../src/mysql/albumTransport');
test('SQL album Drive transport accepts only validated folder IDs and frozen image bytes',async()=>{
  assert.deepEqual(transport.parseDriveFolder('https://drive.google.com/drive/folders/folder123456789?resourcekey=key123456789'),{id:'folder123456789',resourceKey:'key123456789'});
  for(const url of ['http://drive.google.com/drive/folders/folder123456789','https://evil.example/drive/folders/folder123456789','file:///etc/passwd','https://drive.google.com/drive/folders/x']) assert.throws(()=>transport.parseDriveFolder(url));
  const bytes=await sharp({create:{width:2,height:2,channels:3,background:'#abcdef'}}).jpeg().toBuffer();
  const image={id:'photo123456789',resourceKey:'key123456789',name:'original.jpg',mimeType:'image/jpeg',version:'1',checksum:crypto.createHash('md5').update(bytes).digest('hex'),size:bytes.length,width:2,height:2,folderId:'folder123456789'};
  const oldFetch=global.fetch,oldKey=process.env.GOOGLE_DRIVE_API_KEY;process.env.GOOGLE_DRIVE_API_KEY='isolated-test-only';
  let changed=false,forbidden=false,corrupt=false;const requests=[];
  global.fetch=async(url,options)=>{requests.push({url:String(url),options});const parsed=new URL(url);if(parsed.hostname==='lh3.googleusercontent.com')return new Response(bytes,{headers:{'Content-Type':'image/jpeg'}});return parsed.searchParams.get('alt')==='media' ? new Response(corrupt ? Buffer.from('corrupt') : bytes) : Response.json({id:image.id,name:image.name,mimeType:image.mimeType,version:'1',md5Checksum:changed ? 'different' : image.checksum,size:String(bytes.length),thumbnailLink:'https://lh3.googleusercontent.com/drive-storage/mock=s220',capabilities:{canDownload:!forbidden}});};
  try{
    const found=await transport.readDriveImage(image,false);assert.equal(found.type,'image/jpeg');assert.deepEqual(found.bytes,bytes);assert.equal(requests.length,2);assert.equal(requests[0].options.redirect,'error');assert.equal(requests[0].options.headers['X-Goog-Drive-Resource-Keys'],image.id+'/'+image.resourceKey);
    const thumb=await transport.readDriveImage(image,true);assert.equal(thumb.type,'image/jpeg');assert.equal(requests[3].url,'https://lh3.googleusercontent.com/drive-storage/mock=s640');
    changed=true;await assert.rejects(transport.readDriveImage(image,false),e=>e.status===409);changed=false;
    forbidden=true;await assert.rejects(transport.readDriveImage(image,false),e=>e.status===409);forbidden=false;
    corrupt=true;await assert.rejects(transport.readDriveImage(image,false),e=>e.status===409);
  }finally{global.fetch=oldFetch;if(oldKey===undefined) delete process.env.GOOGLE_DRIVE_API_KEY;else process.env.GOOGLE_DRIVE_API_KEY=oldKey;}
});
test('private delivery IDs cannot traverse paths; configured public roots are rejected',()=>{
  const old=process.env.PRIVATE_DELIVERY_DIR;
  try{delete process.env.PRIVATE_DELIVERY_DIR;assert.ok(transport.deliveryFile('123').endsWith(path.join('private-delivery','123.jpg')));assert.ok(transport.deliveryFile('abcdef0123456789abcdef01',true).endsWith('abcdef0123456789abcdef01-thumb.webp'));for(const id of ['../123','1/../../x','123.jpg','0','-1']) assert.throws(()=>transport.deliveryFile(id));process.env.PRIVATE_DELIVERY_DIR=path.resolve(__dirname,'../../frontend/public/photos');assert.throws(()=>transport.deliveryDirectory());}finally{if(old===undefined) delete process.env.PRIVATE_DELIVERY_DIR;else process.env.PRIVATE_DELIVERY_DIR=old;}
});
