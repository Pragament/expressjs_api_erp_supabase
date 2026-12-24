import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createStudentSso} from '../client/student-sso.js';
// The shared browser client with stand-ins for the PIN service, the shared server, two school projects and browser
// storage. Synthetic PINs, keys and students only.
const PINS='https://pins.example.com/get',SSO='http://localhost:3001',HOUR=3600000;
const alpha={url:'https://alpha.supabase.co',anonKey:'sb_publishable_alpha'},beta={url:'https://beta.supabase.co',anonKey:'sb_publishable_beta'};
const alphaOn={...alpha,sso:true},betaOn={...beta,sso:true};
const jwt=role=>`e30.${Buffer.from(JSON.stringify({role})).toString('base64url')}.sig`;
const storage=()=>{const data=new Map();return {data,getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,String(v)),removeItem:k=>data.delete(k)};};
function world(records){
 const w={records,calls:[],pinDown:false,cookie:false,sessions:new Map(),next:0};
 const count=prefix=>w.calls.filter(c=>c.url.startsWith(prefix)).length;
 w.pinCalls=()=>count(PINS);w.ssoCalls=()=>count(SSO);w.schoolCalls=()=>w.calls.filter(c=>/supabase\.co/.test(c.url)).length;
 const signedIn=()=>Response.json({student:{name:'Synthetic Student'},accountKey:'sso-key',csrfToken:'csrf',expiresAt:Date.now()+HOUR});
 w.fetcher=async(target,init)=>{
  const url=String(target),body=init.body?JSON.parse(init.body):null;w.calls.push({url,body,init});
  if(url===PINS){if(w.pinDown)return Response.json({error:'Failed to fetch configuration'},{status:500});const config=w.records[body.pin];return config?Response.json({success:true,name:'Test School',config}):Response.json({error:'not found'},{status:404});}
  if(url.startsWith(SSO)){
   const path=new URL(url).pathname;
   if(path==='/api/auth/login'||path==='/api/auth/password'){w.cookie=true;return signedIn();}
   if(path==='/api/auth/session')return w.cookie?signedIn():Response.json({error:{code:'SIGN_IN_REQUIRED',message:'x'}},{status:401});
   if(path==='/api/auth/logout'){w.cookie=false;return new Response(null,{status:204});}
   return Response.json({data:{from:'sso'}});
  }
  const school=[alpha,beta].find(s=>url.startsWith(`${s.url}/rest/v1/rpc/`));assert.ok(school,`contacted ${url}`);assert.equal(init.headers.apikey,school.anonKey);assert.equal(init.credentials,'omit');
  const name=url.split('/').pop(),live=w.sessions.get(body.session_token)===school;
  if(name.startsWith('verify_')||name==='set_student_password'){
   if(w.answer)return Response.json(w.answer);
   if(name==='verify_student_password'?body.password!=='right-password':body.class_pin!=='100001'||body.phone!=='+919000000001')return Response.json({success:false});
   const token=`token-${++w.next}`;w.sessions.set(token,school);return Response.json({success:true,token});
  }
  if(name==='student_session')return Response.json(live?{name:'Synthetic Student',student_id:'s1',school_id:'c1',expires_at:new Date(Date.now()+HOUR).toISOString(),must_set_password:true}:null);
  if(name==='student_sign_out'){w.sessions.delete(body.session_token);return new Response(null,{status:204});}
  if(name==='student_shared_presentation')return Response.json({shared:true});
  if(!live)return Response.json({code:'42501',message:'Student session is unavailable.'},{status:403});
  if(body.action==='closed')return Response.json({code:'P0001',message:'This quiz is closed.'},{status:400});
  if(body.action==='conflict')return Response.json({code:'PT409',message:'x'},{status:409});
  return Response.json({name,app:body.app,action:body.action});
 };
 w.device=()=>{globalThis.localStorage=storage();w.tab();};
 w.tab=()=>{globalThis.sessionStorage=storage();};
 w.client=(appId='levelup')=>createStudentSso({baseUrl:SSO,appId,fetcher:w.fetcher,pinServiceUrl:PINS});
 w.device();return w;
}
const student={admission:'TEST-001',phone:'9000000001',classPin:'100001',pin:'111111'};
const code=async promise=>{try{await promise;return 'none';}catch(error){return error.code;}};

test('true, or true for this app: the shared server signs in and gets the address; the PIN is looked up once, with no expiry',async()=>{
 for(const sso of [true,{levelup:true},{levelup:true,htmlstudio:false}]){
  const w=world({111111:{...alpha,sso}});
  for(let i=0;i<4;i++)assert.equal((await w.client().loginWithClassPin(student)).accountKey,'sso-key',JSON.stringify(sso));
  assert.equal(w.pinCalls(),1);assert.equal(w.schoolCalls(),0);assert.ok(w.calls.filter(c=>c.url.startsWith(SSO)).every(c=>c.body.school===alpha.url&&c.body.pin==='111111'));
 }
});

