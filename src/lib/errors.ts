const APP_ERROR_BRAND=Symbol.for("wework-ip-helper.app-error.v1");
export class AppError extends Error {constructor(public status:number, public code:string, message:string){super(message);this.name="AppError";Object.defineProperty(this,APP_ERROR_BRAND,{value:true})}}
// Next instrumentation and route handlers may load separate copies of this module.
export function isAppError(value:unknown):value is AppError{return value instanceof Error&&Reflect.get(value,APP_ERROR_BRAND)===true&&Number.isInteger(Reflect.get(value,"status"))&&Reflect.get(value,"status")>=400&&Reflect.get(value,"status")<=599&&typeof Reflect.get(value,"code")==="string"}
export const badRequest=(message="请求参数不正确")=>new AppError(400,"INVALID_INPUT",message);
