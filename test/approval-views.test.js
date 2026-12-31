import test from 'node:test';
import assert from 'node:assert/strict';
import { MessageFlags } from 'discord.js';
import { fixture,actor,content,interaction,GUILD,HOST,OWNER,MANAGER } from './helpers.js';
import { handler } from '../src/interactions.js';
import { DiscordTransport } from '../src/discord-transport.js';

const buttons=view=>view.components.flatMap(r=>r.toJSON().components).map(c=>c.custom_id);
function setup(t){const f=fixture(t);f.transport.eventEmbed=(event,options)=>new DiscordTransport({},f.store,f.encryption).eventEmbed(event,options);return {...f,handle:handler(f.engine,f.transport)};}
function draft(f,host=OWNER){const eid=f.engine.create(GUILD,host,{title:'승인 화면 검사',description:'이벤트 설명',durationMinutes:1,claimMinutes:1,winners:1});f.engine.setProductInfo(GUILD,host,eid,1,'PRIVATE-PRODUCT',false);f.engine.setPrize(GUILD,host,eid,1,content('SECRET-DELIVERY'));return eid;}

test('관리자 권한이 있는 신청자도 신청 완료·내 신청·일반 상세에서는 승인 거절 버튼이 없다',async t=>{
  const f=setup(t),eid=draft(f),submit=interaction(OWNER,`ui:submit:${eid}`);await f.handle(submit);
  assert.equal(f.engine.manager(GUILD,OWNER),true);assert.equal(f.store.event(eid).status,'PENDING');assert.match(submit.replies[0].content,/관리자 승인 대기/);
  for(const id of [`pick:event`,`ui:event:${eid}`]){const i=interaction(OWNER,id,{values:[eid]},id==='pick:event'?'select':'button');await f.handle(i);assert.equal(buttons(i.replies[0]).some(id=>/^(eapprove|ereject):/.test(id)),false);assert.equal(buttons(i.replies[0]).some(id=>id.startsWith('ui:eventclaims:')),false);assert.match(i.replies[0].content,/승인 후 공개 이벤트 채널/);}
  assert.equal(buttons(submit.replies[0]).some(id=>/^(eapprove|ereject):/.test(id)),false);assert.ok(buttons(submit.replies[0]).includes(`ui:event:${eid}`));
  const mine=interaction(OWNER,'ui:mine:0');await f.handle(mine);assert.ok(buttons(mine.replies[0]).includes('pick:event'));assert.equal(buttons(mine.replies[0]).includes('pick:event:manage'),false);
});

test('관리자는 관리자 승인 목록에서만 관리 보기로 진입하고 상품 목록을 다녀와도 승인 버튼을 유지한다',async t=>{
  const f=setup(t),eid=draft(f);f.engine.submit(GUILD,OWNER,eid);
  const pending=interaction(OWNER,'ui:pending:0');await f.handle(pending);assert.ok(buttons(pending.replies[0]).includes('pick:event:manage'));
  const select=interaction(OWNER,'pick:event:manage',{values:[eid]},'select');await f.handle(select);assert.ok(buttons(select.replies[0]).includes(`eapprove:${eid}`));assert.ok(buttons(select.replies[0]).includes(`ereject:${eid}`));
  const products=interaction(OWNER,`ui:manageproducts:${eid}:0`);await f.handle(products);assert.ok(buttons(products.replies[0]).includes(`ui:manageevent:${eid}`));
  const back=interaction(OWNER,`ui:manageevent:${eid}`);await f.handle(back);assert.ok(buttons(back.replies[0]).includes(`eapprove:${eid}`));assert.equal(JSON.stringify(back.replies).includes('SECRET-DELIVERY'),false);
  const approve=interaction(OWNER,`eapprove:${eid}`);await f.handle(approve);
  assert.equal(f.store.event(eid).status,'STARTING');
  assert.equal(approve.deferOptions.flags,MessageFlags.Ephemeral);
  assert.deepEqual(approve.replies.map(({content,embeds,components})=>({content,embeds,components})),[{content:'신청을 승인했어요.',embeds:[],components:[]}]);
});

test('일반 신청자의 관리 화면 위조·승인·거절 요청은 실제 권한 검사에서 막는다',async t=>{
  const f=setup(t),eid=draft(f,HOST);f.engine.submit(GUILD,HOST,eid);
  const requests=[interaction(HOST,`ui:manageevent:${eid}`),interaction(HOST,'pick:event:manage',{values:[eid]},'select'),interaction(HOST,`ui:manageproducts:${eid}:0`),interaction(HOST,`eapprove:${eid}`),interaction(HOST,`ereject:${eid}`),interaction(HOST,`form:reject:${eid}`,{reason:'위조'},'modal')];
  for(const i of requests){await f.handle(i);assert.equal(f.store.event(eid).status,'PENDING');assert.equal(i.modal,undefined);assert.match(i.replies[0].content,/관리자만/);}
});

