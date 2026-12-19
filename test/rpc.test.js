// Schools with only supabaseUrl + publishable key (migration 008). The fake Supabase API below runs every
// call in PostgreSQL as the anon role, so these tests cover the same grants a real project applies.
import {test,before,after,beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import {PGlite} from '@electric-sql/pglite';
import {readFile,writeFile,mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {env,document,school,otherSchool,studentA,studentB} from './fixtures.js';
import {readConfig} from '../dist/config.js';
import {createMemoryStore,createStore} from '../dist/store.js';
import {createSchoolRegistry} from '../dist/schools.js';
import {createIdentity} from '../dist/studentIdentity.js';
import {seal} from '../dist/crypto.js';
import {createApp} from '../dist/app.js';
const url='https://gamma.supabase.co',key='sb_publishable_synthetic',pin='3333',phone='+919990000001',otherPhone='+919990000002';
const teacher='cccccccc-cccc-4ccc-8ccc-cccccccccccc',foreign='eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',deck='33333333-3333-4333-8333-333333333333';
const html='https://htmlstudio.technikh.com',levelup='https://levelup.technikh.com',slide='https://slidestudio.technikh.com';
const jwt=role=>`eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({role})).toString('base64url')}.c2ln`;
async function schoolsFile(schools){const path=join(await mkdtemp(join(tmpdir(),'sso-rpc-')),'schools.json');await writeFile(path,JSON.stringify({schools}));return path;}
const base={...env,SUPABASE_URL:'',SCHOOL_ID:'',DATABASE_URL:'',PHONE_DEFAULT_COUNTRY:'',DATABASE_SSL:''};
let db,config,app,calls;

async function asRole(role,query,values=[]){
 await db.exec(`set role ${role}`);
 try{return (await db.query(query,values)).rows;}finally{await db.exec('reset role');}
}
// PostgREST's contract: named arguments, the JSON result, or {code,message} with an HTTP error.
async function supabase(target,init){
 const name=String(target).split('/rest/v1/rpc/')[1],args=JSON.parse(init.body);calls.push({name,args});
 assert.ok(String(target).startsWith(url));assert.equal(init.headers.apikey,key);
 const names=Object.keys(args),values=Object.values(args).map(v=>v&&typeof v==='object'?JSON.stringify(v):v);
 try{const rows=await asRole('anon',`select public.${name}(${names.map((n,i)=>`${n}=>$${i+1}`).join(',')}) as r`,values);return Response.json(rows[0].r===''?null:rows[0].r);}
 catch(error){return Response.json({code:error.code,message:error.message},{status:400});}
}
const pins=registry=>({isCached:()=>true,resolve:async()=>registry.all()[0]});
const build=(cfg,store=createMemoryStore())=>{const registry=createSchoolRegistry({config:cfg,poolFor:()=>db,fetcher:supabase});return createApp({config:cfg,store,schools:registry,pins:pins(registry)});};

before(async()=>{
 db=new PGlite();
 await db.exec(`create role anon;create role authenticated;create role service_role;
 alter default privileges in schema public grant all on functions to anon,authenticated,service_role;
 create schema auth;create table auth.users(id uuid primary key,raw_app_meta_data jsonb default '{}');
 create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
 grant usage on schema auth to anon,authenticated;
 create table public.schools(id uuid primary key);
 create table public.students(id uuid not null unique,school_id uuid not null references public.schools(id),admission_number text not null,name text not null,phone text,status text not null default 'active',unique(school_id,admission_number));
 grant all on public.students to anon,authenticated;
 create table public.users(id uuid primary key,school_id uuid not null references public.schools(id));
 create table public.student_section_enrollments(school_id uuid,student_id uuid,academic_year text,class text,section text,roll_number text,status text);
 create function public.section_roll_key(roll text) returns text language sql immutable as $$select coalesce(nullif(ltrim(trim(roll),'0'),''),'0')$$;
 insert into public.schools values('${school}'),('${otherSchool}');insert into auth.users(id) values('${teacher}');insert into public.users values('${teacher}','${school}');
 insert into public.student_section_enrollments values('${school}','${studentA}','2026-27','5','A','1','active');`);
 await db.query('insert into public.students(id,school_id,admission_number,name) values($1,$2,$3,$4),($5,$2,$6,$7),($8,$9,$3,$10)',[studentA,school,'00123','Synthetic A',studentB,'00124','Synthetic B',foreign,otherSchool,'Foreign']);
 const migrations=(await readFile(new URL('../dist/migrate.js',import.meta.url),'utf8')).match(/00\d_\w+\.sql/g);
 for(const name of [...new Set(migrations)])await db.exec(await readFile(new URL(`../sql/${name}`,import.meta.url),'utf8'));
 await db.exec(await readFile(new URL('../sql/008_student_rpc_sessions.sql',import.meta.url),'utf8')); // safe to run twice
 config=readConfig({...base,SCHOOLS_FILE:await schoolsFile([{supabaseUrl:url,publishableKey:key}])});
});
after(()=>db.close());
beforeEach(async()=>{
 calls=[];app=build(config);
 await db.exec('delete from student_sso_private.rpc_sessions;delete from student_sso_private.rpc_login_attempts;delete from public.slide_studio_presentations');
 await db.query("update public.students set phone=case when id=$1 then '99900 00001' else '+91 99900-00002' end,phone_e164=null,status='active'",[studentA]);
});
const req=(method,path,origin=html)=>request(app)[method](path).set('Origin',origin).set('X-Forwarded-Proto','https');
const login=(admission='00123',number='9990000001')=>req('post','/api/auth/login').send({admission,phone:number,pin});
const cookie=r=>r.headers['set-cookie'][0].split(';')[0];
const auth=(path,signed,body,origin)=>req('post',path,origin).set('Cookie',cookie(signed)).set('X-CSRF-Token',signed.body.csrfToken).send(body);
const restore=(signed,origin)=>req('get','/api/auth/session',origin).set('Cookie',cookie(signed));
const direct=(admission,number)=>asRole('anon','select public.verify_student_login($1,$2) r',[admission,number]).then(rows=>rows[0].r);

test('supabaseUrl + publishable key are enough: no databaseUrl, SESSION_DATABASE_URL or DATABASE_SSL; secret keys are refused',async()=>{
 assert.equal(config.sessionDatabaseUrl,undefined);assert.deepEqual([config.schools[0].databaseUrl,config.schools[0].schoolId,config.schools[0].phoneCountry],[undefined,'','IN']);
 const read=async(entry,extra={})=>readConfig({...base,...extra,SCHOOLS_FILE:await schoolsFile([].concat(entry))});
 assert.equal((await read({supabaseUrl:url,anonKey:jwt('anon')})).schools[0].publishableKey,jwt('anon'));
 for(const bad of [undefined,'','sb_secret_abc',jwt('service_role'),'x.y.z','postgresql://u:hidden-password@h/db'])await assert.rejects(read({supabaseUrl:url,publishableKey:bad}),e=>/publishableKey/.test(e.message)&&!/hidden-password|sb_secret_abc/.test(e.message));
 // A school that still has databaseUrl keeps every old requirement, and databaseUrl wins when both are present.
 const old={supabaseUrl:'https://alpha.supabase.co',schoolId:school,phoneCountry:'US',databaseUrl:'postgresql://runtime'},both=[old,{supabaseUrl:url,publishableKey:key}];
 await assert.rejects(read(both,{DATABASE_SSL:'true'}),/SESSION_DATABASE_URL/);await assert.rejects(read(both,{SESSION_DATABASE_URL:'postgresql://central'}),/DATABASE_SSL/);
 await assert.rejects(read({...old,schoolId:undefined}),/schoolId/);await assert.rejects(read({...old,phoneCountry:undefined}),/phoneCountry/);
 const mixed=await read(both,{DATABASE_SSL:'true',SESSION_DATABASE_URL:'postgresql://central'});assert.equal(mixed.sessionDatabaseUrl,'postgresql://central');
 const kept=await read({...old,publishableKey:key},{DATABASE_SSL:'true',SESSION_DATABASE_URL:'postgresql://central'});assert.equal(kept.schools[0].publishableKey,undefined);
});

test('right login works, is shared by LevelUp and HTML Studio, and sign-out ends it for both',async()=>{
 const signed=await login();assert.equal(signed.status,200);assert.deepEqual(signed.body.student,{name:'Synthetic A'});
 for(const flag of ['Secure','HttpOnly','SameSite=Lax','Path=/'])assert.ok(signed.headers['set-cookie'][0].includes(flag));
 assert.equal(JSON.stringify(signed.body).includes(studentA),false);
 const token=calls.find(c=>c.name==='student_session').args.session_token;assert.match(token,/^[0-9a-f]{64}$/);
 assert.equal((JSON.stringify(signed.body)+signed.headers['set-cookie']).includes(token),false,'the browser never sees the database token');
 const stored=JSON.stringify((await db.query('select * from student_sso_private.rpc_sessions')).rows);assert.equal(stored.includes(token),false);
 for(const origin of [html,levelup,slide]){const r=await restore(signed,origin);assert.equal(r.status,200);assert.equal(r.body.accountKey,signed.body.accountKey);}
 const profile=await auth('/api/apps/levelup/action',signed,{action:'profile'},levelup);assert.equal(profile.body.data.admission_number,'00123');
 assert.deepEqual((await auth('/api/apps/htmlstudio/action',signed,{action:'list'})).body.data,[]);
 // Same opaque account as databaseUrl mode, so switching a school keeps local work linked to the student.
 const before=createIdentity({pool:db,config,school:{...config.schools[0],schoolId:school}});assert.equal(signed.body.accountKey,before.accountKey({id:studentA}));
 assert.equal((await req('post','/api/auth/logout').set('Cookie',cookie(signed)).send({})).status,403,'sign-out needs the CSRF token');
 assert.equal((await auth('/api/auth/logout',signed,{})).status,204);
 for(const origin of [html,levelup])assert.equal((await restore(signed,origin)).status,401);
 assert.equal((await db.query('select count(*)::int n from student_sso_private.rpc_sessions')).rows[0].n,0);
});

test('wrong admission number and wrong phone fail the same way; the 6th try is locked even with the right details',async()=>{
 const wrongPhone=await login('00123','9990000009'),wrongAdmission=await login('99999','9990000001');
 assert.equal(wrongPhone.status,401);assert.deepEqual(wrongPhone.body,wrongAdmission.body);assert.equal(wrongPhone.headers['set-cookie'],undefined);
 assert.deepEqual(await direct('00123','+919990000009'),{success:false});assert.deepEqual(await direct('99999',phone),{success:false});
 for(let i=0;i<3;i++)for(const admission of ['00123','99999'])assert.deepEqual(await direct(admission,'+919990000009'),{success:false});
 for(const admission of ['00123','99999'])assert.deepEqual(await direct(admission,phone),{success:false,locked:true},admission);
 const locked=await login();assert.equal(locked.status,429);assert.equal(locked.headers['retry-after'],'900');
 assert.equal((await direct('00124',otherPhone)).success,true,'other students are not affected');
 await db.exec("update student_sso_private.rpc_login_attempts set locked_until=now()+interval '1 second'");assert.equal((await direct('00123',phone)).locked,true);
 await db.exec("update student_sso_private.rpc_login_attempts set locked_until=now()-interval '1 second'");
 assert.deepEqual(await direct('00123','+919990000009'),{success:false},'a new count starts after the lock');assert.equal((await direct('00123',phone)).success,true);
 assert.equal((await db.query("select count(*)::int n from student_sso_private.rpc_login_attempts where failures>0 and admission_hash=student_sso_private.rpc_hash('00123')")).rows[0].n,0);
});

test('anon and signed-in non-staff cannot read student or session tables or skip the token functions',async()=>{
 const tables=['public.students','public.student_results','public.student_responses','public.student_section_enrollments','public.slide_studio_presentations','public.html_studio_projects','public.choice_attempts','student_sso_private.rpc_sessions','student_sso_private.rpc_login_attempts','student_sso_private.sessions'];
 for(const table of tables)await assert.rejects(asRole('anon',`select * from ${table}`),{code:'42501'},table);
 assert.deepEqual(await asRole('authenticated','select * from public.students'),[],'row-level security hides every student from non-staff');
 for(const table of ['public.slide_studio_presentations','public.html_studio_projects','student_sso_private.rpc_sessions','student_sso_private.rpc_login_attempts'])await assert.rejects(asRole('authenticated',`select * from ${table}`),{code:'42501'},table);
 await assert.rejects(asRole('authenticated','truncate public.student_results cascade'),{code:'42501'});
 for(const call of [`student_sso_private.levelup_student_action('${school}','${studentA}','profile','{}')`,`student_sso_private.require_active_student('${school}','${studentA}')`,"student_sso_private.rpc_live_session('x')","student_sso_private.rpc_hash('x')"])await assert.rejects(asRole('anon',`select ${call}`),{code:'42501'});
 const {rows}=await db.query(`select proname,has_function_privilege('anon',oid,'execute') anon,has_function_privilege('authenticated',oid,'execute') authenticated,has_function_privilege('service_role',oid,'execute') service,prosecdef,proconfig::text cfg from pg_proc where pronamespace='public'::regnamespace and proname in('verify_student_login','student_session','student_sign_out','student_app_action','student_share_action','student_shared_presentation')`);
 assert.equal(rows.length,6);for(const r of rows){assert.deepEqual([r.anon,r.authenticated,r.service,r.prosecdef],[true,false,false,true],r.proname);assert.match(r.cfg,/search_path=/);}
 for(const call of ["student_app_action('"+'0'.repeat(64)+"','levelup','profile')","student_app_action(null,'levelup','profile')","student_share_action('x','share',null)"])await assert.rejects(asRole('anon',`select public.${call}`),{code:'42501'});
 assert.equal((await asRole('anon',"select public.student_session('') r"))[0].r,null);
});

test('changed phone, admission number or status, expiry and tampered cookies end the session',async()=>{
 for(const change of ["phone='9990000003'","phone_e164='+919990000003'","admission_number='changed'","status='inactive'"]){
  const signed=await login();assert.equal((await restore(signed)).status,200);
  await db.exec(`update public.students set ${change} where id='${studentA}'`);assert.equal((await restore(signed)).status,401,change);
  await db.query("update public.students set admission_number='00123',phone='9990000001',phone_e164=null,status='active' where id=$1",[studentA]);
 }
 let signed=await login();await db.exec("update student_sso_private.rpc_sessions set expires_at=now()-interval '1 second'");assert.equal((await restore(signed)).status,401);
 signed=await login();const c=cookie(signed);const flipped=c.slice(0,-3)+(c.at(-3)==='A'?'B':'A')+c.slice(-2);
 assert.equal((await req('get','/api/auth/session').set('Cookie',flipped)).status,401);
 // A record copied from a session database is encrypted for another purpose and is not a cookie.
 const record=seal({format:2,project:url,schoolId:school,studentId:studentA,fingerprint:'',csrf:'c',expiresAt:Date.now()+60000,rpcToken:'0'.repeat(64)},config.encryptionKey);
 assert.equal((await req('get','/api/auth/session').set('Cookie',`${c.split('=')[0]}=r1.${Buffer.from(record,'base64').toString('base64url')}`)).status,401);
 const again=await req('post','/api/auth/login').set('Cookie',c).send({admission:'00123',phone:'9990000001',pin});assert.equal(again.status,200);assert.equal((await restore(signed)).status,401,'a new sign-in ends the old session');
});

test('phones match only as the complete registered number; an admission number used by two schools needs the right phone',async()=>{
 const match=async(stored,typed,e164=null)=>(await db.query('select student_sso_private.rpc_phone_matches($1,$2,$3) r',[e164,stored,typed])).rows[0].r;
 for(const stored of ['9990000001','09990000001','919990000001','+91 99900-00001','(99900) 00001'])assert.equal(await match(stored,phone),true,stored);
 for(const stored of ['+449990000001','90000001','0000001','9990000001, 9990000002','9990000001 ext 2','9990000001/2','',null])assert.equal(await match(stored,phone),false,String(stored));
 for(const typed of ['9990000001','','+',null,'%'])assert.equal(await match('9990000001',typed),false,String(typed));
 assert.equal(await match('9990000001',phone,'+919990000009'),false,'phone_e164 decides when present');
 const a=await direct('00123',phone),f=await direct('00123',otherPhone);assert.ok(a.success&&f.success);
 const who=async t=>(await asRole('anon','select public.student_session($1) r',[t]))[0].r.student_id;assert.equal(await who(a.token),studentA);assert.equal(await who(f.token),foreign);
 await db.query('update public.students set phone=$1 where admission_number=$2',['9990000001','00123']);assert.deepEqual(await direct('00123',phone),{success:false},'two possible students is a failure');
 // A configured schoolId keeps out the other school in the same project.
 await db.query('update public.students set phone=$1 where id=$2',['9990000002',foreign]);
 const pinned=build({...config,schools:[{...config.schools[0],schoolId:school}]});const kept=app;app=pinned;
 try{assert.equal((await login('00123','9990000002')).status,401);assert.equal((await login()).status,200);}finally{app=kept;}
});

test('cloud saves, conflicts, sharing and Studio activities use only the signed-in student; verify-only leaves no session',async()=>{
 const a=await login(),b=await login('00124','9990000002'),act=(s,appId,action,payload)=>auth(`/api/apps/${appId}/action`,s,{action,payload});
 assert.equal((await act(a,'slidestudio','save',{id:deck,document})).body.data.version,1);
 const conflict=await act(a,'slidestudio','save',{id:deck,document});assert.equal(conflict.status,409);assert.equal(conflict.body.error.code,'VERSION_CONFLICT');
 await assert.rejects(asRole('anon','select public.student_app_action($1,$2,$3,$4)',[calls.at(-1).args.session_token,'slidestudio','save',JSON.stringify({id:deck,document})]),{code:'PT409'});
 assert.equal((await act(b,'slidestudio','load',{id:deck})).status,404);assert.equal((await auth('/api/apps/slidestudio/share',b,{action:'share',id:deck,pin})).status,404);
 const shared=await auth('/api/apps/slidestudio/share',a,{action:'share',id:deck,pin});assert.equal(shared.status,200);
 const read=()=>req('post','/api/shared/slidestudio/read').send({id:deck,token:shared.body.data.share_token,pin});
 const opened=await read();assert.equal(opened.status,200);assert.equal(opened.body.data.document.presentation.slides[0].notes,undefined);
 assert.equal((await auth('/api/apps/slidestudio/share',a,{action:'unshare',id:deck})).status,200);assert.equal((await read()).status,404);
 assert.deepEqual((await act(a,'levelup','activities',{studio:'html'})).body.data,[]);
 const rule=await act(a,'levelup','open',{access_code:'NOPE'});assert.equal(rule.status,400);assert.match(rule.body.error.message,/No quiz matches/);
 const sheet=await act(a,'sheetstudio','list');assert.equal(sheet.status,503);assert.equal(sheet.body.error.code,'APP_NOT_CONFIGURED');
 const count=async()=>(await db.query('select count(*)::int n from student_sso_private.rpc_sessions')).rows[0].n,open=await count();
 const verified=await req('post','/api/students/verify').send({admissionNumber:'00123',phoneNumber:'9990000001',pin});
 assert.deepEqual(verified.body,{success:true,verificationMethod:'record_match',student:{name:'Synthetic A'}});assert.equal(await count(),open);
});

test('a databaseUrl school and a key-only school work side by side; an unreachable project is a 503',async()=>{
 const old={name:'Old',supabaseUrl:'https://alpha.supabase.co',schoolId:school,phoneCountry:'IN',databaseUrl:'postgresql://runtime'};
 const mixed=readConfig({...base,DATABASE_SSL:'true',SESSION_DATABASE_URL:'postgresql://central',SCHOOLS_FILE:await schoolsFile([old,{supabaseUrl:url,publishableKey:key}])});
 await db.query('update public.students set phone_e164=$1 where id=$2',[phone,studentA]);
 const registry=createSchoolRegistry({config:mixed,poolFor:()=>db,fetcher:supabase});
 app=createApp({config:mixed,store:createStore(db),schools:registry,pins:{isCached:()=>true,resolve:async p=>registry.all()[p==='old'?0:1]}});
 const viaDatabase=await req('post','/api/auth/login').send({admission:'00123',phone,pin:'old'});assert.equal(viaDatabase.status,200);assert.match(cookie(viaDatabase),/=[\w-]{43}$/);assert.equal(calls.length,0);
 const viaKey=await login();assert.equal(viaKey.status,200);assert.match(cookie(viaKey),/=r1\./);
 for(const signed of [viaDatabase,viaKey])assert.equal((await restore(signed)).status,200);
 const down=createSchoolRegistry({config,poolFor:()=>db,fetcher:async()=>{throw new TypeError('fetch failed');}});
 app=createApp({config,store:createMemoryStore(),schools:down,pins:pins(down)});const failed=await login();assert.equal(failed.status,503);assert.equal(failed.body.error.code,'SERVICE_UNAVAILABLE');
});

test('memory limits count per key and window',async()=>{
 let time=0;const store=createMemoryStore(()=>time,2);
 assert.deepEqual([await store.limit('a',2,10),await store.limit('a',2,10),await store.limit('a',2,10),await store.limit('b',2,10)],[true,true,false,true]);
 time=10;assert.equal(await store.limit('a',2,10),true);
});
