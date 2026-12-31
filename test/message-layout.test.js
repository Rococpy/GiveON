import test from 'node:test';
import assert from 'node:assert/strict';
import { ButtonStyle,MessageFlags } from 'discord.js';
import { fixture,content,actor,GUILD,HOST } from './helpers.js';
import { DiscordTransport,deadline } from '../src/discord-transport.js';
import { claimView } from '../src/ui.js';
import { ProofFlow } from '../src/proof-flow.js';
import { messageColors } from '../src/message-format.js';

function text(value){const node=value?.toJSON?value.toJSON():value;return [node.content||'',...(node.components||[]).map(text)].join('');}
test('공개 카드는 빈 조건을 숨기고 상품별 종류와 다음 행동을 보여주며 비공개 이름·전달 원문을 노출하지 않는다',async t=>{
  const f=fixture(t),eid=await f.event({start:false,winners:2});
  f.engine.setProductInfo(GUILD,HOST,eid,1,'PRIVATE-NAME',false);f.engine.setPrize(GUILD,HOST,eid,1,content('SECRET-COUPON'));
  f.engine.setDeliveryMode(GUILD,HOST,eid,2,true);
  const transport=new DiscordTransport({},f.store,f.encryption),body=transport.publicEvent({...f.store.event(eid),status:'RUNNING'}),copy=body.components.map(text).join('');
  assert.equal(body.flags,MessageFlags.IsComponentsV2);assert.equal(body.embeds,undefined);
  assert.match(copy,/1번 · 비공개 상품.*디지털/);assert.match(copy,/2번 · 상품 2.*실물/);assert.doesNotMatch(copy,/PRIVATE-NAME|SECRET-COUPON|참여 차단: 없음|참여 가능: 없음/);
  assert.equal(copy.split(`<@${HOST.userId}>`).length-1,1);
  const actions=body.components.at(-1).toJSON().components.at(-1).components;
  assert.deepEqual(actions.map(c=>c.custom_id),[`join:${eid}`,`leave:${eid}`,`ui:participants:${eid}:0`]);
  assert.deepEqual(actions.map(c=>c.style),[ButtonStyle.Success,ButtonStyle.Secondary,ButtonStyle.Secondary]);
});

test('최대 길이 공개 안내는 역할 알림과 재게시 식별자를 포함해 Discord 텍스트 한도를 넘지 않는다',async t=>{
  const f=fixture(t),eid=await f.event({start:false,winners:6});
  for(let slot=1;slot<=6;slot++)f.engine.setProductInfo(GUILD,HOST,eid,slot,'상'.repeat(100),true);
  const roles=Array.from({length:20},(_,i)=>String(1000000000000000000000n+BigInt(i)));
  const event={...f.store.event(eid),title:'제'.repeat(100),description:'설'.repeat(1800),proof_required:1,proof_instructions:'인'.repeat(1000),allow_roles:JSON.stringify(roles),deny_roles:JSON.stringify(roles),status:'RUNNING',ends_at:f.now()+60000};
  const body=new DiscordTransport({},f.store,f.encryption).publicEvent(event,roles),copy=body.components.map(text).join('');
  assert.ok(copy.length+'-# job:bump:'.length+eid.length+40<=4000);assert.match(copy,/수령 전 인증/);assert.match(copy,/외 1개/);
  assert.ok(body.components.at(-1).toJSON().components.length<40);
});

test('심사·상세는 상품명 공개 범위를 지키면서 긴 조건과 인증을 Discord 필드 한도 안에 표시한다',async t=>{
  const f=fixture(t),eid=await f.event({start:false});f.engine.setProductInfo(GUILD,HOST,eid,1,'PRIVATE-NAME',false);
  const roles=Array.from({length:20},(_,i)=>String(1000000000000000000000n+BigInt(i)));
  const event={...f.store.event(eid),allow_roles:JSON.stringify(roles),deny_roles:JSON.stringify(roles),proof_required:1,proof_instructions:'인'.repeat(1000)};
  const transport=new DiscordTransport({},f.store,f.encryption),review=transport.applicationView(event),detail=transport.eventEmbed(event);
  assert.match(JSON.stringify(review),/비공개\(PRIVATE-NAME\)/);assert.doesNotMatch(JSON.stringify(detail),/PRIVATE-NAME/);
  for(const embed of [review.embeds[0],detail]){const data=embed.toJSON();assert.ok(data.fields.every(f=>f.value.length<=1024));assert.ok(embed.length<=6000);}
  assert.equal(review.embeds[0].toJSON().footer.text,`job:application:${eid}`);
});