test('missing, false or anything but true: sign-in, refresh, actions, history and sign-out all go to the school, never to the shared server',async()=>{
 for(const sso of [undefined,false,{levelup:false},{htmlstudio:true},{},'true',{levelup:'true'},1,null,[],[true]]){
  const w=world({111111:{...alpha,sso}}),client=w.client(),signed=await client.loginWithClassPin(student);
  assert.deepEqual([signed.student,signed.school,signed.passwords,signed.mustSetPassword],[{name:'Synthetic Student'},{name:'Test School',url:alpha.url},true,true]);
  assert.equal((await w.client().restore()).accountKey,signed.accountKey,'same account after a refresh');
  assert.deepEqual(await w.client().action('profile'),{name:'student_app_action',app:'levelup',action:'profile'});
  assert.equal((await client.history()).name,'student_login_history');
  await client.logout();assert.equal(w.sessions.size,0);assert.equal(client.getSession(),null);
  assert.equal(await code(w.client().restore()),'SIGN_IN_REQUIRED');
  assert.equal(w.ssoCalls(),0);assert.equal(w.pinCalls(),1);
 }
});

test('per app: the same PIN is on for HTML Studio and off for LevelUp',async()=>{
 const w=world({111111:{...alpha,sso:{htmlstudio:true}}});await w.client('htmlstudio').loginWithClassPin(student);assert.equal(w.schoolCalls(),0);assert.equal(w.ssoCalls(),1);
 // A page's second client (LevelUp activities inside HTML Studio) follows the sign-in of that page.
 assert.equal((await w.client('levelup').restore()).accountKey,'sso-key');assert.deepEqual(await w.client('levelup').action('activities'),{from:'sso'});
 w.device();w.cookie=false;await w.client('levelup').loginWithClassPin(student);assert.ok(w.schoolCalls()>0);
});

test('off: password sign-in and set password work; wrong details, lockout and weak passwords give the usual messages',async()=>{
 const w=world({111111:{...alpha,sso:false}}),c=w.client();
 assert.equal((await c.loginWithPassword({admission:'TEST-001',password:'right-password',pin:'111111'})).student.name,'Synthetic Student');
 await c.setPassword({...student,newPassword:'a-long-password'});assert.equal(w.calls.filter(x=>x.url.endsWith('/set_student_password'))[0].body.new_password,'a-long-password');assert.equal(w.sessions.size,1,'the earlier session was ended');
 assert.equal(await code(c.loginWithClassPin({...student,classPin:'000000'})),'STUDENT_REJECTED');assert.ok(c.getSession(),'a failed try keeps the student who is signed in');
 w.answer={success:false,locked:true};assert.equal(await code(c.loginWithClassPin(student)),'TOO_MANY_ATTEMPTS');
 w.answer={success:false,weak_password:true};assert.equal(await code(c.setPassword({...student,newPassword:'x'})),'WEAK_PASSWORD');
});

test('off: phone numbers are sent in full; bad ones never leave the device',async()=>{
 const w=world({111111:{...alpha,sso:false}});
 for(const phone of ['9000000001','09000000001','919000000001','+91 90000 00001','+91-9000000001','(90000) 00001'])assert.equal((await w.client().loginWithClassPin({...student,phone})).student.name,'Synthetic Student',phone);
 const before=w.calls.length;for(const phone of ['12345','5000000001','9000000001 / 2','abc','',null])assert.equal(await code(w.client().loginWithClassPin({...student,phone})),'INVALID_PHONE',String(phone));
 assert.equal(w.calls.length,before);
});

test('off: a record with a secret key, no key or a foreign address is refused before any student detail is sent',async()=>{
 for(const config of [{url:alpha.url},{url:alpha.url,anonKey:'sb_secret_x'},{url:alpha.url,anonKey:jwt('service_role')},{...alpha,url:'https://evil.example.com'},{...alpha,url:'http://alpha.supabase.co'},{...alpha,url:'https://alpha.supabase.co.evil.com'},{...alpha,url:'https://a@alpha.supabase.co'},{anonKey:alpha.anonKey}]){
  const w=world({111111:{...config,sso:false}});assert.equal(await code(w.client().loginWithClassPin(student)),'SCHOOL_NOT_READY',JSON.stringify(config));assert.equal(w.calls.length,1);
 }
});

test('a wrong PIN and a failing PIN service are different messages, and neither reaches the shared server or is saved',async()=>{
 const w=world({111111:alphaOn});assert.equal(await code(w.client().loginWithClassPin({...student,pin:'999999'})),'SCHOOL_PIN_REJECTED');
 w.pinDown=true;assert.equal(await code(w.client().loginWithClassPin(student)),'PIN_SERVICE_UNAVAILABLE');assert.equal(w.ssoCalls(),0);assert.equal(localStorage.data.size,0);
 w.pinDown=false;await w.client().loginWithClassPin(student);w.pinDown=true;await w.client().loginWithClassPin(student);assert.equal(w.ssoCalls(),2,'a known PIN works while the service fails');
});

