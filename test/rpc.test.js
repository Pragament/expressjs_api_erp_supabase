// Schools with only supabaseUrl + publishable key (migrations 008 and 009). The fake Supabase API below runs every
// call in PostgreSQL as the anon role, so these tests cover the same grants a real project applies.
import {test,before,after,beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import {PGlite} from '@electric-sql/pglite';
import {pgcrypto} from '@electric-sql/pglite/contrib/pgcrypto';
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
const admin='abababab-abab-4bab-8bab-abababababab',accountant='acacacac-acac-4cac-8cac-acacacacacac';
const teacher='cccccccc-cccc-4ccc-8ccc-cccccccccccc',foreign='eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',deck='33333333-3333-4333-8333-333333333333';
const html='https://htmlstudio.technikh.com',levelup='https://levelup.technikh.com',slide='https://slidestudio.technikh.com';
const jwt=role=>`eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({role})).toString('base64url')}.c2ln`;
async function schoolsFile(schools){const path=join(await mkdtemp(join(tmpdir(),'sso-rpc-')),'schools.json');await writeFile(path,JSON.stringify({schools}));return path;}
const base={...env,SUPABASE_URL:'',SCHOOL_ID:'',DATABASE_URL:'',PHONE_DEFAULT_COUNTRY:'',DATABASE_SSL:''};
let db,config,app,calls,classPin,pinId;
const secret='correct horse 7',FAILED="Those details didn't work. Check them, or use your class PIN to set a new password.";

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
const pins=registry=>({resolve:async()=>registry.all()[0]});
const build=(cfg,store=createMemoryStore())=>{const registry=createSchoolRegistry({config:cfg,poolFor:()=>db,fetcher:supabase});return createApp({config:cfg,store,schools:registry,pins:pins(registry)});};

before(async()=>{
 db=new PGlite({extensions:{pgcrypto}});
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
 create table public.app_access(user_id uuid,app_role text);
 create function public.ledger_school_id() returns uuid language sql stable as $$select '${school}'::uuid$$;
 create function public.has_ledger_access() returns boolean language sql stable security definer as $$select exists(select 1 from public.app_access where user_id=auth.uid())$$;
 create function public.is_ledger_admin() returns boolean language sql stable security definer as $$select exists(select 1 from public.app_access where user_id=auth.uid() and app_role='admin')$$;
 alter table public.students add column class text,add column section text,add column roll_number text;
 insert into public.app_access values('${admin}','admin'),('${accountant}','accountant');
 insert into public.schools values('${school}'),('${otherSchool}');insert into auth.users(id) values('${teacher}');insert into public.users values('${teacher}','${school}');
 insert into public.student_section_enrollments values('${school}','${studentA}','2026-27','5','A','1','active');`);
 await db.query('insert into public.students(id,school_id,admission_number,name) values($1,$2,$3,$4),($5,$2,$6,$7),($8,$9,$3,$10)',[studentA,school,'00123','Synthetic A',studentB,'00124','Synthetic B',foreign,otherSchool,'Foreign']);
 const migrations=(await readFile(new URL('../dist/migrate.js',import.meta.url),'utf8')).match(/0\d\d_\w+\.sql/g);
 for(const name of [...new Set(migrations)])await db.exec(await readFile(new URL(`../sql/${name}`,import.meta.url),'utf8'));
 for(const name of ['008_student_rpc_sessions.sql','009_class_pins_passwords.sql','010_levelup_result_report.sql','012_question_tags.sql','013_library_books_loans.sql','014_library_find_students.sql','015_library_items.sql','016_library_catalog_import.sql','017_library_item_loans.sql'])await db.exec(await readFile(new URL(`../sql/${name}`,import.meta.url),'utf8')); // safe to run twice
 config=readConfig({...base,SCHOOLS_FILE:await schoolsFile([{supabaseUrl:url,publishableKey:key}])});
});
after(()=>db.close());
beforeEach(async()=>{
 calls=[];app=build(config);
 await db.exec('delete from student_sso_private.rpc_sessions;delete from student_sso_private.rpc_login_attempts;delete from student_sso_private.class_pins;delete from student_sso_private.student_credentials;delete from student_sso_private.login_events;delete from public.slide_studio_presentations');
 await db.query("update public.students set phone=case when id=$1 then '99900 00001' else '+91 99900-00002' end,phone_e164=null,status='active',class='5',section=case when id=$1 then 'B' else 'a' end",[studentA]);
 // Student A has a Ledger section row (5 A); student B only has the class and section on the student record.
 const made=await staff('create_pin',{academic_year:'2026-27',class:'5',section:'A',expires_at:soon()});classPin=made.pin;pinId=made.id;
});
const soon=(minutes=60)=>new Date(Date.now()+minutes*60000).toISOString();
async function staff(action,p={},user=admin){
 await db.query("select set_config('request.jwt.claim.sub',$1,false)",[user]);
 try{return (await asRole('authenticated','select public.student_access_admin($1,$2) r',[action,JSON.stringify(p)]))[0].r;}finally{await db.exec("select set_config('request.jwt.claim.sub','',false)");}
}
const req=(method,path,origin=html)=>request(app)[method](path).set('Origin',origin).set('X-Forwarded-Proto','https');
const login=(admission='00123',number='9990000001')=>req('post','/api/auth/login').send({admission,phone:number,classPin,pin});
const own=(admission='00123',password=secret)=>req('post','/api/auth/login').send({method:'password',admission,password,pin});
const setPassword=(body={})=>req('post','/api/auth/password').send({admission:'00123',phone:'9990000001',classPin,newPassword:secret,pin,...body});
const events=async()=>(await db.query('select event,method,class,section from student_sso_private.login_events order by id')).rows;
const cookie=r=>r.headers['set-cookie'][0].split(';')[0];
const auth=(path,signed,body,origin)=>req('post',path,origin).set('Cookie',cookie(signed)).set('X-CSRF-Token',signed.body.csrfToken).send(body);
const restore=(signed,origin)=>req('get','/api/auth/session',origin).set('Cookie',cookie(signed));
const direct=(admission,number,code=classPin)=>asRole('anon','select public.verify_student_class_pin($1,$2,$3) r',[admission,number,code]).then(rows=>rows[0].r);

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
 const locked=await login();assert.equal(locked.status,429);assert.equal(locked.headers['retry-after'],'900');assert.equal((await own()).status,401,'the password method has its own counter');
 assert.equal((await direct('00124',otherPhone)).success,true,'other students are not affected');
 await db.exec("update student_sso_private.rpc_login_attempts set locked_until=now()+interval '1 second'");assert.equal((await direct('00123',phone)).locked,true);
 await db.exec("update student_sso_private.rpc_login_attempts set locked_until=now()-interval '1 second'");
 assert.deepEqual(await direct('00123','+919990000009'),{success:false},'a new count starts after the lock');assert.equal((await direct('00123',phone)).success,true);
 assert.equal((await db.query("select count(*)::int n from student_sso_private.rpc_login_attempts where failures>0 and admission_hash=student_sso_private.rpc_hash('class_pin:00123')")).rows[0].n,0);
});

test('anon and signed-in non-staff cannot read student or session tables or skip the token functions',async()=>{
 const tables=['public.students','public.student_results','public.student_responses','public.student_section_enrollments','public.slide_studio_presentations','public.html_studio_projects','public.choice_attempts','student_sso_private.rpc_sessions','student_sso_private.rpc_login_attempts','student_sso_private.sessions','student_sso_private.class_pins','student_sso_private.student_credentials','student_sso_private.login_events','student_sso_private.signin_secret'];
 for(const table of tables)await assert.rejects(asRole('anon',`select * from ${table}`),{code:'42501'},table);
 assert.deepEqual(await asRole('authenticated','select * from public.students'),[],'row-level security hides every student from non-staff');
 for(const table of ['public.slide_studio_presentations','public.html_studio_projects','student_sso_private.class_pins','student_sso_private.student_credentials','student_sso_private.login_events','student_sso_private.signin_secret','student_sso_private.rpc_sessions','student_sso_private.rpc_login_attempts'])await assert.rejects(asRole('authenticated',`select * from ${table}`),{code:'42501'},table);
 await assert.rejects(asRole('authenticated','truncate public.student_results cascade'),{code:'42501'});
 for(const call of [`student_sso_private.levelup_student_action('${school}','${studentA}','profile','{}')`,`student_sso_private.require_active_student('${school}','${studentA}')`,"student_sso_private.rpc_live_session('x')","student_sso_private.rpc_hash('x')","student_sso_private.class_pin_hash('123456')","student_sso_private.check_class_pin('x','x','x')","public.student_access_admin('students')"])await assert.rejects(asRole('anon',`select ${call}`),{code:'42501'});
 const {rows}=await db.query(`select proname,has_function_privilege('anon',oid,'execute') anon,has_function_privilege('authenticated',oid,'execute') authenticated,has_function_privilege('service_role',oid,'execute') service,prosecdef,proconfig::text cfg from pg_proc where pronamespace='public'::regnamespace and proname in('verify_student_class_pin','verify_student_password','set_student_password','student_login_history','student_session','student_sign_out','student_app_action','student_share_action','student_shared_presentation')`);
 assert.equal(rows.length,9);assert.equal((await db.query("select to_regprocedure('public.verify_student_login(text,text)') r")).rows[0].r,null,'phone-only sign-in is gone');
 assert.equal((await db.query("select count(*)::int n from pg_proc p where pronamespace='student_sso_private'::regnamespace and (has_function_privilege('anon',oid,'execute') or has_function_privilege('authenticated',oid,'execute'))")).rows[0].n,0);for(const r of rows){assert.deepEqual([r.anon,r.authenticated,r.service,r.prosecdef],[true,false,false,true],r.proname);assert.match(r.cfg,/search_path=/);}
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
 const again=await req('post','/api/auth/login').set('Cookie',c).send({admission:'00123',phone:'9990000001',classPin,pin});assert.equal(again.status,200);assert.equal((await restore(signed)).status,401,'a new sign-in ends the old session');
});

test('phones match only as the complete registered number; an admission number used by two schools needs the right phone',async()=>{
 const match=async(stored,typed,e164=null)=>(await db.query('select student_sso_private.rpc_phone_matches($1,$2,$3) r',[e164,stored,typed])).rows[0].r;
 for(const stored of ['9990000001','09990000001','919990000001','+91 99900-00001','(99900) 00001'])assert.equal(await match(stored,phone),true,stored);
 for(const stored of ['+449990000001','90000001','0000001','9990000001, 9990000002','9990000001 ext 2','9990000001/2','',null])assert.equal(await match(stored,phone),false,String(stored));
 for(const typed of ['9990000001','','+',null,'%'])assert.equal(await match('9990000001',typed),false,String(typed));
 assert.equal(await match('9990000001',phone,'+919990000009'),false,'phone_e164 decides when present');
 // The foreign student is in another school, so the school's class PIN never matches them.
 assert.deepEqual(await direct('00123',otherPhone),{success:false});await db.query("update student_sso_private.class_pins set school_id=$1",[otherSchool]);
 const f=await direct('00123',otherPhone);await db.query("update student_sso_private.class_pins set school_id=$1",[school]);const a=await direct('00123',phone);assert.ok(a.success&&f.success);
 const who=async t=>(await asRole('anon','select public.student_session($1) r',[t]))[0].r.student_id;assert.equal(await who(a.token),studentA);assert.equal(await who(f.token),foreign);
 // A configured schoolId keeps out the other school in the same project.
 await db.query('update public.students set phone=$1 where id=$2',['9990000002',foreign]);
 const pinned=build({...config,schools:[{...config.schools[0],schoolId:school}]});const kept=app;app=pinned;
 try{await db.query('update student_sso_private.class_pins set school_id=$1',[otherSchool]);assert.equal((await login('00123','9990000002')).status,401);await db.query('update student_sso_private.class_pins set school_id=$1',[school]);assert.equal((await login()).status,200);}finally{app=kept;}
});

test('cloud saves, conflicts, sharing and Studio activities use only the signed-in student; phone-only verify is refused',async()=>{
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
 const verified=await req('post','/api/students/verify').send({admissionNumber:'00123',phoneNumber:'9990000001',pin});
 assert.equal(verified.status,400);assert.equal(verified.body.error.code,'METHOD_UNAVAILABLE');
});

test('a databaseUrl school and a key-only school work side by side; an unreachable project is a 503',async()=>{
 const old={name:'Old',supabaseUrl:'https://alpha.supabase.co',schoolId:school,phoneCountry:'IN',databaseUrl:'postgresql://runtime'};
 const mixed=readConfig({...base,DATABASE_SSL:'true',SESSION_DATABASE_URL:'postgresql://central',SCHOOLS_FILE:await schoolsFile([old,{supabaseUrl:url,publishableKey:key}])});
 await db.query('update public.students set phone_e164=$1 where id=$2',[phone,studentA]);
 const registry=createSchoolRegistry({config:mixed,poolFor:()=>db,fetcher:supabase});
 app=createApp({config:mixed,store:createStore(db),schools:registry,pins:{resolve:async p=>registry.all()[p==='old'?0:1]}});
 const viaDatabase=await req('post','/api/auth/login').send({admission:'00123',phone,pin:'old'});assert.equal(viaDatabase.status,200);assert.equal('passwords' in viaDatabase.body,false);
 const refused=await req('post','/api/auth/login').send({method:'password',admission:'00123',password:secret,pin:'old'});assert.equal(refused.body.error.code,'METHOD_UNAVAILABLE');
 assert.equal((await req('post','/api/auth/login').send({admission:'00123',phone,classPin:'000000',pin:'old'})).status,200,'a databaseUrl school ignores the class PIN');assert.match(cookie(viaDatabase),/=[\w-]{43}$/);assert.equal(calls.length,0);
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

test('class PINs: section only, hashed, one live PIN per section, expiry, early revoke, same failure for every reason',async()=>{
 assert.match(classPin,/^\d{6}$/);const stored=JSON.stringify((await db.query('select * from student_sso_private.class_pins')).rows);assert.equal(stored.includes(classPin),false);
 const good=await login();assert.equal(good.status,200);assert.equal(good.body.passwords,true);assert.equal(good.body.mustSetPassword,true,'decision: signing in with the class PIN is allowed before a password is set');
 const viaRecord=await login('00124','9990000002');assert.equal(viaRecord.status,200,'no section row: class and section on the student record count');
 const other=await staff('create_pin',{class:'5',section:'b',expires_at:soon()}).catch(e=>e);assert.match(other.message,/No active students/,'a section row wins over the student record');
 await db.query("update public.students set section='C' where id=$1",[studentB]);
 const c=await staff('create_pin',{class:'5',section:'c',expires_at:soon()});
 const bodies=[];const fail=async(admission,number,code)=>{const r=await req('post','/api/auth/login').send({admission,phone:number,classPin:code,pin});assert.equal(r.status,401);bodies.push(r.body);};
 await fail('00123','9990000001',c.pin);await fail('00123','9990000001','12');await fail('00123','9990000009',classPin);await fail('nobody','9990000001',classPin);
 assert.equal((await req('post','/api/auth/login').send({admission:'00123',phone:'9990000001',pin})).body.error.code,'CLASS_PIN_REQUIRED');
 // Replacing a PIN stops it but keeps its sessions; expiry does the same.
 const before=classPin,next=await staff('create_pin',{academic_year:'2026-27',class:'5',section:'A',expires_at:soon()});assert.equal((await restore(good)).status,200);
 await fail('00123','9990000001',before);classPin=next.pin;const fresh=await login();assert.equal(fresh.status,200);
 await db.query("update student_sso_private.class_pins set expires_at=now()-interval '1 second' where id=$1",[next.id]);
 await fail('00123','9990000001',next.pin);assert.equal((await restore(fresh)).status,200,'expiry does not cut off a signed-in student');
 await db.query("update student_sso_private.class_pins set expires_at=now()+interval '1 hour' where id=$1",[next.id]);
 // Revoking ends the sessions opened with that PIN only.
 assert.deepEqual(await staff('revoke_pin',{id:next.id}),{signed_out:1});await fail('00123','9990000001',next.pin);
 assert.equal((await restore(fresh)).status,401);assert.equal((await restore(good)).status,200);
 for(const body of bodies)assert.deepEqual(body,{error:{code:'STUDENT_REJECTED',message:FAILED}});
 const pins=await staff('pins');assert.equal(pins.length,3);assert.equal(JSON.stringify(pins).includes('hash'),false);assert.deepEqual(pins.map(x=>x.status).sort(),['active','revoked','revoked']);
 for(const expires_at of [undefined,'nonsense',soon(-1),soon(31*24*60)])await assert.rejects(staff('create_pin',{academic_year:'2026-27',class:'5',section:'A',expires_at}),/expiry/);
});

test('passwords: first set needs the class PIN, own sign-in needs none, change and flag end other sessions',async()=>{
 assert.deepEqual((await own()).body,{error:{code:'STUDENT_REJECTED',message:FAILED}},'no password yet');
 for(const newPassword of ['short','00123','+91 99900 00001','9990000001','x'.repeat(73),' '.repeat(9)])assert.equal((await setPassword({newPassword})).body.error.code,'WEAK_PASSWORD',newPassword);
 for(const wrong of [{classPin:'000000'===classPin?'000001':'000000'},{phone:'9990000009'},{admission:'nobody'}])assert.deepEqual((await setPassword(wrong)).body,{error:{code:'STUDENT_REJECTED',message:FAILED}});
 const first=await setPassword();assert.equal(first.status,200);assert.equal(first.body.mustSetPassword,false);
 const row=(await db.query('select * from student_sso_private.student_credentials')).rows[0];assert.match(row.password_hash,/^\$2a\$10\$/);assert.equal(JSON.stringify(row).includes(secret),false);
 const signed=await own();assert.equal(signed.status,200);assert.equal(signed.body.accountKey,first.body.accountKey);
 for(const r of [await own('00123',secret+'x'),await own('nobody')])assert.deepEqual(r.body,{error:{code:'STUDENT_REJECTED',message:FAILED}});
 const changed=await setPassword({newPassword:'another good one'});assert.equal(changed.status,200);
 assert.equal((await restore(signed)).status,401,'changing the password ends other sessions');assert.equal((await own()).status,401);assert.equal((await own('00123','another good one')).status,200);
 // Flag: sessions end and the old password stops; only the class PIN flow clears it.
 const open=await own('00123','another good one');assert.deepEqual(await staff('flag',{student_ids:[studentA]}),{flagged:1});
 assert.equal((await restore(open)).status,401);assert.deepEqual((await own('00123','another good one')).body,{error:{code:'STUDENT_REJECTED',message:FAILED}});
 const viaPin=await login();assert.equal(viaPin.body.mustSetPassword,true);assert.equal((await own('00123','another good one')).status,401,'a class PIN sign-in does not clear the flag');
 assert.equal((await setPassword()).status,200);assert.equal((await own()).status,200);
});

test('limits: 5 per admission number for each method; 100 per class PIN in a 15-minute window',async()=>{
 await setPassword();for(let i=0;i<5;i++)assert.equal((await own('00123','wrong wrong')).status,401);
 assert.equal((await own()).status,429,'right password, 6th try');assert.equal((await login()).status,200,'class PIN sign-in is counted separately');
 assert.equal((await setPassword()).status,200);assert.equal((await own()).status,200,'a new password lifts the password lock');
 const guesses=async(n,admission)=>{for(let i=0;i<n;i++)await direct(admission??`x${i}`,phone);};
 await db.exec('delete from student_sso_private.rpc_login_attempts');
 await guesses(99);assert.equal((await direct('00123',phone)).success,true,'99 wrong tries do not stop the class');
 await direct('y',phone);assert.deepEqual(await direct('00123',phone),{success:false,locked:true});assert.equal((await setPassword()).status,429);
 assert.equal((await own()).status,200,'own sign-in still works while the class PIN is locked');
 await db.exec("update student_sso_private.rpc_login_attempts set locked_until=now()-interval '1 second' where locked_until is not null");assert.equal((await direct('00123',phone)).success,true);
 // The PIN window is fixed: steady typing mistakes over a day never add up to a lock.
 await db.exec('delete from student_sso_private.rpc_login_attempts');await guesses(99);
 await db.exec("update student_sso_private.rpc_login_attempts set window_started=now()-interval '16 minutes'");await direct('z',phone);assert.equal((await direct('00123',phone)).success,true);
 // Wrong or expired PINs count for the admission number only.
 await db.exec('delete from student_sso_private.rpc_login_attempts');await staff('revoke_pin',{id:pinId});for(let i=0;i<5;i++)await direct('00123',phone);assert.equal((await direct('00123',phone)).locked,true);
 assert.equal((await db.query('select count(*)::int n from student_sso_private.rpc_login_attempts')).rows[0].n,1);
});

test('one student on the shared network cannot use up everyone’s sign-ins',async()=>{
 let last;for(let i=0;i<40;i++)last=await login('00124','9990000009');assert.equal(last.status,429);
 assert.equal((await login()).status,200);
});

test('history: each sign-in and password change with time, method and section; a student sees only their own',async()=>{
 const a=await login();await login('00124','9990000002');await setPassword();await own();await own('00123','wrong wrong');
 const at={class:'5',section:'A'};
 assert.deepEqual(await events(),[{event:'sign_in',method:'class_pin',...at},{event:'sign_in',method:'class_pin',...at},{event:'password_change',method:'class_pin',...at},{event:'sign_in',method:'class_pin',...at},{event:'sign_in',method:'password',...at}]);
 assert.equal((await req('get','/api/auth/history').set('Cookie',cookie(a))).status,401,'that session ended with the password change');
 const mine=await req('get','/api/auth/history').set('Cookie',cookie(await own()));assert.equal(mine.status,200);assert.equal(mine.body.data.length,5);assert.equal(mine.body.data[0].method,'password');assert.ok(Date.parse(mine.body.data[0].at));
 assert.equal(/00124|Synthetic B|student_id/.test(JSON.stringify(mine.body)),false);
 const all=await staff('history');assert.equal(all.length,6);assert.ok(all.some(e=>e.name==='Synthetic B'));assert.equal((await staff('history',{admission:'00124'})).length,1);assert.equal((await staff('history',{before:all[4].id})).length,1);
 await assert.rejects(asRole('anon',"select public.student_login_history('x')"),{code:'42501'});
});

test('only a Ledger admin manages class PINs, flags and history',async()=>{
 for(const user of [accountant,teacher,''])for(const action of ['sections','pins','create_pin','revoke_pin','students','flag','history'])await assert.rejects(staff(action,{},user),{code:'42501'},`${user} ${action}`);
 assert.deepEqual(await staff('sections'),[{academic_year:'2026-27',class:'5',section:'A',students:1}]);
 const list=await staff('students');assert.deepEqual(list.map(s=>[s.name,s.section,s.has_password,s.must_reset]),[['Synthetic A','A',false,true],['Synthetic B','a',false,true]]);
 assert.equal(JSON.stringify(list).includes('99900'),false);await assert.rejects(staff('flag',{student_ids:[foreign]}),/at least one/);await assert.rejects(staff('revoke_pin',{id:teacher}),/already/);
});

test('result_report (010) through student_app_action: own result only, the same refusal for everything else, 401 when signed out',async()=>{
 const quiz='44444444-4444-4444-8444-444444444444',question='55555555-5555-4555-8555-555555555555';
 const ofA='66666666-6666-4666-8666-666666666666',ofB='77777777-7777-4777-8777-777777777777';
 await db.query("insert into public.profiles(id,email) values($1,'t@example.test') on conflict do nothing",[teacher]);
 await db.query(`insert into public.question_bank(id,teacher_id,type,syllabus_tag,question_text,option_a,option_b,option_c,option_d,correct_option)
  values($1,$2,'MCQ','Maths','Synthetic?','1','2','3','4','B')`,[question,teacher]);
 await db.query("insert into public.quizzes(id,teacher_id,title,question_count,duration_minutes,access_code) values($1,$2,'Synthetic RPC quiz',1,10,'SYNRPC')",[quiz,teacher]);
 await db.query('insert into public.quiz_questions(quiz_id,question_bank_id) values($1,$2)',[quiz,question]);
 const snap=answer=>JSON.stringify([{question_bank_id:question,question_text:'Synthetic?',student_answer:answer,question_type:'MCQ',question_order:1}]);
 await db.query(`insert into public.student_results(id,quiz_id,student_name,admission_number,score,total_questions,response_snapshot,school_id,student_id)
  values($1,$3,'Synthetic A','00123',1,1,$4,$5,$6),($2,$3,'Synthetic B','00124',0,1,$7,$5,$8)`,[ofA,ofB,quiz,snap('B'),school,studentA,snap('A'),studentB]);
 try{
  const a=await login(),b=await login('00124','9990000002');assert.equal(a.status,200);assert.equal(b.status,200);
  const report=(s,result_id)=>auth('/api/apps/levelup/action',s,{action:'result_report',payload:{result_id}},levelup);
  const own=await report(a,ofA);assert.equal(own.status,200);
  assert.equal(own.body.data.title,'Synthetic RPC quiz');assert.equal(own.body.data.result.id,ofA);assert.equal(own.body.data.questions[0].correct_option,'B');
  assert.equal(JSON.stringify(own.body).includes('Synthetic B'),false);
  assert.ok(calls.some(c=>c.name==='student_app_action'&&c.args.action==='result_report'),'goes through the RPC function');
  for(const r of [await report(b,ofA),await report(a,ofB),await report(a,'99999999-9999-4999-8999-999999999999'),await report(a,'nope')]){
   assert.equal(r.status,400);assert.equal(r.body.error.message,'Result not found.');
  }
  await db.query('update public.student_results set school_id=$1 where id=$2',[otherSchool,ofA]);
  assert.equal((await report(a,ofA)).body.error.message,'Result not found.','wrong school');
  assert.equal((await req('post','/api/apps/levelup/action',levelup).send({action:'result_report',payload:{result_id:ofA}})).status,401);
  assert.equal((await auth('/api/auth/logout',a,{})).status,204);assert.equal((await report(a,ofA)).status,401,'after sign-out');
 }finally{
  await db.query('delete from public.student_results where id in ($1,$2)',[ofA,ofB]);
  await db.query('delete from public.quizzes where id=$1',[quiz]);await db.query('delete from public.question_bank where id=$1',[question]);
 }
});

test('library (013) through student_app_action: own loans and reservations only, same refusal for another student',async()=>{
 const book=(await db.query("insert into public.library_books(school_id,title) values($1,'Synthetic RPC book') returning id",[school])).rows[0].id;
 const copy=(await db.query("insert into public.library_copies(school_id,book_id,accession_no) values($1,$2,'RPC-1') returning id",[school,book])).rows[0].id;
 await db.query('insert into public.library_loans(school_id,copy_id,student_id) values($1,$2,$3)',[school,copy,studentA]);
 try{
  const a=await login(),b=await login('00124','9990000002');assert.equal(a.status,200);assert.equal(b.status,200);
  const get=(s,path)=>req('get',path).set('Cookie',cookie(s));
  const mine=(await get(a,'/api/library/my-loans')).body.data;assert.equal(mine.length,1);assert.equal(mine[0].title,'Synthetic RPC book');
  assert.deepEqual((await get(b,'/api/library/my-loans')).body,{data:[]});
  assert.ok(calls.some(c=>c.name==='student_app_action'&&c.args.app==='librarytracker'&&c.args.action==='my_loans'),'goes through the RPC function');
  const made=await auth('/api/library/reservations',a,{bookId:book,studentId:studentB});assert.equal(made.status,201);
  assert.equal((await db.query('select student_id from public.library_reservations where id=$1',[made.body.data.id])).rows[0].student_id,studentA);
  assert.equal((await auth('/api/library/reservations',a,{bookId:book})).body.error.code,'LIBRARY_RULE');
  const theirs=await auth(`/api/library/reservations/${made.body.data.id}/cancel`,b,{});assert.equal(theirs.status,400);
  assert.equal(theirs.body.error.message,'Reservation not found or it can no longer be cancelled.');
  assert.deepEqual((await get(b,'/api/library/my-reservations')).body,{data:[]});
  assert.equal((await auth(`/api/library/reservations/${made.body.data.id}/cancel`,a,{})).body.data.status,'cancelled');
  // anon with no valid session token gets nothing, and cannot reach the private function or the tables.
  await assert.rejects(asRole('anon',"select public.student_app_action('0'||repeat('a',63),'librarytracker','my_loans','{}')"),{code:'42501'});
  await assert.rejects(asRole('anon','select 1 from public.library_loans'),/permission denied/);
  assert.equal((await auth('/api/auth/logout',a,{})).status,204);assert.equal((await get(a,'/api/library/my-loans')).status,401,'after sign-out');
 }finally{
  await db.exec('delete from public.library_reservations;delete from public.library_loans;delete from public.library_copies;delete from public.library_books');
 }
});
