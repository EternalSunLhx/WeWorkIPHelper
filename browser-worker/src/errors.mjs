export class WorkerError extends Error {constructor(status,code,message){super(message);this.status=status;this.code=code;this.name="WorkerError"}}
export const invalid=(message="请求参数不正确")=>new WorkerError(400,"INVALID_INPUT",message);
