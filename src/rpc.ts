import type {Cloud,Config,RpcSchool,RpcSessionInfo,School,StudentSession} from './types.js';
import {ApiError} from './errors.js';
import {normalizePhone,validateAdmission} from './studentIdentity.js';
const WEAK='Use 8 to 72 characters, and not your admission number or phone number.';
function validateClassPin(value:unknown):string{
  if(typeof value!=='string'||!value.trim())throw new ApiError(400,'CLASS_PIN_REQUIRED','Enter the class PIN from your teacher.');
  return value.trim().slice(0,20);
}
// A school without databaseUrl: every call goes through Supabase's HTTPS API with the publishable (anon)
// key, to the functions in sql/008 and sql/009. The database checks credentials, attempts and sessions itself.
export function createRpcSchool({school,fetcher=fetch}:{school:School;fetcher?:typeof fetch}):{rpc:RpcSchool;cloud:Cloud}{
  async function call(name:string,args:Record<string,unknown>):Promise<unknown>{
    let response:Response,body:unknown;
    try{
      response=await fetcher(`${school.project}/rest/v1/rpc/${name}`,{method:'POST',headers:{apikey:school.publishableKey!,'Content-Type':'application/json'},body:JSON.stringify(args),signal:AbortSignal.timeout(40000)});
      const text=await response.text();body=text?JSON.parse(text):null;
    }catch{throw Object.assign(new Error('School API is not reachable.'),{code:'RPC_UNREACHABLE'});}
    if(response.ok)return body;
    // PostgREST passes on the SQLSTATE and message; app.ts maps them exactly like driver errors.
    const {code,message}=(body&&typeof body==='object'?body:{}) as {code?:unknown;message?:unknown};
    throw Object.assign(new Error(typeof message==='string'?message:'School API error.'),{code:typeof code==='string'&&code?code:`HTTP_${response.status}`});
  }
  const token=(session:StudentSession)=>{if(!session.rpcToken)throw new ApiError(401,'SIGN_IN_REQUIRED','Your student session ended. Sign in again.');return session.rpcToken;};
  const signIn=async(name:string,args:Record<string,unknown>)=>{
    const result=await call(name,args) as {success?:unknown;locked?:unknown;weak_password?:unknown;token?:unknown}|null;
    if(result?.locked===true){const error=new ApiError(429,'TOO_MANY_ATTEMPTS','Too many tries. Wait 15 minutes and try again.');error.retryAfter=900;throw error;}
    if(result?.weak_password===true)throw new ApiError(400,'WEAK_PASSWORD',WEAK);
    return result?.success===true&&typeof result.token==='string'?result.token:null;
  };
  const rpc:RpcSchool={
    async classPinLogin(admission,phone,classPin){
      return signIn('verify_student_class_pin',{admission_no:validateAdmission(admission),phone:normalizePhone(phone,school.phoneCountry),class_pin:validateClassPin(classPin)});
    },
    async passwordLogin(admission,password){
      if(typeof password!=='string'||!password||password.length>200)throw new ApiError(400,'PASSWORD_REQUIRED','Enter your password.');
      return signIn('verify_student_password',{admission_no:validateAdmission(admission),password});
    },
    async setPassword(admission,phone,classPin,newPassword){
      if(typeof newPassword!=='string'||newPassword.length>200)throw new ApiError(400,'WEAK_PASSWORD',WEAK);
      return signIn('set_student_password',{admission_no:validateAdmission(admission),phone:normalizePhone(phone,school.phoneCountry),class_pin:validateClassPin(classPin),new_password:newPassword});
    },
    history:value=>call('student_login_history',{session_token:value}),
    async session(value){
      const info=await call('student_session',{session_token:value}) as {name:string;student_id:string;school_id:string;expires_at:string;must_set_password?:boolean}|null;
      // schoolId is optional in this mode. When it is configured, students of another school in the same project stay out.
      if(!info||(school.schoolId&&info.school_id!==school.schoolId))return null;
      return {name:info.name,studentId:info.student_id,schoolId:info.school_id,expiresAt:Date.parse(info.expires_at),mustSetPassword:info.must_set_password===true} satisfies RpcSessionInfo;
    },
    async signOut(value){await call('student_sign_out',{session_token:value});},
  };
  const cloud:Cloud={
    async action(app,session,action,payload){
      try{return await call('student_app_action',{session_token:token(session),app,action,payload});}
      catch(error){if((error as {code?:string}).code==='42883')throw new ApiError(503,'APP_NOT_CONFIGURED','Cloud storage for this app is not configured.');throw error;}
    },
    share:(session,action,id)=>call('student_share_action',{session_token:token(session),action,presentation_id:id}),
    readShared:(id,shareToken)=>call('student_shared_presentation',{presentation_id:id,share_token:shareToken}),
  };
  return {rpc,cloud};
}
