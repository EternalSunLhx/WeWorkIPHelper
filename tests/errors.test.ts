import test from "node:test";
import assert from "node:assert/strict";
import {AppError,isAppError} from "../src/lib/errors";
import {WecomError,isWecomError} from "../src/lib/wecom";
test("error brands survive separate Next server module prototypes",()=>{const app=new AppError(409,"JOB_RUNNING","任务执行中");Object.setPrototypeOf(app,Error.prototype);assert.equal(app instanceof AppError,false);assert.equal(isAppError(app),true);const wecom=new WecomError("LOGIN_FLOW","登录流程未完成");Object.setPrototypeOf(wecom,Error.prototype);assert.equal(wecom instanceof WecomError,false);assert.equal(isWecomError(wecom),true)});
test("unknown errors and deserialized objects cannot become public branded errors",()=>{assert.equal(isAppError(new Error("secret network internals")),false);assert.equal(isAppError({name:"AppError",status:400,code:"INVALID_INPUT",message:"untrusted"}),false);assert.equal(isWecomError({name:"WecomError",code:"ERROR",message:"untrusted"}),false);assert.equal(isAppError(JSON.parse(JSON.stringify(new AppError(409,"BUSY","忙碌")))),false)});
