import {test} from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import {createPinResolver} from '../dist/pin.js';
import {createApp} from '../dist/app.js';
import {createMemoryStore} from '../dist/store.js';
import {createSchoolRegistry} from '../dist/schools.js';
import {createStudentSso} from '../client/student-sso.js';
// Synthetic schools, PINs and students only. Each fake Supabase project accepts one class PIN and its own key.
const origin='https://htmlstudio.technikh.com',HOUR=3600000;
const alpha={project:'https://alpha.supabase.co',key:'sb_publishable_alpha',pin:'111111',classPin:'100001'},beta={project:'https://beta.supabase.co',key:'sb_publishable_beta',pin:'222222',classPin:'200002'};
const other='https://attacker.supabase.co';
function setup({schools=[alpha,beta]}={}){
 const f={pinCalls:0,projects:[],pinDown:false,records:{[alpha.pin]:alpha.project,[beta.pin]:beta.project}};
 const config={production:false,multiSchool:true,origins:[origin],pinServiceUrl:'https://pins.example.com',encryptionKey:Buffer.alloc(32,1),sessionMs:HOUR,trustProxy:0,apps:{},
  schools:schools.map(s=>({key:new URL(s.project).hostname,name:s===alpha?'Alpha':'Beta',project:s.project,schoolId:'',phoneCountry:'IN',publishableKey:s.key}))};
 const supabase=async(url,init)=>{
  const {origin:project,pathname}=new URL(url),name=pathname.split('/').pop(),args=JSON.parse(init.body);f.projects.push(project);
  const school=[alpha,beta].find(s=>s.project===project);assert.ok(school,`contacted ${project}`);assert.equal(init.headers.apikey,school.key,'always the key from schools.json');
  if(name==='verify_student_class_pin'||name==='set_student_password')return Response.json(args.class_pin===school.classPin?{success:true,token:`token-${school.pin}`}:{success:false});
  if(name==='student_session')return Response.json({name:'Synthetic Student',student_id:'a2a2a2a2-aaaa-4aaa-8aaa-aaaaaaaaaaaa',school_id:'a1a1a1a1-1111-4111-8111-111111111111',expires_at:new Date(Date.now()+HOUR).toISOString()});
  return Response.json(null);
 };
 const pinService=async(_url,init)=>{f.pinCalls++;if(f.pinDown)return Response.json({error:'Failed to fetch configuration'},{status:500});const url=f.records[JSON.parse(init.body).pin];return url?Response.json({success:true,config:{url,anonKey:'sb_publishable_from_pin_record'}}):Response.json({error:'not found'},{status:404});};
 f.restart=()=>{const registry=createSchoolRegistry({config,poolFor:()=>{throw new Error('no database here');},fetcher:supabase});f.app=createApp({config,store:createMemoryStore(),schools:registry,pins:createPinResolver({config,registry,fetcher:pinService})});};
 f.restart();
 f.login=(body={},path='/api/auth/login')=>request(f.app).post(path).set('Origin',origin).send({admission:'TEST-001',phone:'+919000000001',classPin:alpha.classPin,pin:alpha.pin,...body});
 return f;
}

test('sign-in returns the school address, and sending it back needs no PIN call, also after a restart or while the PIN service fails',async()=>{
 const f=setup(),first=await f.login();assert.equal(first.status,200);assert.deepEqual(first.body.school,{name:'Alpha',url:alpha.project});assert.equal(f.pinCalls,1);
 f.restart();f.pinDown=true;
 const again=await f.login({school:first.body.school.url});assert.equal(again.status,200);assert.equal(again.body.student.name,'Synthetic Student');assert.equal(f.pinCalls,1);
 const password=await f.login({school:first.body.school.url,newPassword:'a-long-password'},'/api/auth/password');assert.equal(password.status,200);assert.equal(f.pinCalls,1);
 assert.equal((await f.login()).status,503,'without the address the PIN service is needed');
});

