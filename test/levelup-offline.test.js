// LevelUp offline mode (migration 020): prepare, a late upload with both times, and nothing changed for other quizzes.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import request from 'supertest';
import {fixture,studentA,phone} from './fixtures.js';

const origin='https://levelup.technikh.com',MIN=60000;
const teacher='cccccccc-cccc-4ccc-8ccc-cccccccccccc',otherTeacher='dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const sql=name=>readFile(new URL(`../sql/${name}`,import.meta.url),'utf8');
const req=(f,path)=>request(f.app).post(path).set('Origin',origin).set('X-Forwarded-Proto','https');
const login=(f,admission='00123')=>req(f,'/api/auth/login').send({admission,phone});
const send=(f,signed,action,payload={})=>req(f,'/api/apps/levelup/action').set('Cookie',signed.headers['set-cookie'][0].split(';')[0]).set('X-CSRF-Token',signed.body.csrfToken).send({action,payload});
const act=async(...args)=>{const r=await send(...args);assert.equal(r.status,200,JSON.stringify(r.body));return r.body.data;};
const refused=async(...args)=>{const r=await send(...args);assert.equal(r.status,400);return r.body.error.message;};
const uuid=(kind,n)=>`${kind}0000000-0000-4000-8000-00000000000${n}`;
const Q={mcq:uuid('1',1),fib:uuid('1',2),html:uuid('1',3)},online=uuid('2',1),offline=uuid('2',2),choice=uuid('2',3),choiceOffline=uuid('2',4),pool=uuid('2',5);

async function levelup(t,{upTo=20}={}){
 const f=await fixture({LEVELUP_RPC:'levelup_student_action'});t.after(()=>f.close());const {db}=f;
 await db.exec(`create schema auth;create table auth.users(id uuid primary key,raw_app_meta_data jsonb default '{}');
  create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
  grant usage on schema auth to anon,authenticated;grant execute on function auth.uid() to anon,authenticated;
  create table public.users(id uuid primary key,school_id uuid);
  create table public.student_section_enrollments(school_id uuid,student_id uuid,academic_year text,class text,section text,roll_number text,status text);
  create function public.section_roll_key(roll text) returns text language sql immutable as $$select roll$$;`);
 for(const name of ['005_levelup_quiz.sql','006_levelup_omr.sql','010_levelup_result_report.sql','012_question_tags.sql'])await db.exec(await sql(name));
 if(upTo>=20){const text=await sql('020_levelup_offline.sql');await db.exec(text);await db.exec(text);} // safe to run twice
 await db.query('insert into auth.users(id) values($1),($2)',[teacher,otherTeacher]);
 await db.query("insert into public.profiles(id,email) values($1,'t@example.test'),($2,'o@example.test')",[teacher,otherTeacher]);
 const bank=[[Q.mcq,'MCQ','2 + 2 = ?','3','4','5','6','B'],[Q.fib,'FIB','The capital of France is ___',null,null,null,null,'Paris'],[Q.html,'HTML','Write HTML code for a heading',null,null,null,null,'<h1>Hi</h1>']];
 for(const q of bank)await db.query("insert into public.question_bank(id,teacher_id,type,syllabus_tag,question_text,option_a,option_b,option_c,option_d,correct_option,created_at) values($1,$9,$2,'Synthetic',$3,$4,$5,$6,$7,$8,'2026-01-01')",[...q,teacher]);
 const quiz=async(id,code,{count=3,sets=null,off=false,start=null,submit=null}={})=>{
  await db.query('insert into public.quizzes(id,teacher_id,title,question_count,duration_minutes,access_code,offline_mode,start_otp,submit_otp,choice_set_count) values($1,$2,$3,$4,10,$5,$6,$7,$8,$9)',[id,teacher,`Quiz ${code}`,count,code,off,start,submit,sets]);
  for(const [i,q] of bank.entries())if(!sets)await db.query('insert into public.quiz_questions(id,quiz_id,question_bank_id) values($1,$2,$3)',[id.slice(0,-3)+`${id.at(-1)}0${i}`,id,q[0]]);
 };
 await quiz(online,'ONLINE');await quiz(offline,'OFF1',{off:true,start:'1111',submit:'2222'});await quiz(pool,'POOL',{count:1,off:true,start:'1111',submit:'2222'});
 await quiz(choice,'CHOICE',{sets:2});await quiz(choiceOffline,'CHOFF',{sets:2,off:true});
 const paper=(await db.query("select jsonb_agg(to_jsonb(q)-'teacher_id' order by id) p from public.question_bank q")).rows[0].p;
 for(const [id,start,submit] of [[choice,null,null],[choiceOffline,'1111','2222']])await db.query('insert into public.choice_papers(quiz_id,papers,start_otp,submit_otp) values($1,$2,$3,$4)',[id,JSON.stringify([paper,paper]),start,submit]);
 const as=async(user,query,params=[])=>{await db.exec('set role authenticated');await db.query("select set_config('request.jwt.claim.sub',$1,false)",[user]);
  try{return (await db.query(query,params)).rows;}finally{await db.exec("reset role;select set_config('request.jwt.claim.sub','',false)");}};
 return {...f,as,row:async(query,params=[])=>(await db.query(query,params)).rows[0]};
}
const answers={[Q.mcq]:'B',[Q.fib]:'paris',[Q.html]:'<h1>Hi</h1>'};
const times=(startedAgo,finishedAgo)=>({started_at:new Date(Date.now()-startedAgo).toISOString(),finished_at:new Date(Date.now()-finishedAgo).toISOString()});
// The student prepared this long ago.
const preparedAgo=(f,ms)=>f.db.query("update student_sso_private.levelup_offline set prepared_at=clock_timestamp()-$1*interval '1 millisecond'",[ms]);