test('what the device keeps: no PIN, phone or password, and the session only in this tab',async()=>{
 const w=world({111111:{...alpha,sso:false}});await w.client().loginWithClassPin(student);
 const kept=[...localStorage.data.values()].join();assert.doesNotMatch(kept,/111111|100001|9000000001|TEST-001|token-/);assert.match(kept,/alpha\.supabase\.co/);
 assert.doesNotMatch([...sessionStorage.data.values()].join(),/111111|100001|9000000001|TEST-001/);
 w.tab();const calls=w.calls.length;assert.equal(await code(w.client().restore()),'SIGN_IN_REQUIRED');assert.equal(w.calls.length,calls,'a new tab asks nobody');
});

test('several PINs on one device: each is looked up once, and changing school ends the first session',async()=>{
 const w=world({111111:{...alpha,sso:false},222222:{...beta,sso:false},333333:alphaOn}),c=w.client();
 await c.loginWithClassPin(student);await c.loginWithClassPin({...student,pin:' 222222 '});assert.deepEqual([...w.sessions.values()],[beta]);
 await c.loginWithClassPin({...student,pin:'333333'});assert.equal(w.sessions.size,0);assert.equal(c.getSession().accountKey,'sso-key');assert.deepEqual(await c.action('profile'),{from:'sso'});
 await c.loginWithClassPin(student);await c.loginWithClassPin({...student,pin:'222222'});assert.equal(w.pinCalls(),3);
});

test('off: errors from the school database become the messages the apps know, and an ended session signs the student out',async()=>{
 const w=world({111111:{...alpha,sso:false}}),c=w.client();await c.loginWithClassPin(student);
 await assert.rejects(c.action('closed'),{code:'QUIZ_RULE',message:'This quiz is closed.'});assert.equal(await code(c.action('conflict')),'VERSION_CONFLICT');assert.ok(c.getSession());
 w.sessions.clear();assert.equal(await code(c.action('profile')),'SIGN_IN_REQUIRED');assert.equal(c.getSession(),null);assert.equal(sessionStorage.data.size,0);
});

test('signing out while a direct sign-in is running leaves nobody signed in',async()=>{
 const w=world({111111:{...alpha,sso:false}}),c=w.client(),running=c.loginWithClassPin(student);await c.logout().catch(()=>{});await running;
 assert.equal(c.getSession(),null);assert.equal(sessionStorage.data.size,0);assert.equal(w.sessions.size,0);
});

test('share links follow the setting of the school in the link',async()=>{
 const w=world({111111:{...alpha,sso:false},222222:betaOn}),c=w.client('slidestudio');
 assert.deepEqual(await c.readShared('id','token','111111'),{shared:true});assert.equal(w.ssoCalls(),0);assert.deepEqual(await c.readShared('id','token','222222'),{from:'sso'});
 w.cookie=true;assert.equal((await w.client('slidestudio').restore()).accountKey,'sso-key','opening a link does not change how this device signs in');
 await c.loginWithClassPin(student);assert.equal(await code(c.share('share','id','222222')),'SCHOOL_PIN_MISMATCH');assert.equal((await c.share('share','id','111111')).name,'student_share_action');
});

test('without browser storage: on still works; off says what to do and leaves no open session',async()=>{
 const blocked={getItem(){throw new Error('blocked');},setItem(){throw new Error('blocked');},removeItem(){throw new Error('blocked');}};
 const w=world({111111:alphaOn,222222:{...beta,sso:false}});globalThis.localStorage=globalThis.sessionStorage=blocked;
 assert.equal((await w.client().loginWithClassPin(student)).accountKey,'sso-key');
 assert.equal(await code(w.client().loginWithClassPin({...student,pin:'222222'})),'STORAGE_BLOCKED');assert.equal(w.sessions.size,0);
});

test('on, and the shared server is down: an error, and no switch to the school',async()=>{
 const w=world({111111:alphaOn}),up=w.fetcher;w.fetcher=async(url,init)=>{if(String(url).startsWith(SSO))throw new TypeError('Failed to fetch');return up(url,init);};
 await assert.rejects(w.client().loginWithClassPin(student));assert.equal(w.schoolCalls(),0);assert.equal(sessionStorage.data.size,0);
});

test('no PIN (a server for one school): nothing is looked up',async()=>{
 const w=world({});await w.client().login('TEST-001','9000000001');assert.equal(w.pinCalls(),0);assert.equal('school' in w.calls[0].body,false);
});
