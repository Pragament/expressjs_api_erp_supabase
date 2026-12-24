import {test} from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import {createPinResolver} from '../dist/pin.js';
import {createApp} from '../dist/app.js';
import {createMemoryStore} from '../dist/store.js';
import {registryFrom} from '../dist/schools.js';
import {ApiError} from '../dist/errors.js';
// Synthetic schools and PINs only. The fake service answers like the real one: 200 with a config, or an error as JSON.
const MINUTE=60000,HOUR=60*MINUTE,url='https://alpha.supabase.co',otherUrl='https://beta.supabase.co';
const runtime=project=>({school:{key:new URL(project).hostname,name:'Synthetic',project,schoolId:'',phoneCountry:'IN',publishableKey:'sb_publishable_test'},cloud:{},rpc:{
 classPinLogin:async()=>'synthetic-token',signOut:async()=>{},
 session:async()=>({name:'Synthetic Student',studentId:'a2a2a2a2-aaaa-4aaa-8aaa-aaaaaaaaaaaa',schoolId:'a1a1a1a1-1111-4111-8111-111111111111',expiresAt:Date.now()+HOUR,mustSetPassword:false})}});
function setup(){
 const registry=registryFrom([runtime(url),runtime(otherUrl)]);
 const f={registry,calls:0,time:1_000_000,records:{'111111':url,'222222':otherUrl,'999999':'https://unknown.supabase.co'},fail:null,gate:null,delay:0};
 f.fetcher=async(_url,init)=>{
  f.calls++;if(f.gate)await f.gate;if(f.delay)await new Promise(resolve=>setTimeout(resolve,f.delay));if(f.fail)return f.fail();
  const found=f.records[JSON.parse(init.body).pin];
  return found?Response.json({success:true,config:{url:found,anonKey:'sb_publishable_test'}}):Response.json({error:'Configuration not found'},{status:404});
 };
 f.pins=createPinResolver({config:{pinServiceUrl:'https://pins.example.com'},registry,fetcher:f.fetcher,now:()=>f.time});
 f.key=async(pin,before)=>(await f.pins.resolve(pin,before)).school.project;
 return f;
}
const rejected={status:400,code:'SCHOOL_PIN_REJECTED'},unavailable={status:503,code:'PIN_SERVICE_UNAVAILABLE'};
const errorJson=status=>()=>Response.json({error:'Failed to fetch configuration'},{status});

test('a found PIN is asked once and never expires, also while the PIN service fails',async()=>{
 const f=setup();assert.equal(await f.key('111111'),url);
 f.time+=365*24*HOUR;assert.equal(await f.key('111111'),url);
 f.fail=errorJson(500);assert.equal(await f.key('111111'),url);assert.equal(f.calls,1);
});

test('a new PIN works at once; a deleted one stops when the server restarts',async()=>{
 const f=setup();await f.key('111111');
 delete f.records['111111'];f.records['444444']=url;
 assert.equal(await f.key('444444'),url);assert.equal(await f.key('111111'),url,'kept until a restart');
 const restarted=createPinResolver({config:{pinServiceUrl:'https://pins.example.com'},registry:f.registry,fetcher:f.fetcher});
 await assert.rejects(restarted.resolve('111111'),rejected);assert.equal((await restarted.resolve('444444')).school.project,url);
});

test('at most 1000 found PINs are kept; the oldest goes first',async()=>{
 const f=setup();for(let i=0;i<=1000;i++){f.records[`p${i}`]=url;await f.key(`p${i}`);}
 assert.equal(f.calls,1001);await f.key('p1');await f.key('p1000');assert.equal(f.calls,1001,'still kept');
 await f.key('p0');assert.equal(f.calls,1002,'the oldest was dropped and is asked again');
});

test('a wrong PIN is remembered for 5 minutes, then a newly registered one works',async()=>{
 const f=setup();await assert.rejects(f.key('333333'),rejected);await assert.rejects(f.key('999999'),rejected);assert.equal(f.calls,2);
 f.records['333333']=url;f.time+=5*MINUTE-1;await assert.rejects(f.key('333333'),rejected);await assert.rejects(f.key('999999'),rejected);assert.equal(f.calls,2);
 f.time+=1;assert.equal(await f.key('333333'),url);assert.equal(f.calls,3);
});

test('many wrong PINs do not push out a confirmed one',async()=>{
 const f=setup();await f.key('111111');
 for(let i=0;i<1100;i++)await assert.rejects(f.key(`x${i}`),rejected);
 const before=f.calls;assert.equal(await f.key('111111'),url);assert.equal(f.calls,before);
});

