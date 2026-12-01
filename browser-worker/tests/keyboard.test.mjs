import test from 'node:test';
import assert from 'node:assert/strict';
import {typeRemoteText,TEXT_DELAY_MS} from '../src/keyboard.mjs';
import {WorkerError} from '../src/errors.mjs';

test('text dispatch preserves Unicode codepoints, uses keyboard events, and does not turn pasted controls into shortcuts',async()=>{
 const actions=[];let guards=0;
 const page={keyboard:{type:async(text,options)=>actions.push(['type',text,options.delay]),insertText:async text=>actions.push(['literal',text])}};
 await typeRemoteText(page,'12中文🙂\n\t',{assertCurrent:()=>guards++});
 assert.deepEqual(actions,[['type','1',TEXT_DELAY_MS],['type','2',TEXT_DELAY_MS],['type','中',TEXT_DELAY_MS],['type','文',TEXT_DELAY_MS],['type','🙂',TEXT_DELAY_MS],['literal','\n'],['literal','\t']]);
 assert.equal(guards,14);
});
test('revocation between characters stops the remaining text without retries',async()=>{
 const actions=[];let revoked=false;
 const page={keyboard:{type:async character=>{actions.push(character);revoked=true}}};
 await assert.rejects(typeRemoteText(page,'123456',{assertCurrent:()=>{if(revoked)throw new WorkerError(404,'SESSION_NOT_FOUND','Cancelled')}}),{code:'SESSION_NOT_FOUND'});
 assert.deepEqual(actions,['1']);
});
test('a bounded timeout revokes the context and cannot later type the rest of a pending batch',async()=>{
 const actions=[];let release,closed=0;
 const page={keyboard:{type:async character=>{actions.push(character);await new Promise(resolve=>{release=resolve})}}};
 await assert.rejects(typeRemoteText(page,'123456',{timeout:20,onTimeout:()=>closed++}),{code:'TEXT_INPUT_TIMEOUT'});
 assert.equal(closed,1);release();await new Promise(resolve=>setImmediate(resolve));
 assert.deepEqual(actions,['1']);
});
test('unexpected browser failures do not echo the entered text or upstream call log',async()=>{
 const entered='fixture-private-input';
 const page={keyboard:{type:async()=>{throw new Error('Protocol error, keyboard text='+entered)}}};
 await assert.rejects(typeRemoteText(page,entered),error=>error.code==='TEXT_INPUT_FAILED'&&!error.message.includes(entered)&&!error.message.includes('Protocol'));
});
test('the maximum text length is dispatched once per codepoint',async()=>{
 let count=0;const page={keyboard:{type:async()=>count++}};
 await typeRemoteText(page,'x'.repeat(1024));assert.equal(count,1024);
});
