import type {Request,Response,NextFunction,ErrorRequestHandler} from 'express';
import type {Config,SessionStore,Identity,Cloud,StudentSession,StudentRow,SchoolRegistry,SchoolRuntime,PinResolver} from './types.js';
import express from 'express';
import helmet from 'helmet';
import {COOKIE_SESSION,digest,randomToken,seal,unseal,equalToken} from './crypto.js';
import {ApiError} from './errors.js';
import {MISMATCH,UUID,accountKey,validateAdmission} from './studentIdentity.js';
import {registryFrom} from './schools.js';
import {createPinResolver,validatePin} from './pin.js';

// Cloud apps take list/load/save; LevelUp takes its quiz actions (student_sso_private.levelup_student_action).
const CLOUD_ACTIONS=['list','load','save'];
const APP_ACTIONS:Record<string,string[]>={levelup:['profile','open','start','submit','history','review','vote','activities','activity_template','activity_submit']};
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
      req.studentSession=opened.session;req.student={id:info.studentId,name:info.name};req.school=opened.school;return next();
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
  const publicSession=(session:StudentSession,student:Pick<StudentRow,'id'|'name'>,school:SchoolRuntime)=>({success:true,verificationMethod:'record_match',student:{name:student.name},...(config.multiSchool?{school:{name:school.school.name}}:{}),accountKey:accountKey(config,session.project,session.schoolId,student.id),csrfToken:session.csrf,expiresAt:session.expiresAt});
  function csrf(req:Request,_res:Response,next:NextFunction){if(!equalToken(req.get('X-CSRF-Token'),req.studentSession.csrf))throw new ApiError(403,'CSRF_REQUIRED','Refresh your student session and try again.');next();}
  const loginLimit=async(req:Request,_res:Response,next:NextFunction)=>{await limit(`login-ip:${req.ip}`,30,15*60000);next();};
  async function chooseSchool(req:Request):Promise<SchoolRuntime>{
    if(!config.multiSchool)return registry.all()[0];
    const pin=validatePin(req.body?.pin);
    // PIN guesses that are not a recently confirmed PIN are limited per IP. A whole class sharing one
    // school PIN behind one IP hits the cache after the first success and is not counted.
    if(!pinResolver.isCached(pin))await limit(`pin-ip:${req.ip}`,10,15*60000);
    return pinResolver.resolve(pin);
  }
  async function verify(req:Request,verifyOnly:boolean){
    const admission=validateAdmission(verifyOnly?req.body?.admissionNumber:req.body?.admission),phone=verifyOnly?req.body?.phoneNumber:req.body?.phone;
    const school=await chooseSchool(req);
    await limit(`login-student:${school.school.project}:${school.school.schoolId}:${admission}`,10,15*60000);
    if(!school.rpc)return {school,student:await school.identity!.verify(admission,phone),login:null};
    const rpcToken=await school.rpc.login(admission,phone),info=rpcToken?await school.rpc.session(rpcToken):null;
    // Signing in is the only check this mode has, so a verify-only request (or another school's student) is signed out at once.
    if(rpcToken&&(verifyOnly||!info))await school.rpc.signOut(rpcToken);
    return {school,student:info?{id:info.studentId,name:info.name}:null,login:rpcToken&&info?{rpcToken,info}:null};
  }
  app.post('/api/students/verify',loginLimit,express.json({limit:'4kb'}),async(req,res)=>{
    const {student}=await verify(req,true);res.json(student?{success:true,verificationMethod:'record_match',student:{name:student.name}}:{success:false,message:MISMATCH});
  });
  app.post('/api/auth/login',loginLimit,express.json({limit:'4kb'}),async(req,res)=>{
    const {school,student,login}=await verify(req,false);if(!student)throw new ApiError(401,'STUDENT_REJECTED',MISMATCH);
    const old=cookieToken(req);let token=randomToken(),expiresAt=Date.now()+config.sessionMs;
    const session:StudentSession={format:2,project:school.school.project,schoolId:school.school.schoolId,studentId:student.id,fingerprint:'',csrf:randomToken(),expiresAt};
    if(login){
      // The school's database keeps the session (as a hash); its own expiry also applies.
      expiresAt=session.expiresAt=Math.min(expiresAt,login.info.expiresAt);session.schoolId=login.info.schoolId;session.rpcToken=login.rpcToken;
      token=`r1.${Buffer.from(seal(session,config.encryptionKey,COOKIE_SESSION),'base64').toString('base64url')}`;
    }else{session.fingerprint=school.identity!.fingerprint(student as StudentRow);await store.put(digest(token),seal(session,config.encryptionKey),expiresAt);}
    // A previous session on another school's project must not block this sign-in if that project is unreachable.
    if(old)await revoke(old).catch(()=>console.error('A replaced student session could not be ended early.'));
    res.cookie(cookieName,token,{...cookieOptions,maxAge:Math.max(0,expiresAt-Date.now())});res.json(publicSession(session,student,school));
  });
  app.get('/api/auth/session',authenticate,(req,res)=>res.json(publicSession(req.studentSession,req.student,req.school)));
  app.post('/api/auth/logout',authenticate,csrf,async(req,res)=>{await revoke(cookieToken(req)!);clearCookie(res);res.sendStatus(204);});
  async function cloudLimit(req:Request,_res:Response,next:NextFunction){await limit(`cloud:${req.sessionHash}`,120,60000);next();}
  app.post('/api/apps/:app/action',authenticate,csrf,cloudLimit,express.json({limit:'45mb'}),async(req,res)=>{
    const {action,payload={}}=req.body||{};const allowed=APP_ACTIONS[String(req.params.app)]||CLOUD_ACTIONS;
    if(!allowed.includes(action)||!payload||typeof payload!=='object'||Array.isArray(payload))throw new ApiError(400,'INVALID_ACTION',`Choose ${allowed.join(', ')} with an object payload.`);
    const data=await req.school.cloud.action(String(req.params.app),req.studentSession,action,payload);res.json({data});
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
  app.use((_req,_res,next)=>next(new ApiError(404,'NOT_FOUND','This endpoint does not exist.')));
  const errorHandler:ErrorRequestHandler=(error,req,res,_next)=>{
    let mapped=error;
    // LevelUp quiz rules (wrong OTP, closed quiz, deadline passed) are written for students in SQL (plain RAISE = P0001).
    if(!(error instanceof ApiError)&&error.code==='P0001'&&req.path.startsWith('/api/apps/levelup/')&&typeof error.message==='string')mapped=new ApiError(400,'QUIZ_RULE',error.message.slice(0,300));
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