test('prepare: questions without answers, a hash that fits only the Start OTP, the same again, and no time runs',async t=>{
 const f=await levelup(t),s=await login(f);
 for(const quiz_id of [offline,choiceOffline]){
  const p=await act(f,s,'prepare',{quiz_id}),text=JSON.stringify(p);
  assert.equal(p.questions.length,3);assert.equal(p.duration_minutes,10);assert.ok(Math.abs(Date.parse(p.server_now)-Date.now())<5000);
  for(const leak of ['correct_option','teacher_id','Paris','<h1>Hi','1111','2222','submit_otp','start_otp'])assert.equal(text.includes(leak),false,leak);
  const hash=otp=>createHash('sha256').update(`${p.start_salt}:${otp}`).digest('hex');
  assert.equal(p.start_hash,hash('1111'));assert.notEqual(p.start_hash,hash('2222'));
  const again=await act(f,s,'prepare',{quiz_id});delete again.server_now;delete p.server_now;assert.deepEqual(again,p);
  const other=await act(f,await login(f,'00124'),'prepare',{quiz_id});assert.notEqual(other.start_salt,p.start_salt,'a salt for each student');
  assert.equal((await act(f,s,'open',{access_code:quiz_id===offline?'OFF1':'CHOFF'})).submitted,false);
 }
 assert.equal((await f.row('select count(*)::int n from student_sso_private.levelup_attempts')).n,0);
 assert.equal((await f.row('select count(*)::int n from public.choice_attempts where deadline is not null or submitted_at is not null')).n,0);
 // The one question of a pool is chosen once.
 const first=(await act(f,s,'prepare',{quiz_id:pool})).questions.map(q=>q.id);assert.equal(first.length,1);
 for(let i=0;i<5;i++)assert.deepEqual((await act(f,s,'prepare',{quiz_id:pool})).questions.map(q=>q.id),first);
 // A new Start OTP of the teacher gives a new hash.
 await f.db.query("update public.quizzes set start_otp='3333' where id=$1",[offline]);
 const p=await act(f,s,'prepare',{quiz_id:offline});assert.equal(p.start_hash,createHash('sha256').update(`${p.start_salt}:3333`).digest('hex'));
});

