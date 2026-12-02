import test from 'node:test';
import assert from 'node:assert/strict';
import { MessageFlags } from 'discord.js';
import { fixture, actor, GUILD, OTHER_GUILD, HOST, MANAGER, content } from './helpers.js';
import { handler } from '../src/interactions.js';
import { DiscordTransport } from '../src/discord-transport.js';
import { eventView,participantsView } from '../src/ui.js';

function request(user,eid,page=0,ephemeral=false,v2=false) {
  return {customId:`ui:participants:${eid}:${page}`,guildId:GUILD,user:{id:user.userId},replies:[],
    ...(ephemeral||v2?{message:{flags:{has:flag=>(ephemeral&&flag===MessageFlags.Ephemeral)||(v2&&flag===MessageFlags.IsComponentsV2)}}}:{}),
    inGuild:()=>true,isChatInputCommand:()=>false,isButton:()=>true,isModalSubmit:()=>false,isAnySelectMenu:()=>false,
    async deferReply(options){this.flags=options.flags;this.deferred=true;},async deferUpdate(){this.updated=true;this.deferred=true;},
    async editReply(value){this.replies.push(value);},async reply(value){this.replies.push(value);},
  };
}
const buttons=view=>{const found=[];const visit=value=>{const c=value.toJSON?value.toJSON():value;if(c.type===2)found.push(c);for(const child of c.components||[])visit(child);};view.components.forEach(visit);return found;};
const text=value=>{const node=value?.toJSON?value.toJSON():value;return [node.content||'',...(node.components||[]).map(text)].filter(Boolean).join('\n');};

