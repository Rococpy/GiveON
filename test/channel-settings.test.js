import test from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, MessageFlags } from 'discord.js';
import { fixture, interaction, GUILD, OTHER_GUILD, MANAGER, OWNER } from './helpers.js';
import { handler } from '../src/interactions.js';
import { channelMenu } from '../src/ui.js';

const TARGET='100000000000030',PANEL='100000000000022';
function settings(t,{key='event_channel',values=[TARGET],context='condition_roles'}={}) {
  const f=fixture(t),everyone={id:GUILD},channel={id:TARGET,guildId:GUILD,type:ChannelType.GuildAnnouncement,
    permissionsFor:who=>({has:()=>who!==everyone||key!=='manager_channel'})};
  f.store.run("INSERT INTO panels(guild_id,channel_id,message_id,state,updated_at) VALUES (?,?,'panel','READY',?)",GUILD,PANEL,f.now());
  const guild={id:GUILD,roles:{everyone},members:{fetchMe:async()=>({id:'bot'})},channels:{fetch:async id=>{assert.equal(id,TARGET);return channel;}}};
  const i=interaction(MANAGER,`ui:channelset:${key}:${context}`,{values},'select');
  i.message={flags:{has:flag=>flag===MessageFlags.Ephemeral}};
  i.client={guilds:{fetch:async gid=>{assert.equal(gid,GUILD);return guild;}}};
  return {...f,i,guild,channel,handle:handler(f.engine,f.transport)};
}
test('채널 교체 선택기는 공지 채널을 포함하고 기존 선택을 먼저 지울 필요가 없다',()=>{
  const menu=channelMenu('event_channel','이벤트 공개 채널',TARGET).toJSON().components[0];
  assert.deepEqual(menu.channel_types,[ChannelType.GuildText,ChannelType.GuildAnnouncement]);
  assert.equal(menu.min_values,0);assert.equal(menu.max_values,1);assert.equal(menu.default_values,undefined);
  assert.equal(menu.custom_id,'ui:channelset:event_channel:condition_roles');
});
test('기존 메뉴의 채널 선택을 비워도 조회·설정 변경 없이 정상 응답한다',async t=>{
  const f=settings(t,{values:[]}),before=f.store.guild(GUILD),audit=f.store.all('SELECT * FROM audit');
  f.i.client.guilds.fetch=async()=>{throw new Error('empty selection must not fetch');};
  await f.handle(f.i);
  assert.equal(f.i.replies.length,1);assert.equal(f.i.updated,true);
  assert.match(f.i.replies[0].content,/기존 채널 설정을 유지/);
  assert.match(f.i.replies[0].content,new RegExp(`<#${before.event_channel}>`));
  assert.deepEqual(f.store.guild(GUILD),before);assert.deepEqual(f.store.all('SELECT * FROM audit'),audit);
});
test('공지 채널을 공개 채널과 비공개 승인 채널로 각각 저장한다',async t=>{
  for(const key of ['event_channel','manager_channel'])await t.test(key,async t=>{
    const f=settings(t,{key});await f.handle(f.i);
    assert.equal(f.store.guild(GUILD)[key],TARGET);assert.match(f.i.replies[0].content,new RegExp(`<#${TARGET}>`));
    assert.equal(f.i.replies[0].allowedMentions.parse.length,0);
  });
});
test('공지 채널에서도 봇 권한·서버 소속·비공개 검수·채널 중복 검증을 유지한다',async t=>{
  const scenarios=[
    ['권한','event_channel',f=>{f.channel.permissionsFor=()=>({has:()=>false});}],
    ['이 서버','event_channel',f=>{f.channel.guildId=OTHER_GUILD;}],
    ['텍스트 채널','event_channel',f=>{f.channel.type=ChannelType.GuildForum;}],
    ['@everyone','manager_channel',f=>{f.channel.permissionsFor=()=>({has:()=>true});}],
    ['서로 달라','event_channel',f=>{f.engine.configure(GUILD,OWNER,'manager_channel',TARGET);}],
    ['신청 안내','manager_channel',f=>{f.store.run('UPDATE panels SET channel_id=? WHERE guild_id=?',TARGET,GUILD);}],
  ];
  for(const [message,key,change] of scenarios)await t.test(message,async t=>{
    const f=settings(t,{key});change(f);const before=f.store.guild(GUILD);await f.handle(f.i);
    assert.deepEqual(f.store.guild(GUILD),before);assert.match(f.i.replies[0].content,new RegExp(message));
  });
});
test('채널 확인 도중 관리 권한이 해제되면 저장하지 않는다',async t=>{
  const f=settings(t),before=f.store.guild(GUILD);
  f.guild.members.fetchMe=async()=>{f.add({...MANAGER,roles:[]});return{id:'bot'};};
  await f.handle(f.i);assert.deepEqual(f.store.guild(GUILD),before);assert.match(f.i.replies[0].content,/관리자만/);
});
test('공개·승인 채널은 일반 채널에서 공지 채널로, 다시 일반 채널로 교체된다',async t=>{
  for(const key of ['event_channel','manager_channel'])await t.test(key,async t=>{
    const f=settings(t,{key});await f.handle(f.i);assert.equal(f.store.guild(GUILD)[key],TARGET);
    const replacement='100000000000033';f.channel.id=replacement;f.channel.type=ChannelType.GuildText;
    f.guild.channels.fetch=async id=>{assert.equal(id,replacement);return f.channel;};
    const next=interaction(MANAGER,`ui:channelset:${key}:condition_roles`,{values:[replacement]},'select');next.client=f.i.client;
    await f.handle(next);assert.equal(f.store.guild(GUILD)[key],replacement);
    assert.match(next.replies[0].content,new RegExp(`<#${replacement}>`));
  });
});
test('삭제·접근 불가 채널 선택은 설정을 보존하고 복구 안내를 응답한다',async t=>{
  for(const code of [10003,50001,50013])await t.test(String(code),async t=>{
    const f=settings(t),before=f.store.guild(GUILD);f.guild.channels.fetch=async()=>{throw Object.assign(new Error('unavailable'),{code});};
    await f.handle(f.i);assert.deepEqual(f.store.guild(GUILD),before);assert.match(f.i.replies[0].content,/채널이 삭제되었거나/);
  });
});
test('잘못된 선택 값과 역할 설정 문맥은 채널 조회 전에 거절한다',async t=>{
  for(const options of [{values:['invalid']},{values:[TARGET,TARGET]},{context:'invalid'},{context:'manager_roles'}])await t.test(JSON.stringify(options),async t=>{
    const f=settings(t,options),before=f.store.guild(GUILD);f.i.client.guilds.fetch=async()=>{assert.fail('invalid selection must not fetch');};
    await f.handle(f.i);assert.deepEqual(f.store.guild(GUILD),before);assert.equal(f.i.replies.length,1);assert.doesNotMatch(f.i.replies[0].content,/처리 중 오류/);
  });
});