test('prepare refuses ordinary quizzes, unknown quizzes, no Start OTP, and submitted or closed quizzes',async t=>{
 const f=await levelup(t),s=await login(f);
 for(const quiz_id of [online,choice])assert.equal(await refused(f,s,'prepare',{quiz_id}),'This quiz does not use offline mode.');
 for(const quiz_id of [uuid('9',9),'x',undefined])assert.match(await refused(f,s,'prepare',{quiz_id}),/No quiz matches/);
 await act(f,s,'start',{quiz_id:offline,otp:'1111'});await act(f,s,'submit',{quiz_id:offline,otp:'2222',answers});
 assert.deepEqual(await act(f,s,'prepare',{quiz_id:offline}),{submitted:true});
 await f.as(teacher,"select public.choice_teacher_action($1,'close')",[choiceOffline]);
 assert.equal((await act(f,s,'prepare',{quiz_id:choiceOffline})).closed,true);
 await f.db.query('update public.quizzes set start_otp=null where id=$1',[pool]);assert.match(await refused(f,s,'prepare',{quiz_id:pool}),/no Start OTP/);
});

test('a prepared student does not stop the teacher, and is in no report',async t=>{
 const f=await levelup(t),s=await login(f);
 await act(f,s,'prepare',{quiz_id:choiceOffline});await act(f,s,'prepare',{quiz_id:offline});
 const history=await act(f,s,'history');assert.deepEqual(history,{choice:[],regular:[]});
 const data=(await f.as(teacher,"select public.choice_teacher_action($1,'release') d",[choiceOffline]))[0].d;
 assert.ok(data.released_at);assert.deepEqual(data.attempts,[]);
 assert.equal((await f.as(teacher,'select * from public.student_results')).length,0);
});

test('a late upload of a regular quiz is accepted with all times; a wrong OTP, a lost reply and another PC are safe',async t=>{
 const f=await levelup(t),s=await login(f);
 await act(f,s,'prepare',{quiz_id:offline});await preparedAgo(f,180*MIN);
 const upload={quiz_id:offline,otp:'2222',answers,attachments:{[Q.html]:[{name:'a.txt',dataUrl:'data:,a'}]},...times(120*MIN,112*MIN)};
 assert.equal(await refused(f,s,'submit',{...upload,otp:'1111'}),'Invalid Submit OTP.');
 assert.equal((await f.row('select count(*)::int n from public.student_results')).n,0);
 assert.equal((await f.row('select count(*)::int n from student_sso_private.levelup_attempts')).n,0,'a wrong OTP leaves nothing behind');
 const first=await act(f,s,'submit',upload);assert.equal(first.score,2);assert.equal(first.first_submit,true);assert.equal(first.same_answers,true);assert.equal(first.marks.length,3);
 // The teacher reads the times under the rules that were there already.
 const [row]=await f.as(teacher,'select started_at,finished_at,uploaded_at,completed_at,late_minutes,response_snapshot from public.student_results');
 assert.equal(row.started_at.toISOString(),upload.started_at);assert.equal(row.finished_at.toISOString(),upload.finished_at);
 assert.ok(Date.now()-row.uploaded_at<60000&&Date.now()-row.completed_at<60000);assert.ok([110,111].includes(row.late_minutes));
 assert.equal(row.response_snapshot.find(x=>x.question_bank_id===Q.html).attachments[0].name,'a.txt');
 assert.equal((await f.as(otherTeacher,'select * from public.student_results')).length,0);
 // The reply was lost: the same again gives the marks again and changes nothing.
 const again=await act(f,s,'submit',upload);assert.equal(again.first_submit,undefined);assert.equal(again.same_answers,true);
 assert.deepEqual([again.result_id,again.score,again.marks],[first.result_id,first.score,first.marks]);
 const otherPc=await act(f,s,'submit',{...upload,answers:{...answers,[Q.mcq]:'A'},...times(5*MIN,MIN)});
 assert.equal(otherPc.same_answers,false);assert.equal(otherPc.score,2);
 assert.equal((await f.row('select count(*)::int n from public.student_responses')).n,3);
 // An uploaded workbook whose address is another one the second time is still the same answer.
 await f.db.query("update public.student_results set response_snapshot=jsonb_set(response_snapshot,'{2,student_answer}','\"[EXCEL_FILE] https://x/1 a b.xlsx\"')");
 const book=(await f.row('select response_snapshot->2->>\'question_bank_id\' id from public.student_results')).id;
 for(const [answer,same] of [['[EXCEL_FILE]  a b.xlsx',true],['[EXCEL_FILE]  other.xlsx',false]])assert.equal((await act(f,s,'submit',{...upload,answers:{...answers,[book]:answer}})).same_answers,same);
 assert.equal((await f.row('select started_at from public.student_results')).started_at.toISOString(),upload.started_at);
 assert.equal((await act(f,s,'result_report',{result_id:first.result_id})).result.score,2);
});

