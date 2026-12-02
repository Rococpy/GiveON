import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,actor,GUILD,OTHER_GUILD,HOST,MANAGER,OWNER,interaction} from './helpers.js';
import {replyHandler} from '../src/replies.js';
import {handler} from '../src/interactions.js';
import {DiscordTransport} from '../src/discord-transport.js';
import {eventView} from '../src/ui.js';

function reply(f,eid,user=MANAGER,command='중단',options={}){
  const job=f.store.get("SELECT message_id,channel_id FROM jobs WHERE kind='start' AND ref_id=?",eid);
  return {author:{id:user.userId,bot:false},guildId:GUILD,channelId:job.channel_id,content:command,reference:{messageId:job.message_id},responses:[],
    inGuild:()=>true,async fetchReference(){return {author:{id:'bot'}};},async reply(data){this.responses.push(data);},...options};
}
const dispatch=f=>replyHandler(f.engine,f.transport,{user:{id:'bot'}});

test('시작 전 신청은 취소할 수 있고 승인·진행·추첨 후에는 오래된 취소 버튼도 거부한다',async t=>{
  const f=fixture(t),draft=await f.event({start:false});f.engine.cancel(GUILD,HOST,draft);assert.equal(f.store.event(draft).status,'CANCELLED');
  const eid=await f.event({start:false});f.engine.submit(GUILD,HOST,eid);await f.engine.tick();f.engine.approveEvent(GUILD,MANAGER,eid);
  assert.throws(()=>f.engine.cancel(GUILD,HOST,eid),/시작된 이벤트/);await f.engine.tick();
  const handle=handler(f.engine,f.transport);
  for(const user of [HOST,MANAGER])for(const action of ['cancel','cancelok']){
    const i=interaction(user,`ui:${action}:${eid}`);await handle(i);assert.match(i.replies[0].content,/시작된 이벤트/);assert.equal(f.store.event(eid).status,'RUNNING');
  }
  const transport=new DiscordTransport({},f.store,f.encryption);
  for(const [user,manage] of [[HOST,false],[MANAGER,true]])assert.equal(eventView(f.engine,transport,GUILD,user,eid,0,manage).components.flatMap(row=>row.toJSON().components).some(b=>b.custom_id?.startsWith('ui:cancel:')),false);
  const user=actor(10);f.add(user);f.engine.join(GUILD,user,eid);f.advance(60_001);await f.engine.tick();assert.equal(f.store.event(eid).status,'DRAWN');
  assert.throws(()=>f.engine.cancel(GUILD,HOST,eid),/시작된 이벤트/);
});
test('관리자의 중단·중지·종료 답장은 해당 이벤트만 추첨 없이 중단하고 원문을 삭제한다',async t=>{
  const f=fixture(t),handle=dispatch(f),other=await f.event();
  for(const command of ['중단','중지','<@bot> 종료']){
    const eid=await f.event({participants:[actor(10)]}),m=reply(f,eid,MANAGER,command);await handle(m);
    assert.equal(f.store.event(eid).status,'CANCELLED');assert.equal(f.claims(eid).length,0);
    assert.equal(f.store.get('SELECT secret FROM prizes WHERE event_id=?',eid).secret,null);
    assert.equal(f.store.get("SELECT actor_id FROM audit WHERE event_id=? AND action='FORCE_ENDED'",eid).actor_id,MANAGER.userId);
    assert.equal(new DiscordTransport({},f.store,f.encryption).eventStatus(f.store.event(eid)),'강제 종료');
    assert.match(m.responses[0].content,/강제 종료/);assert.deepEqual(m.responses[0].allowedMentions,{parse:[],repliedUser:false});
    const duplicate=reply(f,eid);await handle(duplicate);assert.match(duplicate.responses[0].content,/진행 중인 이벤트만/);
  }
  assert.equal(f.store.event(other).status,'RUNNING');
});
test('주최자·다른 서버·다른 채널·다른 봇·권한 회수 후의 종료 답장은 거부한다',async t=>{
  const f=fixture(t),eid=await f.event(),handle=dispatch(f);
  for(const m of [reply(f,eid,HOST),reply(f,eid,MANAGER,'중단',{guildId:OTHER_GUILD}),reply(f,eid,MANAGER,'중지',{channelId:'other'}),reply(f,eid,MANAGER,'종료',{async fetchReference(){return {author:{id:'other-bot'}};}})])await handle(m);
  assert.equal(f.store.event(eid).status,'RUNNING');
  const revoked=reply(f,eid,MANAGER,'종료',{async fetchReference(){f.add({...MANAGER,roles:[]});return {author:{id:'bot'}};}});await handle(revoked);
  assert.equal(f.store.event(eid).status,'RUNNING');assert.match(revoked.responses[0].content,/관리자만/);
  const owner=reply(f,eid,OWNER,'종료');await handle(owner);assert.equal(f.store.event(eid).status,'CANCELLED');
});
test('강제 종료는 지급 완료된 상품을 유지하고 남은 수령·인증과 자동 리롤을 중지한다',async t=>{
  const f=fixture(t),users=[actor(10),actor(11)],eid=await f.event({winners:2,participants:users});f.advance(60_001);await f.engine.tick();
  const [paid,pending]=f.claims(eid);await f.engine.startClaim(GUILD,f.members.get(paid.user_id),paid.id);await f.engine.tick();assert.equal(f.store.claim(paid.id).status,'DELIVERED');
  const m=reply(f,eid);await dispatch(f)(m);
  assert.equal(f.store.claim(paid.id).status,'DELIVERED');assert.equal(f.store.claim(pending.id).status,'DENIED');assert.equal(f.store.event(eid).status,'CANCELLED');
  f.advance(600_000);await f.engine.tick();assert.equal(f.claims(eid).length,2);assert.equal(f.store.claim(pending.id).proof,null);
});
test('전송 중·전송 결과 불명 상품이 있으면 강제 종료도 지급 확인을 기다린다',async t=>{
  const f=fixture(t),eid=await f.event({participants:[actor(10)]});f.advance(60_001);await f.engine.tick();const [claim]=f.claims(eid);
  for(const status of ['PREPARING','SENDING','DELIVERY_UNKNOWN']){
    f.store.run('UPDATE claims SET status=? WHERE id=?',status,claim.id);
    assert.throws(()=>f.engine.stopEvent(GUILD,MANAGER,eid),/전송 중이거나 결과 확인/);assert.equal(f.store.event(eid).status,'DRAWN');
  }
});
