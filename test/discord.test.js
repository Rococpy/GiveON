import test from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, Collection, MessageFlags } from 'discord.js';
import { DiscordTransport } from '../src/discord-transport.js';
import { handler } from '../src/interactions.js';
import { fixture, actor, content, GUILD, HOST, MANAGER, OWNER } from './helpers.js';

function clientFixture(now=Date.now) {
  const sent = [], history = new Collection();
  const channel = {
    async send(options) {
      sent.push(options);
      const message = { id: String(sent.length), channelId: 'channel', nonce: options.nonce,
        author: { id: 'bot' }, createdTimestamp: now(),content:options.content||'',components:(options.components||[]).map(c=>c.toJSON()),embeds: (options.embeds||[]).map(e => e.toJSON()) };
      history.set(message.id, message);
      return message;
    },
    messages: { async fetch(value) {return typeof value==='string'?history.get(value):history;}, async edit(id,value) {channel.lastEdit={id,...value};} },
  };
  const client = { user: { id: 'bot' }, channels: { async fetch() { return channel; } },
    users: { async fetch() { return { async createDM() { return { id: 'dm' }; } }; } } };
  return { client, channel, sent, history };
}

export function interaction(user, customId, options = {}, type = 'button') {
  return {
    guildId: GUILD, user: { id: user.userId, bot: false }, customId, deferred: false, replies: [],
    commandName:type==='chat'?'gon':undefined,options:{getSubcommandGroup:()=>null,getSubcommand:()=>customId},channelId:'100000000000022',
    inGuild: () => true, isChatInputCommand: () => type==='chat', isButton: () => type==='button', isModalSubmit: () => type==='modal',isAnySelectMenu:()=>type==='select',
    values:options.values||[],
    fields:{getTextInputValue:name=>options[name]||'',getUploadedFiles:()=>null},
    async showModal(value) {this.modal=value;this.replied=true;},
    async deferReply(options) { this.deferOptions = options; this.deferred = true; },
    async deferUpdate() {this.updated=true;this.deferred=true;},
    async editReply(options) { this.replies.push(options); },
    async reply(options) {this.replies.push(options);this.replied=true;},
  };
}

test('실제 알림 어댑터는 승인·공개 화면에 상품 원문을 넣지 않고 멘션 대상을 제한한다', async t => {
  const f = fixture(t), c = clientFixture(), eid = await f.event({ start: false });
  const transport = new DiscordTransport(c.client, f.store, f.encryption);
  f.engine.configure(GUILD, OWNER, 'mention_roles', ['100000000000030']);
  f.engine.setPrize(GUILD, HOST, eid, 1, content('DO-NOT-LEAK-PRIZE-SECRET'));
  const event = f.store.event(eid);
  await transport.sendNotification({ id: `application:${eid}`, kind: 'application', ref_id: eid }, event);
  assert.equal(JSON.stringify(c.sent[0]).includes('DO-NOT-LEAK'), false);
  assert.deepEqual(c.sent[0].allowedMentions, { parse: [], users: [], roles: [] });
  f.store.run("UPDATE events SET status='STARTING',ends_at=? WHERE id=?", Date.now() + 60_000, eid);
  await transport.sendNotification({ id: `start:${eid}`, kind: 'start', ref_id: eid }, f.store.event(eid));
  assert.equal(JSON.stringify(c.sent[1]).includes('DO-NOT-LEAK'), false);
  assert.deepEqual(c.sent[1].allowedMentions, { parse: [], users: [], roles: [] });
  assert.equal(c.sent[1].flags,MessageFlags.IsComponentsV2);
  assert.equal(c.sent[1].embeds,undefined);
  assert.equal(JSON.stringify(c.sent[1]).split(`<@${HOST.userId}>`).length-1,1);
  assert.equal(c.sent[1].enforceNonce, true);
});

