import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ContainerBuilder,MessageFlags,MessageFlagsBitField,PermissionFlagsBits } from 'discord.js';
import { fixture,actor,interaction,displayedButton,GUILD,HOST,MANAGER,MANAGER_ROLE,ALLOW_ROLE,DENY_ROLE } from './helpers.js';
import { handler } from '../src/interactions.js';
import { DiscordTransport } from '../src/discord-transport.js';
import { replyHandler } from '../src/replies.js';

const BOT='900000000000000001',MESSAGE='900000000000000101',CHANNEL='100000000000020';
const flat=value=>JSON.stringify((value.components||[]).map(c=>c.toJSON?c.toJSON():c));
// A click on a message the bot posted, as discord.js delivers it.
function originalCard(eventId){
  const rows=DiscordTransport.prototype.eventComponents({id:eventId,status:'RUNNING'});
  return {id:MESSAGE,guildId:GUILD,channelId:CHANNEL,author:{id:BOT,bot:true},components:[new ContainerBuilder().addActionRowComponents(...rows)]};
}
function onBotMessage(i){
  const [kind,ref]=i.customId.split(':');
  const message=kind==='claim'
    ?{id:MESSAGE,guildId:GUILD,channelId:CHANNEL,author:{id:BOT,bot:true},embeds:[{footer:{text:`job:winner:${ref}`}}],components:[{type:1,components:[{type:2,custom_id:i.customId}]}]}
    :originalCard(ref);
  return Object.assign(i,{client:{user:{id:BOT}},message});
}

function setup(t){
  const f=fixture(t);f.engine.configure(GUILD,MANAGER,'condition_roles',[ALLOW_ROLE,DENY_ROLE]);
  const send=f.transport.sendNotification.bind(f.transport);
  f.transport.sendNotification=async(job,...args)=>{
    if(job.kind==='start'||job.kind==='winner')f.store.run('UPDATE jobs SET channel_id=? WHERE id=?',CHANNEL,job.id);
    return send(job,...args);
  };
  let lookups=0;const member=f.transport.member.bind(f.transport);f.transport.member=async(...args)=>{lookups++;return member(...args);};
  return {...f,handle:handler(f.engine,f.transport),lookups:()=>lookups};
}
async function unknownStart(f){
  // The card was posted but the send result was lost, and the history search cannot find it.
  f.transport.notifyBehavior='unknown';f.transport.findNotification=async()=>null;
  const eid=await f.event({start:false});f.engine.submit(GUILD,HOST,eid);await f.engine.tick();
  f.engine.approveEvent(GUILD,MANAGER,eid);await f.engine.tick();f.transport.notifyBehavior='success';
  return eid;
}

test('게시 결과가 불명확해도 공개 카드의 참여 버튼을 누르면 그 메시지로 게시를 확정하고 바로 참여한다',async t=>{
  const f=setup(t),eid=await unknownStart(f),user=actor(30);f.add(user);
  assert.equal(f.store.event(eid).status,'STARTING');assert.equal(f.store.get("SELECT status FROM jobs WHERE id=?",`start:${eid}`).status,'UNKNOWN');
  const plain=interaction(user,`join:${eid}`);await f.handle(plain);assert.match(plain.replies.at(-1).content,/게시를 마무리/);
  const click=onBotMessage(interaction(user,`join:${eid}`));await f.handle(click);
  assert.match(click.replies.at(-1).content,/참여했어요/);
  const event=f.store.event(eid);assert.equal(event.status,'RUNNING');assert.equal(event.public_message_id,MESSAGE);
  assert.equal(f.store.get("SELECT status FROM jobs WHERE id=?",`start:${eid}`).status,'DONE');
});

