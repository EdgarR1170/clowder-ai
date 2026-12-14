const fs = require('node:fs'), crypto = require('node:crypto'), zlib = require('node:zlib');
const { join } = require('node:path');
const root=process.argv[2];
async function digest(file, gzip) {
  const stream=fs.createReadStream(file);
  const hash=crypto.createHash('sha256');
  let bytes=0;
  for await (const data of gzip ? stream.pipe(zlib.createGunzip()) : stream) {
    hash.update(data); bytes+=data.length;
  }
  return {bytes,sha256:hash.digest('hex')};
}
(async()=>{
  const dir=join(root,'pr/bundled/archives');
  const names=fs.readdirSync(dir).filter(n=>n.endsWith('.tar'));
  if(names.length!==6)throw Error('expected 6 archives');
  const results=[];
  for(const name of names){
    const a=await digest(join(root,'baseline/bundled/archives',name+'.gz'),true);
    const b=await digest(join(dir,name),false);
    console.log(name,a,b);
    if(a.sha256!==b.sha256)throw Error('different tar streams: '+name);
    results.push({name,...b});
  }
  fs.writeFileSync(join(root,'parity.json'), JSON.stringify(results,null,2));
})().catch(e=>{console.error(e);process.exitCode=1});