test('공지 채널 첫 게시부터 참여 버튼이 켜지고 통계 첨부 재시도에도 유지된다',async t=>{
  const f=fixture(t),c=clientFixture(f.now),eid=await f.event({start:false});
  const transport=new DiscordTransport(c.client,f.store,f.encryption);
  t.after(()=>transport.stats.close());
  c.channel.type=ChannelType.GuildAnnouncement;
  f.engine.submit(GUILD,HOST,eid);
  await f.engine.tick();
  f.engine.approveEvent(GUILD,MANAGER,eid);
  f.store.run('UPDATE events SET ends_at=? WHERE id=?',f.now()+60000,eid);
  const job=f.store.get("SELECT * FROM jobs WHERE kind='start' AND ref_id=?",eid),send=c.channel.send;
  const firstAttempts=[];
  c.channel.send=async body=>{
    assert.equal(f.store.event(eid).status,'STARTING');
    const children=body.components[0].toJSON().components;
    assert.match(children[0].content,/참여 진행 중/);
    assert.ok(children.some(component=>component.content?.includes('참여 마감** · 게시 후 1분')));
    assert.equal(children[0].content.includes('시작 게시 대기'),false);
    assert.deepEqual(children.at(-1).components.map(b=>b.disabled),[false,false,false]);
    firstAttempts.push(Boolean(body.files?.length));
    if(body.files?.length)throw Object.assign(Error('upload failed'),{status:413});
    return send(body);
  };
  assert.throws(()=>f.engine.join(GUILD,HOST,eid),/게시를 마무리/);
  const message=await transport.sendNotification(job,f.store.event(eid));
  assert.deepEqual(firstAttempts,[true,false]);
  f.engine.finishJob(job,message);
  const i=interaction(HOST,`join:${eid}`);i.channel=c.channel;
  await handler(f.engine,f.transport)(i);
  assert.equal(f.store.get('SELECT count(*) n FROM entries WHERE event_id=?',eid).n,1);
  assert.match(i.replies[0].content,/참여했어요/);
});

test('새 공개 카드는 자동 역할을 멘션하지 않고 기존 알림 카드는 그대로 갱신한다',async t=>{
  const f=fixture(t),c=clientFixture(),eid=await f.event({start:false});
  const transport=new DiscordTransport(c.client,f.store,f.encryption);
  t.after(()=>transport.stats.close());
  const bodyRole='100000000000030',codeRole='100000000000031',extraRole='100000000000032',manualRole='100000000000033';
  const description=`5레벨 이상 참여 가능\n<@&${bodyRole}> <@&${manualRole}>\n\n\`\`\`\n<@&${codeRole}>\n\`\`\``;
  f.engine.configure(GUILD,OWNER,'mention_roles',[bodyRole,codeRole,extraRole]);
  f.store.run("UPDATE events SET status='STARTING',description=?,ends_at=? WHERE id=?",description,f.now()+60000,eid);
  const message=await transport.sendNotification({id:`start:${eid}`,kind:'start',ref_id:eid},f.store.event(eid));
  const checkLayout=body=>{
    const [alert,card]=body.components.map(c=>c.toJSON());
    assert.equal(alert.type,10);assert.equal(card.type,17);
    assert.equal(alert.content,`<@&${bodyRole}> <@&${codeRole}> <@&${extraRole}>`);
    const inner=card.components.filter(c=>c.type===10).map(c=>c.content).join('\n');
    assert.doesNotMatch(inner,new RegExp(`<@&${bodyRole}>|<@&${extraRole}>`));
    assert.ok(inner.includes(`5레벨 이상 참여 가능\n<@&${manualRole}>`));
    assert.ok(inner.includes(`\`\`\`\n<@&${codeRole}>\n\`\`\``));
  };
  assert.deepEqual(message.components.map(component=>component.type),[17]);
  const inner=message.components[0].components.filter(component=>component.type===10).map(component=>component.content).join('\n');
  assert.ok(inner.includes(`5레벨 이상 참여 가능\n<@&${manualRole}>`));
  assert.ok(inner.includes(`\`\`\`\n<@&${codeRole}>\n\`\`\``));
  assert.doesNotMatch(inner,new RegExp(`<@&${bodyRole}>|<@&${extraRole}>`));
  assert.deepEqual(c.sent[0].allowedMentions,{parse:[],users:[],roles:[]});
  f.store.run("INSERT INTO jobs(id,kind,ref_id,status,created_at,channel_id) VALUES (?,'start',?,'DONE',?,'channel')",`start:${eid}`,eid,f.now());
  f.store.run("UPDATE events SET status='RUNNING',public_message_id=? WHERE id=?",message.id,eid);
  const [previousAlert,previousCard]=transport.publicEvent(f.store.event(eid),[bodyRole,codeRole,extraRole]).components.map(component=>component.toJSON());
  message.components=[{...previousCard,components:[previousAlert,...previousCard.components]}];
  f.engine.configure(GUILD,OWNER,'mention_roles',[]);
  await transport.updateEvent(f.store.event(eid),{textOnly:true});
  checkLayout(c.channel.lastEdit);
  assert.deepEqual(c.channel.lastEdit.allowedMentions,{parse:[],users:[HOST.userId]});
});

