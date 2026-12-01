import fs from 'node:fs';
import path from 'node:path';
import {gunzipSync} from 'node:zlib';
import {fileURLToPath} from 'node:url';
const root=path.dirname(fileURLToPath(import.meta.url));
const out=path.join(root,'dist');
fs.mkdirSync(out,{recursive:true});
fs.cpSync(path.join(root,'site'),out,{recursive:true});
const chunks=fs.readdirSync(path.join(root,'payload')).filter(n=>/^\d{3}\.b64$/.test(n)).sort();
if(!chunks.length)throw Error('Missing score asset bundle');
const files=JSON.parse(gunzipSync(Buffer.from(chunks.map(n=>fs.readFileSync(path.join(root,'payload',n),'utf8')).join(''),'base64')).toString('utf8'));
const assets=path.join(out,'assets');fs.mkdirSync(assets,{recursive:true});
for(const [name,contents] of Object.entries(files)){
 if(!/^[a-z0-9.-]+$/.test(name)||name==='.'||name==='..')throw Error('Invalid asset name');
 fs.writeFileSync(path.join(assets,name),Buffer.from(contents,'base64'));
}
console.log('Choir practice built: '+Object.keys(files).length+' score assets');
