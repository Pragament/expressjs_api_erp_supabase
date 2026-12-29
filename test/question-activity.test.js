// Migration 015: question_bank gets activity_url, and result_report returns it for each question.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {school,studentA,studentB,NOT_FOUND,sql,login,report,setup} from './result-report-fixture.js';

const LINK='https://edulabs.technikh.com/activities/7/mathematics/integers/integers-number-line/index.html';
const prepare=async t=>{const f=await setup(t,{tags:true}),migration=await sql('015_question_activity.sql');await f.db.exec(migration);await f.db.exec(migration);return f;};

test('015: each question in the report has activity_url, and the 012 tags stay',async t=>{
 const f=await prepare(t);
 const [one,two]=f.paper;
 await f.db.query("update public.question_bank set activity_url=$2,chapter='Integers' where id=$1",[one,LINK]);
 const r=await report(f,await login(f),await f.resultOf(studentA,f.paperQuiz));assert.equal(r.status,200);
 const byId=Object.fromEntries(r.body.data.questions.map(q=>[q.id,q]));
 assert.deepEqual([byId[one].activity_url,byId[one].chapter],[LINK,'Integers']);
 assert.equal(byId[two].activity_url,null,'questions without a link give null');
});

test("015: someone else's result stays closed, and only the action can reach the function",async t=>{
 const f=await prepare(t);
 await f.db.query('update public.question_bank set activity_url=$1',[LINK]);
 const refused=await report(f,await login(f),await f.resultOf(studentB,f.paperQuiz));
 assert.equal(refused.status,400);assert.equal(refused.body.error.message,NOT_FOUND);assert.equal(JSON.stringify(refused.body).includes('edulabs'),false);
 const id=await f.resultOf(studentA,f.paperQuiz);
 for(const role of ['anon','authenticated','technikh_sso_runtime']){
  await f.db.exec(`set role ${role}`);
  try{await assert.rejects(f.db.query(`select student_sso_private.levelup_result_report('${school}','${studentA}','{"result_id":"${id}"}')`),/permission denied/,role);}
  finally{await f.db.exec('reset role');}
 }
});

test('015: refuses to run before 012',async t=>{
 const bare=new PGlite();t.after(()=>bare.close());
 await bare.exec('create table public.question_bank(id uuid primary key,syllabus_tag text not null)');
 await assert.rejects(bare.exec(await sql('015_question_activity.sql')),/Apply 012_question_tags.sql before 015/);
});
