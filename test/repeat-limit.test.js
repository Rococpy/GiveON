import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,actor,GUILD,OTHER_GUILD,MANAGER,HOST,OWNER} from './helpers.js';
import {DiscordTransport} from '../src/discord-transport.js';

async function drawEvent(f,participants,winners=1){
  const id=await f.event({participants,winners});
  f.advance(60001);await f.engine.tick();
  return id;
}

test('기본값은 꺼짐, 서버별 관리자 설정 및 공개 안내',async t=>{
  const f=fixture(t),a=actor(5);
  assert.equal(f.store.repeatLimit(GUILD),0);
  assert.throws(()=>f.engine.setRepeatLimit(GUILD,HOST,1),/관리자/);
  assert.throws(()=>f.engine.setRepeatLimit(GUILD,MANAGER,'false'),/정수/);
  await drawEvent(f,[a]);
  const event=await drawEvent(f,[a]);
  assert.equal(f.claims(event)[0].user_id,a.userId);
  const next=await f.event({participants:[a]});
  const transport=new DiscordTransport({},f.store,f.encryption);
  const card=()=>JSON.stringify(transport.publicEvent(f.store.event(next)));
  assert.doesNotMatch(card(),/연속 당첨 제한/);
  f.engine.setRepeatLimit(GUILD,MANAGER,1);
  assert.match(card(),/연속 당첨 제한/);
  assert.equal(f.store.repeatLimit(OTHER_GUILD),0);
  f.advance(60001);await f.engine.tick();
  assert.equal(f.claims(next).length,0);
  assert.equal(f.store.event(next).status,'COMPLETED');
  assert.equal(f.claims(await drawEvent(f,[a])).length,1);
  f.engine.setRepeatLimit(GUILD,MANAGER,0);
  assert.equal(f.claims(await drawEvent(f,[a])).length,1);
});

test('직전 다중 당첨 및 재추첨 당첨자를 모두 제외하고 그 다음 이벤트에는 다시 허용한다',async t=>{
  const f=fixture(t),users=[actor(4),actor(5),actor(6)],other=actor(7);
  const first=await drawEvent(f,users,2);
  await f.engine.reroll(GUILD,MANAGER,f.claims(first)[0].id);
  assert.equal(f.claims(first).length,3);
  f.engine.setRepeatLimit(GUILD,MANAGER,1);
  const second=await drawEvent(f,[...users,other],2);
  assert.deepEqual(f.claims(second).map(c=>c.user_id),[other.userId]);
  const third=await drawEvent(f,[...users,other],3);
  assert.deepEqual(f.claims(third).map(c=>c.user_id).sort(),users.map(a=>a.userId));
});

test('다른 이벤트가 추첨되거나 설정이 꺼져도 재추첨 기준을 유지한다',async t=>{
  const f=fixture(t),a=actor(4),b=actor(5),c=actor(6);
  f.engine.setRepeatLimit(GUILD,OWNER,1);
  const first=await drawEvent(f,[a]);
  const second=await drawEvent(f,[a,b,c]);
  const winner=f.claims(second)[0];
  const remaining=[b,c].find(x=>x.userId!==winner.user_id);
  const third=await f.event({participants:[remaining]});
  f.store.run("UPDATE events SET status='DRAWN' WHERE id=?",third);
  await f.engine.fillVacancies(third);
  f.engine.setRepeatLimit(GUILD,OWNER,0);
  await f.engine.reroll(GUILD,MANAGER,winner.id);
  assert.equal(f.claims(second).find(x=>x.id!==winner.id).user_id,remaining.userId);
  assert.deepEqual(f.store.drawExclusions(f.store.event(second)),[first]);
});
test('기존 서버의 첫 적용 시 이전 최초 당첨 이력을 복원한다',async t=>{
  const f=fixture(t),a=actor(4),b=actor(5);
  await drawEvent(f,[a]);
  f.store.run('DELETE FROM event_draw_rules');
  f.engine.setRepeatLimit(GUILD,OWNER,1);
  const next=await drawEvent(f,[a,b],2);
  assert.deepEqual(f.claims(next).map(c=>c.user_id),[b.userId]);
});

test('최근 두 회의 당첨자만 제외하고 세 회 전의 당첨자는 허용한다',async t=>{
  const f=fixture(t),a=actor(4),b=actor(5),c=actor(6);
  f.engine.setRepeatLimit(GUILD,MANAGER,2);
  for(const user of [a,b,c])await drawEvent(f,[user]);
  const last=await drawEvent(f,[a,b,c],3);
  assert.deepEqual(f.claims(last).map(x=>x.user_id),[a.userId]);
  for(const bad of [-1,101,1.5,true,null])assert.throws(()=>f.engine.setRepeatLimit(GUILD,MANAGER,bad));
  assert.equal(f.store.repeatLimit(GUILD),2);
});