test('a late upload of a choice quiz: times for the owner only, closed means wait, the same twice is fine',async t=>{
 const f=await levelup(t),s=await login(f);
 const {paper}=await act(f,s,'prepare',{quiz_id:choiceOffline});await preparedAgo(f,60*MIN);
 const sent={[Q.mcq]:'B',[Q.fib]:'Rome'},upload={quiz_id:choiceOffline,otp:'2222',answers:{...sent,[Q.html]:'  '},...times(40*MIN,35*MIN)};
 assert.equal(await refused(f,s,'submit',{...upload,otp:''}),'Invalid Submit OTP.');
 await f.as(teacher,"select public.choice_teacher_action($1,'close')",[choiceOffline]);assert.equal(await refused(f,s,'submit',upload),'This quiz is closed.');
 await f.as(teacher,"select public.choice_teacher_action($1,'open')",[choiceOffline]);
 const first=await act(f,s,'submit',upload);assert.equal(first.first_submit,true);
 const again=await act(f,s,'submit',upload);assert.deepEqual(again,{submitted:true,same_answers:true});
 assert.equal((await act(f,s,'submit',{...upload,answers:{[Q.mcq]:'A'}})).same_answers,false);
 const [time]=await f.as(teacher,'select * from public.choice_offline_times($1)',[choiceOffline]);
 assert.equal(time.started_at.toISOString(),upload.started_at);assert.equal(time.finished_at.toISOString(),upload.finished_at);assert.ok([30,31].includes(time.late_minutes));
 assert.deepEqual(await f.as(otherTeacher,'select * from public.choice_offline_times($1)',[choiceOffline]),[]);
 await f.db.exec('set role anon');await assert.rejects(f.db.query('select * from public.choice_offline_times($1)',[choiceOffline]),/permission denied/);await f.db.exec('reset role');
 const load=(await f.as(teacher,"select public.choice_teacher_action($1,'load') d",[choiceOffline]))[0].d;
 assert.equal(load.attempts.length,1);assert.equal(load.attempts[0].id,time.attempt_id);assert.equal(load.attempts[0].paper,paper-1);assert.equal('late_minutes' in load.attempts[0],false,'old pages get the old answer');
});

test('odd times never cost the answers: they are left empty, and small clock differences are fine',async t=>{
 const f=await levelup(t),s=await login(f);
 const odd=[{started_at:null,finished_at:null},{started_at:'yesterday',finished_at:'{}'},{started_at:'-infinity',finished_at:'infinity'},times(5*MIN,8*MIN),times(-600*MIN,-601*MIN),times(3000*MIN,2995*MIN),times(50*MIN,MIN),{started_at:{},finished_at:[1]}];
 for(const wrong of odd){
  await act(f,s,'prepare',{quiz_id:offline});await preparedAgo(f,60*MIN);
  assert.equal((await act(f,s,'submit',{quiz_id:offline,otp:'2222',answers,...wrong})).score,2,JSON.stringify(wrong));
  const row=await f.row('select started_at,finished_at,late_minutes,uploaded_at from public.student_results');
  assert.deepEqual([row.started_at,row.finished_at,row.late_minutes],[null,null,null],JSON.stringify(wrong));assert.ok(row.uploaded_at);
  await f.db.exec('delete from public.student_results'); // the teacher lets the student try again
 }
 await act(f,s,'prepare',{quiz_id:offline});await preparedAgo(f,60*MIN);
 await act(f,s,'submit',{quiz_id:offline,otp:'2222',answers,...times(6*MIN,-2*MIN)});
 const row=await f.row('select finished_at,uploaded_at,late_minutes from public.student_results');
 assert.equal(row.finished_at.getTime(),row.uploaded_at.getTime());assert.equal(row.late_minutes,0);
});

