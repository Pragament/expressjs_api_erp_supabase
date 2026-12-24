import {test} from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import {PGlite} from '@electric-sql/pglite';
import {readFile,writeFile,mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {env,document} from './fixtures.js';
import {readConfig} from '../dist/config.js';
import {createStore} from '../dist/store.js';
import {createSchoolRegistry} from '../dist/schools.js';
import {createPinResolver} from '../dist/pin.js';
import {createApp} from '../dist/app.js';
// Two synthetic schools in two synthetic Supabase projects. Both have admission "00123" with different phones and student UUIDs.
const alpha={key:'alpha.supabase.co',url:'https://alpha.supabase.co',schoolId:'a1a1a1a1-1111-4111-8111-111111111111',student:'a2a2a2a2-aaaa-4aaa-8aaa-aaaaaaaaaaaa',phone:'+12079460018',pin:'1111'};
const beta={key:'beta.supabase.co',url:'https://beta.supabase.co',schoolId:'b1b1b1b1-2222-4222-8222-222222222222',student:'b2b2b2b2-bbbb-4bbb-8bbb-bbbbbbbbbbbb',phone:'+12079460019',pin:'2222'};
const origin='https://htmlstudio.technikh.com',id='33333333-3333-4333-8333-333333333333';
const sql=name=>readFile(new URL(`../sql/${name}`,import.meta.url),'utf8');
async function schoolDb(school){
 const db=new PGlite();
 await db.exec(`create role anon;create role authenticated;
 create table public.schools(id uuid primary key);
 create table public.students(id uuid not null unique,school_id uuid not null references public.schools(id),admission_number text primary key,name text not null,phone text,status text not null default 'active',unique(school_id,admission_number));
 alter table public.students enable row level security;revoke all on public.students from public,anon,authenticated;
 create function public.choice_student_identity(text,text) returns jsonb language sql as $$select '{}'::jsonb$$;`);
 await db.query('insert into public.schools values($1)',[school.schoolId]);
 await db.query('insert into public.students(id,school_id,admission_number,name,phone) values($1,$2,$3,$4,$5)',[school.student,school.schoolId,'00123',`Synthetic ${school.key}`,school.phone]);
 for(const name of ['001_sessions.sql','002_student_identity.sql','003_slide_studio_uuid_cloud.sql'])await db.exec(await sql(name));
 await db.query('update public.students set phone_e164=$1',[school.phone]);
 return db;
}
async function schoolsFile(schools){
 const dir=await mkdtemp(join(tmpdir(),'sso-schools-')),path=join(dir,'schools.json');
 await writeFile(path,JSON.stringify({schools}));return path;
}
const entry=(school,name)=>({name,supabaseUrl:school.url,schoolId:school.schoolId,phoneCountry:'US',databaseUrl:`postgresql://runtime:not-a-real-password@${school.key}:5432/postgres`});
// A fake PIN service: the same request/response shape as the real one.
function pinService(){
 const service={calls:0,down:false,html:false,records:{[alpha.pin]:`${alpha.url}/rest/v1/`,[beta.pin]:beta.url,'9999':'https://unknown.supabase.co'}};
 service.fetch=async(_url,init)=>{
  service.calls++;if(service.down)throw new TypeError('fetch failed');
  if(service.html)return new Response('<html>waking up</html>',{status:503});
  const {pin,uuid}=JSON.parse(init.body);assert.equal(uuid,'');
  const url=service.records[pin];
  return Response.json(url?{success:true,name:'School',config:{url,anonKey:'sb_publishable_synthetic'}}:{success:false});
 };
 return service;
}
async function fixture({schools=[entry(alpha,'Alpha School'),entry(beta,'Beta School')],central,dbs,service=pinService()}={}){
 central??=new PGlite();
 if(!dbs){await central.exec('create role anon;create role authenticated;');await central.exec(await sql('001_sessions.sql'));}
 dbs??={[alpha.key]:await schoolDb(alpha),[beta.key]:await schoolDb(beta)};
 const config=readConfig({...env,SCHOOLS_FILE:await schoolsFile(schools),SESSION_DATABASE_URL:'postgresql://central:not-a-real-password@central:5432/postgres',SUPABASE_URL:'',SCHOOL_ID:'',DATABASE_URL:'',PHONE_DEFAULT_COUNTRY:''});
 const registry=createSchoolRegistry({config,poolFor:school=>dbs[school.key]});
 const app=createApp({config,store:createStore(central),schools:registry,pins:createPinResolver({config,registry,fetcher:service.fetch})});
 return {app,config,central,dbs,service,close:async()=>{for(const db of [central,...Object.values(dbs)])await db.close();}};
}
const req=(f,method,path)=>request(f.app)[method](path).set('Origin',origin).set('X-Forwarded-Proto','https');
const login=(f,school,pin=school.pin,phone=school.phone)=>req(f,'post','/api/auth/login').send({admission:'00123',phone,pin});
const cookie=response=>response.headers['set-cookie'][0].split(';')[0];
const auth=(f,path,signed,body)=>req(f,'post',path).set('Cookie',cookie(signed)).set('X-CSRF-Token',signed.body.csrfToken).send(body);

test('multi-school config reads a private schools file, needs a central session database and never echoes connection strings',async()=>{
 const two=await schoolsFile([entry(alpha,'Alpha School'),entry(beta,'Beta School')]);
 const base={...env,SUPABASE_URL:'',SCHOOL_ID:'',DATABASE_URL:'',PHONE_DEFAULT_COUNTRY:''};
 const config=readConfig({...base,SCHOOLS_FILE:two,SESSION_DATABASE_URL:'postgresql://central'});
 assert.equal(config.multiSchool,true);assert.deepEqual(config.schools.map(s=>[s.key,s.name]),[[alpha.key,'Alpha School'],[beta.key,'Beta School']]);
 const bad=[
  {SCHOOLS_FILE:two},
  {SCHOOLS_FILE:'/nonexistent/schools.json',SESSION_DATABASE_URL:'postgresql://central'},
  {SCHOOLS_FILE:await schoolsFile([entry(alpha,'A'),entry(alpha,'A again')]),SESSION_DATABASE_URL:'postgresql://central'},
  {SCHOOLS_FILE:await schoolsFile([]),SESSION_DATABASE_URL:'postgresql://central'},
  {SCHOOLS_FILE:await schoolsFile([{...entry(alpha,'A'),schoolId:'nope'}]),SESSION_DATABASE_URL:'postgresql://central'},
  {SCHOOLS_FILE:await schoolsFile([{...entry(alpha,'A'),supabaseUrl:'http://alpha.supabase.co'}]),SESSION_DATABASE_URL:'postgresql://central'},
  {SCHOOLS_FILE:await schoolsFile([{...entry(alpha,'A'),databaseUrl:'postgresql://u:secret-password@h/db?sslmode=require'}]),SESSION_DATABASE_URL:'postgresql://central'},
  {SCHOOLS_FILE:two,SESSION_DATABASE_URL:'postgresql://central',PIN_SERVICE_URL:'http://pins.example.com/api'},
 ];
 for(const patch of bad)assert.throws(()=>readConfig({...base,...patch}),error=>!/secret-password|not-a-real-password/.test(error.message));
 // A wrong schoolId names the file, entry, project and field, says how to find the UUID, and never repeats a PIN.
 const badId=async(schoolId,extra={})=>{try{readConfig({...base,SESSION_DATABASE_URL:'postgresql://central',SCHOOLS_FILE:await schoolsFile([entry(alpha,'A'),{...entry(beta,'B'),schoolId,...extra}])});}catch(error){return error.message;}assert.fail('accepted '+schoolId);};
 let message=await badId('abc');
 assert.match(message,/^SCHOOLS_FILE \(.+\.json\) entry 2 \(project beta\.supabase\.co\): schoolId "abc" is not a UUID\./);
 assert.match(message,/select id, name from public\.schools;/);
 assert.doesNotMatch(message,/not-a-real-password|Or remove schoolId/);
 message=await badId('123456');
 assert.match(message,/entry 2 \(project beta\.supabase\.co\): schoolId looks like a school PIN, not the school UUID\./);
 assert.doesNotMatch(message,/123456/);
 assert.match(await badId(undefined),/entry 2 .*: schoolId is missing\./);
 // Without databaseUrl schoolId is optional, so the message says it can simply be removed.
 message=await badId('654321',{databaseUrl:undefined,publishableKey:'sb_publishable_test'});
 assert.match(message,/looks like a school PIN.*Or remove schoolId: an entry without databaseUrl does not need it\./);
 // Single-school mode names SCHOOL_ID.
 assert.throws(()=>readConfig({...env,SCHOOL_ID:'123456'}),/^Error: SCHOOL_ID \(project .+\) looks like a school PIN, not the school UUID\. Use the id/);
});

test('the school PIN chooses the school: same admission number, separate students, separate accounts, sessions only in the central database',async()=>{
 const f=await fixture();try{
  const a=await login(f,alpha);assert.equal(a.status,200);assert.deepEqual(a.body.school,{name:'Alpha School',url:alpha.url});assert.equal(a.body.student.name,`Synthetic ${alpha.key}`);
  assert.equal((await login(f,beta,beta.pin,alpha.phone)).status,401,'Alpha phone must not open the Beta student with the same admission number');
  const b=await login(f,beta);assert.equal(b.status,200);assert.deepEqual(b.body.school,{name:'Beta School',url:beta.url});assert.notEqual(b.body.accountKey,a.body.accountKey);
  assert.equal((await f.central.query('select count(*)::int as n from student_sso_private.sessions')).rows[0].n,2);
  for(const db of Object.values(f.dbs))assert.equal((await db.query('select count(*)::int as n from student_sso_private.sessions')).rows[0].n,0);
  const restored=await req(f,'get','/api/auth/session').set('Cookie',cookie(a));assert.equal(restored.status,200);assert.equal(restored.body.accountKey,a.body.accountKey);assert.deepEqual(restored.body.school,{name:'Alpha School'});
  const verified=await req(f,'post','/api/students/verify').send({admissionNumber:'00123',phoneNumber:beta.phone,pin:beta.pin});assert.equal(verified.body.success,true);assert.equal(verified.headers['set-cookie'],undefined);
 }finally{await f.close();}
});

test('cloud saves go to the signed-in student’s own school database and cannot be reached from the other school',async()=>{
 const f=await fixture();try{
  const a=await login(f,alpha),b=await login(f,beta);
  const saved=await auth(f,'/api/apps/slidestudio/action',a,{action:'save',schoolId:beta.schoolId,studentId:beta.student,payload:{id,document}});assert.equal(saved.status,200);
  assert.equal((await f.dbs[alpha.key].query('select count(*)::int as n from public.slide_studio_presentations')).rows[0].n,1);
  assert.equal((await f.dbs[beta.key].query('select count(*)::int as n from public.slide_studio_presentations')).rows[0].n,0);
  assert.deepEqual((await auth(f,'/api/apps/slidestudio/action',b,{action:'list'})).body.data,[]);
  assert.equal((await auth(f,'/api/apps/slidestudio/action',b,{action:'load',payload:{id}})).status,404);
  // Share links carry the school PIN: making one needs the student's own school PIN.
  const share=pin=>auth(f,'/api/apps/slidestudio/share',a,{action:'share',id,...(pin===undefined?{}:{pin})});
  assert.equal((await share()).body.error.code,'PIN_REQUIRED');
  const mismatch=await share(beta.pin);assert.equal(mismatch.status,400);assert.equal(mismatch.body.error.code,'SCHOOL_PIN_MISMATCH');
  assert.equal((await share('9999')).body.error.code,'SCHOOL_PIN_REJECTED');
  const shared=await share(alpha.pin);assert.equal(shared.status,200);assert.equal('school' in shared.body.data,false);
  const read=pin=>req(f,'post','/api/shared/slidestudio/read').send({id,token:shared.body.data.share_token,...(pin?{pin}:{})});
  assert.equal((await read(alpha.pin)).status,200);assert.equal((await read(beta.pin)).status,404);
  assert.equal((await read()).body.error.code,'PIN_REQUIRED');assert.equal((await read('9999')).body.error.code,'SCHOOL_PIN_REJECTED');
  assert.equal((await auth(f,'/api/apps/slidestudio/share',a,{action:'unshare',id})).status,200,'unshare needs no PIN');
  assert.equal((await read(alpha.pin)).status,404,'unshared link stops working');
 }finally{await f.close();}
});

test('missing, wrong and unregistered PINs are rejected the same way; PIN service outages are a retryable 503',async()=>{
 const f=await fixture();try{
  const body=pin=>({admission:'00123',phone:alpha.phone,...(pin===undefined?{}:{pin})});
  const missing=await req(f,'post','/api/auth/login').send(body());assert.equal(missing.status,400);assert.equal(missing.body.error.code,'PIN_REQUIRED');
  for(const pin of ['0000','9999','bad pin',' ','x'.repeat(65)]){const r=await req(f,'post','/api/auth/login').send(body(pin));assert.equal(r.status,400,pin);assert.match(r.body.error.code,/SCHOOL_PIN_REJECTED|PIN_REQUIRED/);}
  const unregistered=await req(f,'post','/api/auth/login').send(body('9999'));assert.equal(unregistered.body.error.message,'That school PIN did not work. Check it with your teacher.');
  f.service.down=true;const down=await login(f,beta);assert.equal(down.status,503);assert.equal(down.body.error.code,'PIN_SERVICE_UNAVAILABLE');
  f.service.down=false;f.service.html=true;assert.equal((await login(f,beta)).status,503);
 }finally{await f.close();}
});

test('confirmed PINs are cached; unconfirmed PIN guesses are limited per IP, even when the last guess is right',async()=>{
 let f=await fixture();try{
  await login(f,alpha);await login(f,alpha);await login(f,alpha);assert.equal(f.service.calls,1,'one PIN service call for three sign-ins');
 }finally{await f.close();}
 f=await fixture();try{
  for(let i=0;i<10;i++)assert.equal((await req(f,'post','/api/auth/login').send({admission:'00123',phone:alpha.phone,pin:`10${i}0`})).status,400);
  assert.equal((await login(f,alpha)).status,429,'a correct but unconfirmed PIN after 10 guesses is still blocked');
 }finally{await f.close();}
});

test('a session stops working when its school is removed from the schools file',async()=>{
 const f=await fixture();try{
  const b=await login(f,beta);assert.equal((await req(f,'get','/api/auth/session').set('Cookie',cookie(b))).status,200);
  const reduced=await fixture({schools:[entry(alpha,'Alpha School')],central:f.central,dbs:f.dbs});
  // Same central sessions and encryption key, but Beta is no longer served.
  reduced.app=createApp({config:{...reduced.config,encryptionKey:f.config.encryptionKey},store:createStore(f.central),schools:createSchoolRegistry({config:{...reduced.config,encryptionKey:f.config.encryptionKey},poolFor:s=>f.dbs[s.key]}),pins:createPinResolver({config:reduced.config,registry:createSchoolRegistry({config:reduced.config,poolFor:s=>f.dbs[s.key]}),fetcher:f.service.fetch})});
  assert.equal((await req(reduced,'get','/api/auth/session').set('Cookie',cookie(b))).status,401);
 }finally{await f.close();}
});

test('client adapter sends the PIN only when given',async()=>{
 const {createStudentSso}=await import('../client/student-sso.js');const bodies=[];
 const client=createStudentSso({appId:'htmlstudio',baseUrl:'http://localhost:3001',fetcher:async(url,init)=>{if(String(url).includes('/config/get'))return Response.json({success:true,config:{url:alpha.url,sso:true}});bodies.push(JSON.parse(init.body||'{}'));return Response.json({data:{},student:{name:'S'},accountKey:'k',csrfToken:'c',expiresAt:Date.now()+60000});}});
 await client.login('00123',alpha.phone);await client.login('00123',alpha.phone,alpha.pin);await client.readShared(id,id);await client.readShared(id,id,alpha.pin);
 assert.equal('pin' in bodies[0],false);assert.equal(bodies[1].pin,alpha.pin);assert.equal('pin' in bodies[2],false);assert.equal(bodies[3].pin,alpha.pin);
 await client.restore();await client.share('share',id);await client.share('share',id,alpha.pin);
 assert.equal('pin' in bodies[5],false);assert.equal(bodies[6].pin,alpha.pin);assert.equal('school' in bodies[6],false);
});
