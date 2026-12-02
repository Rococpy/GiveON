import test from 'node:test';
import assert from 'node:assert/strict';
import {EventUpdates} from '../src/event-updates.js';

function setup(update,extra={}){let clock=0;const q=new EventUpdates({update,now:()=>clock,...extra});return {q,advance:ms=>clock+=ms,now:()=>clock};}
test('계속 들어오는 참여·취소도 최초 변경 후 2초에 합쳐서 갱신한다',async()=>{
  const sent=[];let count=0;const {q,advance}=setup(async()=>{sent.push(count);});
  for(let n=0;n<20;n++){count++;q.mark('event');advance(100);await q.flush();}
  assert.deepEqual(sent,[20]);assert.equal(q.snapshot().attempts,1);
  for(let n=0;n<20;n++){count--;q.mark('event');advance(100);await q.flush();}
  assert.deepEqual(sent,[20,0]);q.stop();
});
test('여러 이벤트의 업데이트는 동시에 두 개까지만 실행한다',async()=>{
  let active=0,peak=0,calls=0;const {q,advance}=setup(async()=>{active++;peak=Math.max(peak,active);await new Promise(r=>setTimeout(r,1));active--;calls++;});
  for(let n=0;n<20;n++)q.mark(String(n));advance(2000);await q.flush({force:true});assert.equal(calls,20);assert.equal(peak,2);q.stop();
});
test('렌더링 중 종료되면 오래된 결과를 버리고 최종 상태를 처리한 뒤 이벤트 상태를 정리한다',async()=>{
  let release,terminal=false,first=true;const posted=[];
  const {q}=setup(async(id,{isCurrent})=>{
    const state=terminal?'ended':'running';if(first){first=false;await new Promise(r=>release=r);}
    if(!isCurrent())return {stale:true};posted.push(state);
  },{terminal:()=>terminal});
  q.mark('event',true);const pending=q.flush();await new Promise(r=>setImmediate(r));terminal=true;q.mark('event',true);release();await pending;
  assert.deepEqual(posted,['ended']);assert.equal(q.snapshot().entries,0);assert.ok(q.snapshot().stale>=1);q.stop();
});
test('진행 중 전송을 기다리는 동안 들어온 새 변경과 종료 표시를 삭제하지 않는다',async()=>{
  let release,first=true,terminal=false,calls=0;const {q}=setup(async()=>{calls++;if(first){first=false;await new Promise(r=>release=r);}},{terminal:()=>terminal});
  q.mark('event',true);const pending=q.flush();await new Promise(r=>setImmediate(r));terminal=true;q.mark('event',true);release();await pending;
  assert.equal(q.pending('event'),true);await q.flush();assert.equal(calls,2);assert.equal(q.snapshot().entries,0);q.stop();
});
test('429 이후에는 종료 우선순위도 retry_after를 준수하고 최신 데이터로 재시도한다',async()=>{
  let attempts=0,value=1;const sent=[];const {q,advance}=setup(async()=>{attempts++;if(attempts===1)throw Object.assign(Error('rate limited'),{status:429,rawError:{retry_after:3}});sent.push(value);});
  q.mark('event',true);await q.flush();value=9;q.mark('event',true);advance(2999);await q.flush({force:true});assert.equal(attempts,1);
  advance(1);await q.flush();assert.deepEqual(sent,[9]);q.stop();
});
test('복구 가능한 이미지 실패는 자동 재시도하고 삭제된 메시지는 재게시하지 않는다',async()=>{
  let calls=0;const settled=[];const {q,advance}=setup(async id=>{calls++;if(id==='deleted')throw Object.assign(Error('gone'),{code:10008});return {retry:calls===1,retryAfterMs:5000};},{settled:id=>settled.push(id)});
  q.mark('event',true);await q.flush();advance(4999);await q.flush();assert.equal(calls,1);advance(1);await q.flush();assert.equal(calls,2);
  q.mark('deleted',true);await q.flush();assert.ok(settled.includes('deleted'));assert.equal(q.entries.has('deleted'),false);q.stop();
});
test('전송 중 들어온 일반 변경은 전송 완료 뒤 최소 2초를 두고 반영한다',async()=>{
  let release,calls=0;const {q,advance}=setup(async()=>{calls++;if(calls===1)await new Promise(r=>release=r);});
  q.mark('event',true);const pending=q.flush();await new Promise(r=>setImmediate(r));advance(2500);q.mark('event');release();await pending;
  await q.flush();assert.equal(calls,1);advance(1999);await q.flush();assert.equal(calls,1);advance(1);await q.flush();assert.equal(calls,2);q.stop();
});
test('종료 시 이미지 장애도 텍스트를 먼저 표시하고 복구 후 상태를 정리한다',async()=>{
  let calls=0;const {q,advance}=setup(async()=>({retry:++calls===1,retryAfterMs:5000}),{terminal:()=>true});
  q.mark('event',true);await q.flush();assert.equal(q.pending('event'),true);advance(5000);await q.flush();assert.equal(calls,2);assert.equal(q.snapshot().entries,0);q.stop();
});
test('텍스트 대체 시도에도 revision 검사를 생략하지 않는다',async()=>{
  let calls=0;const {q,advance}=setup(async(id,{textOnly,isCurrent})=>{calls++;q.mark(id);assert.equal(isCurrent(),false);assert.equal(textOnly,calls===3);return {stale:true};});
  q.mark('event',true);await q.flush();assert.equal(calls,3);assert.equal(q.pending('event'),true);advance(1999);await q.flush();assert.equal(calls,3);q.stop();
});