test('the older page still starts online with 90 seconds, also after prepare and with the same question',async t=>{
 const f=await levelup(t),s=await login(f);
 const chosen=(await act(f,s,'prepare',{quiz_id:pool})).questions;
 assert.equal(await refused(f,s,'start',{quiz_id:pool,otp:'0000'}),'Invalid Start OTP.');
 assert.deepEqual((await act(f,s,'start',{quiz_id:pool,otp:'1111'})).questions,chosen);
 assert.deepEqual(await act(f,s,'prepare',{quiz_id:pool}),{online:true},'the time that runs online stays');
 await f.db.query("update student_sso_private.levelup_attempts set deadline=now()-interval '91 seconds'");
 assert.equal(await refused(f,s,'submit',{quiz_id:pool,otp:'2222',answers}),'The submission window has ended.');
 await act(f,s,'prepare',{quiz_id:choiceOffline});const started=await act(f,s,'start',{quiz_id:choiceOffline,otp:'1111'});
 assert.ok(Date.parse(started.deadline)-Date.parse(started.server_now)>9*MIN,'the whole time from now');
 await f.db.query("update public.choice_attempts set deadline=now()-interval '91 seconds'");
 assert.equal(await refused(f,s,'submit',{quiz_id:choiceOffline,otp:'2222',answers}),'The submission window has ended.');
});

test('the times of a PC open nothing on ordinary quizzes, without prepare, or for another student',async t=>{
 const f=await levelup(t),s=await login(f);
 for(const quiz_id of [online,choice,offline,choiceOffline])assert.equal(await refused(f,s,'submit',{quiz_id,otp:'2222',answers,...times(5*MIN,MIN)}),'Start the quiz first.');
 for(const quiz_id of [online,choice])await act(f,s,'start',{quiz_id});
 await f.db.query("update student_sso_private.levelup_attempts set deadline=now()-interval '91 seconds'");await f.db.query("update public.choice_attempts set deadline=now()-interval '91 seconds'");
 for(const quiz_id of [online,choice])assert.equal(await refused(f,s,'submit',{quiz_id,answers,...times(5*MIN,MIN)}),'The submission window has ended.');
 await act(f,s,'prepare',{quiz_id:offline});
 assert.equal(await refused(f,await login(f,'00124'),'submit',{quiz_id:offline,otp:'2222',answers,...times(5*MIN,MIN)}),'Start the quiz first.');
 // The teacher switched offline mode off after students had taken the quiz: their answers still arrive.
 await f.db.query('update public.quizzes set offline_mode=false,start_otp=null,submit_otp=null where id=$1',[offline]);
 assert.equal((await act(f,s,'submit',{quiz_id:offline,otp:'2222',answers,...times(4*MIN,MIN)})).first_submit,true);
 for(const role of ['anon','authenticated','technikh_sso_runtime'])for(const call of [`levelup_offline_prepare(null,null,null)`,`levelup_offline_submit(null,null,null,'{}')`,`levelup_student_action_v19(null,null,'profile','{}')`]){
  await f.db.exec(`set role ${role}`);await assert.rejects(f.db.query(`select student_sso_private.${call}`),/permission denied/);await f.db.exec('reset role');
 }
 await f.db.query("update public.students set status='inactive' where id=$1",[studentA]);assert.equal((await send(f,s,'prepare',{quiz_id:offline})).status,401);
});