test('처리된 심사는 상태 색상과 완료 표시를 쓰고 빈 인증·승인 버튼을 다시 표시하지 않는다',async t=>{
  const f=fixture(t),eid=await f.event({start:false}),transport=new DiscordTransport({},f.store,f.encryption);
  const body=transport.applicationView({...f.store.event(eid),status:'CANCELLED'}),data=body.embeds[0].toJSON();
  assert.equal(data.color,messageColors.ended);assert.equal(data.title,f.store.event(eid).title);assert.match(data.description,/심사.*취소/);assert.equal(data.fields.some(f=>f.name==='인증 안내'),false);
  assert.deepEqual(body.components[0].toJSON().components.map(c=>c.custom_id),[`ui:manageevent:${eid}`]);
  assert.equal(transport.publicEvent({...f.store.event(eid),status:'COMPLETED'}).components.at(-1).toJSON().accent_color,messageColors.ended);
});

test('참여·수령·인증 기한은 같은 시각의 날짜·초 포함 시간·상대 시간을 함께 보여주고 저장 기한을 바꾸지 않는다',async t=>{
  const f=fixture(t),user=actor(4),eid=await f.event({proof:true,participants:[user]}),transport=new DiscordTransport({},f.store,f.encryption),event=f.store.event(eid);
  const check=(value,ms)=>{const stamp=Math.floor(ms/1000);for(const style of ['D','T','R'])assert.ok(value.includes(`<t:${stamp}:${style}>`));};
  check(deadline(event.ends_at),event.ends_at);check(transport.publicEvent(event).components.map(text).join(''),event.ends_at);check(JSON.stringify(transport.eventEmbed(event)),event.ends_at);
  f.advance(60001);await f.engine.tick();const [claim]=f.claims(eid),original=f.store.claim(claim.id).claim_deadline;
  check(claimView(f.engine,GUILD,user,claim.id).content,original);assert.equal(f.store.claim(claim.id).claim_deadline,original);
  await f.engine.startClaim(GUILD,user,claim.id);const submitting=f.store.claim(claim.id),context={guildId:GUILD,actor:user,cid:claim.id};
  check(claimView(f.engine,GUILD,user,claim.id).content,submitting.submit_deadline);check(new ProofFlow(f.engine).winnerView(context).content,submitting.submit_deadline);
  assert.equal(f.store.claim(claim.id).submit_deadline,submitting.submit_deadline);
});

test('긴 사용자 안내는 공개 카드에서 줄이고 승인 채널과 기존 상세 경로에 원문을 보존한다',async t=>{
  const f=fixture(t),eid=await f.event({winners:6,start:false});
  const description='가'.repeat(1023)+'😀'+'설'.repeat(770)+' 원문 끝';
  const roles=Array.from({length:20},(_,i)=>String(1000000000000000000000n+BigInt(i)));
  for(let slot=1;slot<=6;slot++)f.engine.setProductInfo(GUILD,HOST,eid,slot,'상'.repeat(100),false);
  const event={...f.store.event(eid),description,title:'원문 확인',proof_required:1,proof_instructions:'인'.repeat(1000),allow_roles:JSON.stringify(roles),deny_roles:JSON.stringify(roles),status:'STARTING'};
  const transport=new DiscordTransport({},f.store,f.encryption);
  const review=transport.applicationView(event).embeds[0].toJSON();
  const original=review.fields.filter(f=>f.name.startsWith('이벤트 설명')).map(f=>f.value);
  assert.equal(original.join(''),description);assert.ok(original.every(v=>v.length<=1024));
  assert.match(review.description,/심사.*승인 완료/);assert.match(review.description,/진행.*게시 대기/);
  assert.equal(review.footer.text,`job:application:${eid}`);
  const running={...event,status:'RUNNING',ends_at:f.now()+60000};
  const card=transport.publicEvent(running,roles).components.at(-1).toJSON().components;
  assert.ok(card.flatMap(c=>c.components||[]).some(c=>c.custom_id===`ui:event:${eid}:0`));
  assert.ok(card.findIndex(c=>c.content?.startsWith('### 상품'))<card.findIndex(c=>c.content?.includes('당첨 예정 인원')));
  assert.ok(transport.eventEmbed(running).toJSON().description.includes(description));
});
