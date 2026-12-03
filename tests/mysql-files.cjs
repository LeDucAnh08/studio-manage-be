const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
require('ts-node/register/transpile-only');
const {captureFileManifest,verifyFileManifest,approvedMissingMedia}=require('../src/mysql/fileManifest');
const root=path.resolve(__dirname,'../..'),directory=path.join(root,'.workflow-tools/mysql-file-tests',crypto.randomBytes(8).toString('hex'));
test('source file manifests preserve content and reject missing, changed or traversing media',()=>{
  const delivery=path.join(directory,'delivery'),packages=path.join(directory,'packages'),portfolio=path.join(directory,'portfolio'),output=path.join(directory,'manifest');
  const photo='abcdefabcdefabcdefabcdef',owner='1234567890abcdef12345678',file='12345678-1234-1234-1234-123456789012.webp';
  try{
    for(const folder of [delivery,packages,path.join(portfolio,owner)])fs.mkdirSync(folder,{recursive:true});
    fs.writeFileSync(path.join(delivery,photo+'.jpg'),'immutable jpg bytes');fs.writeFileSync(path.join(delivery,photo+'-thumb.webp'),'thumbnail');fs.writeFileSync(path.join(packages,file),'package');fs.writeFileSync(path.join(portfolio,owner,file),'portrait');
    const snapshot={sourceFingerprint:'source-test',collections:{photos:[{_id:photo,kind:'yearbook_upload',publishedVersions:[1]}],photographerprofiles:[{portraitUrl:'/api/photographers/'+owner+'/portfolio-media/'+file,portfolio:[{url:'https://example.test/kept-reference.webp'}]}],package_details:[{_id:'detail',gallery:[{id:file}]}]}};
    const report=captureFileManifest(snapshot,'snapshot-test',root,{PRIVATE_DELIVERY_DIR:delivery,UPLOAD_DIR:packages,PORTFOLIO_UPLOAD_DIR:portfolio},output);assert.equal(report.files,4);assert.equal(report.missing,0);assert.equal(report.externalReferences,1);assert.equal(verifyFileManifest(report.file,'snapshot-test').verified,true);
    fs.writeFileSync(path.join(delivery,photo+'.jpg'),'changed jpg bytes');assert.throws(()=>verifyFileManifest(report.file,'snapshot-test'),/changed/);
    fs.unlinkSync(path.join(packages,file));const missing=captureFileManifest(snapshot,'snapshot-test',root,{PRIVATE_DELIVERY_DIR:delivery,UPLOAD_DIR:packages,PORTFOLIO_UPLOAD_DIR:portfolio},output);assert.equal(missing.missing,1);assert.throws(()=>verifyFileManifest(missing.file,'snapshot-test'),/missing files/);
    const decision={missingMedia:{sourceFingerprint:snapshot.sourceFingerprint,resolution:'preserve_source_reference_and_report_missing',files:[{source:'package_details:detail',file:path.join(packages,file)}]}};
    const approved=approvedMissingMedia(decision,snapshot.sourceFingerprint);assert.equal(verifyFileManifest(missing.file,'snapshot-test',approved).approvedMissing,1);
    assert.throws(()=>approvedMissingMedia(decision,'different-source'),/does not match/);
    fs.unlinkSync(path.join(portfolio,owner,file));const extraMissing=captureFileManifest(snapshot,'snapshot-test',root,{PRIVATE_DELIVERY_DIR:delivery,UPLOAD_DIR:packages,PORTFOLIO_UPLOAD_DIR:portfolio},output);assert.throws(()=>verifyFileManifest(extraMissing.file,'snapshot-test',approved),/unapproved missing/);
    snapshot.collections.package_details[0].gallery[0].id='../secret';assert.throws(()=>captureFileManifest(snapshot,'snapshot-test',root,{PRIVATE_DELIVERY_DIR:delivery,UPLOAD_DIR:packages,PORTFOLIO_UPLOAD_DIR:portfolio},output),/Unexpected package media/);
  }finally{assert.equal(path.dirname(directory),path.join(root,'.workflow-tools/mysql-file-tests'));fs.rmSync(directory,{recursive:true,force:true});}
});