// The same calls on a database before and after 020 must give the same answers, also those of the older page.
test('before and after 020: identical answers for online quizzes and for the older offline page',async t=>{
 const calls=async f=>{
  const out=[],s=await login(f),b=await login(f,'00124');
  const note=async(signed,action,payload)=>{const r=await send(f,signed,action,payload);out.push([action,payload,r.status,r.body]);};
  for(const [quiz_id,code] of [[online,'online'],[choice,'choice'],[offline,'off1'],[choiceOffline,'choff']]){
   const otp=quiz_id===offline||quiz_id===choiceOffline;
   await note(s,'open',{access_code:code});await note(s,'submit',{quiz_id,answers});
   if(otp)await note(s,'start',{quiz_id,otp:'9'});
   await note(s,'start',{quiz_id,otp:'1111'});await note(s,'start',{quiz_id,otp:'1111'});
   if(otp)await note(s,'submit',{quiz_id,otp:'9',answers});
   await note(s,'submit',{quiz_id,otp:'2222'});await note(s,'submit',{quiz_id,otp:'2222',answers});await note(s,'submit',{quiz_id,otp:'2222',answers:{}});
   await note(s,'start',{quiz_id,otp:'1111'});await note(s,'open',{quiz_id});await note(s,'review',{quiz_id});
   await note(b,'start',{quiz_id,otp:'1111'});
   for(const seconds of [89,91]){ // the 90 seconds
    await f.db.query(`update student_sso_private.levelup_attempts set deadline=clock_timestamp()-interval '${seconds} seconds'`);
    await f.db.query(`update public.choice_attempts set deadline=clock_timestamp()-interval '${seconds} seconds' where submitted_at is null`);
    await note(b,'start',{quiz_id,otp:'1111'});if(seconds===91)await note(b,'submit',{quiz_id,otp:'2222',answers});
   }
  }
  for(const action of ['history','profile'])await note(s,action,{});
  await note(s,'start',{quiz_id:'x'});await note(s,'start',{});await note(s,'open',{access_code:'NOPE'});await note(s,'drop',{});
  const result=(await f.row('select id from public.student_results where quiz_id=$1',[online])).id;await note(s,'result_report',{result_id:result});
  out.push((await f.as(teacher,"select public.choice_teacher_action($1,'load') d",[choice]))[0].d);
  return out;
 };
 const clean=(out)=>{const ids=new Map();return JSON.parse(JSON.stringify(out),(key,value)=>{
  if(key==='paper')return 'paper';
  if(typeof value!=='string')return value;
  if(/^\d{4}-\d\d-\d\dT/.test(value)&&!value.startsWith('2026-01-01'))return 'time';
  if(/^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(value)&&!/^[129]0000000/.test(value)){if(!ids.has(value))ids.set(value,`id${ids.size}`);return ids.get(value);}
  return value;
 });};
 const [before,after]=await Promise.all([levelup(t,{upTo:12}).then(calls),levelup(t).then(calls)]);
 assert.ok(before.length>60);
 const a=clean(before),b=clean(after);for(const i of a.keys())assert.deepEqual(b[i],a[i]);
 const status=before.filter(x=>x[0]==='start'||x[0]==='submit').map(x=>JSON.stringify(x[3]));
 assert.equal(status.filter(x=>x.includes('submission window has ended')).length,4);assert.equal(status.filter(x=>x.includes('"expired":true')).length,4);
});

test('a database without 020 says so in the way the page expects, and 020 needs 005',async t=>{
 const f=await levelup(t,{upTo:12}),s=await login(f);
 assert.equal(await refused(f,s,'prepare',{quiz_id:offline}),'Unknown quiz action.');
 const bare=await fixture();t.after(()=>bare.close());
 await assert.rejects(bare.db.exec(await sql('020_levelup_offline.sql')),/Apply 005_levelup_quiz.sql before 020/);
});