test('전송이 아직 끝나지 않은 카드를 누르면 확정하고, 뒤늦은 전송 타임아웃이 확정을 되돌리지 않는다',async t=>{
  const f=setup(t),user=actor(35);f.add(user);
  const eid=await f.event({start:false});f.engine.submit(GUILD,HOST,eid);await f.engine.tick();f.engine.approveEvent(GUILD,MANAGER,eid);
  let fail;const send=f.transport.sendNotification.bind(f.transport);
  f.transport.sendNotification=async job=>{
    if(job.kind!=='start')return send(job);
    f.store.run('UPDATE jobs SET channel_id=? WHERE id=?',CHANNEL,job.id);
    return new Promise((_,reject)=>{fail=reject;});
  };
  const ticking=f.engine.tick();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.store.get("SELECT status FROM jobs WHERE id=?",`start:${eid}`).status,'SENDING');
  const click=onBotMessage(interaction(user,`join:${eid}`));await f.handle(click);assert.match(click.replies.at(-1).content,/참여했어요/);
  fail(new Error('timeout after send'));await ticking;
  assert.equal(f.store.get("SELECT status FROM jobs WHERE id=?",`start:${eid}`).status,'DONE');assert.equal(f.store.event(eid).status,'RUNNING');
});

test('다른 사람이 보낸 메시지나 다른 서버의 클릭으로는 게시를 확정하지 않는다',async t=>{
  const f=setup(t),eid=await unknownStart(f),user=actor(31);f.add(user);
  const forged=Object.assign(interaction(user,`join:${eid}`),{client:{user:{id:BOT}},message:{id:MESSAGE,channelId:CHANNEL,author:{id:user.userId}}});
  await f.handle(forged);assert.equal(f.store.event(eid).status,'STARTING');
  assert.equal(f.engine.confirmPosted('200000000000000',`start`,eid,{id:MESSAGE,channelId:CHANNEL}),false);
  assert.equal(f.engine.confirmPosted(GUILD,'closed',eid,{id:MESSAGE,channelId:CHANNEL}),false);
  assert.equal(f.store.event(eid).status,'STARTING');
});

test('원본의 참가자 목록은 게시를 확정하고 조회만 한다. 마감 전 참여와 마감 후 참여를 구분한다',async t=>{
  const f=setup(t),eid=await unknownStart(f),user=actor(76);f.add(user);
  const original=originalCard(eid),ends=f.store.event(eid).ends_at;
  const view=message=>Object.assign(interaction(user,`ui:participants:${eid}:0`),{client:{user:{id:BOT}},message});
  for(const copy of [{...original,channelId:'100000000000099'},{...original,flags:new MessageFlagsBitField(MessageFlags.Ephemeral)},{...original,components:[{type:1,components:[{custom_id:`ui:participants:${eid}:0`}]}]}]){
    await f.handle(view(copy));assert.equal(f.store.event(eid).status,'STARTING');
  }
  const list=view(original);await f.handle(list);
  assert.equal(f.store.event(eid).public_message_id,MESSAGE);assert.equal(f.store.event(eid).ends_at,ends);
  assert.match(flat(list.replies.at(-1)),/참가자 목록/);assert.equal(f.engine.participants(GUILD,user,eid,0).total,0);
  f.advance(59_000);
  const join=onBotMessage(interaction(user,`join:${eid}`));await f.handle(join);assert.match(join.replies.at(-1).content,/참여했어요/);
  f.advance(1_000);
  const late=actor(77);f.add(late);
  const after=onBotMessage(interaction(late,`join:${eid}`));await f.handle(after);
  assert.match(after.replies.at(-1).content,/마감/);assert.equal(f.engine.participants(GUILD,user,eid,0).total,1);
});

test('클릭·기록 없이도 봇의 원본 게시 수신으로 복구하고, 실제 게시 후 한 번의 진행 시간이 지나면 0명으로 종료한다',async t=>{
  const f=setup(t),eid=await unknownStart(f),receive=replyHandler(f.engine,f.transport,{user:{id:BOT}});
  f.advance(70_000);
  const postedAt=f.now(),message={...originalCard(eid),createdTimestamp:postedAt};
  f.advance(25_000);
  await receive(message);
  assert.equal(f.store.event(eid).status,'RUNNING');assert.equal(f.store.event(eid).ends_at,postedAt+60_000);
  await receive(message);
  f.advance(34_999);await f.engine.tick();assert.equal(f.store.event(eid).status,'RUNNING');
  f.advance(1);await f.engine.tick();assert.equal(f.store.event(eid).status,'COMPLETED');
  assert.equal(f.claims(eid).length,0);
});