test('an address that is not in schools.json is never contacted; the PIN decides',async()=>{
 const f=setup();
 for(const school of [other,`${alpha.project}/`,'https://alpha.supabase.co.attacker.com','http://alpha.supabase.co','',' ',null,{url:alpha.project},[alpha.project],7,'x'.repeat(3000)]){
  const r=await f.login({school});assert.equal(r.status,200,JSON.stringify(school)?.slice(0,60));assert.equal(r.body.school.url,alpha.project);
 }
 assert.deepEqual([...new Set(f.projects)],[alpha.project]);assert.equal(f.pinCalls,1);
 assert.equal((await f.login({pin:'999999',school:other})).body.error.code,'SCHOOL_PIN_REJECTED');
});

test('the address only picks the school: the student still needs that school’s own details, and a PIN is still required',async()=>{
 const f=setup();
 assert.equal((await f.login({school:beta.project})).status,401,'Alpha class PIN does not open Beta');
 assert.equal((await f.login({school:alpha.project,classPin:'000000'})).status,401);
 const noPin=await f.login({school:alpha.project,pin:undefined});assert.equal(noPin.status,400);assert.equal(noPin.body.error.code,'PIN_REQUIRED');
});

test('a school removed from schools.json stops at once, even for a device that saved its address',async()=>{
 const f=setup({schools:[beta]}),r=await f.login({school:alpha.project});assert.equal(r.status,400);assert.equal(r.body.error.code,'SCHOOL_PIN_REJECTED');assert.deepEqual(f.projects,[]);
});

// The shared browser client against the same server, with a stand-in for the browser's storage.
function device(f){
 const data=new Map(),sent=[];globalThis.localStorage={getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,String(v)),removeItem:k=>data.delete(k)};
 const fetcher=async(url,init)=>{const body=JSON.parse(init.body);sent.push(body);const r=await request(f.app).post(new URL(url).pathname).set('Origin',origin).send(body);return Response.json(r.body,{status:r.status});};
 return {data,sent,client:()=>createStudentSso({baseUrl:'http://localhost:3001',appId:'librarytracker',fetcher})};
}
const student=school=>({admission:'TEST-001',phone:'+919000000001',classPin:school.classPin,pin:school.pin});

test('the client saves the address at the first sign-in and sends it from then on, with no expiry',async()=>{
 const f=setup(),d=device(f);await d.client().loginWithClassPin(student(alpha));assert.equal('school' in d.sent[0],false);assert.equal(f.pinCalls,1);
 const stored=[...d.data.values()].join();assert.match(stored,/alpha\.supabase\.co/);assert.doesNotMatch(stored,/111111|100001|9000000001|TEST-001|sb_publishable/,'no PIN, key or student detail is stored');
 for(let i=0;i<5;i++){f.restart();await d.client().loginWithClassPin(student(alpha));}
 assert.equal(f.pinCalls,1,'five sign-ins after five restarts');assert.ok(d.sent.slice(1).every(b=>b.school===alpha.project));
});

test('another PIN on the same device is looked up, never sent with the old address',async()=>{
 const f=setup(),d=device(f);await d.client().loginWithClassPin(student(alpha));await d.client().loginWithClassPin(student(beta));
 assert.equal('school' in d.sent[1],false);assert.equal(f.pinCalls,2);assert.equal(f.projects.at(-1),beta.project);
 await d.client().loginWithClassPin({...student(beta),pin:` ${beta.pin} `});assert.equal(d.sent[2].school,beta.project);assert.equal(f.pinCalls,2);
});

test('a failed sign-in saves nothing, and the client works without browser storage',async()=>{
 const f=setup(),d=device(f);await assert.rejects(d.client().loginWithClassPin({...student(alpha),classPin:'000000'}));assert.equal(d.data.size,0);
 globalThis.localStorage={getItem(){throw new Error('blocked');},setItem(){throw new Error('blocked');}};
 assert.equal((await d.client().loginWithClassPin(student(alpha))).student.name,'Synthetic Student');
});
