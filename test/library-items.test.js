// Library Tracker kits and materials with stock (migration 015). PGlite, synthetic data only.
// Staff calls run as "authenticated" with a fake auth.uid(), like test/library.test.js.
import {test,before,after,beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
import {fixture,school,otherSchool} from './fixtures.js';
const sql=name=>readFile(new URL(`../sql/${name}`,import.meta.url),'utf8');
const librarian='10000000-0000-4000-8000-000000000001',libraryAdmin='10000000-0000-4000-8000-000000000002',ledgerAdmin='10000000-0000-4000-8000-000000000003';
const teacher='10000000-0000-4000-8000-000000000004',accountant='10000000-0000-4000-8000-000000000005',inactive='10000000-0000-4000-8000-000000000006';
const otherLibrarian='10000000-0000-4000-8000-000000000007',noRow='10000000-0000-4000-8000-000000000008',superAdmin='10000000-0000-4000-8000-000000000009';
const inactiveAdmin='10000000-0000-4000-8000-00000000000a',otherAdmin='10000000-0000-4000-8000-00000000000b',diaryAdmin='10000000-0000-4000-8000-00000000000c';
const REFUSED=[teacher,accountant,inactive,otherLibrarian,otherAdmin,diaryAdmin,noRow,''];
const TABLES=['library_items','library_item_moves'],FUNCTIONS=['library_change_item_stock','library_is_admin'];
const unknown='99999999-9999-4999-8999-999999999999';
let f,db,migration;

async function as(user,query,values=[]){
 await db.exec('set role authenticated');await db.query("select set_config('request.jwt.claim.sub',$1,false)",[user]);
 try{return (await db.query(query,values)).rows;}finally{await db.exec("reset role;select set_config('request.jwt.claim.sub','',false)");}
}
async function asRole(role,query,values=[]){await db.exec(`set role ${role}`);try{return (await db.query(query,values)).rows;}finally{await db.exec('reset role');}}
// Superuser seed and look-up helpers (the migration owner).
const item=async(name,on_hand=0,{kind='material',status='active',school_id=school}={})=>
 (await db.query('insert into public.library_items(school_id,kind,name,on_hand,status) values($1,$2,$3,$4,$5) returning id',[school_id,kind,name,on_hand,status])).rows[0].id;
const stock=async id=>(await db.query('select on_hand from public.library_items where id=$1',[id])).rows[0].on_hand;
const moves=async id=>(await db.query('select delta,on_hand_after,reason,note from public.library_item_moves where item_id=$1 order by created_at',[id])).rows;
const change=async(user,id,mode,qty,...note)=>(await as(user,`select public.library_change_item_stock($1,$2,$3${note.length?',$4':''}) r`,[id,mode,qty,...note]))[0].r;
const isAdmin=async user=>(await as(user,'select public.library_is_admin() ok'))[0].ok;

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
  insert into public.app_access(user_id,school_id,app_name,app_role,is_active) values
   ('${librarian}','${school}','library','librarian',true),('${libraryAdmin}','${school}','library','admin',true),
   ('${ledgerAdmin}','${school}','ledger','admin',true),('${superAdmin}','${school}','library','super_admin',true),
   ('${teacher}','${school}','diary','teacher',true),('${accountant}','${school}','ledger','accountant',true),
   ('${inactive}','${school}','library','librarian',false),('${inactive}','${school}','ledger','admin',null),
   -- An admin whose admin row was switched off, and who is still a librarian.
   ('${inactiveAdmin}','${school}','library','admin',false),('${inactiveAdmin}','${school}','library','librarian',true),
   ('${otherLibrarian}','${otherSchool}','library','librarian',true),('${otherAdmin}','${otherSchool}','ledger','super_admin',true),
   ('${diaryAdmin}','${school}','diary','admin',true);`);
 await db.exec(await sql('008_student_rpc_sessions.sql'));
 await db.exec(await sql('013_library_books_loans.sql'));
 migration=await sql('015_library_items.sql');
 await db.exec(migration);await db.exec(migration); // safe to run twice
});
after(()=>f.close());
beforeEach(async()=>{await db.exec('delete from public.library_item_moves;delete from public.library_items');});

test('librarians and admins add items, edit them, and read items and history',async()=>{
 for(const user of [librarian,libraryAdmin,ledgerAdmin,superAdmin,inactiveAdmin]){
  const [row]=await as(user,"insert into public.library_items(school_id,kind,name) values($1,'material',$2) returning *",[school,`Glue ${user.slice(-1)}`]);
  assert.deepEqual([row.on_hand,row.unit,row.returnable,row.status,row.class_level,row.subject,row.contents],[0,'piece',true,'active',null,null,null],'defaults: out of stock');
  const [edited]=await as(user,"update public.library_items set kind='kit',name='Synthetic Kit '||$2,unit='box',class_level='8',subject='Science',contents='2 magnets',returnable=false,status='archived' where id=$1 returning *",[row.id,user.slice(-1)]);
  assert.deepEqual([edited.kind,edited.unit,edited.class_level,edited.subject,edited.contents,edited.returnable,edited.status,edited.on_hand],['kit','box','8','Science','2 magnets',false,'archived',0]);
  await as(user,"update public.library_items set status='active' where id=$1",[row.id]);
  assert.deepEqual(await change(user,row.id,'add',4),{id:row.id,on_hand:4});
  assert.deepEqual((await as(user,'select actor_id,delta from public.library_item_moves where item_id=$1',[row.id])),[{actor_id:user,delta:4}],'the history says who did it');
 }
});

test('updated_at follows every change',async()=>{
 const id=await item('Synthetic Clock');await db.query("update public.library_items set created_at='2026-01-01' where id=$1",[id]);
 const read=async()=>(await db.query('select updated_at from public.library_items where id=$1',[id])).rows[0].updated_at;
 const first=await read();await new Promise(r=>setTimeout(r,5));await change(librarian,id,'add',1);assert.ok(await read()>first);
});

test('on_hand cannot be written directly: not on insert, update, upsert or merge',async()=>{
 const id=await item('Scissors',3),key='(school_id,kind,lower(btrim(name)))';
 for(const user of [librarian,libraryAdmin,ledgerAdmin])for(const [query,values] of [
  ["insert into public.library_items(school_id,kind,name,on_hand) values($1,'kit','Sneaky',50)",[school]],
  ["insert into public.library_items(school_id,kind,name,on_hand) values($1,'kit','Sneaky',0)",[school]],
  ['update public.library_items set on_hand=50 where id=$1',[id]],
  ["update public.library_items set name='Renamed',on_hand=on_hand+1 where id=$1",[id]],
  [`insert into public.library_items(school_id,kind,name) values($1,'material','Scissors') on conflict ${key} do update set on_hand=50`,[school]],
  [`insert into public.library_items(school_id,kind,name,on_hand) values($1,'material','Scissors',50) on conflict ${key} do update set name=excluded.name`,[school]],
  [`insert into public.library_items(school_id,kind,name,on_hand) values($1,'material','Scissors',50) on conflict ${key} do nothing`,[school]],
  ['merge into public.library_items i using (select $1::uuid id) s on i.id=s.id when matched then update set on_hand=50',[id]],
 ])await assert.rejects(as(user,query,values),{code:'42501',message:/permission denied/},query);
 assert.equal(await stock(id),3);assert.deepEqual(await moves(id),[]);
 assert.equal((await db.query('select count(*)::int n from public.library_items')).rows[0].n,1);
});

test('id, school_id and the dates cannot be changed, also through upsert; a descriptive upsert keeps the stock',async()=>{
 const id=await item('Graph strips',7),key='(school_id,kind,lower(btrim(name)))';
 for(const [query,values] of [
  ['update public.library_items set school_id=$2 where id=$1',[id,otherSchool]],
  ['update public.library_items set school_id=$2 where id=$1',[id,school]],
  ['update public.library_items set id=$2 where id=$1',[id,unknown]],
  ['update public.library_items set created_at=now() where id=$1',[id]],
  ['update public.library_items set updated_at=now() where id=$1',[id]],
  [`insert into public.library_items(school_id,kind,name) values($1,'material','Graph strips') on conflict ${key} do update set school_id=$2`,[school,otherSchool]],
  // What a REST upsert sends: every column it was given, school_id too.
  [`insert into public.library_items(school_id,kind,name) values($1,'material','Graph strips') on conflict ${key} do update set school_id=excluded.school_id,name=excluded.name`,[school]],
  ["insert into public.library_items(id,school_id,kind,name) values($1,$2,'kit','Chosen id')",[unknown,school]],
 ])await assert.rejects(as(librarian,query,values),{code:'42501',message:/permission denied/},query);
 const [row]=await as(librarian,`insert into public.library_items(school_id,kind,name,unit) values($1,'material',' GRAPH strips','strip') on conflict ${key} do update set unit=excluded.unit returning id,unit,on_hand`,[school]);
 assert.deepEqual(row,{id,unit:'strip',on_hand:7});
});

test('nobody deletes an item or writes the history, not even an admin or the service key',async()=>{
 const id=await item('White paper',2);await change(librarian,id,'add',1);
 const writes=[
  ["insert into public.library_item_moves(school_id,item_id,delta,on_hand_after,reason) values($1,$2,5,5,'stock_in')",[school,id]],
  ['update public.library_item_moves set delta=9 where item_id=$1',[id]],['delete from public.library_item_moves where item_id=$1',[id]],
  ['delete from public.library_items where id=$1',[id]],['truncate public.library_items,public.library_item_moves',[]],
 ];
 for(const [query,values] of writes){
  for(const user of [librarian,libraryAdmin,ledgerAdmin,superAdmin])await assert.rejects(as(user,query,values),{code:'42501',message:/permission denied/},query);
  await assert.rejects(asRole('service_role',query,values),{code:'42501',message:/permission denied/},query);
 }
 await assert.rejects(asRole('service_role','update public.library_items set on_hand=50 where id=$1',[id]),{code:'42501'});
 await assert.rejects(asRole('service_role',"insert into public.library_items(school_id,kind,name) values($1,'kit','Sneaky')",[school]),{code:'42501'});
 for(const t of TABLES)assert.equal((await asRole('service_role',`select count(*)::int n from public.${t}`))[0].n,1,`service_role reads ${t}`);
 assert.equal(await stock(id),3);assert.equal((await moves(id)).length,1);
 // The owner of the tables cannot remove an item that has history either.
 await assert.rejects(db.query('delete from public.library_items where id=$1',[id]),{code:'23001'});
});

test('signed-in users without library access and inactive rows see nothing and change nothing',async()=>{
 const id=await item('Hidden cardboard',5);await change(librarian,id,'add',1);
 for(const user of REFUSED){
  const who=`user ${user||'(no subject)'}`;
  for(const t of TABLES)assert.equal((await as(user,`select count(*)::int n from public.${t}`))[0].n,0,`${who} sees no ${t}`);
  await assert.rejects(as(user,"insert into public.library_items(school_id,kind,name) values($1,'kit','Sneaky')",[school]),{code:'42501'},who);
  assert.equal((await as(user,"update public.library_items set name='Changed' returning id")).length,0,who);
  for(const mode of ['add','remove','set'])await assert.rejects(change(user,id,mode,1),{code:'42501',message:'Library access required.'},who);
  await assert.rejects(change(user,unknown,'nonsense',null),{code:'42501'},'access is checked before anything else');
 }
 assert.equal(await stock(id),6);assert.equal((await moves(id)).length,1);
});

test('anon and the SSO runtime cannot reach the tables or functions; the service key cannot call the functions',async()=>{
 const id=await item('Closed glue',5);
 for(const role of ['anon','technikh_sso_runtime']){
  for(const t of TABLES)await assert.rejects(asRole(role,`select 1 from public.${t}`),{code:'42501',message:/permission denied/},`${role} ${t}`);
  await assert.rejects(asRole(role,"insert into public.library_items(school_id,kind,name) values($1,'kit','Sneaky')",[school]),{code:'42501',message:/permission denied/});
 }
 for(const role of ['anon','technikh_sso_runtime','service_role']){
  await assert.rejects(asRole(role,"select public.library_change_item_stock($1,'add',1)",[id]),{code:'42501',message:/permission denied/},role);
  await assert.rejects(asRole(role,'select public.library_is_admin()'),{code:'42501',message:/permission denied/},role);
 }
 assert.equal(await stock(id),5);
});

test('one school never sees or changes another school\'s items',async()=>{
 const foreign=await item('Foreign scissors',9,{school_id:otherSchool}),own=await item('Own scissors',4);
 await db.query("insert into public.library_item_moves(school_id,item_id,delta,on_hand_after,reason) values($1,$2,9,9,'stock_in')",[otherSchool,foreign]);
 for(const user of [librarian,libraryAdmin,ledgerAdmin]){
  assert.deepEqual((await as(user,'select id from public.library_items')).map(r=>r.id),[own]);
  assert.deepEqual(await as(user,'select id from public.library_item_moves'),[]);
  assert.equal((await as(user,"update public.library_items set name='Taken' where id=$1 returning id",[foreign])).length,0);
  await assert.rejects(as(user,"insert into public.library_items(school_id,kind,name) values($1,'kit','Planted')",[otherSchool]),{code:'42501'});
  for(const mode of ['add','remove','set'])await assert.rejects(change(user,foreign,mode,1),{message:'Item not found.'});
 }
 await assert.rejects(change(librarian,unknown,'add',1),{message:'Item not found.'},'the same words as for another school\'s item');
 await assert.rejects(change(librarian,null,'add',1),{message:'Item not found.'});
 // Staff of the other school do not get in through this school's project.
 for(const user of [otherLibrarian,otherAdmin])await assert.rejects(change(user,own,'add',1),{code:'42501'});
 assert.deepEqual([await stock(foreign),await stock(own)],[9,4]);assert.equal((await moves(foreign)).length,1);
 // A history row can only point to an item of the same school.
 await assert.rejects(db.query("insert into public.library_item_moves(school_id,item_id,delta,on_hand_after,reason) values($1,$2,1,1,'stock_in')",[school,foreign]),{code:'23503'});
});

test('add, remove and set change the stock and write one history row each',async()=>{
 const id=await item('Glue sticks');
 assert.deepEqual(await change(librarian,id,'add',10,'  New box  '),{id,on_hand:10});
 assert.deepEqual(await change(librarian,id,'remove',3),{id,on_hand:7});
 assert.deepEqual(await change(librarian,id,'set',5,'Counted'),{id,on_hand:5});
 assert.deepEqual(await change(librarian,id,'set',5,'Counted again'),{id,on_hand:5},'the same number');
 assert.deepEqual(await change(librarian,id,'set',12,'   '),{id,on_hand:12});
 assert.deepEqual(await change(librarian,id,'remove',12,null),{id,on_hand:0},'down to out of stock');
 assert.deepEqual(await change(librarian,id,'set',0),{id,on_hand:0},'still 0: nothing to write');
 assert.deepEqual(await moves(id),[
  {delta:10,on_hand_after:10,reason:'stock_in',note:'New box'},{delta:-3,on_hand_after:7,reason:'damaged',note:null},
  {delta:-2,on_hand_after:5,reason:'correction',note:'Counted'},{delta:7,on_hand_after:12,reason:'correction',note:null},
  {delta:-12,on_hand_after:0,reason:'damaged',note:null}]);
 assert.equal(await stock(id),0);
});

test('null, zero, negative and huge numbers, unknown modes and long notes are refused and change nothing',async()=>{
 const id=await item('Careful tape',5);
 for(const mode of ['add','remove','set']){
  await assert.rejects(change(librarian,id,mode,null),{code:'22023',message:'Enter a number.'},mode);
  for(const qty of [-1,-2147483648])await assert.rejects(change(librarian,id,mode,qty),{code:'22023',message:mode==='set'?'Enter 0 or more.':'Enter 1 or more.'},`${mode} ${qty}`);
  for(const qty of [100001,2147483647])await assert.rejects(change(librarian,id,mode,qty),{code:'22023',message:'Enter 100000 or less.'},`${mode} ${qty}`);
  await assert.rejects(as(librarian,`select public.library_change_item_stock($1,$2,99999999999)`,[id,mode]),/does not exist|out of range/,'larger than an integer');
 }
 for(const mode of ['add','remove'])await assert.rejects(change(librarian,id,mode,0),{code:'22023',message:'Enter 1 or more.'});
 for(const mode of [null,'','ADD','issue','stock_in'])await assert.rejects(change(librarian,id,mode,1),{code:'22023',message:'Choose add, remove or set.'},`${mode}`);
 await assert.rejects(change(librarian,id,'add',1,'x'.repeat(301)),{code:'22023',message:/300 characters/});
 assert.equal(await stock(id),5);assert.deepEqual(await moves(id),[]);
 assert.equal((await change(librarian,id,'add',1,'x'.repeat(300))).on_hand,6,'300 characters is fine');
});

test('stock never goes below 0 or above 100000',async()=>{
 const id=await item('Full shelf',99990),few=await item('Last three',3),none=await item('Empty box');
 await assert.rejects(change(librarian,id,'add',11),{code:'P0001',message:'There are 99990 in stock and the most is 100000. You cannot add 11.'});
 await assert.rejects(change(librarian,id,'add',100000),{code:'P0001'});
 assert.equal((await change(librarian,id,'add',10)).on_hand,100000,'exactly the most');
 await assert.rejects(change(librarian,few,'remove',4),{code:'P0001',message:'Only 3 in stock. You cannot remove 4.'});
 await assert.rejects(change(librarian,none,'remove',1),{code:'P0001',message:'Only 0 in stock. You cannot remove 1.'});
 assert.deepEqual([await stock(id),await stock(few),await stock(none)],[100000,3,0]);
 assert.equal((await moves(id)).length,1);assert.deepEqual([...await moves(few),...await moves(none)],[]);
 for(const n of [-1,100001])await assert.rejects(db.query('update public.library_items set on_hand=$2 where id=$1',[id,n]),{code:'23514'},'the table itself refuses it too');
});

test('an archived item keeps its stock and history but its stock cannot change until it is active again',async()=>{
 const id=await item('Old kit',4,{kind:'kit'});await change(librarian,id,'add',1);
 await as(librarian,"update public.library_items set status='archived' where id=$1",[id]);
 for(const [mode,qty] of [['add',1],['remove',1],['set',9],['set',5]])await assert.rejects(change(libraryAdmin,id,mode,qty),{code:'P0001',message:/archived/},`${mode} ${qty}`);
 assert.equal(await stock(id),5);assert.equal((await moves(id)).length,1);
 assert.equal((await as(librarian,'select status from public.library_items where id=$1',[id]))[0].status,'archived','still visible');
 await assert.rejects(as(librarian,"insert into public.library_items(school_id,kind,name) values($1,'kit','old KIT')",[school]),{code:'23505'},'its name stays taken');
 await as(librarian,"update public.library_items set status='active' where id=$1",[id]);
 assert.equal((await change(librarian,id,'remove',5)).on_hand,0);
});

// PGlite has a single connection, so two real callers cannot overlap here. What makes the second one wait is the row
// lock, and that can be seen: "set" to the present number updates nothing, yet the row is held by this transaction.
test('two people at once: the item row is locked, and changes add up',async()=>{
 const id=await item('Shared glue',10),other=await item('Other glue',10);
 const lockedBy=async i=>(await db.query('select xmax::text x,txid_current()::text me from public.library_items where id=$1',[i])).rows[0];
 await db.exec('begin');
 try{
  assert.deepEqual(await change(librarian,id,'set',10),{id,on_hand:10});
  const held=await lockedBy(id),free=await lockedBy(other);
  assert.equal(held.x,held.me,'locked until the change is finished');assert.notEqual(free.x,free.me,'other items stay free');
 }finally{await db.exec('rollback');}
 // Both saw 10 on their screens; both changes count.
 await change(librarian,id,'remove',3);assert.equal((await change(ledgerAdmin,id,'remove',4)).on_hand,3);
 await assert.rejects(change(librarian,id,'remove',4),/Only 3 in stock/);
 // The history adds up to the stock, in the order the changes happened, also inside one transaction.
 await db.exec('begin');
 try{for(let i=1;i<=5;i++)await change(librarian,id,'add',i);await db.exec('commit');}catch(e){await db.exec('rollback');throw e;}
 const rows=await moves(id);assert.deepEqual(rows.map(r=>r.on_hand_after),[7,3,4,6,9,13,18]);
 assert.equal(10+rows.reduce((n,r)=>n+r.delta,0),await stock(id));
 assert.equal((await db.query('select count(distinct created_at)::int n from public.library_item_moves where item_id=$1',[id])).rows[0].n,7,'each change has its own time');
});

test('stock and history change together: if the history row fails, the stock stays',async()=>{
 const id=await item('Whole or nothing',5);
 await db.exec(`create function pg_temp.boom() returns trigger language plpgsql as $$begin raise exception 'boom';end$$;
  create trigger boom before insert on public.library_item_moves for each row execute function pg_temp.boom()`);
 try{await assert.rejects(change(librarian,id,'add',1),/boom/);}finally{await db.exec('drop trigger boom on public.library_item_moves');}
 assert.equal(await stock(id),5);
});

test('item rules: kind, status, name, unit and contents; a name is used once per school and kind',async()=>{
 const add=(values={})=>{const row={school_id:school,kind:'material',name:'Rules',...values},keys=Object.keys(row);
  return as(librarian,`insert into public.library_items(${keys}) values(${keys.map((_,i)=>`$${i+1}`)}) returning id`,Object.values(row));};
 for(const bad of [{kind:'book'},{kind:'Kit'},{status:'lost'},{name:''},{name:'   '},{name:'x'.repeat(201)},{unit:' '},{unit:'x'.repeat(31)},{contents:'x'.repeat(2001)}])
  await assert.rejects(add(bad),{code:'23514'},JSON.stringify(bad).slice(0,40));
 for(const bad of [{kind:null},{name:null},{unit:null},{returnable:null},{school_id:null}])await assert.rejects(add(bad),{code:'23502'},JSON.stringify(bad));
 await add({name:'x'.repeat(200),unit:'y'.repeat(30),contents:'z'.repeat(2000)});
 await add();
 for(const name of ['Rules','RULES','  rules '])await assert.rejects(add({name}),{code:'23505'},name);
 await add({kind:'kit'});await item('Rules',0,{school_id:otherSchool}); // another kind, another school
 const id=await item('Second');await assert.rejects(as(librarian,"update public.library_items set name='rules ' where id=$1",[id]),{code:'23505'});
});

test('library_is_admin: active admin rows of this school in the Library or the Ledger only',async()=>{
 for(const user of [libraryAdmin,ledgerAdmin,superAdmin])assert.equal(await isAdmin(user),true,user);
 for(const user of [librarian,inactiveAdmin,...REFUSED])assert.equal(await isAdmin(user),false,`user ${user||'(no subject)'}`);
 await db.exec('begin');
 try{
  await db.query('update public.app_access set is_active=false where user_id=$1',[libraryAdmin]);
  assert.equal(await isAdmin(libraryAdmin),false,'switched off at once');
 }finally{await db.exec('rollback');}
});

test('only signed-in users may call the functions, and both run with an empty search_path',async()=>{
 const rows=(await db.query(`select p.proname,p.proconfig,p.prosecdef,p.oid::regprocedure::text signature from pg_proc p where p.pronamespace='public'::regnamespace and p.proname=any($1) order by 1`,[FUNCTIONS])).rows;
 assert.deepEqual(rows.map(r=>r.signature),['library_change_item_stock(uuid,text,integer,text)','library_is_admin()']);
 for(const r of rows){assert.equal(r.prosecdef,true,r.proname);assert.deepEqual(r.proconfig,['search_path=""'],r.proname);}
 for(const name of FUNCTIONS){
  const grants=(await db.query("select grantee from information_schema.routine_privileges where routine_schema='public' and routine_name=$1 and privilege_type='EXECUTE'",[name])).rows.map(r=>r.grantee);
  assert.equal(grants.includes('authenticated'),true,name);
  for(const role of ['PUBLIC','anon','technikh_sso_runtime','service_role'])assert.equal(grants.includes(role),false,`${name} ${role}`);
 }
});

test('running 015 again keeps items, stock and history, and takes back rights that were added by hand',async()=>{
 const id=await item('Kept',2);await change(librarian,id,'add',3,'Before');
 const snapshot=async()=>[(await db.query('select * from public.library_items')).rows,(await db.query('select * from public.library_item_moves')).rows,
  (await db.query("select grantee,table_name,column_name,privilege_type from information_schema.column_privileges where table_name=any($1) and grantee<>'postgres' order by 1,2,3,4",[TABLES])).rows,
  (await db.query("select grantee,table_name,privilege_type from information_schema.table_privileges where table_name=any($1) and grantee<>'postgres' order by 1,2,3",[TABLES])).rows,
  (await db.query('select tablename,policyname,cmd,roles::text,qual,with_check from pg_policies where tablename=any($1) order by 1,2',[TABLES])).rows];
 const first=await snapshot();
 assert.deepEqual(first[3].map(r=>`${r.grantee} ${r.table_name} ${r.privilege_type}`),
  ['authenticated library_item_moves SELECT','authenticated library_items SELECT','service_role library_item_moves SELECT','service_role library_items SELECT']);
 const columns=type=>first[2].filter(r=>r.privilege_type===type).map(r=>r.column_name).sort();
 const descriptive=['class_level','contents','kind','name','returnable','status','subject','unit'];
 assert.deepEqual(columns('UPDATE'),descriptive);assert.deepEqual(columns('INSERT'),[...descriptive,'school_id'].sort());
 await db.exec('grant update (on_hand),insert (on_hand) on public.library_items to authenticated;grant all on public.library_item_moves to anon,authenticated,service_role');
 await db.exec(migration);
 assert.deepEqual(await snapshot(),first);
});

test('stops with a clear message when 013 or the Ledger tables are missing',async()=>{
 const bare=new PGlite();
 try{
  await bare.exec('create role anon;create role authenticated;create table public.schools(id uuid primary key)');
  await assert.rejects(bare.exec(migration),/Apply 013_library_books_loans.sql before 015/);
  await bare.exec(`create schema student_sso_private;create function student_sso_private.library_touch() returns trigger language plpgsql as $$begin return new;end$$;
   create function public.has_library_access(p_school uuid default null) returns boolean language sql as $$select false$$;`);
  await assert.rejects(bare.exec(migration),/015 needs public.ledger_school_id\(\) and public.app_access/);
  assert.equal((await bare.query("select to_regclass('public.library_items') t")).rows[0].t,null,'nothing was made');
 }finally{await bare.close();}
});