test('공개 참가자 버튼은 목록만 개인에게 표시하고 15명씩 같은 메시지에서 페이지를 넘긴다',async t=>{
  const f=fixture(t),users=Array.from({length:32},(_,index)=>actor(index+10)),viewer=actor(999);f.add(viewer);
  const eid=await f.event({participants:users}),lookups=[];
  f.transport.participantNames=async(gid,ids)=>{assert.equal(gid,GUILD);lookups.push(ids);return ids.map(id=>`서버 회원 ${users.findIndex(u=>u.userId===id)+1}`);};
  const handle=handler(f.engine,f.transport),first=request(viewer,eid);await handle(first);
  assert.equal(first.flags,MessageFlags.Ephemeral);
  const view=first.replies[0],copy=text(view);assert.match(copy,/총 32명 · 1\/3페이지/);
  assert.equal(view.flags,MessageFlags.IsComponentsV2);assert.equal(view.content,null);assert.equal(view.components[0].toJSON().type,17);
  assert.equal(new Set(buttons(view).map(b=>b.custom_id)).size,buttons(view).length);
  assert.equal(copy.split('\n').filter(line=>/^\d+\./.test(line)).length,15);
  assert.ok(copy.includes(`1. **@서버 회원 1** · [프로필](https://discord.com/users/${users[0].userId})\n`));
  assert.ok(copy.includes(`15. **@서버 회원 15** · [프로필](https://discord.com/users/${users[14].userId})`));
  assert.deepEqual(view.embeds,[]);assert.doesNotMatch(JSON.stringify(view),/상품 목록|이벤트 취소|상품-/);
  assert.deepEqual(view.allowedMentions,{parse:[]});assert.equal(buttons(view)[0].disabled,true);assert.equal(buttons(view)[1].disabled,false);
  const second=request(viewer,eid,1,true,true);await handle(second);assert.equal(second.updated,true);assert.equal(second.flags,undefined);
  assert.match(text(second.replies[0]),/총 32명 · 2\/3페이지/);assert.match(text(second.replies[0]),/16\. \*\*@서버 회원 16\*\*/);assert.match(text(second.replies[0]),/30\. \*\*@서버 회원 30\*\*/);
  const third=request(viewer,eid,2,true,true);await handle(third);assert.match(text(third.replies[0]),/31\. \*\*@서버 회원 31\*\*.*\n32\. \*\*@서버 회원 32\*\*/);assert.equal(buttons(third.replies[0])[1].disabled,true);
  assert.deepEqual(lookups,[users.slice(0,15),users.slice(15,30),users.slice(30)].map(page=>page.map(user=>user.userId)));
  const publicButtons=new DiscordTransport({},f.store,f.encryption).eventComponents(f.store.event(eid))[0].toJSON().components;
  assert.deepEqual(publicButtons.map(button=>button.label),['참여','참여 취소','참가자 목록']);assert.equal(publicButtons[2].custom_id,`ui:participants:${eid}:0`);
});
test('참여 취소·빈 목록·오래된 페이지는 현재 참여 신청 기준으로 새로 표시한다',async t=>{
  const f=fixture(t),users=Array.from({length:16},(_,index)=>actor(index+10)),eid=await f.event({participants:users});
  assert.equal(f.engine.participants(GUILD,HOST,eid,1).users.length,1);
  f.engine.leave(GUILD,users.at(-1),eid);const refreshed=f.engine.participants(GUILD,HOST,eid,1);assert.equal(refreshed.page,0);assert.equal(refreshed.total,15);
  for(const user of users.slice(0,-1))f.engine.leave(GUILD,user,eid);
  assert.deepEqual(f.engine.participants(GUILD,HOST,eid,99),{total:0,page:0,pages:1,users:[]});
  const view=participantsView(f.store.event(eid),f.engine.participants(GUILD,HOST,eid,99),[]);
  assert.match(text(view),/총 0명 · 1\/1페이지/);assert.match(text(view),/아직 참가자가 없/);assert.equal(buttons(view)[0].disabled,true);assert.equal(buttons(view)[1].disabled,true);
  assert.equal(new Set(buttons(view).map(b=>b.custom_id)).size,buttons(view).length);
});
test('목록 버튼은 다른 서버·미공개 신청·잘못된 페이지를 이름 조회 전에 차단한다',async t=>{
  const f=fixture(t),viewer=actor(999),eid=await f.event({start:false});f.add(viewer);
  f.engine.setPrize(GUILD,HOST,eid,1,content('ROSTER-PRIVATE-PRIZE'));
  let lookups=0;f.transport.participantNames=async()=>{lookups++;return [];};const handle=handler(f.engine,f.transport);
  const hidden=request(viewer,eid);await handle(hidden);assert.match(hidden.replies[0].content,/조회할 수 없/);
  const foreign=request(HOST,eid);foreign.guildId=OTHER_GUILD;await handle(foreign);assert.match(foreign.replies[0].content,/이 서버/);
  for(const page of [-1,'abc',50001]){const invalid=request(HOST,eid,page);await handle(invalid);assert.match(invalid.replies[0].content,/페이지/);}
  assert.equal(lookups,0);assert.equal(JSON.stringify(f.engine.participants(GUILD,HOST,eid)).includes('ROSTER-PRIVATE'),false);
});
test('공개된 종료·취소 이벤트는 참가자를 유지하고 미게시 취소는 공개하지 않는다',async t=>{
  const f=fixture(t),user=actor(10),viewer=actor(999),eid=await f.event({participants:[user]});f.add(viewer);
  f.engine.stopEvent(GUILD,MANAGER,eid);assert.deepEqual(f.engine.participants(GUILD,viewer,eid).users,[user.userId]);
  const draft=await f.event({start:false});f.engine.cancel(GUILD,HOST,draft);assert.throws(()=>f.engine.participants(GUILD,viewer,draft),/조회할 수 없/);
});
test('상세 버튼을 제거해도 긴 인증 안내와 모든 참여 조건은 공개 메시지에서 확인된다',async t=>{
  const f=fixture(t),eid=await f.event({start:false}),instructions='인'.repeat(999)+'끝';
  const roles=Array.from({length:20},(_,n)=>String(1000000000000000000000n+BigInt(n)));
  const event={...f.store.event(eid),proof_required:1,proof_instructions:instructions,allow_roles:JSON.stringify(roles),deny_roles:JSON.stringify(roles)};
  const copy=text(new DiscordTransport({},f.store,f.encryption).publicEvent(event,roles));
  assert.ok(copy.includes(instructions));assert.doesNotMatch(copy,/상세 보기/);for(const role of roles)assert.ok(copy.includes(`<@&${role}>`));
});
test('참가자 이름은 선택 서버 닉네임을 우선하고 계정 이름·조회 실패도 안전하게 처리한다',async()=>{
  const uid=actor(10).userId,other=actor(11).userId,fetched=[],guilds=new Map([
    [GUILD,{members:{cache:new Map().set(uid,{displayName:'A서버 닉네임',user:{globalName:'전역 이름'}}),async fetch(id){fetched.push(id);if(id===other)return {user:{username:'계정 이름'}};throw new Error('unavailable');}}}],
    [OTHER_GUILD,{members:{cache:new Map().set(uid,{displayName:'B서버 닉네임'}),async fetch(){throw new Error('unavailable');}}}],
  ]);
  const transport=new DiscordTransport({guilds:{async fetch(gid){return guilds.get(gid);}},users:{cache:new Map()}},{},{});
  assert.deepEqual(await transport.participantNames(GUILD,[uid,other,'missing']),['A서버 닉네임','계정 이름',null]);
  assert.deepEqual(await transport.participantNames(OTHER_GUILD,[uid]),['B서버 닉네임']);assert.deepEqual(fetched,[other,'missing']);
  assert.deepEqual(await transport.participantNames(GUILD,[]),[]);
});
test('목록은 검증한 사용자 프로필만 연결하며 이름을 조회할 수 없으면 사용자 ID를 표시한다',async t=>{
  const f=fixture(t),users=Array.from({length:15},(_,n)=>actor(n+10)),eid=await f.event({participants:users});
  const view=participantsView({...f.store.event(eid),title:'*'.repeat(100)},f.engine.participants(GUILD,HOST,eid),users.map(()=>'*'.repeat(32)+'\n<@123>'));
  assert.ok(text(view).length<4000);assert.doesNotMatch(text(view),/<@123>/);assert.match(text(view),/\\\*/);assert.equal([...text(view).matchAll(/https:\/\/discord\.com\/users\/\d{15,22}/g)].length,15);assert.deepEqual(view.allowedMentions,{parse:[]});
  const [nick,missing]=users;
  const escaped=participantsView(f.store.event(eid),{total:2,page:0,pages:1,users:[nick.userId,missing.userId]},['][이름]',null]);
  assert.ok(text(escaped).includes(`**@\\]\\[이름\\]** · [프로필](https://discord.com/users/${nick.userId})`));
  assert.ok(text(escaped).includes(`**사용자 ID ${missing.userId}** · [프로필](https://discord.com/users/${missing.userId})`));
  assert.doesNotMatch(text(participantsView(f.store.event(eid),{total:1,page:0,pages:1,users:['<@123>']})),/<@123>/);
  f.transport.eventEmbed=event=>new DiscordTransport({},f.store,f.encryption).eventEmbed(event);
  const internal=eventView(f.engine,f.transport,GUILD,MANAGER,eid,0,true);
  assert.ok(buttons(internal).some(b=>b.custom_id===`ui:eventclaims:${eid}:0`));assert.ok(buttons(internal).some(b=>b.custom_id===`ui:participants:${eid}:0`));
  assert.equal(internal.embeds[0].toJSON().fields.some(field=>field.name.includes('참여자 목록')),false);
});
test('참가자 목록은 Discord의 중복 custom_id 검사를 통과하고 응답 거절도 조용히 사라지지 않는다',async t=>{
  const f=fixture(t),user=actor(10),eid=await f.event({participants:[user]});f.transport.participantNames=async()=>['서버 회원'];
  const handle=handler(f.engine,f.transport),i=request(HOST,eid);let calls=0;const errors=[];t.mock.method(console,'error',value=>errors.push(value));
  i.editReply=async value=>{calls++;const ids=buttons(value).map(b=>b.custom_id);assert.equal(new Set(ids).size,ids.length);if(calls===1)throw Object.assign(Error('Discord response rejection'),{code:50035});i.replies.push(value);};
  await assert.doesNotReject(handle(i));assert.equal(calls,2);assert.match(errors[0],/50035/);assert.match(text(i.replies[0]),/처리 중 오류/);assert.equal(i.replies[0].flags,MessageFlags.IsComponentsV2);assert.equal(i.replies[0].content,null);
});
test('기존 개인 목록을 카드로 전환하고 V2 페이지 오류도 카드 응답을 유지한다',async t=>{
  const f=fixture(t),eid=await f.event(),handle=handler(f.engine,f.transport);
  const legacy=request(HOST,eid,0,true);await handle(legacy);assert.equal(legacy.updated,true);assert.equal(legacy.replies[0].content,null);assert.equal(legacy.replies[0].flags,MessageFlags.IsComponentsV2);
  const invalid=request(HOST,eid,'bad',true,true);await handle(invalid);assert.match(text(invalid.replies[0]),/페이지/);assert.equal(invalid.replies[0].flags,MessageFlags.IsComponentsV2);assert.equal(invalid.replies[0].content,null);assert.deepEqual(invalid.replies[0].embeds,[]);
});
test('공개 V2 이벤트의 참여는 별도 개인 응답으로 처리하고 원본 카드로 오인하지 않는다',async t=>{
  const f=fixture(t),user=actor(12),eid=await f.event();f.add(user);const i=request(user,eid,0,false,true);i.customId=`join:${eid}`;
  await handler(f.engine,f.transport)(i);assert.equal(i.flags,MessageFlags.Ephemeral);assert.equal(i.updated,undefined);assert.notEqual(i.replies[0].flags,MessageFlags.IsComponentsV2);assert.match(i.replies[0].content,/참여/);
});
