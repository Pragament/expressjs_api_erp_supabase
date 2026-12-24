import type {CountryCode} from 'libphonenumber-js';
// One school = one Supabase project, reached either through a private runtime database connection (databaseUrl)
// or through the student functions in sql/008 with the public key. schoolId may be '' only in the second mode.
export interface School {key:string;name:string;project:string;schoolId:string;phoneCountry:CountryCode;databaseUrl?:string;publishableKey?:string;}
export interface Config {
  production:boolean;publicUrl:string;origins:string[];project:string;schoolId:string;
  phoneCountry:CountryCode;encryptionKey:Buffer;sessionMs:number;trustProxy:number;port:number;
  databaseUrl?:string;databaseSsl:boolean;apps:Record<string,string>;
  // multiSchool: schools come from SCHOOLS_FILE and login needs a school PIN. Otherwise schools has the single .env school.
  multiSchool:boolean;schools:School[];sessionDatabaseUrl?:string;pinServiceUrl:string;
}
export interface StudentRow extends Record<string,unknown> {id:string;admission_number:string;name:string;phone_e164:string|null;}
export interface StudentSession {format:2;project:string;schoolId:string;studentId:string;fingerprint:string;csrf:string;expiresAt:number;rpcToken?:string;}
export interface SessionRecord extends Record<string,unknown> {encrypted_data:string;expires_at:Date|string|number;}
export interface QueryExecutor {
  query<T extends Record<string,unknown> = Record<string,unknown>>(text:string,values?:unknown[]):Promise<{rows:T[]}>;
}
export interface TransactionClient extends QueryExecutor {release():void;}
export interface TransactionPool extends QueryExecutor {connect():Promise<TransactionClient>;}
export interface SessionStore {
  get(hash:string):Promise<SessionRecord|null>;put(hash:string,data:string,expiresAt:number):Promise<void>;
  remove(hash:string):Promise<void>;limit(hash:string,max:number,windowMs:number):Promise<boolean>;cleanup():Promise<void>;
  // True when the bucket already has max or more attempts in its current window. Does not count an attempt.
  blocked(hash:string,max:number):Promise<boolean>;
}
export interface Identity {
  fingerprint(row:StudentRow):string;accountKey(row:StudentRow):string;
  verify(admission:unknown,phone:unknown):Promise<StudentRow|null>;current(id:string):Promise<StudentRow|null>;
}
export interface RpcSessionInfo {name:string;studentId:string;schoolId:string;expiresAt:number;mustSetPassword:boolean;}
export interface RpcSchool {
  // Each resolves to a session token, or null when the details do not match.
  classPinLogin(admission:unknown,phone:unknown,classPin:unknown):Promise<string|null>;
  passwordLogin(admission:unknown,password:unknown):Promise<string|null>;
  setPassword(admission:unknown,phone:unknown,classPin:unknown,newPassword:unknown):Promise<string|null>;
  history(token:string):Promise<unknown>;
  session(token:string):Promise<RpcSessionInfo|null>;signOut(token:string):Promise<void>;
}
// Exactly one of identity (databaseUrl) and rpc (publishable key) is set.
export interface SchoolRuntime {school:School;identity?:Identity;rpc?:RpcSchool;cloud:Cloud;}
export interface SchoolRegistry {
  all():SchoolRuntime[];byProject(project:string):SchoolRuntime|null;
  bySession(session:{project:string;schoolId:string}):SchoolRuntime|null;byKey(key:unknown):SchoolRuntime|null;
}
// beforeAsking runs only when the PIN service has to be called, and may throw to stop that call.
export interface PinResolver {resolve(pin:string,beforeAsking?:()=>Promise<void>):Promise<SchoolRuntime>;}
export interface Cloud {
  action(app:string,session:StudentSession,action:string,payload:Record<string,unknown>):Promise<unknown>;
  share(session:StudentSession,action:string,id:string):Promise<unknown>;
  readShared(id:string,token:string):Promise<unknown>;
  // LevelUp parent share link (sql/011): the report behind a token hash, or null when the link is not live.
  readSharedReport(tokenHash:string):Promise<unknown>;
}
declare global {
  namespace Express {
    interface Request {sessionHash?:string|null;studentSession:StudentSession;student:Pick<StudentRow,'id'|'name'>&{mustSetPassword?:boolean};school:SchoolRuntime;}
  }
}
