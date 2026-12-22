export const PROCESS_LOG_LIMITS:Readonly<{bytes:number;archives:number}>;
export function appendProcessLog(directory:string,name:'runtime-events.jsonl'|'backend-process.stdout.log'|'backend-process.stderr.log',value:string|Buffer):void;
