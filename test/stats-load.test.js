import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,actor,GUILD} from './helpers.js';

for(const count of [1,10,100,1000])test(`${count}명 참여 데이터는 즉시 반영되고 공용 갱신은 2초 후 한 번으로 합쳐진다`,async t=>{
  const f=fixture(t),eid=await f.event(),shown=[];
  f.transport.updateEvent=async event=>shown.push(f.store.get('SELECT count(*) n FROM entries WHERE event_id=?',event.id).n);
  for(let n=0;n<count;n++)assert.equal(f.engine.join(GUILD,actor(100+n),eid),true);
  assert.equal(f.store.get('SELECT count(*) n FROM entries WHERE event_id=?',eid).n,count);assert.equal(shown.length,0);
  f.advance(1999);await f.engine.eventUpdates.flush();assert.equal(shown.length,0);
  f.advance(1);await f.engine.eventUpdates.flush();assert.deepEqual(shown,[count]);
  assert.equal(f.engine.join(GUILD,actor(100),eid),false);assert.equal(f.engine.eventUpdates.pending(eid),false);
  f.engine.stopPublicUpdates();
});
test('10개 이벤트에서 반복 참여·취소해도 독립된 최신 인원을 표시한다',async t=>{
  const f=fixture(t),ids=[];for(let n=0;n<10;n++)ids.push(await f.event());
  const shown=new Map();f.transport.updateEvent=async event=>shown.set(event.id,f.store.get('SELECT count(*) n FROM entries WHERE event_id=?',event.id).n);
  for(const id of ids)for(let n=0;n<100;n++){const user=actor(100+n);f.engine.join(GUILD,user,id);if(n%2===0)f.engine.leave(GUILD,user,id);}
  f.advance(2000);await f.engine.eventUpdates.flush({force:true});
  assert.equal(shown.size,10);for(const count of shown.values())assert.equal(count,50);
  assert.ok(f.engine.eventUpdates.snapshot().peakActive<=2);f.engine.stopPublicUpdates();
});
