import type {Request,Response,NextFunction,ErrorRequestHandler} from 'express';
import type {Config,SessionStore,Identity,Cloud,StudentSession,StudentRow,SchoolRegistry,SchoolRuntime,PinResolver} from './types.js';
import express from 'express';
import helmet from 'helmet';
import {COOKIE_SESSION,digest,randomToken,seal,unseal,equalToken} from './crypto.js';
import {ApiError} from './errors.js';
import {MISMATCH,UUID,accountKey,validateAdmission} from './studentIdentity.js';
import {registryFrom} from './schools.js';
import {createPinResolver,validatePin} from './pin.js';
// One message for every wrong detail with class PINs and passwords, so it never says which one was wrong.
const FAILED="Those details didn't work. Check them, or use your class PIN to set a new password.";

// Cloud apps take list/load/save, HTML Studio also the actions of the question picker; LevelUp takes its quiz actions (student_sso_private.levelup_student_action).
const CLOUD_ACTIONS=['list','load','save'];
const APP_ACTIONS:Record<string,string[]>={levelup:['profile','open','prepare','start','submit','history','review','vote','activities','activity_template','activity_submit','result_report'],
  htmlstudio:[...CLOUD_ACTIONS,'question_list','question_take','question_upload'],
  librarytracker:['catalog','my_loans','my_reservations','reserve','cancel_reservation']};