test('목록만 열었던 이벤트는 0명으로 끝나고, 늦은 참여나 목록 재조회로 다시 열리지 않는다',async t=>{
  const f=setup(t),eid=await unknownStart(f),user=actor(78);f.add(user);
  const list=()=>Object.assign(interaction(user,`ui:participants:${eid}:0`),{client:{user:{id:BOT}},message:originalCard(eid)});
  await f.handle(list());
  f.advance(60_000);await f.engine.tick();
  const late=onBotMessage(interaction(user,`join:${eid}`));await f.handle(late);
  assert.match(late.replies.at(-1).content,/마감/);await f.handle(list());
  assert.equal(f.engine.participants(GUILD,user,eid,0).total,0);
  assert.equal(f.store.event(eid).status,'COMPLETED');assert.equal(f.claims(eid).length,0);
});

test('당첨 안내 전송 결과가 불명확해도 수령 버튼을 누르면 그 안내로 확정하고 수령을 진행한다',async t=>{
  const f=setup(t),winner=actor(32),eid=await f.event({participants:[winner]});
  f.transport.notifyBehavior='unknown';f.transport.findNotification=async()=>null;f.advance(60001);await f.engine.tick();f.transport.notifyBehavior='success';
  const [claim]=f.claims(eid);assert.equal(claim.status,'ANNOUNCING');
  const click=onBotMessage(interaction(winner,`claim:${claim.id}`));await f.handle(click);
  assert.equal(f.store.get("SELECT status FROM jobs WHERE id=?",`winner:${claim.id}`).status,'DONE');
  assert.equal(f.store.claim(claim.id).status,'DELIVERED');
  assert.equal(f.store.get("SELECT status FROM jobs WHERE id=?",`winnerDeadline:${claim.id}`).status,'PENDING');
});

test('역할 멘션만 있는 알림은 원래 채널에서 받은 Discord nonce로 전송 완료를 확인한다',async t=>{
  const f=setup(t),eid=await f.event(),receive=replyHandler(f.engine,f.transport,{user:{id:BOT}});
  const jobId=`startAlert:${eid}`,getStatus=()=>f.store.get('SELECT status FROM jobs WHERE id=?',jobId).status;
  f.store.queue('startAlert',eid,f.now());
  f.store.run("UPDATE jobs SET status='UNKNOWN',channel_id=? WHERE id=?",CHANNEL,jobId);
  const message={id:MESSAGE,guildId:GUILD,channelId:CHANNEL,author:{id:BOT,bot:true},content:`<@&${ALLOW_ROLE}> <@&${DENY_ROLE}>`,nonce:createHash('sha256').update(jobId).digest('hex').slice(0,24)};
  await receive({...message,channelId:'100000000000099'});
  await receive({...message,nonce:'f'.repeat(24)});
  assert.equal(getStatus(),'UNKNOWN');
  await receive(message);
  assert.equal(getStatus(),'DONE');
  assert.equal(f.store.get('SELECT message_id FROM jobs WHERE id=?',jobId).message_id,MESSAGE);
});