test('참여·취소와 역할 해제 후 응답이 거절돼도 오류 안내를 돌려준다',async t=>{
  const f=fixture(t),eid=await f.event();
  const handle=handler(f.engine,f.transport),errors=[];
  t.mock.method(console,'error',message=>errors.push(message));
  for(const i of [interaction(HOST,`join:${eid}`),interaction(HOST,`leave:${eid}`),interaction(MANAGER,'ui:roleset:condition_roles',{values:[]},'select')]){
    const edit=i.editReply;let attempts=0;
    i.editReply=async value=>{if(++attempts===1)throw Object.assign(Error('reply rejected'),{code:50035});return edit.call(i,value);};
    await handle(i);
    assert.equal(attempts,2);assert.match(i.replies[0].content,/처리 중 오류/);
  }
  assert.equal(errors.length,3);
  assert.equal(f.store.get('SELECT count(*) n FROM entries WHERE event_id=?',eid).n,0);
});

test('상품 이미지는 독립적인 DM 첨부로 업로드하고 nonce·지급 번호로 기존 전송을 찾는다', async t => {
  const f = fixture(t), c = clientFixture(), eid = await f.event({ start: false });
  const transport = new DiscordTransport(c.client, f.store, f.encryption);
  const claim = { id: 'claim-one', slot: 1, delivery_nonce: 'fixednonce', dm_channel_id: 'dm', send_started: Date.now() };
  const bytes = Buffer.from([137,80,78,71,13,10,26,10]);
  const payload = { text: 'DM-ONLY', images: [{ ext: 'png', data: bytes.toString('base64') }] };
  const message = await transport.sendPrize('dm', f.store.event(eid), claim, payload);
  assert.deepEqual(c.sent[0].files[0].attachment, bytes);
  assert.equal(c.sent[0].files[0].name, 'prize-1.png');
  assert.equal(c.sent[0].nonce, 'fixednonce');
  assert.deepEqual(c.sent[0].allowedMentions, { parse: [] });
  assert.equal((await transport.findPrize(claim)).id, message.id);
  assert.equal(await transport.findPrize({ ...claim, id: 'other', delivery_nonce: 'other' }), null);
});

test('당첨·마감 알림은 설정 채널이 바뀌어도 원본 이벤트 채널에서 원본에 답장하고 답장 멘션은 하지 않는다',async t=>{
  const f=fixture(t),c=clientFixture(),eid=await f.event({start:false}),transport=new DiscordTransport(c.client,f.store,f.encryption),fetched=[];
  f.store.run("INSERT INTO jobs(id,kind,ref_id,status,created_at,channel_id) VALUES (?,'start',?,'DONE',?,'original-channel')",`start:${eid}`,eid,Date.now());
  f.store.run("UPDATE events SET public_message_id='original-message' WHERE id=?",eid);
  f.engine.configure(GUILD,OWNER,'event_channel','100000000000099');
  c.client.channels.fetch=async id=>{fetched.push(id);return c.channel;};
  const event=f.store.event(eid),claim={id:'winner-one',slot:1,user_id:HOST.userId};
  for(const kind of ['winner','closed'])await transport.sendNotification({id:`${kind}:${eid}`,kind,ref_id:kind==='winner'?claim.id:eid},event,claim);
  assert.deepEqual(fetched,['original-channel','original-channel']);
  for(const data of c.sent){assert.deepEqual(data.reply,{messageReference:'original-message',failIfNotExists:false});assert.equal(data.allowedMentions.repliedUser,false);assert.equal(data.enforceNonce,true);}
  assert.deepEqual(c.sent[0].allowedMentions.users,[HOST.userId]);assert.deepEqual(c.sent[1].allowedMentions.users,[]);
});

test('원본이 없는 미게시 이벤트의 마감은 잘못된 답장 대상을 만들지 않는다',async t=>{
  const f=fixture(t),c=clientFixture(),eid=await f.event({start:false}),transport=new DiscordTransport(c.client,f.store,f.encryption);
  await transport.sendNotification({id:`closed:${eid}`,kind:'closed',ref_id:eid},f.store.event(eid));assert.equal(c.sent[0].reply,undefined);
});

test('전송 호출 전 실패와 Discord 거절은 확정 실패, 호출 후 타임아웃은 결과 불명으로 구분한다', async t => {
  const f = fixture(t), eid = await f.event({ start: false }), event = f.store.event(eid);
  const c = clientFixture(), transport = new DiscordTransport(c.client, f.store, f.encryption);
  c.client.channels.fetch = async () => { throw new Error('network before send'); };
  await assert.rejects(transport.sendPrize('dm', event, { id: 'c', slot: 1 }, content()), e => e.definite === true);
  c.client.channels.fetch = async () => c.channel;
  c.channel.send = async () => { throw Object.assign(new Error('rejected'), { status: 403 }); };
  await assert.rejects(transport.sendPrize('dm', event, { id: 'c', slot: 1 }, content()), e => e.definite === true);
  c.channel.send = async () => { throw new Error('timeout after send'); };
  await assert.rejects(transport.sendPrize('dm', event, { id: 'c', slot: 1 }, content()), e => !e.definite);
});

