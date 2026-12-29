// Library Tracker catalogue import for admins (migration 016). PGlite, synthetic data only.
// Staff calls run as "authenticated" with a fake auth.uid(), like test/library-items.test.js.
import {test,before,after,beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
import {fixture,school,otherSchool,studentA} from './fixtures.js';
const sql=name=>readFile(new URL(`../sql/${name}`,import.meta.url),'utf8');
const librarian='10000000-0000-4000-8000-000000000001',libraryAdmin='10000000-0000-4000-8000-000000000002',ledgerAdmin='10000000-0000-4000-8000-000000000003';
const teacher='10000000-0000-4000-8000-000000000004',accountant='10000000-0000-4000-8000-000000000005',inactiveAdmin='10000000-0000-4000-8000-000000000006';
const otherAdmin='10000000-0000-4000-8000-000000000007',noRow='10000000-0000-4000-8000-000000000008';
const superAdmin='10000000-0000-4000-8000-000000000009',ledgerSuperAdmin='10000000-0000-4000-8000-00000000000a';
const ADMINS=[libraryAdmin,ledgerAdmin,superAdmin,ledgerSuperAdmin],REFUSED=[librarian,teacher,accountant,inactiveAdmin,otherAdmin,noRow,''];
const TABLES=['schools','students','app_access','library_books','library_copies','library_loans','library_reservations','library_items','library_item_moves'];
const COUNTS=['books_new','books_existing','kits_new','kits_existing','materials_new','materials_existing'];
let f,db,migration;

async function as(user,query,values=[]){
 await db.exec('set role authenticated');await db.query("select set_config('request.jwt.claim.sub',$1,false)",[user]);
 try{return (await db.query(query,values)).rows;}finally{await db.exec("reset role;select set_config('request.jwt.claim.sub','',false)");}
}
async function asRole(role,query,values=[]){await db.exec(`set role ${role}`);try{return (await db.query(query,values)).rows;}finally{await db.exec('reset role');}}
const call=async(payload,dry=false,user=libraryAdmin)=>(await as(user,'select public.library_import_catalog($1::jsonb,$2) r',[JSON.stringify(payload),dry]))[0].r;
// Rows get their line in the file (line 1 = headings) unless they bring their own.
const numbered=rows=>({rows:rows.map((row,i)=>({row:i+2,...row}))});
const dump=async()=>Object.fromEntries(await Promise.all(TABLES.map(async t=>[t,(await db.query(`select to_jsonb(x) r from public.${t} x order by to_jsonb(x)::text`)).rows])));
// Every import in this file is first tried as a dry run: same answer, nothing changed.
async function load(rows,user=libraryAdmin){
 const payload=numbered(rows),before=await dump(),dry=await call(payload,true,user);
 assert.deepEqual(await dump(),before,'a dry run changes nothing');
 const real=await call(payload,false,user);assert.deepEqual({...real,dry_run:true},dry,'the dry run gives the same answer');
 return real;
}
const counts=r=>COUNTS.map(k=>r[k]);
const book=(name,author,isbn,more={})=>({type:'book',name,author,isbn,...more}),kit=(name,more={})=>({type:'kit',name,...more}),material=(name,more={})=>({type:'material',name,...more});
const addBook=async(title,author=null,isbn=null,school_id=school)=>(await db.query('insert into public.library_books(school_id,title,author,isbn) values($1,$2,$3,$4) returning id',[school_id,title,author,isbn])).rows[0].id;
const addItem=async(kind,name,on_hand=0,status='active',school_id=school)=>(await db.query('insert into public.library_items(school_id,kind,name,on_hand,status) values($1,$2,$3,$4,$5) returning id',[school_id,kind,name,on_hand,status])).rows[0].id;
const books=async()=>(await db.query('select title,author,isbn,tags from public.library_books where school_id=$1 order by title,author nulls first,isbn nulls first',[school])).rows;
const items=async()=>(await db.query('select kind,name,unit,class_level,subject,contents,returnable,on_hand,status from public.library_items where school_id=$1 order by kind,name',[school])).rows;
const inFile=(row,type,name,same_as_row)=>({row,type,name,where:'file',same_as_row}),inLibrary=(row,type,name)=>({row,type,name,where:'library'});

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
   ('${ledgerSuperAdmin}','${school}','ledger','super_admin',true),
   ('${teacher}','${school}','diary','teacher',true),('${accountant}','${school}','ledger','accountant',true),
   -- An admin whose admin row was switched off, and who is still a librarian.
   ('${inactiveAdmin}','${school}','library','admin',false),('${inactiveAdmin}','${school}','library','librarian',true),
   ('${otherAdmin}','${otherSchool}','ledger','super_admin',true);`);
 for(const name of ['008_student_rpc_sessions.sql','013_library_books_loans.sql','015_library_items.sql'])await db.exec(await sql(name));
 migration=await sql('016_library_catalog_import.sql');
 await db.exec(migration);await db.exec(migration); // safe to run twice
});
after(()=>f.close());
beforeEach(async()=>{await db.exec('delete from public.library_loans;delete from public.library_copies;delete from public.library_books;delete from public.library_item_moves;delete from public.library_items');});

test('admins and super admins import; everyone else is refused before anything is read',async()=>{
 for(const [i,user] of ADMINS.entries())assert.deepEqual(counts(await load([kit(`Synthetic Kit ${i}`)],user)),[0,0,1,0,0,0],user);
 const before=await dump();
 for(const user of REFUSED)for(const dry of [true,false])for(const payload of [numbered([kit('Sneaky')]),[]])
  await assert.rejects(call(payload,dry,user),{code:'42501',message:'Library admin access required.'},`user ${user||'(no subject)'}`);
 for(const role of ['anon','technikh_sso_runtime','service_role'])
  await assert.rejects(asRole(role,"select public.library_import_catalog('{\"rows\":[]}',true)"),{code:'42501',message:/permission denied/},role);
 assert.deepEqual(await dump(),before);
});

test('only signed-in users may call it, and it runs with an empty search_path',async()=>{
 const rows=(await db.query("select p.proconfig,p.prosecdef,p.oid::regprocedure::text signature from pg_proc p where p.proname='library_import_catalog'")).rows;
 assert.deepEqual(rows,[{proconfig:['search_path=""'],prosecdef:true,signature:'library_import_catalog(jsonb,boolean)'}]);
 for(const [role,allowed] of [['authenticated',true],['anon',false],['technikh_sso_runtime',false],['service_role',false]]){
  assert.equal((await db.query("select has_function_privilege($1,'public.library_import_catalog(jsonb,boolean)','execute') ok",[role])).rows[0].ok,allowed,role);
  assert.equal((await db.query("select has_function_privilege($1,'student_sso_private.library_clean_text(text)','execute') ok",[role])).rows[0].ok,false,`${role} helper`);
 }
});

test('new rows are saved trimmed, with stock 0, without a copy and without history, also when the row brings a stock',async()=>{
 const stock={stock:50,on_hand:50,quantity:50,status:'archived',id:studentA,school_id:otherSchool};
 const r=await load([
  book('  Synthetic   Science ','  A.  Writer ',' 978-0-00-000001-1 ',{tags:[' science ','','class  8'],...stock}),
  kit(' Magnet   kit ',{unit:' box ',class:' 8 ',subject:' Science ',contents:' 2 magnets\n1 compass \n',returnable:true,...stock}),
  material('Glue',{unit:'',class:'',subject:'',contents:'',returnable:false,...stock}),material('Tape',stock)]);
 assert.deepEqual(r,{dry_run:false,books_new:1,books_existing:0,kits_new:1,kits_existing:0,materials_new:2,materials_existing:0,duplicates:[],errors:[],errors_total:0});
 assert.deepEqual(await books(),[{title:'Synthetic Science',author:'A. Writer',isbn:'978-0-00-000001-1',tags:['science','class 8']}]);
 const empty={unit:'piece',class_level:null,subject:null,contents:null,on_hand:0,status:'active'};
 assert.deepEqual(await items(),[
  {kind:'kit',name:'Magnet kit',unit:'box',class_level:'8',subject:'Science',contents:'2 magnets\n1 compass',returnable:true,on_hand:0,status:'active'},
  {kind:'material',name:'Glue',...empty,returnable:false},{kind:'material',name:'Tape',...empty,returnable:true}]);
 const all=await dump();assert.deepEqual([all.library_copies,all.library_item_moves,all.library_loans],[[],[],[]]);
});

test('kits and materials match on kind and name: in the library, archived ones too, and inside the file',async()=>{
 await addItem('kit','Magnet Kit',4);await addItem('material','Old  Glue',7,'archived');await addItem('material','Foreign',1,'active',otherSchool);
 const before=await items();
 const r=await load([kit(' magnet   KIT'),material('old glue'),material('Magnet kit'),material('MAGNET KIT'),kit('Old glue'),material('magnet\u00a0\tkit '),material('Foreign')]);
 assert.deepEqual(counts(r),[0,0,1,1,2,3]);
 assert.deepEqual(r.duplicates,[inLibrary(2,'kit','magnet KIT'),inLibrary(3,'material','old glue'),inFile(5,'material','MAGNET KIT',4),inFile(7,'material','magnet kit',4)]);
 const after=await items();for(const row of before)assert.ok(after.some(x=>JSON.stringify(x)===JSON.stringify(row)),`${row.name} is unchanged`);
});

test('a book with an ISBN matches that ISBN, or else the same title and author without an ISBN',async()=>{
 await addBook('Known ISBN','A','978-0-00-000001-1');await addBook('No  ISBN','A');await addBook('Has ISBN','A','978-0-00-000002-2');await addBook('Foreign','F','55555',otherSchool);
 const before=await books();
 const r=await load([
  book('Another title','B','9780000000011'),     // the same ISBN without dashes
  book('no isbn',' a ','978-0-00-000003-3'),     // title and author, the book there has no ISBN
  book('No ISBN','Someone else','978-0-00-000004-4'),
  book('Has ISBN','A','978-0-00-000005-5'),      // another edition
  book('Has ISBN','A','978 0000000055'),         // that edition again, inside the file
  book('Foreign','F','55555')]);                 // only another school has it
 assert.deepEqual(counts(r),[3,3,0,0,0,0]);
 assert.deepEqual(r.duplicates,[inLibrary(2,'book','Another title'),inLibrary(3,'book','no isbn'),inFile(6,'book','Has ISBN',5)]);
 const after=await books();for(const row of before)assert.ok(after.some(x=>JSON.stringify(x)===JSON.stringify(row)),`${row.title} is unchanged`);
});

test('a book without an ISBN matches any book with the same title and author; no author only matches no author',async()=>{
 await addBook('Has ISBN','A','111');await addBook('Nobody');
 const r=await load([book('HAS isbn','a'),book('Has ISBN',''),book('Nobody',null),book('Nobody','  '),book('Nobody','Somebody'),book('Has ISBN','A','-')]);
 assert.deepEqual(counts(r),[2,4,0,0,0,0]);
 assert.deepEqual(r.duplicates,[inLibrary(2,'book','HAS isbn'),inLibrary(4,'book','Nobody'),inLibrary(5,'book','Nobody'),inLibrary(7,'book','Has ISBN')],'an ISBN without digits is no ISBN');
});

test('the same book rules inside the file, in file order',async()=>{
 const r=await load([
  book('First','A','111'),book('first','a'),           // 3: no ISBN, the title is there
  book('First','A','222'),book('FIRST','A'),           // 4: another edition; 5: same as the first of the two
  book('Second','A'),book('Second','A','333'),         // 7: the one without an ISBN is there
  book('Second','A','444'),book('Second','A'),         // 8 and 9: still the same as 6
  book('Other title','Z','3-3-3'),book('Third','Z','333'), // 10: row 7 was not added, so 333 is new; 11: same ISBN as 10
  book('Dash','D','--'),book('Dash','D')]);            // saved without an ISBN
 assert.deepEqual(counts(r),[5,7,0,0,0,0]);
 assert.deepEqual(r.duplicates,[inFile(3,'book','first',2),inFile(5,'book','FIRST',2),inFile(7,'book','Second',6),inFile(8,'book','Second',6),inFile(9,'book','Second',6),
  inFile(11,'book','Third',10),inFile(13,'book','Dash',12)]);
 assert.deepEqual((await books()).map(b=>[b.title,b.isbn]),[['Dash',null],['First','111'],['First','222'],['Other title','3-3-3'],['Second',null]]);
});

test('importing the same file twice makes nothing new and leaves stock and status alone',async()=>{
 const rows=[book('One','A','111'),book('One','A','222'),book('One','A'),book('Two'),book('Two','','333'),kit('Kit'),kit('kit'),material('Glue')];
 assert.deepEqual(counts(await load(rows)),[3,2,1,1,1,0]);
 await db.exec("update public.library_items set on_hand=9,status='archived' where name='Glue'");
 const before=await dump(),again=await load(rows,ledgerAdmin);
 assert.deepEqual(counts(again),[0,5,0,2,0,1]);assert.equal(again.duplicates.length,8);assert.ok(again.duplicates.every(d=>d.where==='library'&&!('same_as_row' in d)));
 assert.deepEqual(await dump(),before,'not one value changed');
});

test('bad rows are reported with their row number and the others go in',async()=>{
 const x=n=>'x'.repeat(n);
 const cases=[
  ['text','This row could not be read.'],[null,'This row could not be read.'],[['a'],'This row could not be read.'],[7,'This row could not be read.'],
  [{name:'No type'},'Unknown type. Use book, kit or material.'],[{type:'chair',name:'Chair'},'Unknown type. Use book, kit or material.'],[{type:{},name:'Odd'},'Unknown type. Use book, kit or material.'],
  [{type:'book'},'The name is missing.'],[kit(' \u00a0\t '),'The name is missing.'],[material(null),'The name is missing.'],[book({a:1}),'The name must be text.'],
  [book(x(501)),'The name is too long. Use at most 500 characters.'],[book('B',x(301)),'The author is too long. Use at most 300 characters.'],
  [book('B','A','1'.repeat(41)),'The ISBN is too long. Use at most 40 characters.'],[book('B',['A']),'The author must be text.'],[book('B','A',{}),'The ISBN must be text.'],
  [book('B','A','',{tags:5}),'The tags must be a list of words.'],[book('B','A','',{tags:{a:1}}),'The tags must be a list of words.'],[book('B','A','',{tags:['a',['b']]}),'The tags must be a list of words.'],
  [kit(x(201)),'The name is too long. Use at most 200 characters.'],[kit('K',{unit:x(31)}),'The unit is too long. Use at most 30 characters.'],[kit('K',{unit:[]}),'The unit must be text.'],
  [kit('K',{class:[8]}),'The class must be text.'],[kit('K',{subject:{}}),'The subject must be text.'],[kit('K',{contents:['a']}),'The contents must be text.'],
  [kit('K',{contents:x(2001)}),'The contents are too long. Use at most 2000 characters.'],
  [kit('K',{returnable:'maybe'}),'Returnable must be yes or no.'],[kit('K',{returnable:[true]}),'Returnable must be yes or no.']];
 // A good row after each bad one. Bad rows never count as the first of two equal rows.
 const rows=cases.flatMap(([row],i)=>[row&&typeof row==='object'&&!Array.isArray(row)?{row:i*2+2,...row}:row,{row:i*2+3,...material(`Good ${i}`)}]);
 rows.push({row:900,...book('B','A')},{row:901,...kit('K')});
 const before=await dump(),dry=await call({rows},true);assert.deepEqual(await dump(),before);
 const r=await call({rows});assert.deepEqual({...r,dry_run:true},dry);
 assert.deepEqual(r.errors,cases.map(([,message],i)=>({row:i*2+2,message})));
 assert.equal(r.errors_total,cases.length);assert.deepEqual(counts(r),[1,0,1,0,cases.length,0]);assert.deepEqual(r.duplicates,[]);
});

test('the longest texts go in, measured after trimming; numbers and text values are understood',async()=>{
 const x=n=>'x'.repeat(n);
 const r=await load([book(`  ${x(500)}  `,x(300),'1'.repeat(40)),kit(x(200),{unit:x(30),contents:x(2000)}),
  book(1984,'',9780000000011,{tags:' novel; class 8,, '}),book('Numbers','','',{tags:[8,true,null]}),
  material('A',{returnable:'No'}),material('B',{returnable:'true'}),material('C',{returnable:''}),material('D',{returnable:null}),
  // Values that a kind does not use never stop the row.
  material('E',{author:{},isbn:x(99),tags:7}),book('F','','',{unit:x(99),contents:[],returnable:'maybe'})]);
 assert.deepEqual(r.errors,[]);assert.deepEqual(counts(r),[4,0,1,0,5,0]);
 assert.deepEqual((await books()).slice(0,1),[{title:'1984',author:null,isbn:'9780000000011',tags:['novel','class 8']}]);
 assert.deepEqual((await books()).find(b=>b.title==='Numbers').tags,['8','true']);
 assert.deepEqual((await items()).filter(i=>i.kind==='material').map(i=>i.returnable),[false,true,true,true,true]);
});

test('a missing or odd row number becomes the place in the list plus 1',async()=>{
 const r=await call({rows:[kit('A',{row:10}),kit('a'),kit('a',{row:'12'}),kit('a',{row:-1}),kit('a',{row:1.5}),kit('a',{row:99999999999}),kit('a',{row:{}})]},true);
 assert.deepEqual(r.duplicates,[3,12,5,6,7,8].map(row=>inFile(row,'kit','a',10)));
});

test('payloads of another shape and more than 5000 rows are refused',async()=>{
 for(const payload of [[],'rows',7,null])await assert.rejects(call(payload),{code:'22023',message:'The import must be a JSON object.'},JSON.stringify(payload));
 await assert.rejects(as(libraryAdmin,'select public.library_import_catalog(null,false)'),{code:'22023'});
 for(const payload of [{},{rows:null},{rows:{}},{rows:'x'}])await assert.rejects(call(payload),{code:'22023',message:'The import needs a list of rows.'},JSON.stringify(payload));
 const many=Array.from({length:5001},(_,i)=>material(`M ${i}`));
 for(const dry of [true,false])await assert.rejects(call({rows:many},dry),{code:'22023',message:'Import at most 5000 rows at a time.'});
 assert.deepEqual(counts(await load([])),[0,0,0,0,0,0]);assert.deepEqual(await items(),[]);
 assert.equal((await call({rows:many.slice(1)},true)).materials_new,5000);
});

test('without the second argument, or with null, it is a dry run',async()=>{
 const payload=JSON.stringify(numbered([kit('A')]));
 for(const args of ['$1','$1,null']){const [{r}]=await as(libraryAdmin,`select public.library_import_catalog(${args}) r`,[payload]);assert.deepEqual([r.dry_run,r.kits_new],[true,1],args);}
 assert.deepEqual(await items(),[]);
});

test('the two lists stop at 1000 entries, the counts do not',async()=>{
 const r=await load([kit('A'),...Array.from({length:1100},()=>kit('a')),...Array.from({length:1200},()=>kit(''))]);
 assert.deepEqual([r.kits_new,r.kits_existing,r.duplicates.length,r.errors.length,r.errors_total],[1,1100,1000,1000,1200]);
 assert.deepEqual([r.duplicates[999].row,r.errors[0].row,r.errors[999].row],[1002,1103,2102]);
});

test('students, staff, copies, loans, history and existing rows stay as they are',async()=>{
 const id=await addBook('Lent','A','111'),item=await addItem('kit','Kept',5);
 const {rows:[copy]}=await db.query("insert into public.library_copies(school_id,book_id,accession_no) values($1,$2,'C1') returning id",[school,id]);
 await db.query('insert into public.library_loans(school_id,copy_id,student_id) values($1,$2,$3)',[school,copy.id,studentA]);
 await as(librarian,"select public.library_change_item_stock($1,'add',3)",[item]);
 const before=await dump();
 await load([book('Lent','A','111',{tags:['new']}),kit('Kept',{unit:'box',contents:'more'}),book('New'),kit('New')]);
 const after=await dump();
 for(const t of TABLES.filter(t=>!['library_books','library_items'].includes(t)))assert.deepEqual(after[t],before[t],t);
 for(const t of ['library_books','library_items']){
  assert.equal(after[t].length,before[t].length+1);
  for(const {r} of before[t])assert.deepEqual(after[t].find(x=>x.r.id===r.id).r,r,`${t}: the old row is the same`);
 }
});

test('one import at a time: the school lock is held until the end; a dry run does not stop librarians',async()=>{
 const locks=async()=>(await db.query("select locktype,mode from pg_locks where locktype='advisory' or (relation in ('public.library_books'::regclass,'public.library_items'::regclass) and mode='ShareRowExclusiveLock') order by 1")).rows.map(r=>r.locktype);
 for(const [dry,held] of [[true,['advisory']],[false,['advisory','relation','relation']]]){
  await db.exec('begin');
  try{await call(numbered([kit('A')]),dry);await call(numbered([kit('A')]),dry);assert.deepEqual(await locks(),held,'also twice in one transaction');}finally{await db.exec('rollback');}
  assert.deepEqual(await locks(),[]);
 }
});

test('all or nothing: if one insert fails, no row stays',async()=>{
 await db.exec(`create function pg_temp.boom() returns trigger language plpgsql as $$begin if new.name='Boom' then raise exception 'boom';end if;return new;end$$;
  create trigger boom before insert on public.library_items for each row execute function pg_temp.boom()`);
 try{await assert.rejects(call(numbered([book('A'),kit('B'),kit('Boom')])),/boom/);}finally{await db.exec('drop trigger boom on public.library_items');}
 assert.deepEqual([await books(),await items()],[[],[]]);
});

test('stops with a clear message when 015 is missing',async()=>{
 const bare=new PGlite();
 try{await assert.rejects(bare.exec(migration),/Apply 015_library_items.sql before 016/);}finally{await bare.close();}
});