test('입력창을 여는 버튼은 상호작용에 담긴 멤버 정보로 바로 열고, 제출할 때 다시 조회한다',async t=>{
  const f=setup(t),eid=await f.event({start:false});
  const open=Object.assign(interaction(HOST,`flow:product:${eid}:1`),{member:{roles:[]},memberPermissions:{has:()=>false}});
  await f.handle(open);assert.equal(open.modal.toJSON().custom_id,`form:product:${eid}:1`);assert.equal(f.lookups(),0);
  const manager=Object.assign(interaction(MANAGER,'tpl:new'),{member:{roles:[MANAGER_ROLE]},memberPermissions:{has:()=>false}});
  await f.handle(manager);assert.equal(manager.modal.toJSON().custom_id,'form:templatenew');assert.equal(f.lookups(),0);
  // Roles and permissions in the interaction still decide: no manager role, no modal.
  const stranger=Object.assign(interaction(actor(33),'tpl:new'),{member:{roles:[]},memberPermissions:{has:()=>false}});
  f.add(actor(33));await f.handle(stranger);assert.equal(stranger.modal,undefined);assert.match(stranger.replies.at(-1).content,/관리/);
  const admin=Object.assign(interaction(actor(36),'tpl:new'),{member:{roles:[]},memberPermissions:{has:flag=>flag===PermissionFlagsBits.ManageGuild}});
  await f.handle(admin);assert.equal(admin.modal.toJSON().custom_id,'form:templatenew');
  const submit=interaction(HOST,`form:product:${eid}:1`,{name:'상품',visibility:'public',delivery:'digital',text:'X'},'modal');await f.handle(submit);assert.equal(f.lookups(),1);
});

test('설정의 역할 선택을 모두 지워도 바로 저장하지 않고, 모두 비우기를 눌러야 비운다',async t=>{
  const f=setup(t);f.engine.configure(GUILD,MANAGER,'mention_roles',[ALLOW_ROLE]);
  const cleared=interaction(MANAGER,'ui:roleset:mention_roles',{values:[]},'select');await f.handle(cleared);
  assert.deepEqual(JSON.parse(f.store.guild(GUILD).mention_roles),[ALLOW_ROLE]);
  assert.match(cleared.replies.at(-1).content,/바꾸지 않았어요/);assert.ok(flat(cleared.replies.at(-1)).includes('ui:roleclear:mention_roles'));
  const previous=displayedButton(cleared.replies.at(-1),'모두 비우기');
  const otherManager=actor(71,[MANAGER_ROLE]);f.add(otherManager);
  const picked=interaction(otherManager,'ui:roleset:mention_roles',{values:[DENY_ROLE]},'select');await f.handle(picked);
  assert.deepEqual(JSON.parse(f.store.guild(GUILD).mention_roles),[DENY_ROLE]);
  for(const id of [previous,'ui:roleclear:mention_roles']){
    const stale=interaction(MANAGER,id);await f.handle(stale);
    assert.match(stale.replies.at(-1).content,/다시 확인|다시 불러/);
    assert.deepEqual(JSON.parse(f.store.guild(GUILD).mention_roles),[DENY_ROLE]);
  }
  const again=interaction(MANAGER,'ui:roleset:mention_roles',{values:[]},'select');await f.handle(again);
  const confirm=interaction(MANAGER,displayedButton(again.replies.at(-1),'모두 비우기'));await f.handle(confirm);
  assert.deepEqual(JSON.parse(f.store.guild(GUILD).mention_roles),[]);assert.match(confirm.replies.at(-1).content,/모두 비웠어요/);
  const denied=interaction(MANAGER,'ui:roleclear:manager_roles');await f.handle(denied);
  assert.deepEqual(JSON.parse(f.store.guild(GUILD).manager_roles),[MANAGER_ROLE]);
  // Nothing to keep: an empty selection simply saves.
  const empty=interaction(MANAGER,'ui:roleset:blocked_roles',{values:[]},'select');await f.handle(empty);assert.doesNotMatch(empty.replies.at(-1).content,/바꾸지 않았어요/);
});