test('simultaneous lookups of one PIN share one call, for right, wrong and failed answers',async()=>{
 const f=setup();
 const together=async pin=>{let open;f.gate=new Promise(resolve=>{open=resolve;});const all=Promise.allSettled(Array.from({length:30},()=>f.key(pin)));open();return all;};
 assert.ok((await together('111111')).every(r=>r.value===url));assert.equal(f.calls,1);
 assert.ok((await together('333333')).every(r=>r.reason.code===rejected.code));assert.equal(f.calls,2);
 f.fail=errorJson(500);assert.ok((await together('222222')).every(r=>r.reason.code===unavailable.code));assert.equal(f.calls,3);
 f.fail=null;assert.equal(await f.key('222222'),otherUrl,'a failure is not remembered');
});

test('different PINs at the same moment get their own schools',async()=>{
 const f=setup();assert.deepEqual(await Promise.all(['111111','222222','111111'].map(pin=>f.key(pin))),[url,otherUrl,url]);assert.equal(f.calls,2);
});

test('one network over its limit does not block another waiting for the same PIN',async()=>{
 const f=setup();const over=async()=>{throw new ApiError(429,'TOO_MANY_ATTEMPTS','Wait');};
 const [blocked,allowed]=await Promise.allSettled([f.key('111111',over),f.key('111111')]);
 assert.equal(blocked.reason.status,429);assert.equal(allowed.value,url);assert.equal(f.calls,1);
});

test('a PIN service failure is never reported as a wrong PIN',async()=>{
 const failures={'500 with JSON':errorJson(500),'429 with JSON':errorJson(429),'503 page':()=>new Response('<html>waking up</html>',{status:503}),'404 page':()=>new Response('Not Found',{status:404}),'200 page':()=>new Response('<html></html>'),'JSON null':()=>Response.json(null),'no connection':()=>{throw new TypeError('fetch failed');}};
 for(const [name,fail] of Object.entries(failures)){const f=setup();f.fail=fail;await assert.rejects(f.key('111111'),unavailable,name);f.fail=null;assert.equal(await f.key('111111'),url,name);}
});

// The same through the real app: 30 students behind one school network.
function appFixture(){
 const f=setup(),origin='https://htmlstudio.technikh.com';
 const config={production:false,multiSchool:true,origins:[origin],schools:f.registry.all().map(r=>r.school),encryptionKey:Buffer.alloc(32,1),sessionMs:HOUR,trustProxy:0,apps:{}};
 const app=createApp({config,store:createMemoryStore(),schools:f.registry,pins:f.pins});
 f.listen=async run=>{const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));try{await run(server);}finally{await new Promise(resolve=>server.close(resolve));}};
 f.login=(server,pin,n=0)=>request(server).post('/api/auth/login').set('Origin',origin).send({admission:`TEST-${n}`,phone:'+919000000001',classPin:'123456',pin});
 return f;
}
const statuses=async list=>(await Promise.all(list)).map(r=>r.status);

test('a class of 30 signing in together makes one PIN call and nobody is blocked',async()=>{
 const f=appFixture();f.delay=300;await f.listen(async server=>{
  const all=()=>statuses(Array.from({length:30},(_,n)=>f.login(server,'111111',n)));
  assert.deepEqual(await all(),Array(30).fill(200));assert.equal(f.calls,1);
  f.time+=30*24*HOUR;assert.deepEqual(await all(),Array(30).fill(200));assert.equal(f.calls,1);
 });
});

test('guessing is still limited: 10 different PINs, then 429, even when sent together',async()=>{
 const f=appFixture();await f.listen(async server=>{
  const got=await statuses(Array.from({length:20},(_,n)=>f.login(server,`4444${n}`)));
  assert.equal(got.filter(s=>s===400).length,10);assert.equal(got.filter(s=>s===429).length,10);assert.equal(f.calls,10);
  assert.equal((await f.login(server,'111111')).status,429);
 });
});

test('students see the service message, not "wrong PIN", when the PIN service returns an error',async()=>{
 const f=appFixture();await f.listen(async server=>{
  f.fail=errorJson(500);const r=await f.login(server,'111111');
  assert.equal(r.status,503);assert.equal(r.body.error.code,'PIN_SERVICE_UNAVAILABLE');assert.match(r.body.error.message,/Your PIN may be correct/);
 });
});
