// Library Tracker: lending kits and materials and taking them back (migration 017). PGlite, synthetic data only.
// Staff calls run as "authenticated" with a fake auth.uid(), like test/library-items.test.js.
import {test,before,after,beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
import {fixture,school,otherSchool,studentA,studentB} from './fixtures.js';
const sql=name=>readFile(new URL(`../sql/${name}`,import.meta.url),'utf8');
const librarian='10000000-0000-4000-8000-000000000001',libraryAdmin='10000000-0000-4000-8000-000000000002',ledgerAdmin='10000000-0000-4000-8000-000000000003';
const teacher='10000000-0000-4000-8000-000000000004',accountant='10000000-0000-4000-8000-000000000005',inactive='10000000-0000-4000-8000-000000000006';
const otherLibrarian='10000000-0000-4000-8000-000000000007',noRow='10000000-0000-4000-8000-000000000008',otherAdmin='10000000-0000-4000-8000-00000000000b';
const REFUSED=[teacher,accountant,inactive,otherLibrarian,otherAdmin,noRow,''];
const FUNCTIONS=['library_issue_item','library_return_item'];
const unknown='99999999-9999-4999-8999-999999999999',foreignStudent='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const request='77777777-7777-4777-8777-777777777777',request2='77777777-7777-4777-8777-777777777778';
const CHANGED={code:'P0001',message:'This loan was changed meanwhile. Look at it again.'};
const USED={code:'P0001',message:/^This request was already used/};
const DAY=864e5;
let f,db,migration;

async function as(user,query,values=[]){
 await db.exec('set role authenticated');await db.query("select set_config('request.jwt.claim.sub',$1,false)",[user]);
 try{return (await db.query(query,values)).rows;}finally{await db.exec("reset role;select set_config('request.jwt.claim.sub','',false)");}
}
async function asRole(role,query,values=[]){await db.exec(`set role ${role}`);try{return (await db.query(query,values)).rows;}finally{await db.exec('reset role');}}
// Superuser seed and look-up helpers (the migration owner).
const item=async(name,on_hand=0,{returnable=true,status='active',school_id=school}={})=>
 (await db.query("insert into public.library_items(school_id,kind,name,on_hand,returnable,status) values($1,'material',$2,$3,$4,$5) returning id",[school_id,name,on_hand,returnable,status])).rows[0].id;
const stock=async id=>(await db.query('select on_hand from public.library_items where id=$1',[id])).rows[0].on_hand;
const moves=async id=>(await db.query('select delta,on_hand_after,reason,note,loan_id,student_id,actor_id from public.library_item_moves where item_id=$1 order by created_at',[id])).rows;
const loan=async id=>(await db.query('select * from public.library_item_loans where id=$1',[id])).rows[0];
const loans=async()=>(await db.query('select count(*)::int n from public.library_item_loans')).rows[0].n;
const issue=async(user,id,student,qty,{due=null,note=null,req=null}={})=>
 (await as(user,'select public.library_issue_item($1,$2,$3,$4,$5,$6) r',[id,student,qty,due,note,req]))[0].r;
const giveBack=async(user,id,left,returned,lost=0,note=null)=>
 (await as(user,'select public.library_return_item($1,$2,$3,$4,$5) r',[id,left,returned,lost,note]))[0].r;
const setStudent=(id,status)=>db.query('update public.students set status=$2 where id=$1',[id,status]);

before(async()=>{
 f=await fixture();db=f.db;
 // Like a real Supabase project: new tables and functions are open to all three API roles until a migration says otherwise.
 await db.exec(`create role service_role bypassrls;
  alter default privileges in schema public grant all on tables to anon,authenticated,service_role;
  alter default privileges in schema public grant all on functions to anon,authenticated,service_role;
  create schema auth;
  create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
  grant usage on schema auth to anon,authenticated;grant execute on function auth.uid() to anon,authenticated;
  create table public.app_access(user_id uuid,school_id uuid,app_name text,app_role text,is_active boolean,updated_at timestamptz default now());
  revoke all on public.app_access from anon,authenticated;
  create function public.ledger_school_id() returns uuid language sql stable security definer as $$select '${school}'::uuid$$;
  alter table public.students add column class text,add column section text,add column roll_number text;
  insert into public.students(id,school_id,admission_number,name) values('${foreignStudent}','${otherSchool}','X0001','Synthetic Foreign');
  insert into public.app_access(user_id,school_id,app_name,app_role,is_active) values
   ('${librarian}','${school}','library','librarian',true),('${libraryAdmin}','${school}','library','admin',true),
   ('${ledgerAdmin}','${school}','ledger','admin',true),('${teacher}','${school}','diary','teacher',true),
   ('${accountant}','${school}','ledger','accountant',true),('${inactive}','${school}','library','librarian',false),
   ('${otherLibrarian}','${otherSchool}','library','librarian',true),('${otherAdmin}','${otherSchool}','ledger','super_admin',true);`);
 for(const name of ['008_student_rpc_sessions.sql','013_library_books_loans.sql','014_library_find_students.sql','015_library_items.sql'])await db.exec(await sql(name));
 migration=await sql('017_library_item_loans.sql'); // without 016: it is not needed
 await db.exec(migration);await db.exec(migration); // safe to run twice
});
after(()=>f.close());
beforeEach(async()=>{
 await db.exec("delete from public.library_item_moves;delete from public.library_item_loans;delete from public.library_items;update public.students set status='active'");
});

test('librarians and admins lend: the stock goes down, with one loan and one history row',async()=>{
 for(const user of [librarian,libraryAdmin,ledgerAdmin]){
  const id=await item(`Scissors ${user.slice(-1)}`,10),start=Date.now();
  const r=await issue(user,id,studentA,3,{note:'  For the project  '});
  assert.deepEqual(Object.keys(r).sort(),['closed','due_at','item_id','loan_id','on_hand','qty']);
  assert.deepEqual([r.item_id,r.on_hand,r.qty,r.closed],[id,7,3,false]);
  assert.ok(Math.abs(new Date(r.due_at)-start-14*DAY)<60000,'14 days from now');
  const row=await loan(r.loan_id);
  assert.deepEqual([row.school_id,row.item_id,row.student_id,row.qty,row.returned_qty,row.lost_qty,row.closed_at,row.note,row.request_id,row.issued_by],
   [school,id,studentA,3,0,0,null,'For the project',null,user]);
  assert.equal(+row.due_at,+new Date(r.due_at));assert.equal(await stock(id),7);
  assert.deepEqual(await moves(id),[{delta:-3,on_hand_after:7,reason:'issue',note:'For the project',loan_id:r.loan_id,student_id:studentA,actor_id:user}]);
 }
 const id=await item('Rulers',5),due=new Date(Date.now()+3*DAY);
 const [{r}]=await as(librarian,'select public.library_issue_item($1,$2,5) r',[id,studentB]);
 assert.equal(r.on_hand,0,'the last ones, with only the three needed values');
 const other=await item('Magnets',5);
 assert.equal(+new Date((await issue(librarian,other,studentB,1,{due,note:'  '})).due_at),+due,'a chosen date');
 assert.equal((await moves(other))[0].note,null,'an empty note is no note');
});

test('an item that is not returnable is handed out: no due date, closed at once, nothing to bring back',async()=>{
 const id=await item('Glue',10,{returnable:false});
 for(const due of [null,new Date(Date.now()+DAY),new Date(0)]){
  const r=await issue(librarian,id,studentA,2,{due});assert.deepEqual([r.due_at,r.closed,r.qty],[null,true,2]);
  const row=await loan(r.loan_id);assert.equal(row.due_at,null);assert.equal(+row.closed_at,+row.issued_at);
  await assert.rejects(giveBack(librarian,r.loan_id,2,1),{code:'P0001',message:'This was handed out to keep. There is nothing to bring back.'});
 }
 assert.equal(await stock(id),4);assert.equal((await moves(id)).length,3);
 // The loan stays as it was made when the item changes later.
 const lent=(await issue(librarian,await item('Tape',1),studentA,1)).loan_id;
 await db.exec('update public.library_items set returnable=not returnable');
 assert.equal((await giveBack(librarian,lent,1,1)).closed,true);
});

test('never more than there is in stock',async()=>{
 const id=await item('Kits',3),none=await item('Empty box');
 await assert.rejects(issue(librarian,id,studentA,5),{code:'P0001',message:'Only 3 in stock. You cannot lend 5.'});
 await assert.rejects(issue(librarian,none,studentA,1),{code:'P0001',message:'Only 0 in stock. You cannot lend 1.'});
 await issue(librarian,id,studentA,2);
 await assert.rejects(issue(librarian,id,studentB,2),{message:'Only 1 in stock. You cannot lend 2.'});
 assert.equal(await stock(id),1);assert.equal(await loans(),1);assert.equal((await moves(id)).length,1);
});

test('lending: bad numbers, dates and notes are refused and change nothing',async()=>{
 const id=await item('Careful tape',5000),refused=(qty,options,message)=>assert.rejects(issue(librarian,id,studentA,qty,options),{code:'22023',message},`${qty} ${message}`);
 await refused(null,{},'Enter a number.');
 for(const qty of [0,-1,-2147483648])await refused(qty,{},'Enter 1 or more.');
 for(const qty of [1001,2147483647])await refused(qty,{},'Enter 1000 or less.');
 for(const due of [new Date(Date.now()-DAY),new Date(Date.now()-1000),'infinity','-infinity'])await refused(1,{due},'Choose a return date in the future.');
 await refused(1,{note:'x'.repeat(301)},/300 characters/);
 assert.equal(await stock(id),5000);assert.equal(await loans(),0);assert.deepEqual(await moves(id),[]);
 assert.equal((await issue(librarian,id,studentA,1000,{note:'x'.repeat(300)})).on_hand,4000,'1000 and 300 characters are fine');
});

test('lending: inactive and unknown students, archived and unknown items, and another school are refused',async()=>{
 const id=await item('Own',5),old=await item('Old',5,{status:'archived'}),foreign=await item('Foreign',5,{school_id:otherSchool});
 await setStudent(studentB,'inactive');
 await assert.rejects(issue(librarian,id,studentB,1),{code:'P0001',message:'This student is not active. You cannot lend to them.'});
 for(const student of [foreignStudent,unknown,null])await assert.rejects(issue(librarian,id,student,1),{code:'P0001',message:'Student not found.'},`${student}`);
 await assert.rejects(issue(librarian,old,studentA,1),{code:'P0001',message:'This item is archived. Make it active again to lend it.'});
 for(const i of [foreign,unknown,null])await assert.rejects(issue(librarian,i,studentA,1),{code:'P0001',message:'Item not found.'},`${i}`);
 assert.deepEqual([await stock(id),await stock(old),await stock(foreign),await loans()],[5,5,5,0]);
});

test('returns in parts: the stock goes up each time and the last one closes the loan',async()=>{
 const id=await item('Cardboard',10),{loan_id}=await issue(librarian,id,studentA,5);
 assert.deepEqual(await giveBack(libraryAdmin,loan_id,5,2,0,' First two '),{loan_id,item_id:id,on_hand:7,left:3,closed:false});
 assert.equal((await loan(loan_id)).closed_at,null);
 assert.deepEqual((await as(librarian,'select public.library_return_item($1,3,1) r',[loan_id]))[0].r,{loan_id,item_id:id,on_hand:8,left:2,closed:false},'lost is 0 when not given');
 assert.deepEqual(await giveBack(ledgerAdmin,loan_id,2,2),{loan_id,item_id:id,on_hand:10,left:0,closed:true});
 const row=await loan(loan_id);assert.deepEqual([row.returned_qty,row.lost_qty],[5,0]);assert.ok(row.closed_at);assert.ok(row.updated_at>row.created_at);
 const base={reason:'return',loan_id,student_id:studentA};
 assert.deepEqual((await moves(id)).slice(1),[
  {...base,delta:2,on_hand_after:7,note:'First two',actor_id:libraryAdmin},{...base,delta:1,on_hand_after:8,note:null,actor_id:librarian},
  {...base,delta:2,on_hand_after:10,note:null,actor_id:ledgerAdmin}]);
});

test('the note about lost ones is kept on the loan, also when nothing came back',async()=>{
 const id=await item('Lenses',20),{loan_id}=await issue(librarian,id,studentA,5,{note:'Workshop'});
 await giveBack(librarian,loan_id,5,1,0,'All fine');assert.equal((await loan(loan_id)).lost_note,null,'nothing was lost yet');
 await giveBack(librarian,loan_id,4,0,1,'  Fell down  ');assert.equal((await loan(loan_id)).lost_note,'Fell down');
 await giveBack(librarian,loan_id,3,1,1,'Not found');await giveBack(librarian,loan_id,1,0,1);
 const row=await loan(loan_id);assert.deepEqual([row.lost_note,row.note],['Fell down; Not found','Workshop']);assert.ok(row.closed_at);
 assert.deepEqual((await moves(id)).map(m=>m.note),['Workshop','All fine','Not found']);
 const long=(await issue(librarian,id,studentB,8)).loan_id;
 for(let left=8;left>0;left--)await giveBack(librarian,long,left,0,1,'x'.repeat(300));
 assert.equal((await loan(long)).lost_note.length,2000,'never refused for its length');
});

test('lost ones only count on the loan: no stock, no history row',async()=>{
 const id=await item('Magnets',10),{loan_id}=await issue(librarian,id,studentA,6);
 assert.deepEqual(await giveBack(librarian,loan_id,6,2,1),{loan_id,item_id:id,on_hand:6,left:3,closed:false},'some back, one lost');
 assert.deepEqual(await giveBack(librarian,loan_id,3,0,3),{loan_id,item_id:id,on_hand:6,left:0,closed:true},'only lost ones close it too');
 const row=await loan(loan_id);assert.deepEqual([row.returned_qty,row.lost_qty],[2,4]);
 assert.equal(await stock(id),6);assert.deepEqual((await moves(id)).map(m=>m.delta),[-6,2]);
});

test('returning: too many, nothing, bad numbers and notes are refused and change nothing',async()=>{
 const id=await item('Counters',10),{loan_id}=await issue(librarian,id,studentA,4);
 for(const [returned,lost] of [[5,0],[0,5],[3,2]])await assert.rejects(giveBack(librarian,loan_id,4,returned,lost),{code:'P0001',message:'Only 4 still out. You cannot take back 5.'},`${returned}+${lost}`);
 await assert.rejects(giveBack(librarian,loan_id,4,0,0),{code:'22023',message:'Enter how many came back or are lost.'});
 for(const n of [[null,1,0],[4,null,0],[4,1,null]])await assert.rejects(giveBack(librarian,loan_id,...n),{code:'22023',message:'Enter a number.'},`${n}`);
 for(const n of [[-1,1,0],[4,-1,2],[4,2,-1]])await assert.rejects(giveBack(librarian,loan_id,...n),{code:'22023',message:'Enter 0 or more.'},`${n}`);
 for(const n of [[1001,1,0],[4,2147483647,1],[4,1,2147483647]])await assert.rejects(giveBack(librarian,loan_id,...n),{code:'22023',message:'Enter 1000 or less.'},`${n}`);
 await assert.rejects(giveBack(librarian,loan_id,4,1,0,'x'.repeat(301)),{code:'22023',message:/300 characters/});
 const row=await loan(loan_id);assert.deepEqual([row.returned_qty,row.lost_qty,row.closed_at],[0,0,null]);
 assert.equal(await stock(id),6);assert.equal((await moves(id)).length,1);
});

test('a return may not bring the stock above 100000; lost ones still count then',async()=>{
 const id=await item('Full shelf',100000),{loan_id}=await issue(librarian,id,studentA,5);
 await db.query('update public.library_items set on_hand=99998 where id=$1',[id]);
 await assert.rejects(giveBack(librarian,loan_id,5,3),{code:'P0001',message:'There are 99998 in stock and the most is 100000. You cannot take back 3.'});
 assert.equal((await giveBack(librarian,loan_id,5,2)).on_hand,100000);
 assert.equal((await giveBack(librarian,loan_id,3,0,3)).closed,true);
});

test('the same return sent twice counts once',async()=>{
 const id=await item('Beakers',10),{loan_id}=await issue(librarian,id,studentA,4);
 await giveBack(librarian,loan_id,4,1);
 await assert.rejects(giveBack(librarian,loan_id,4,1),CHANGED);
 await assert.rejects(giveBack(librarian,loan_id,2,1),CHANGED,'any other number is refused as well');
 await giveBack(librarian,loan_id,3,3);
 for(const left of [3,0])await assert.rejects(giveBack(librarian,loan_id,left,3),CHANGED,'closed');
 assert.equal(await stock(id),10);assert.equal((await moves(id)).length,3);
});

test('the same request twice gives the first answer and lends once',async()=>{
 const id=await item('Kits',10),first=await issue(librarian,id,studentA,3,{req:request,note:'First'});
 assert.deepEqual(await issue(librarian,id,studentA,3,{req:request}),first);
 // Later the item, the student and the loan have changed: still the first answer, with the stock of now.
 await giveBack(librarian,first.loan_id,3,3);
 await db.query("update public.library_items set status='archived',on_hand=1 where id=$1",[id]);await setStudent(studentA,'inactive');
 assert.deepEqual(await issue(libraryAdmin,id,studentA,3,{req:request,due:new Date(0)}),{...first,on_hand:1});
 assert.equal(await stock(id),1);assert.equal(await loans(),1);assert.equal((await moves(id)).length,2);
 const glue=await item('Glue',5,{returnable:false}),out=await issue(librarian,glue,studentB,1,{req:request2});
 assert.deepEqual(await issue(librarian,glue,studentB,1,{req:request2}),out);assert.equal(out.closed,true);assert.equal(await stock(glue),4);
});

test('the same request with another item, student or quantity is refused; without a request every call counts',async()=>{
 const id=await item('Kits',10),other=await item('Other kits',10);await issue(librarian,id,studentA,3,{req:request});
 for(const [i,student,qty] of [[other,studentA,3],[id,studentB,3],[id,studentA,2],[id,unknown,3],[id,null,3]])
  await assert.rejects(issue(librarian,i,student,qty,{req:request}),USED,`${i} ${student} ${qty}`);
 assert.deepEqual([await stock(id),await stock(other),await loans()],[7,10,1]);
 for(let i=0;i<2;i++)await issue(librarian,id,studentA,3);
 assert.equal(await stock(id),1);assert.equal(await loans(),3);
 // Another school may use the same request id.
 const foreign=await item('Foreign',1,{school_id:otherSchool});
 const add=()=>db.query('insert into public.library_item_loans(school_id,item_id,student_id,qty,request_id) values($1,$2,$3,1,$4)',[otherSchool,foreign,foreignStudent,request]);
 await add();await assert.rejects(add(),{code:'23505'});
});

test('a refused request can be sent again',async()=>{
 const id=await item('Late delivery',1);
 await assert.rejects(issue(librarian,id,studentA,2,{req:request}),/Only 1 in stock/);
 await db.query('update public.library_items set on_hand=2 where id=$1',[id]);
 assert.equal((await issue(librarian,id,studentA,2,{req:request})).on_hand,0);
});

test('returning works for an archived item and for a student who has left',async()=>{
 const id=await item('Old kit',4),{loan_id}=await issue(librarian,id,studentB,2);
 await db.query("update public.library_items set status='archived' where id=$1",[id]);await setStudent(studentB,'inactive');
 assert.deepEqual(await giveBack(librarian,loan_id,2,1,1),{loan_id,item_id:id,on_hand:3,left:0,closed:true});
});

test('one school never sees or returns another school\'s loans',async()=>{
 const foreign=await item('Foreign',5,{school_id:otherSchool}),own=await item('Own',5),{loan_id}=await issue(librarian,own,studentA,1);
 const add=(s,i,student)=>db.query("insert into public.library_item_loans(school_id,item_id,student_id,qty,due_at) values($1,$2,$3,1,now()+interval '1 day') returning id",[s,i,student]);
 const theirs=(await add(otherSchool,foreign,foreignStudent)).rows[0].id;
 for(const user of [librarian,libraryAdmin,ledgerAdmin]){
  assert.deepEqual((await as(user,'select id from public.library_item_loans')).map(r=>r.id),[loan_id]);
  for(const id of [theirs,unknown,null])await assert.rejects(giveBack(user,id,1,1),{code:'P0001',message:'Loan not found.'},`${id}`);
 }
 assert.equal((await loan(theirs)).returned_qty,0);
 // A loan and a history row only point to rows of their own school.
 await assert.rejects(add(school,foreign,studentA),{code:'23503'});await assert.rejects(add(school,own,foreignStudent),{code:'23503'});
 const move=id=>db.query("insert into public.library_item_moves(school_id,item_id,delta,on_hand_after,reason,loan_id) values($1,$2,1,1,'return',$3)",[school,own,id]);
 for(const id of [theirs,unknown])await assert.rejects(move(id),{code:'23503'});
});

test('people without library access see nothing, lend nothing and take nothing back',async()=>{
 const id=await item('Hidden',5),{loan_id}=await issue(librarian,id,studentA,2),denied={code:'42501',message:'Library access required.'};
 for(const user of REFUSED){
  const who=`user ${user||'(no subject)'}`;
  assert.equal((await as(user,'select count(*)::int n from public.library_item_loans'))[0].n,0,who);
  await assert.rejects(issue(user,id,studentA,1),denied,who);await assert.rejects(giveBack(user,loan_id,2,1),denied,who);
  await assert.rejects(issue(user,unknown,null,null),denied,'access is checked before anything else');
  await assert.rejects(giveBack(user,unknown,null,null),denied,'access is checked before anything else');
 }
 for(const role of ['anon','technikh_sso_runtime','service_role']){
  const closed={code:'42501',message:/permission denied/};
  await assert.rejects(asRole(role,'select public.library_issue_item($1,$2,1)',[id,studentA]),closed,role);
  await assert.rejects(asRole(role,'select public.library_return_item($1,2,1)',[loan_id]),closed,role);
  if(role!=='service_role')await assert.rejects(asRole(role,'select 1 from public.library_item_loans'),closed,role);
 }
 assert.equal((await asRole('service_role','select count(*)::int n from public.library_item_loans'))[0].n,1,'service_role reads');
 assert.equal(await stock(id),3);assert.equal(await loans(),1);
});

test('nobody writes the loans directly, not even an admin or the service key',async()=>{
 const id=await item('Paper',5),{loan_id}=await issue(librarian,id,studentA,2);
 for(const [query,values] of [
  ['insert into public.library_item_loans(school_id,item_id,student_id,qty) values($1,$2,$3,1)',[school,id,studentA]],
  ['update public.library_item_loans set returned_qty=2,closed_at=now() where id=$1',[loan_id]],
  ["update public.library_item_loans set note='Changed' where id=$1",[loan_id]],
  ['delete from public.library_item_loans where id=$1',[loan_id]],['truncate public.library_item_loans cascade',[]],
 ]){
  for(const user of [librarian,libraryAdmin,ledgerAdmin])await assert.rejects(as(user,query,values),{code:'42501',message:/permission denied/},query);
  for(const role of ['anon','technikh_sso_runtime','service_role'])await assert.rejects(asRole(role,query,values),{code:'42501',message:/permission denied/},`${role} ${query}`);
 }
 assert.equal((await loan(loan_id)).returned_qty,0);
 // The owner of the tables cannot remove an item, a student or a loan that has history either.
 for(const [table,row] of [['library_items',id],['students',studentA],['library_item_loans',loan_id]])
  await assert.rejects(db.query(`delete from public.${table} where id=$1`,[row]),{code:'23001'},table);
});

test('the table itself refuses impossible numbers',async()=>{
 const id=await item('Rules',5);
 const add=(qty,returned=0,lost=0)=>db.query('insert into public.library_item_loans(school_id,item_id,student_id,qty,returned_qty,lost_qty) values($1,$2,$3,$4,$5,$6)',[school,id,studentA,qty,returned,lost]);
 for(const n of [[0],[-1],[1001],[2,3],[2,1,2],[2,-1],[2,0,-1],[2,3,-1]])await assert.rejects(add(...n),{code:'23514'},`${n}`);
 await add(1000,999,1);
});

// PGlite has a single connection, so two real callers cannot overlap here. That the rows stay locked can be seen.
test('loan, stock and history change together, and the item and loan rows are locked',async()=>{
 const id=await item('Whole or nothing',5),{loan_id}=await issue(librarian,id,studentA,2);
 await db.exec(`create function pg_temp.boom() returns trigger language plpgsql as $$begin raise exception 'boom';end$$;
  create trigger boom before insert on public.library_item_moves for each row execute function pg_temp.boom()`);
 try{
  await assert.rejects(issue(librarian,id,studentA,1,{req:request}),/boom/);await assert.rejects(giveBack(librarian,loan_id,2,1),/boom/);
 }finally{await db.exec('drop trigger boom on public.library_item_moves');}
 assert.equal(await stock(id),3);assert.equal(await loans(),1);assert.equal((await loan(loan_id)).returned_qty,0);
 // Only lost ones: the item row is not changed, yet it is held until the end.
 await db.exec('begin');
 try{
  await giveBack(librarian,loan_id,2,0,1);
  const row=(await db.query('select xmax::text x,txid_current()::text me from public.library_items where id=$1',[id])).rows[0];
  assert.equal(row.x,row.me);
 }finally{await db.exec('rollback');}
});

test('only signed-in users may call the functions, and both run with an empty search_path',async()=>{
 const rows=(await db.query(`select p.proname,p.proconfig,p.prosecdef,p.oid::regprocedure::text signature from pg_proc p where p.pronamespace='public'::regnamespace and p.proname=any($1) order by 1`,[FUNCTIONS])).rows;
 assert.deepEqual(rows.map(r=>r.signature),['library_issue_item(uuid,uuid,integer,timestamp with time zone,text,uuid)','library_return_item(uuid,integer,integer,integer,text)']);
 for(const r of rows){assert.equal(r.prosecdef,true,r.proname);assert.deepEqual(r.proconfig,['search_path=""'],r.proname);}
 for(const name of FUNCTIONS){
  const grants=(await db.query("select grantee from information_schema.routine_privileges where routine_schema='public' and routine_name=$1 and privilege_type='EXECUTE'",[name])).rows.map(r=>r.grantee);
  assert.equal(grants.includes('authenticated'),true,name);
  for(const role of ['PUBLIC','anon','technikh_sso_runtime','service_role'])assert.equal(grants.includes(role),false,`${name} ${role}`);
 }
});

test('running 017 again keeps every row and takes back rights that were added by hand',async()=>{
 const id=await item('Kept',5),{loan_id}=await issue(librarian,id,studentA,3,{req:request});await giveBack(librarian,loan_id,3,1);
 const T='library_item_loans';
 const snapshot=async()=>[(await db.query('select * from public.library_items')).rows,(await db.query('select * from public.library_item_moves order by created_at')).rows,(await db.query(`select * from public.${T}`)).rows,
  (await db.query("select grantee,column_name,privilege_type from information_schema.column_privileges where table_name=$1 and grantee<>'postgres' order by 1,2,3",[T])).rows,
  (await db.query("select grantee,privilege_type from information_schema.table_privileges where table_name=$1 and grantee<>'postgres' order by 1,2",[T])).rows,
  (await db.query("select grantee,routine_name from information_schema.routine_privileges where routine_name=any($1) and grantee<>'postgres' order by 1,2",[FUNCTIONS])).rows,
  (await db.query('select policyname,cmd,roles::text,qual,with_check from pg_policies where tablename=$1',[T])).rows,
  (await db.query("select conname,pg_get_constraintdef(oid) d from pg_constraint where conrelid in ('public.library_item_loans'::regclass,'public.library_item_moves'::regclass) order by 1,2")).rows,
  (await db.query('select indexname from pg_indexes where tablename=$1 order by 1',[T])).rows];
 const first=await snapshot();
 assert.deepEqual(first[4].map(r=>`${r.grantee} ${r.privilege_type}`),['authenticated SELECT','service_role SELECT']);
 assert.deepEqual(first[6].map(r=>[r.policyname,r.cmd]),[['library_read','SELECT']]);
 await db.exec(`grant all on public.${T} to anon,authenticated,service_role;grant update (note) on public.${T} to authenticated;
  grant execute on function public.library_issue_item(uuid,uuid,int,timestamptz,text,uuid),public.library_return_item(uuid,int,int,int,text) to public,anon,service_role`);
 await db.exec(migration);
 assert.deepEqual(await snapshot(),first);
});

test('stops with a clear message when 013, 014 or 015 is missing',async()=>{
 const bare=new PGlite();
 try{
  await bare.exec('create role anon;create role authenticated;create table public.schools(id uuid primary key)');
  await assert.rejects(bare.exec(migration),/Apply 013_library_books_loans.sql before 017/);
  await bare.exec(`create schema student_sso_private;create function student_sso_private.library_touch() returns trigger language plpgsql as $$begin return new;end$$;
   create function public.has_library_access(p_school uuid default null) returns boolean language sql as $$select false$$;`);
  await assert.rejects(bare.exec(migration),/Apply 014_library_find_students.sql before 017/);
  await bare.exec(`create function public.library_find_students(text,int) returns int language sql as $$select 1$$;
   create function public.library_get_students(uuid[]) returns int language sql as $$select 1$$;`);
  await assert.rejects(bare.exec(migration),/Apply 015_library_items.sql before 017/);
  assert.equal((await bare.query("select to_regclass('public.library_item_loans') t")).rows[0].t,null,'nothing was made');
 }finally{await bare.close();}
});