test('신청 참여 조건과 템플릿 역할도 모두 지우면 기존 선택을 유지하고 비우기 확인을 받는다',async t=>{
  const f=setup(t),eid=await f.event({start:false});f.engine.replaceConditions(GUILD,HOST,eid,'allow_roles',[ALLOW_ROLE]);
  const cleared=interaction(HOST,`ui:condition:${eid}:allow_roles`,{values:[]},'select');await f.handle(cleared);
  assert.deepEqual(JSON.parse(f.store.event(eid).allow_roles),[ALLOW_ROLE]);assert.match(cleared.replies.at(-1).content,/참여 가능 역할\*\*을 바꾸지 않았어요/);
  assert.ok(flat(cleared.replies.at(-1)).includes(`ui:conditionempty:${eid}:allow_roles`));
  const oldField=displayedButton(cleared.replies.at(-1),'참여 가능 역할 비우기'),oldBoth=displayedButton(cleared.replies.at(-1),'조건 해제');
  f.engine.replaceConditions(GUILD,MANAGER,eid,'allow_roles',[DENY_ROLE]);
  for(const id of [oldField,oldBoth]){
    const stale=interaction(HOST,id);await f.handle(stale);assert.deepEqual(JSON.parse(f.store.event(eid).allow_roles),[DENY_ROLE]);
  }
  const fresh=interaction(HOST,`ui:condition:${eid}:allow_roles`,{values:[]},'select');await f.handle(fresh);
  const confirm=interaction(HOST,displayedButton(fresh.replies.at(-1),'참여 가능 역할 비우기'));await f.handle(confirm);assert.deepEqual(JSON.parse(f.store.event(eid).allow_roles),[]);
  const other=interaction(actor(34),`ui:conditionempty:${eid}:allow_roles`);f.add(actor(34));f.engine.replaceConditions(GUILD,HOST,eid,'deny_roles',[DENY_ROLE]);
  await f.handle(Object.assign(other,{customId:`ui:conditionempty:${eid}:deny_roles`}));assert.deepEqual(JSON.parse(f.store.event(eid).deny_roles),[DENY_ROLE]);

  const tid=f.engine.createTemplate(GUILD,MANAGER,'기본','문구');f.engine.updateTemplate(GUILD,MANAGER,tid,{deny_roles:[DENY_ROLE]});
  const tpl=interaction(MANAGER,`tpl:roles:${tid}:deny_roles`,{values:[]},'select');await f.handle(tpl);
  assert.deepEqual(JSON.parse(f.engine.template(tid,GUILD).deny_roles),[DENY_ROLE]);assert.ok(flat(tpl.replies.at(-1)).includes(`tpl:rolesempty:${tid}:deny_roles`));
  const templateField=displayedButton(tpl.replies.at(-1),'참여 차단 역할 비우기'),templateBoth=displayedButton(tpl.replies.at(-1),'역할 조건 해제');
  f.engine.updateTemplate(GUILD,MANAGER,tid,{deny_roles:[ALLOW_ROLE]});
  for(const id of [templateField,templateBoth]){
    const stale=interaction(MANAGER,id);await f.handle(stale);assert.deepEqual(JSON.parse(f.engine.template(tid,GUILD).deny_roles),[ALLOW_ROLE]);
  }
  const refreshed=interaction(MANAGER,`tpl:roles:${tid}:deny_roles`,{values:[]},'select');await f.handle(refreshed);
  const tplConfirm=interaction(MANAGER,displayedButton(refreshed.replies.at(-1),'참여 차단 역할 비우기'));await f.handle(tplConfirm);assert.deepEqual(JSON.parse(f.engine.template(tid,GUILD).deny_roles),[]);
});

test('Discord가 응답 편집을 거부해도 오류를 삼키지 않고 안내 메시지로 다시 응답한다',async t=>{
  const f=setup(t),i=interaction(HOST,'ui:mine:0');let failed=false;
  const edit=i.editReply.bind(i);i.editReply=async value=>{if(!failed){failed=true;throw Object.assign(new Error('Invalid Form Body'),{code:50035});}return edit(value);};
  const errors=[];const log=console.error;console.error=message=>errors.push(message);
  try{await f.handle(i);}finally{console.error=log;}
  assert.equal(failed,true);assert.match(i.replies.at(-1).content,/처리 중 오류/);assert.match(errors.join('\n'),/50035/);
});