export function createApp({config,store,identity,cloud,schools,pins}:{config:Config;store:SessionStore;identity?:Identity;cloud?:Cloud;schools?:SchoolRegistry;pins?:PinResolver}){
  // Single-school callers may pass one identity + cloud; multi-school callers pass a registry of schools.
  const registry=schools||registryFrom([{school:config.schools[0],identity:identity!,cloud:cloud!}]);
  const pinResolver=pins||createPinResolver({config,registry});
  const app=express();app.disable('x-powered-by');app.set('trust proxy',config.trustProxy);app.use(helmet());
  const cookieName=config.production?'__Host-technikh-student':'technikh-student-dev';
  const cookieOptions={httpOnly:true,secure:config.production,sameSite:'lax' as const,path:'/'};
  const cookieToken=(req:Request)=>{const value=(req.headers.cookie||'').split(';').map(s=>s.trim()).find(s=>s.startsWith(`${cookieName}=`))?.slice(cookieName.length+1);return typeof value==='string'&&/^(?:[A-Za-z0-9_-]{43}|r1\.[A-Za-z0-9_-]{100,2000})$/.test(value)?value:null;};
  // Two cookie values under one name. 43 characters: a random token for the central session database.
  // "r1.": for a school without databaseUrl, the encrypted school, CSRF token and that school's own session token.
  const openCookie=(token:string|null):{session:StudentSession;school:SchoolRuntime;rpcToken:string}|null=>{
    if(!token?.startsWith('r1.'))return null;
    try{const session=unseal(Buffer.from(token.slice(3),'base64url').toString('base64'),config.encryptionKey,COOKIE_SESSION),school=registry.bySession(session);
      return school?.rpc&&session.rpcToken?{session,school,rpcToken:session.rpcToken}:null;}catch{return null;}
  };
  // Ends the server-side session behind a cookie value, whichever kind it is.
  async function revoke(token:string){if(!token.startsWith('r1.'))return store.remove(digest(token));const opened=openCookie(token);if(opened)await opened.school.rpc!.signOut(opened.rpcToken);}
  const clearCookie=(res:Response)=>res.clearCookie(cookieName,cookieOptions);
  app.get('/healthz',(_req,res)=>res.json({ok:true}));
  app.use('/api',(req,res,next)=>{
    res.set('Cache-Control','no-store');res.vary('Origin');
    const origin=req.get('Origin');
    if(!origin||!config.origins.includes(origin))throw new ApiError(403,'ORIGIN_DENIED','This app is not allowed to use student sign-in.');
    res.set('Access-Control-Allow-Origin',origin);res.set('Access-Control-Allow-Credentials','true');
    if(config.production&&!req.secure)throw new ApiError(400,'HTTPS_REQUIRED','Use HTTPS for student sign-in.');
    if(req.method==='OPTIONS'){res.set('Access-Control-Allow-Methods','GET, POST, OPTIONS');res.set('Access-Control-Allow-Headers','Content-Type, X-CSRF-Token');return res.sendStatus(204);}
    if(req.method==='POST'&&!req.is('application/json'))throw new ApiError(415,'JSON_REQUIRED','Send an application/json request.');next();
  });
  const limit=async(key:string,max:number,ms:number)=>{if(!await store.limit(digest(key),max,ms)){const error=new ApiError(429,'TOO_MANY_ATTEMPTS','Too many attempts. Please wait and try again.');error.retryAfter=Math.ceil(ms/1000);throw error;}};
  async function invalidate(req:Request,res:Response){if(req.sessionHash&&!cookieToken(req)?.startsWith('r1.'))await store.remove(req.sessionHash);clearCookie(res);throw new ApiError(401,'SIGN_IN_REQUIRED','Your student session ended. Sign in again.');}
  async function authenticate(req:Request,res:Response,next:NextFunction){
    const token=cookieToken(req);req.sessionHash=token?digest(token):null;
    if(token?.startsWith('r1.')){
      const opened=openCookie(token);if(!opened||!(opened.session.expiresAt>Date.now()))return invalidate(req,res);
      const info=await opened.school.rpc!.session(opened.rpcToken);
      if(!info||info.studentId!==opened.session.studentId||info.schoolId!==opened.session.schoolId)return invalidate(req,res);
      req.studentSession=opened.session;req.student={id:info.studentId,name:info.name,mustSetPassword:info.mustSetPassword};req.school=opened.school;return next();
    }
    const record=token?await store.get(digest(token)):null;if(!record)return invalidate(req,res);
    let session;try{session=unseal(record.encrypted_data,config.encryptionKey);}catch{return invalidate(req,res);}
    // The session names its school; it is only valid while that exact school is still configured here.
    const school=registry.bySession(session);
    if(session.format!==2||!school?.identity||!Number.isFinite(session.expiresAt)||session.expiresAt<=Date.now())return invalidate(req,res);
    const current=await school.identity.current(session.studentId);
    if(!current||!equalToken(session.fingerprint,school.identity.fingerprint(current)))return invalidate(req,res);
    req.studentSession=session;req.student=current;req.school=school;next();
  }
  const publicSession=(session:StudentSession,student:Pick<StudentRow,'id'|'name'>&{mustSetPassword?:boolean},school:SchoolRuntime)=>({success:true,verificationMethod:'record_match',student:{name:student.name},...(config.multiSchool?{school:{name:school.school.name}}:{}),accountKey:accountKey(config,session.project,session.schoolId,student.id),csrfToken:session.csrf,expiresAt:session.expiresAt,...(school.rpc?{passwords:true,mustSetPassword:Boolean(student.mustSetPassword)}:{})});
  function csrf(req:Request,_res:Response,next:NextFunction){if(!equalToken(req.get('X-CSRF-Token'),req.studentSession.csrf))throw new ApiError(403,'CSRF_REQUIRED','Refresh your student session and try again.');next();}
  // A whole school can share one IP address. Schools with class PINs have their own limits in the database, so
  // one student's wrong tries must not stop the others; phone-only sign-in keeps its stricter limit in verify().
  const loginLimit=async(req:Request,_res:Response,next:NextFunction)=>{await limit(`login-any-ip:${req.ip}`,300,15*60000);next();};
  async function chooseSchool(req:Request):Promise<SchoolRuntime>{
    if(!config.multiSchool)return registry.all()[0];
    const pin=validatePin(req.body?.pin);
    // Counts only PINs that need a call to the PIN service, so guessing stays limited per IP. A whole class
    // sharing one school PIN behind one IP makes one call and counts once.
    return pinResolver.resolve(pin,()=>limit(`pin-ip:${req.ip}`,10,15*60000));
  }
  // Sign-in: an app may send the school address it saved from an earlier sign-in next to the PIN. It is used only
  // if it is one of the schools configured here, with this server's own key; then the PIN service is not called.
  // The student's details are still checked by that school. Any other address is ignored and the PIN decides.
  async function signInSchool(req:Request):Promise<SchoolRuntime>{
    if(!config.multiSchool)return registry.all()[0];
    validatePin(req.body?.pin);
    const saved=req.body.school;
    return(typeof saved==='string'&&registry.byProject(saved))||chooseSchool(req);
  }
  const unavailable=(message:string)=>new ApiError(400,'METHOD_UNAVAILABLE',message);
  const CLASS_PIN_ONLY='This school signs in with a class PIN or a password.',PHONE_ONLY='Your school does not use passwords yet. Sign in with your phone number.';
  // Phone-only sign-in, for schools with databaseUrl.
  async function verifyPhone(req:Request,school:SchoolRuntime,admission:string,phone:unknown){
    await limit(`login-ip:${req.ip}`,30,15*60000);
    await limit(`login-student:${school.school.project}:${school.school.schoolId}:${admission}`,10,15*60000);
    return school.identity!.verify(admission,phone);
  }
  // Finishes every sign-in: sets the cookie and ends the browser's previous session, so one student per browser.
  async function startSession(req:Request,res:Response,school:SchoolRuntime,student:StudentRow|null,rpcToken:string|null){
    const old=cookieToken(req);let token=randomToken(),expiresAt=Date.now()+config.sessionMs;
    const session:StudentSession={format:2,project:school.school.project,schoolId:school.school.schoolId,studentId:'',fingerprint:'',csrf:randomToken(),expiresAt};
    let shown:Pick<StudentRow,'id'|'name'>&{mustSetPassword?:boolean};
    if(rpcToken){
      const info=await school.rpc!.session(rpcToken);
      if(!info){await school.rpc!.signOut(rpcToken);throw new ApiError(401,'STUDENT_REJECTED',FAILED);}
      shown={id:info.studentId,name:info.name,mustSetPassword:info.mustSetPassword};
      // The school's database keeps the session (as a hash); its own expiry also applies.
      expiresAt=session.expiresAt=Math.min(expiresAt,info.expiresAt);session.schoolId=info.schoolId;session.studentId=info.studentId;session.rpcToken=rpcToken;
      token=`r1.${Buffer.from(seal(session,config.encryptionKey,COOKIE_SESSION),'base64').toString('base64url')}`;
    }else{
      shown=student!;session.studentId=student!.id;session.fingerprint=school.identity!.fingerprint(student!);
      await store.put(digest(token),seal(session,config.encryptionKey),expiresAt);
    }
    // A previous session on another school's project must not block this sign-in if that project is unreachable.
    if(old)await revoke(old).catch(()=>console.error('A replaced student session could not be ended early.'));
    res.cookie(cookieName,token,{...cookieOptions,maxAge:Math.max(0,expiresAt-Date.now())});
    // The address is public (the PIN service gives it to anyone with the PIN). The app saves it for the next sign-in.
    const body=publicSession(session,shown,school);res.json(config.multiSchool?{...body,school:{name:school.school.name,url:school.school.project}}:body);
  }
  app.post('/api/students/verify',loginLimit,express.json({limit:'4kb'}),async(req,res)=>{
    const admission=validateAdmission(req.body?.admissionNumber),school=await signInSchool(req);
    if(school.rpc)throw unavailable(CLASS_PIN_ONLY);
    const student=await verifyPhone(req,school,admission,req.body?.phoneNumber);
    res.json(student?{success:true,verificationMethod:'record_match',student:{name:student.name}}:{success:false,message:MISMATCH});
  });
  // {method:'password',admission,password} or {admission,phone,classPin}. A databaseUrl school ignores classPin.
  app.post('/api/auth/login',loginLimit,express.json({limit:'4kb'}),async(req,res)=>{
    const {method='class_pin',phone,classPin,password}=req.body||{},admission=validateAdmission(req.body?.admission);
    if(!['class_pin','password'].includes(method))throw unavailable(CLASS_PIN_ONLY);
    const school=await signInSchool(req);
    if(!school.rpc){
      if(method==='password')throw unavailable(PHONE_ONLY);
      const student=await verifyPhone(req,school,admission,phone);if(!student)throw new ApiError(401,'STUDENT_REJECTED',MISMATCH);
      return startSession(req,res,school,student,null);
    }
    const token=method==='password'?await school.rpc.passwordLogin(admission,password):await school.rpc.classPinLogin(admission,phone,classPin);
    if(!token)throw new ApiError(401,'STUDENT_REJECTED',FAILED);
    return startSession(req,res,school,null,token);
  });
  // First password, reset after a flag, or a change: always with a valid class PIN. Signs the student in.
  app.post('/api/auth/password',loginLimit,express.json({limit:'4kb'}),async(req,res)=>{
    const {phone,classPin,newPassword}=req.body||{},admission=validateAdmission(req.body?.admission),school=await signInSchool(req);
    if(!school.rpc)throw unavailable(PHONE_ONLY);
    const token=await school.rpc.setPassword(admission,phone,classPin,newPassword);
    if(!token)throw new ApiError(401,'STUDENT_REJECTED',FAILED);
    return startSession(req,res,school,null,token);
  });
  app.get('/api/auth/history',authenticate,async(req,res)=>{
    if(!req.school.rpc)throw unavailable('Your school does not keep a sign-in history yet.');
    res.json({data:await req.school.rpc.history(req.studentSession.rpcToken!)});
  });
  app.get('/api/auth/session',authenticate,(req,res)=>res.json(publicSession(req.studentSession,req.student,req.school)));
  app.post('/api/auth/logout',authenticate,csrf,async(req,res)=>{await revoke(cookieToken(req)!);clearCookie(res);res.sendStatus(204);});
  async function cloudLimit(req:Request,_res:Response,next:NextFunction){await limit(`cloud:${req.sessionHash}`,120,60000);next();}
  app.post('/api/apps/:app/action',authenticate,csrf,cloudLimit,express.json({limit:'45mb'}),async(req,res)=>{
    const {action,payload={}}=req.body||{};const allowed=APP_ACTIONS[String(req.params.app)]||CLOUD_ACTIONS;
    if(!allowed.includes(action)||!payload||typeof payload!=='object'||Array.isArray(payload))throw new ApiError(400,'INVALID_ACTION',`Choose ${allowed.join(', ')} with an object payload.`);
    const data=await req.school.cloud.action(String(req.params.app),req.studentSession,action,payload);res.json({data});
  });
  // Library Tracker (migration 013). The student is always the signed-in session's student; nothing in the request
  // can name another one. Same session, CSRF and per-session limit as the app actions above.
  const GONE='Reservation not found or it can no longer be cancelled.';
  const library=(req:Request,action:string,payload:Record<string,unknown>={})=>req.school.cloud.action('librarytracker',req.studentSession,action,payload);
  app.get('/api/library/catalog',authenticate,cloudLimit,async(req,res)=>{res.json({data:await library(req,'catalog')});});
  app.get('/api/library/my-loans',authenticate,cloudLimit,async(req,res)=>{res.json({data:await library(req,'my_loans')});});
  app.get('/api/library/my-reservations',authenticate,cloudLimit,async(req,res)=>{res.json({data:await library(req,'my_reservations')});});
  app.post('/api/library/reservations',authenticate,csrf,cloudLimit,express.json({limit:'4kb'}),async(req,res)=>{
    const bookId=req.body?.bookId;if(typeof bookId!=='string'||!UUID.test(bookId))throw new ApiError(400,'LIBRARY_RULE','Book not found.');
    res.status(201).json({data:await library(req,'reserve',{book_id:bookId})});
  });
  app.post('/api/library/reservations/:id/cancel',authenticate,csrf,cloudLimit,async(req,res)=>{
    const id=String(req.params.id);if(!UUID.test(id))throw new ApiError(400,'LIBRARY_RULE',GONE);
    res.json({data:await library(req,'cancel_reservation',{reservation_id:id})});
  });
  app.post('/api/apps/slidestudio/share',authenticate,csrf,cloudLimit,express.json({limit:'4kb'}),async(req,res)=>{
    const {action,id}=req.body||{};if(!['share','unshare'].includes(action)||!UUID.test(id||''))throw new ApiError(400,'INVALID_ACTION','Choose a valid presentation to share.');
    // Multi-school share links carry the school PIN, so a new link is made only with the PIN of the
    // student's own school; otherwise the link would point viewers at another school's database.
    if(config.multiSchool&&action==='share'&&await chooseSchool(req)!==req.school)throw new ApiError(400,'SCHOOL_PIN_MISMATCH','That PIN is for a different school. Use your own school PIN.');
    res.json({data:await req.school.cloud.share(req.studentSession,action,id)});
  });
  app.post('/api/shared/slidestudio/read',async(req:Request,_res:Response,next:NextFunction)=>{await limit(`shared-ip:${req.ip}`,120,60000);next();},express.json({limit:'4kb'}),async(req,res)=>{
    const {id,token}=req.body||{};
    if(!UUID.test(id||'')||!UUID.test(token||''))throw new ApiError(400,'INVALID_LINK','This presentation link is incomplete.');
    // Multi-school: the link's school PIN chooses the school, exactly as at sign-in.
    const school=await chooseSchool(req);
    res.json({data:await school.cloud.readShared(id,token)});
  });
  // LevelUp parent link: report.html?pin=<school PIN>#share=<token>. The token never reaches a URL or log here:
  // the page reads it from the fragment and posts it. Unknown, expired, revoked, malformed, wrong-school and every
  // other failure give the same answer, so a parent (or a guesser) cannot tell them apart. Wrong tries are limited
  // per IP on top of the general per-IP limit.
  const LINK_NOT_VALID='Link not valid',SHARE_TOKEN=/^[A-Za-z0-9_-]{43}$/,WRONG_SHARE_MAX=10,WRONG_SHARE_MS=10*60000;
  const tooMany=(ms:number)=>{const error=new ApiError(429,'TOO_MANY_ATTEMPTS','Too many attempts. Please wait and try again.');error.retryAfter=Math.ceil(ms/1000);return error;};
  app.post('/api/shared/levelup/report',async(req:Request,_res:Response,next:NextFunction)=>{await limit(`levelup-share-ip:${req.ip}`,120,60000);next();},express.json({limit:'4kb'}),async(req,res)=>{
    const wrong=digest(`levelup-share-wrong:${req.ip}`);
    if(await store.blocked(wrong,WRONG_SHARE_MAX))throw tooMany(WRONG_SHARE_MS);
    let data:unknown=null;
    try{
      const token=req.body?.token;
      if(typeof token==='string'&&SHARE_TOKEN.test(token))data=await (await chooseSchool(req)).cloud.readSharedReport(digest(token));
    }catch(error){if(error instanceof ApiError&&error.status===429)throw error;data=null;}
    if(!data||typeof data!=='object'){
      await store.limit(wrong,Number.MAX_SAFE_INTEGER,WRONG_SHARE_MS);
      throw new ApiError(404,'LINK_NOT_VALID',LINK_NOT_VALID);
    }
    res.json({data});
  });
  app.use((_req,_res,next)=>next(new ApiError(404,'NOT_FOUND','This endpoint does not exist.')));
  const errorHandler:ErrorRequestHandler=(error,req,res,_next)=>{
    let mapped=error;
    // LevelUp quiz rules (wrong OTP, closed quiz, deadline passed) are written for students in SQL (plain RAISE = P0001).
    if(!(error instanceof ApiError)&&error.code==='P0001'&&req.path.startsWith('/api/apps/levelup/')&&typeof error.message==='string')mapped=new ApiError(400,'QUIZ_RULE',error.message.slice(0,300));
    // Library rules (book not found, already reserved, cannot cancel) are also written for students in SQL.
    else if(!(error instanceof ApiError)&&error.code==='P0001'&&(req.path.startsWith('/api/library/')||req.path.startsWith('/api/apps/librarytracker/'))&&typeof error.message==='string')mapped=new ApiError(400,'LIBRARY_RULE',error.message.slice(0,300));
    else if(!(error instanceof ApiError)){
      const codes:Record<string,[number,string,string]>={P0002:[404,'NOT_FOUND','This cloud presentation is unavailable.'], '40001':[409,'VERSION_CONFLICT','There is a newer cloud copy. Open it or save a new copy.'], PT409:[409,'VERSION_CONFLICT','There is a newer cloud copy. Open it or save a new copy.'], '23505':[409,'VERSION_CONFLICT','This cloud item already exists. Refresh before saving.'], '22023':[400,'INVALID_DOCUMENT','This presentation is invalid or too large.'], '42501':[401,'SIGN_IN_REQUIRED','Your student session ended. Sign in again.']};
      if(codes[error.code])mapped=new ApiError(...codes[error.code]);
    }
    const status=mapped instanceof ApiError?mapped.status:error.type==='entity.too.large'?413:error.type==='entity.parse.failed'?400:503;
    if(status===429)res.set('Retry-After',String(mapped.retryAfter||900));
    res.status(status).json({error:{code:mapped instanceof ApiError?mapped.code:status===413?'PAYLOAD_TOO_LARGE':status===400?'INVALID_JSON':'SERVICE_UNAVAILABLE',message:mapped instanceof ApiError?mapped.message:status===413?'The document is too large.':status===400?'Send valid JSON.':'Student cloud is temporarily unavailable. Try again.'}});
  };
  app.use(errorHandler);
  return app;
}
