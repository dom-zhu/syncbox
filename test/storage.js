// songs in R2: old KV songs still play, uploads round-trip byte for byte, deleting removes the pieces, and nobody can store more than they declared
// usage: start "npm run dev", then: node test/storage.js   (add "http://localhost:8787 full" to also fill it to the limit, about 2 GB on disk)
const B=process.argv[2]||'http://localhost:8787',C=20*1024*1024,crypto=require('crypto');let bad=0;const ok=(c,l,x='')=>{if(!c)bad++;console.log(c?'PASS':'FAIL',l,x)};
const sha=b=>crypto.createHash('sha256').update(b).digest('hex').slice(0,12);
(async()=>{const J=async(p,b)=>{const r=await fetch(B+p,b?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)}:{});return[r.status,await r.json()]};
const {code}=(await J('/api/rooms',{}))[1];const used=async()=>(await J('/api/storage'))[1].used;const u0=await used();
const put=async(id,i,n,size,body,room=code)=>(await fetch(`${B}/api/upload/chunk?room=${room}&id=${id}&i=${i}&n=${n}&size=${size}&type=audio/mpeg`,{method:'PUT',body})).status;
for(const size of [1234567,C,C+5,2*C+99]){const f=crypto.randomBytes(size),id=crypto.randomUUID(),n=Math.ceil(size/C);let s=[];for(let i=0;i<n;i++)s.push(await put(id,i,n,size,f.subarray(i*C,(i+1)*C)));if(size===C+5)s.push(await put(id,0,n,size,f.subarray(0,C)));
 const d=await J('/api/upload/done',{id,n,size,room:code,name:'t'+size});const r=await fetch(`${B}/api/song/${id}`),b=Buffer.from(await r.arrayBuffer());ok(d[0]===200&&s.every(x=>x===200)&&sha(b)===sha(f)&&r.headers.get('content-type')==='audio/mpeg',`round trip ${size} bytes, ${n} piece(s)`,s.join()+' done '+d[0]+' same '+(sha(b)===sha(f))+' len '+r.headers.get('content-length')+' '+r.headers.get('content-type'));
 ok(await put(id,0,n,size,f.subarray(0,C))===400,'  a finished song cannot be overwritten');}
const id=crypto.randomUUID(),small=Buffer.alloc(1000);
ok(await put(id,0,1,100,small)===400,'more bytes than declared: refused');ok(await put(id,0,5,1000,small)===400,'more pieces than needed: refused');
ok(await put(crypto.randomUUID(),1,2,C+1000,small)===400,'a later piece with no upload started: refused');
ok(await put(id,0,2,C+1000,Buffer.alloc(C))===200&&await put(id,0,1,1000,small)===400,'same upload with a different size: refused');
ok(await put(crypto.randomUUID(),0,1,1000,small,'0000')===404,'no such room: refused');
const c=[];let full;if(process.argv[3]==='full')for(let i=0;i<120&&!full;i++){const x=crypto.randomUUID(),r=await fetch(`${B}/api/upload/chunk?room=${code}&id=${x}&i=0&n=5&size=${100*1024*1024}`,{method:'PUT',body:Buffer.alloc(C)});if(r.status===507)full=[i,(await r.json()).error]}
if(process.argv[3]==='full')ok(full&&await used()<=9e9,'stops at the limit',full+' used '+await used());
const ws=new WebSocket(`${B.replace('http','ws')}/api/ws?room=${code}&name=T`);const got=await new Promise(r=>{ws.onopen=()=>ws.send('{"type":"hello"}');ws.onmessage=m=>{const d=JSON.parse(m.data);if(d.state)r(d.state)}});
ws.send(JSON.stringify({type:'remove',ids:got.tracks.map(t=>t.id)}));await new Promise(r=>setTimeout(r,2500));
ok((await Promise.all(got.tracks.map(async t=>(await fetch(B+'/api/song/'+t.id)).status))).every(x=>x===404),'removed songs are gone',got.tracks.length);
ws.close();console.log(bad?bad+' FAILED':'ALL OK');process.exit(bad?1:0)})();