test('조작된 참여 조건 종류는 필드를 읽기 전에 안내 오류로 거절한다',async t=>{
  const f=setup(t),eid=await f.event({start:false}),errors=[],log=console.error;console.error=message=>errors.push(message);
  const forged=interaction(HOST,`ui:condition:${eid}:title`,{values:[]},'select');
  try{await f.handle(forged);}finally{console.error=log;}
  assert.match(forged.replies.at(-1).content,/역할 조건을 확인/);assert.equal(errors.length,0);
});

test('비우기 버튼을 띄운 뒤 목록이 바뀌었거나 이전 버전 버튼이면 비우지 않고 현재 목록을 다시 보여준다',async t=>{
  const f=setup(t),button=(reply,prefix)=>JSON.parse(flat(reply)).flatMap(r=>r.components||[]).map(c=>c.custom_id).find(id=>id?.startsWith(prefix));
  f.engine.configure(GUILD,MANAGER,'mention_roles',[ALLOW_ROLE]);
  const cleared=interaction(MANAGER,'ui:roleset:mention_roles',{values:[]},'select');await f.handle(cleared);
  const clear=button(cleared.replies.at(-1),'ui:roleclear:mention_roles:');assert.ok(clear);
  f.engine.configure(GUILD,MANAGER,'mention_roles',[DENY_ROLE]);
  const stale=interaction(MANAGER,clear);await f.handle(stale);
  assert.deepEqual(JSON.parse(f.store.guild(GUILD).mention_roles),[DENY_ROLE]);assert.match(stale.replies.at(-1).content,/다시 불러왔어요/);
  const legacy=interaction(MANAGER,'ui:roleclear:mention_roles');await f.handle(legacy);assert.deepEqual(JSON.parse(f.store.guild(GUILD).mention_roles),[DENY_ROLE]);

  const eid=await f.event({start:false});f.engine.replaceConditions(GUILD,HOST,eid,'allow_roles',[ALLOW_ROLE]);
  const shown=interaction(HOST,`ui:condition:${eid}:allow_roles`,{values:[]},'select');await f.handle(shown);
  const empty=button(shown.replies.at(-1),`ui:conditionempty:${eid}:allow_roles:`),both=button(shown.replies.at(-1),`ui:conditionclear:${eid}:`);
  f.engine.replaceConditions(GUILD,HOST,eid,'deny_roles',[DENY_ROLE]);
  const staleBoth=interaction(HOST,both);await f.handle(staleBoth);
  assert.deepEqual(JSON.parse(f.store.event(eid).deny_roles),[DENY_ROLE]);assert.match(staleBoth.replies.at(-1).content,/다시 불러왔어요/);
  const stillValid=interaction(HOST,empty);await f.handle(stillValid);assert.deepEqual(JSON.parse(f.store.event(eid).allow_roles),[]);
  const legacyBoth=interaction(HOST,`ui:conditionclear:${eid}`);await f.handle(legacyBoth);assert.deepEqual(JSON.parse(f.store.event(eid).deny_roles),[DENY_ROLE]);

  const tid=f.engine.createTemplate(GUILD,MANAGER,'기본','문구');f.engine.updateTemplate(GUILD,MANAGER,tid,{allow_roles:[ALLOW_ROLE]});
  const tpl=interaction(MANAGER,`tpl:roles:${tid}:allow_roles`,{values:[]},'select');await f.handle(tpl);
  const tplEmpty=button(tpl.replies.at(-1),`tpl:rolesempty:${tid}:allow_roles:`);
  f.engine.updateTemplate(GUILD,MANAGER,tid,{allow_roles:[DENY_ROLE]});
  const staleTpl=interaction(MANAGER,tplEmpty);await f.handle(staleTpl);
  assert.deepEqual(JSON.parse(f.engine.template(tid,GUILD).allow_roles),[DENY_ROLE]);assert.match(staleTpl.replies.at(-1).content,/다시 불러왔어요/);
  for(const id of [clear,empty,both,tplEmpty])assert.ok(id.length<=100,id);
});
