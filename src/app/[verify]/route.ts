import {getRuntime} from "@/lib/runtime";
import {verifyName} from "@/lib/validation";
export const runtime="nodejs";export const dynamic="force-dynamic";
export async function GET(_request:Request,context:{params:Promise<{verify:string}>}){try{const {verify}=await context.params;const name=verifyName(verify);const file=getRuntime().store.verification().find(x=>x.name===name);if(!file)return new Response("Not found",{status:404});return new Response(file.content,{headers:{"Content-Type":"text/plain; charset=utf-8","X-Content-Type-Options":"nosniff","Content-Security-Policy":"default-src 'none'; sandbox","Cache-Control":"no-store"}})}catch{return new Response("Not found",{status:404})}}