test('인증 자료 UI는 주최자에게만 ephemeral로 표시하며 관리자 조회는 첨부를 반환하지 않는다', async t => {
  const f = fixture(t), user = actor(4), eid = await f.event({ proof: true, participants: [user] });
  f.advance(60_001); await f.engine.tick();
  const [claim] = f.claims(eid);
  await f.engine.startClaim(GUILD, user, claim.id);
  f.engine.submitProof(GUILD, user, claim.id, { text: 'PRIVATE-PROOF', images: [{ ext: 'png', data: 'aW1hZ2U=' }] });
  const handle = handler(f.engine, f.transport);
  const denied = interaction(MANAGER, `pview:${claim.id}`);
  await handle(denied);
  assert.equal(denied.replies[0].flags, MessageFlags.Ephemeral);
  assert.equal(denied.replies[0].files, undefined);
  assert.equal(JSON.stringify(denied.replies).includes('PRIVATE-PROOF'), false);
  const allowed = interaction(HOST, `pview:${claim.id}`);
  await handle(allowed);
  assert.equal(allowed.deferOptions.flags, MessageFlags.Ephemeral);
  assert.ok(JSON.stringify(allowed.replies[0]).includes('PRIVATE-PROOF'));
  assert.equal(allowed.replies[0].files.length, 1);
  assert.ok(allowed.replies[0].components[0].toJSON().components[1].custom_id.endsWith(':1'));
});

test('인증 입력창은 텍스트만으로도 예약·검수 전환을 완료하고 비공개로 응답한다', async t => {
  const f = fixture(t), user = actor(4), eid = await f.event({ proof: true, participants: [user] });
  f.advance(60_001); await f.engine.tick();
  const [claim] = f.claims(eid);
  await f.engine.startClaim(GUILD, user, claim.id);
  const i = interaction(user, `form:proof:${claim.id}`, {text:'텍스트 인증 내용'},'modal');
  await handler(f.engine, f.transport)(i);
  assert.equal(i.deferOptions.flags, MessageFlags.Ephemeral);
  assert.equal(f.store.claim(claim.id).status, 'REVIEW');
  assert.equal(f.store.claim(claim.id).upload_token, null);
  assert.ok(!JSON.stringify(i.replies).includes('텍스트 인증 내용'));
});

test('역할 후보 조회는 등록된 ID만 반환하고 삭제된 역할과 everyone은 제외한다',async t=>{
  const f=fixture(t),roles=new Collection([['role-1',{id:'role-1',name:'지하 1층 입장권'}],['role-2',{id:'role-2',name:'지하 2층 입장권'}],['unregistered',{id:'unregistered',name:'지하 100층 입장권'}],[GUILD,{id:GUILD,name:'everyone'}]]);
  const client={guilds:{async fetch(){return{roles:{async fetch(){return roles;}}};}}};
  const transport=new DiscordTransport(client,f.store,f.encryption);
  assert.deepEqual(await transport.roles(GUILD,['role-1','role-2','deleted',GUILD]),[{id:'role-1',name:'지하 1층 입장권'},{id:'role-2',name:'지하 2층 입장권'}]);
  assert.deepEqual(await transport.roles(GUILD,[]),[]);
});

test('기존 공개 이벤트는 같은 메시지에서 임베드를 제거하고 주최자 한 번·알림 역할만 표시한다',async t=>{
  const f=fixture(t),c=clientFixture(),eid=await f.event({start:false}),event=f.store.event(eid);
  f.store.run("INSERT INTO jobs(id,kind,ref_id,status,created_at,channel_id) VALUES (?,'start',?,'DONE',?,'channel')",`start:${eid}`,eid,Date.now());
  c.history.set('old',{id:'old',content:`<@${HOST.userId}> <@&100000000000030>`,author:c.client.user,embeds:[],components:[]});
  f.store.run("UPDATE events SET public_message_id='old',status='RUNNING' WHERE id=?",eid);
  await new DiscordTransport(c.client,f.store,f.encryption).updateEvent({...event,public_message_id:'old'});
  assert.equal(c.channel.lastEdit.flags,MessageFlags.IsComponentsV2);assert.deepEqual(c.channel.lastEdit.embeds,[]);assert.equal(c.channel.lastEdit.content,null);
  const body=JSON.stringify(c.channel.lastEdit.components);assert.equal(body.split(`<@${HOST.userId}>`).length-1,1);assert.ok(body.includes('<@&100000000000030>'));
  assert.deepEqual(c.channel.lastEdit.allowedMentions,{parse:[],users:[HOST.userId]});
});