test('관리 화면을 연 뒤 역할이 해제되면 다음 조회·승인 시 최신 권한으로 거절한다',async t=>{
  const f=setup(t),eid=draft(f,HOST);f.engine.submit(GUILD,HOST,eid);
  const first=interaction(MANAGER,`ui:manageevent:${eid}`);await f.handle(first);assert.ok(buttons(first.replies[0]).includes(`eapprove:${eid}`));
  f.add({...MANAGER,roles:[]});for(const id of [`ui:manageevent:${eid}`,`eapprove:${eid}`]){const i=interaction(MANAGER,id);await f.handle(i);assert.match(i.replies[0].content,/관리자만/);assert.doesNotMatch(JSON.stringify(i.replies),/PRIVATE-PRODUCT/);}
  assert.equal(f.store.event(eid).status,'PENDING');
});

test('승인 요청 채널의 상세 버튼은 관리 보기로 연결하고 승인 거절은 관리자에게 유지한다',async t=>{
  const f=setup(t),eid=draft(f,HOST),sent=[];
  const transport=new DiscordTransport({channels:{async fetch(){return {async send(value){sent.push(value);return {id:'message',channelId:'manager'};}};}}},f.store,f.encryption);
  await transport.sendNotification({id:`application:${eid}`,kind:'application'},f.store.event(eid));assert.deepEqual(buttons(sent[0]),[`eapprove:${eid}`,`ereject:${eid}`,`ui:manageevent:${eid}`]);assert.doesNotMatch(JSON.stringify(sent),/SECRET-DELIVERY/);
  assert.equal(sent[0].embeds[0].toJSON().fields.some(f=>f.name==='인증 안내'),false);
  f.engine.setProofRequirement(GUILD,HOST,eid,'인증 메시지 또는 사진 제출');const proof=transport.applicationView(f.store.event(eid));assert.equal(proof.embeds[0].toJSON().fields.find(f=>f.name==='인증 안내').value,'인증 메시지 또는 사진 제출');
});

test('승인 대기의 상세 보기는 읽기 전용이고 신청 취소는 확인 뒤에만 지급 원문을 지운다',async t=>{
  const f=setup(t),eid=draft(f,HOST);f.engine.submit(GUILD,HOST,eid);
  const send=async(action,actor=HOST)=>{const i=interaction(actor,`ui:${action}:${eid}`);await f.handle(i);return i.replies[0];};
  const summary=await send('event');
  assert.match(summary.content,/승인 대기 중/);assert.match(summary.content,/당첨 예정 1명 · 진행 \/ 수령 1분 \/ 1분/);
  assert.equal(summary.embeds.length,0);assert.ok(buttons(summary).includes(`ui:eventdetails:${eid}`));
  const full=await send('eventdetails');assert.match(JSON.stringify(full.embeds),/PRIVATE-PRODUCT/);
  assert.doesNotMatch(JSON.stringify(full),/SECRET-DELIVERY|eapprove|ereject/);
  assert.ok(buttons(full).includes(`ui:event:${eid}`));
  const confirm=await send('cancel');assert.match(confirm.content,/신청을 취소할까요/);assert.equal(f.store.event(eid).status,'PENDING');
  assert.ok(f.store.get('SELECT secret FROM prizes WHERE event_id=?',eid).secret);
  assert.match((await send('event')).content,/승인 대기 중/);
  await send('cancelok');assert.equal(f.store.event(eid).status,'CANCELLED');assert.equal(f.store.get('SELECT secret FROM prizes WHERE event_id=?',eid).secret,null);
});

test('반려는 본인에게 확인 문장만 보여주며 기존 검수 메시지에는 처리 기록을 남긴다',async t=>{
  const f=setup(t),eid=draft(f,HOST),reason='서버 정책에 맞지 않아요.';
  f.engine.submit(GUILD,HOST,eid);
  await f.engine.tick();
  const reject=interaction(MANAGER,`form:reject:${eid}`,{reason},'modal');await f.handle(reject);
  assert.equal(reject.deferOptions.flags,MessageFlags.Ephemeral);
  assert.deepEqual(reject.replies.map(({content,embeds,components})=>({content,embeds,components})),[{content:'신청을 반려했어요.',embeds:[],components:[]}]);
  const event=f.store.event(eid);assert.equal(event.status,'REJECTED');assert.equal(event.rejection_reason,reason);
  assert.ok(f.store.get("SELECT id FROM jobs WHERE kind='applicationUpdate' AND ref_id=?",eid));
  const reviewed=new DiscordTransport({},f.store,f.encryption).applicationView(event);
  assert.doesNotMatch(JSON.stringify(reviewed.components),/eapprove|ereject/);
  assert.equal(reviewed.embeds[0].toJSON().fields.find(field=>field.name==='반려 사유').value,reason);
});
