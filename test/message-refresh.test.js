import test from 'node:test';
import assert from 'node:assert/strict';
import { ButtonStyle,Collection,MessageFlags,MessageFlagsBitField } from 'discord.js';
import { fixture,actor,interaction,GUILD,OTHER_GUILD,HOST,MANAGER,OWNER } from './helpers.js';
import { DiscordTransport,confirmPublicNotice,deadline } from '../src/discord-transport.js';
import { handler } from '../src/interactions.js';
import { commands } from '../src/commands.js';

const json=body=>JSON.parse(JSON.stringify(body));
function discord(f,{snowflakes=false}={}) {
  const history=new Collection(),sent=[],edits=[],fetched=[];
  let seq=0,unknown=false,editError=null;
  const channel={async send(body){const data=json(body);seq++;const message={...data,id:snowflakes?String(100000000000100+seq):`msg-${seq}`,channelId:snowflakes?'100000000000020':'original-channel',author:{id:'bot'},createdTimestamp:f.now()};history.set(message.id,message);sent.push(message);if(unknown){unknown=false;throw new Error('timeout after send');}return message;},
    messages:{async fetch(id){if(typeof id!=='string')return history;const value=history.get(id);if(!value)throw Object.assign(new Error('deleted'),{code:10008});return value;},async edit(id,body){if(editError)throw editError;edits.push({id,...json(body)});Object.assign(history.get(id),json(body));}}};
  const migrations=[];
  const client={user:{id:'bot'},channels:{async fetch(id){fetched.push(id);return channel;}},users:{async fetch(){return {async createDM(){return {id:'dm'};}};}},
    rest:{async patch(url,{body}){
      migrations.push({url,body});
      const {allowed_mentions,...data}=body;
      await channel.messages.edit(url.split('/').at(-1),{...data,allowedMentions:{parse:allowed_mentions.parse,repliedUser:allowed_mentions.replied_user}});
    }}};

  const transport=new DiscordTransport(client,f.store,f.encryption);
  f.engine.transport=transport;
  return {transport,history,sent,edits,fetched,migrations,unknown(){unknown=true;},editError(value){editError=value;}};
}
const nodes=components=>(components||[]).flatMap(c=>[c,...nodes(c.components)]);
const ids=body=>nodes(body.components).map(c=>c.custom_id).filter(Boolean);
const winnerNotice=(c,id)=>c.sent.find(m=>nodes(m.components).some(node=>node.content===`-# job:winner:${id}`));
const noticeText=m=>nodes(m?.components).map(n=>n.content).filter(Boolean).join('\n');
const winnerButton=(m,id)=>nodes(m.components).find(n=>n.custom_id===`claim:${id}`);

async function groupedWinners(t,{winners=4,entrants=winners+1,proof=false,unknown=false,mixed=false}={}) {
  const f=fixture(t);
  const users=Array.from({length:entrants},(_,index)=>actor(index+4));
  const eid=await f.event({winners,proof,start:false});
  if(mixed){
    f.engine.setDeliveryMode(GUILD,HOST,eid,1,true);
    f.engine.setProductInfo(GUILD,HOST,eid,2,'비밀 상품 이름',false);
  }
  f.engine.submit(GUILD,HOST,eid);
  await f.engine.tick();
  f.engine.approveEvent(GUILD,MANAGER,eid);
  await f.engine.tick();
  f.store.run('UPDATE jobs SET channel_id=? WHERE id=?','100000000000020',`start:${eid}`);
  for(const user of users){f.add(user);f.engine.join(GUILD,user,eid);}
  const c=discord(f,{snowflakes:true});
  c.transport.member=f.transport.member.bind(f.transport);
  await f.engine.processJobs();
  if(unknown)c.unknown();
  f.advance(60_001);
  await f.engine.tick();
  const notice=c.sent.find(message=>ids(message).includes(`claimlist:${eid}`));
  assert.ok(notice);
  const press=(user,source=notice)=>Object.assign(interaction(user,ids(source)[0]),{
    channelId:source.channelId,client:{user:{id:'bot'}},message:{...source,flags:new MessageFlagsBitField(source.flags)},
  });
  return {f,c,eid,notice,press};
}

test('상품 4개는 당첨자 4명만 멘션하는 원본 답장과 공용 수령 버튼으로 게시한다',async t=>{
  const {f,c,eid,notice,press}=await groupedWinners(t,{mixed:true});
  const claims=f.claims(eid).sort((a,b)=>a.slot-b.slot);
  assert.equal(claims.length,4);
  assert.deepEqual(notice.allowedMentions,{parse:[],users:claims.map(claim=>claim.user_id),repliedUser:false});
  assert.equal(notice.reply.messageReference,f.store.event(eid).public_message_id);
  assert.deepEqual(ids(notice),[`claimlist:${eid}`]);
  assert.match(noticeText(notice),/1번 · 상품 1\*\* · 실물/);
  assert.match(noticeText(notice),/2번 · 비공개 상품/);
  assert.doesNotMatch(noticeText(notice),/비밀 상품 이름/);
  assert.ok(claims.every(claim=>claim.claim_deadline===f.now()+60_000));
  assert.equal(f.engine.lookup(GUILD,MANAGER,`job:winnerList:${eid}`).event.id,eid);

  const handle=handler(f.engine,c.transport);
  const outsider=press(HOST);await handle(outsider);
  assert.match(outsider.replies[0].content,/당첨자만/);
  const owner=f.members.get(claims[0].user_id);
  const forged=press(owner,{...notice,id:'100000000000999'});await handle(forged);
  assert.match(forged.replies[0].content,/원래 당첨 안내/);
  assert.equal(f.store.claim(claims[0].id).status,'CLAIMABLE');
  await handle(press(owner));await handle(press(owner));
  await f.engine.processJobs();await f.engine.processJobs();
  assert.equal(f.store.claim(claims[0].id).status,'DELIVERED');
  assert.ok(claims.slice(1).every(claim=>f.store.claim(claim.id).status==='CLAIMABLE'));
  assert.match(noticeText(notice),/실물 연락 안내 완료/);
  assert.equal(c.sent.filter(message=>message.embeds?.some(embed=>embed.footer?.text===`giveaway-delivery:${claims[0].id}`)).length,1);
  assert.equal(c.sent.filter(message=>ids(message).includes(`claimlist:${eid}`)).length,1);
});

test('공용 수령 버튼은 본인의 인증 입력창을 열고 다른 당첨은 그대로 유지한다',async t=>{
  const {f,c,eid,press}=await groupedWinners(t,{winners:2,proof:true});
  const [winner,other]=f.claims(eid);
  const attempt=press(f.members.get(winner.user_id));
  await handler(f.engine,c.transport)(attempt);
  assert.equal(attempt.modal.toJSON().custom_id,`form:proof:${winner.id}:0`);
  assert.equal(f.store.claim(winner.id).status,'SUBMITTING');
  assert.equal(f.store.claim(other.id).status,'CLAIMABLE');
});

test('기한이 지난 당첨은 서버가 수령을 막고 재추첨 대상에게만 통합 안내에 답장으로 알린다',async t=>{
  const {f,c,eid,notice,press}=await groupedWinners(t,{winners:2});
  const before=f.claims(eid);
  f.advance(before[0].claim_deadline-f.now());
  const old=press(f.members.get(before[0].user_id));await handler(f.engine,c.transport)(old);
  assert.match(old.replies[0].content,/수령 기한이 지났어요/);
  await f.engine.tick();
  const replacement=f.claims(eid).find(claim=>!before.some(previous=>previous.id===claim.id));
  assert.ok(replacement);
  const pings=c.sent.filter(message=>message.content?.includes('job:winnerPing:'));
  assert.equal(pings.length,1);
  assert.deepEqual(pings[0].allowedMentions,{parse:[],users:[replacement.user_id],repliedUser:false});
  assert.equal(pings[0].reply.messageReference,notice.id);
  await f.engine.processJobs();
  assert.equal(f.store.claim(replacement.id).claim_deadline,f.now()+60_000);
  assert.equal(f.engine.lookup(GUILD,MANAGER,`job:winnerPing:${replacement.id}`).claim.id,replacement.id);
  assert.match(noticeText(notice),/재추첨 당첨 · 수령 대기/);
  assert.match(noticeText(notice),/수령 기한 만료 · 재추첨 후보 없음/);
  assert.equal(c.sent.filter(message=>ids(message).includes(`claimlist:${eid}`)).length,1);
});

for(const lost of [false,true]){
  test(`같이 만료된 상품은 답장 하나에 이전·신규 당첨자를 표시하고 새 당첨자만 호출한다 (응답 유실 ${lost})`,async t=>{
    const {f,c,eid,notice}=await groupedWinners(t,{winners:4,entrants:8});
    await f.engine.processJobs();
    const old=f.claims(eid);
    f.advance(60_001);
    if(lost)c.unknown();
    await f.engine.tick();
    const pings=c.sent.filter(message=>message.content?.includes('job:winnerPing:'));
    assert.equal(pings.length,1);
    const [ping]=pings;
    const current=()=>f.claims(eid).filter(row=>row.status!=='EXPIRED').sort((a,b)=>a.slot-b.slot);
    assert.equal(current().length,4);
    assert.deepEqual(ping.allowedMentions,{parse:[],users:current().map(row=>row.user_id),repliedUser:false});
    assert.equal(ping.reply.messageReference,notice.id);
    assert.match(ping.content,/재추첨 안내 \(4명\)/);
    assert.match(ping.content,/수령 기한이 만료되어 재추첨했습니다/);
    for(const next of current()){
      const prior=old.find(row=>row.slot===next.slot);
      assert.ok(ping.content.includes(`**${next.slot}번 상품** · <@${prior.user_id}> → <@${next.user_id}>`));
    }
    if(lost){
      assert.ok(current().every(row=>row.claim_deadline===0));
      delete ping.nonce;
      f.engine.recover();
      f.advance(60_001);
      await f.engine.processJobs();
    }
    await f.engine.processJobs();
    assert.ok(current().every(row=>row.status==='CLAIMABLE'&&row.claim_deadline===f.now()+60_000));
    assert.ok(ping.content.includes(deadline(f.now()+60_000)));
    assert.equal(c.sent.filter(message=>message.content?.includes('job:winnerPing:')).length,1);
    assert.equal(f.store.all("SELECT id FROM jobs WHERE kind='winnerPing' AND message_id=? AND status='DONE'",ping.id).length,4);
  });
}

test('DM 실패 원인은 코드만 기록하고 재시도와 성공은 같은 검수 알림에 반영한다',async t=>{
  const {f,c,eid}=await groupedWinners(t,{winners:2,mixed:true});
  const winner=f.claims(eid).find(r=>r.slot===1);
  const user=f.members.get(winner.user_id);
  const send=c.transport.sendPrize.bind(c.transport);
  c.transport.sendPrize=async()=>{throw Object.assign(new Error('private-body'),{code:50007,definite:true});};
  await f.engine.startClaim(GUILD,user,winner.id);
  await f.engine.processJobs();
  const issues=()=>c.sent.filter(m=>m.embeds?.[0]?.footer?.text.startsWith('job:deliveryIssue:'));
  const [notice]=issues();
  assert.match(notice.embeds[0].description,/50007/);
  assert.doesNotMatch(JSON.stringify(notice),/private-body/);
  assert.equal(f.store.claim(winner.id).last_error,'DISCORD_50007');
  await f.engine.retry(GUILD,user,winner.id);
  await f.engine.processJobs();
  assert.match(notice.embeds[0].description,/재시도 · 1회/);
  c.transport.sendPrize=send;
  await f.engine.retry(GUILD,user,winner.id);
  await f.engine.processJobs();
  assert.equal(issues().length,1);
  assert.equal(notice.embeds[0].title,'실물 연락 안내 완료');
  assert.match(notice.embeds[0].description,/재시도 · 2회/);
  assert.equal(f.store.deliveryErrors(winner.id).total,2);
  assert.equal(f.store.claim(winner.id).last_error,null);
});

test('재추첨 답장의 공용 버튼은 새 당첨자별로 한 번만 지급하고 마지막 수령 후 비활성화한다',async t=>{
  const {f,c,eid,press}=await groupedWinners(t,{winners:2,entrants:4});
  const old=f.claims(eid);
  f.advance(60_001);
  await f.engine.tick();
  await f.engine.processJobs();
  const ping=c.sent.find(m=>m.content?.includes('job:winnerPing:'));
  const [a,b]=f.claims(eid).filter(m=>m.status==='CLAIMABLE');
  const button=()=>ping.components[0].components[0];
  assert.equal(button().label,'상품 수령하기');
  const handle=handler(f.engine,c.transport);
  const click=async(member,source=ping)=>{
    const i=press(f.members.get(member.user_id),source);
    await handle(i);
    return i.replies[0]?.content;
  };
  assert.match(await click(old[0]),/새 당첨자만/);
  assert.match(await click(a,{...ping,id:'100000000000999'}),/원래 재추첨 안내/);
  await click(a);await click(a);
  await f.engine.processJobs();
  assert.equal(f.store.claim(a.id).status,'DELIVERED');
  assert.equal(f.store.claim(b.id).status,'CLAIMABLE');
  assert.equal(button().disabled,false);
  await click(b);
  await f.engine.processJobs();await f.engine.processJobs();
  assert.equal(button().disabled,true);
  for(const claim of [a,b])assert.equal(c.sent.filter(m=>m.embeds?.some(e=>e.footer?.text===`giveaway-delivery:${claim.id}`)).length,1);
});

test('재추첨 답장에서 본인 인증을 열고 제출 시간이 끝나면 버튼을 닫는다',async t=>{
  const {f,c,eid,press}=await groupedWinners(t,{winners:2,proof:true});
  const [old,other]=f.claims(eid);
  await f.engine.reroll(GUILD,MANAGER,old.id);
  await f.engine.processJobs();
  const ping=c.sent.find(m=>m.content?.includes('job:winnerPing:'));
  const next=f.claims(eid).find(m=>m.id!==other.id&&m.id!==old.id);
  const handle=handler(f.engine,c.transport);
  const wrong=press(f.members.get(other.user_id),ping);await handle(wrong);
  assert.match(wrong.replies[0].content,/새 당첨자만/);
  const attempt=press(f.members.get(next.user_id),ping);await handle(attempt);
  assert.equal(attempt.modal.toJSON().custom_id,`form:proof:${next.id}:0`);
  f.advance(300_001);
  await f.engine.tick();await f.engine.processJobs();
  assert.equal(ping.components[0].components[0].disabled,true);
});

test('재추첨 멘션의 응답이 유실되면 원본을 찾아 새 당첨자의 기한만 시작한다',async t=>{
  const {f,c,eid,notice}=await groupedWinners(t,{winners:2});
  await f.engine.processJobs();
  const [old,other]=f.claims(eid);
  await f.engine.reroll(GUILD,MANAGER,old.id);
  c.unknown();
  await f.engine.processJobs();
  const replacement=f.claims(eid).find(claim=>claim.slot===old.slot&&claim.id!==old.id);
  const ping=c.sent.find(message=>message.content?.endsWith(`job:winnerPing:${replacement.id}`));
  assert.ok(ping);
  assert.match(ping.content,/관리자 요청/);
  delete ping.nonce;
  assert.equal(f.store.claim(replacement.id).claim_deadline,0);
  f.engine.recover();
  f.advance(60_001);await f.engine.processJobs();await f.engine.processJobs();
  assert.equal(f.store.claim(replacement.id).claim_deadline,f.now()+60_000);
  assert.equal(f.store.claim(other.id).claim_deadline,other.claim_deadline);
  assert.equal(f.store.winnerList(eid).message_id,notice.id);
  assert.equal(c.sent.filter(message=>message.content?.endsWith(`job:winnerPing:${replacement.id}`)).length,1);
});

test('재시작으로 지급 결과 확인이 필요해지면 통합 안내에도 전달 상태를 갱신한다',async t=>{
  const {f,eid,notice}=await groupedWinners(t,{winners:2});
  await f.engine.processJobs();
  const [claim]=f.claims(eid);
  f.store.run("UPDATE claims SET status='SENDING' WHERE id=?",claim.id);
  f.engine.recover();await f.engine.processJobs();
  assert.equal(f.store.claim(claim.id).status,'DELIVERY_UNKNOWN');
  assert.match(noticeText(notice),/전송 결과 확인 필요/);
});

for(const confirmation of ['click','history']){
  test(`통합 당첨 안내 응답이 유실되어도 ${confirmation} 확인으로 원본만 확정한다`,async t=>{
    const {f,c,eid,notice,press}=await groupedWinners(t,{winners:2,unknown:true,proof:true});
    const [first,second]=f.claims(eid);
    assert.equal(f.store.winnerList(eid).status,'UNKNOWN');
    assert.equal(first.claim_deadline,0);
    assert.equal(second.claim_deadline,0);
    delete notice.nonce;
    if(confirmation==='click'){
      const wrong={...notice,author:{id:'other'}};
      assert.equal(Boolean(confirmPublicNotice(f.engine,GUILD,'bot',wrong)),false);
      assert.equal(Boolean(confirmPublicNotice(f.engine,OTHER_GUILD,'bot',notice)),false);
      const click=press(f.members.get(first.user_id));await handler(f.engine,c.transport)(click);
      assert.equal(f.store.claim(first.id).status,'SUBMITTING');
    }else{
      f.engine.recover();
      f.advance(60_001);await f.engine.processJobs();
      assert.equal(f.store.claim(first.id).status,'CLAIMABLE');
    }
    assert.equal(f.store.claim(second.id).claim_deadline,f.now()+60_000);
    assert.equal(f.store.winnerList(eid).message_id,notice.id);
    await f.engine.processJobs();
    assert.equal(c.sent.filter(message=>ids(message).includes(`claimlist:${eid}`)).length,1);
  });
}

test('당첨자 100명도 Discord 한도 내에서 한 메시지에 전원 표시한다',async t=>{
  const {f,eid,notice}=await groupedWinners(t,{winners:100,entrants:100});
  assert.equal(notice.allowedMentions.users.length,100);
  assert.equal(new Set(notice.allowedMentions.users).size,100);
  assert.ok(noticeText(notice).length<=4000);
  assert.ok(nodes(notice.components).length<=40);
  assert.equal(f.claims(eid).filter(claim=>claim.status==='CLAIMABLE').length,100);
});
async function pending(f,c) {const eid=await f.event({start:false});f.engine.submit(GUILD,HOST,eid);await f.engine.processJobs();return {eid,request:f.store.get("SELECT * FROM jobs WHERE kind='application' AND ref_id=?",eid)};}

for(const lostResponse of [false,true]){
  test(`당첨 원본의 수령 기한은 DB 확정 시각과 일치한다 (전송 응답 유실 ${lostResponse})`,async t=>{
    const f=fixture(t),user=actor(4),eid=await f.event({participants:[user]});
    f.store.run('UPDATE events SET title=? WHERE id=?','Green\r\nRunner',eid);
    const c=discord(f);
    c.transport.member=f.transport.member.bind(f.transport);
    await f.engine.processJobs();
    if(lostResponse)c.unknown();
    f.advance(60_001);await f.engine.tick();
    const [claim]=f.claims(eid),marker=`job:winner:${claim.id}`;
    const original=winnerNotice(c,claim.id);
    assert.ok(original);assert.equal(original.flags,MessageFlags.IsComponentsV2);
    assert.match(noticeText(original),/## 당첨을 축하해요!\n-# Green Runner · 수령 대기/);
    assert.match(noticeText(original),/### 상품 1\n-# 1번 상품 · 디지털 · 개인 DM/);
    assert.match(noticeText(original),/게시 확인 후 1분 이내\n개인 DM으로 상품을 보내드려요\./);
    assert.doesNotMatch(noticeText(original),/\\n/);
    assert.doesNotMatch(noticeText(original),/당첨 번호:/);
    assert.equal(nodes(original.components).filter(n=>n.content===`-# ${marker}`).length,1);
    assert.equal(winnerButton(original,claim.id).label,'상품 수령하기');
    if(lostResponse){
      delete original.nonce; // Discord history can contain the card without a nonce.
      assert.equal(f.store.claim(claim.id).claim_deadline,0);
      f.advance(120_000);await f.engine.processJobs();
    }
    const stored=f.store.claim(claim.id).claim_deadline;
    assert.equal(stored,f.now()+60_000);
    if(lostResponse){
      c.editError(new Error('temporary edit failure'));await f.engine.processJobs();
      assert.equal(f.store.get('SELECT status FROM jobs WHERE id=?',`winnerDeadline:${claim.id}`).status,'PENDING');
      c.editError(null);f.advance(60_000);
      f.engine.recover();
    }else{
      // A pre-upgrade notice already has an estimated timestamp and no edit job.
      original.flags=0;
      original.content=`<@${claim.user_id}>`;
      original.embeds=[{footer:{text:marker},fields:[{name:'수령 기한',value:deadline(stored-60_000)}]}];
      original.components=[{type:1,components:[{type:2,custom_id:`claim:${claim.id}`,label:'수령',style:ButtonStyle.Success}]}];
      f.store.run('DELETE FROM jobs WHERE id=?',`winnerDeadline:${claim.id}`);
      f.engine.recover();
    }
    await f.engine.processJobs();
    assert.ok(noticeText(original).includes(deadline(stored)));assert.equal(f.store.claim(claim.id).claim_deadline,stored);
    assert.equal(original.flags,MessageFlags.IsComponentsV2);
    if(lostResponse)assert.equal(c.migrations.length,0);
    else{
      assert.equal(c.migrations.length,1);
      assert.equal(c.migrations[0].body.content,null);
      assert.deepEqual(c.migrations[0].body.embeds,[]);
      assert.deepEqual(c.migrations[0].body.allowed_mentions,{parse:[],replied_user:false});
    }
    assert.equal(c.sent.filter(message=>noticeText(message).includes(marker)).length,1);
    const edits=c.edits.filter(edit=>edit.id===original.id);
    assert.ok(edits.length);assert.ok(edits.every(edit=>JSON.stringify(edit.allowedMentions)==='{"parse":[],"repliedUser":false}'));
    assert.deepEqual(ids(original),[`claim:${claim.id}`]);
  });
}

test('승인 채널 원본에 대기·승인 상태, 처리자·시각과 공개 링크를 표시하고 처리 버튼을 제거한다',async t=>{
  const f=fixture(t),c=discord(f),{eid,request}=await pending(f,c),initial=c.history.get(request.message_id);
  assert.match(JSON.stringify(initial),/승인 대기/);assert.ok(ids(initial).includes(`eapprove:${eid}`));
  f.engine.approveEvent(GUILD,MANAGER,eid);await f.engine.tick();await f.engine.tick();
  const updated=c.history.get(request.message_id),text=JSON.stringify(updated);
  assert.match(text,/승인 완료/);assert.match(text,new RegExp(MANAGER.userId));assert.match(text,/처리 기록/);assert.match(text,/참여 진행 중/);assert.ok(updated.components[0].components.some(b=>b.url?.endsWith(f.store.event(eid).public_message_id)));
  assert.deepEqual(ids(updated),[`ui:manageevent:${eid}`]);assert.equal(c.sent.filter(m=>m.embeds?.[0]?.footer?.text===`job:application:${eid}`).length,1);assert.deepEqual(updated.allowedMentions,{parse:[],users:[],roles:[]});
  assert.doesNotMatch(text,/상품-.*-1|prize:/);
});

test('거절·취소도 승인 원본에 사유·처리자를 반영하고 다시 승인할 수 없다',async t=>{
  const f=fixture(t),c=discord(f),{eid,request}=await pending(f,c);
  f.engine.rejectEvent(GUILD,MANAGER,eid,'상품 설명 보완 필요');await f.engine.processJobs();
  let view=c.history.get(request.message_id);assert.match(JSON.stringify(view),/신청 반려/);assert.match(JSON.stringify(view),/상품 설명 보완 필요/);assert.deepEqual(ids(view),[`ui:manageevent:${eid}`]);assert.throws(()=>f.engine.approveEvent(GUILD,MANAGER,eid),/승인 대기/);
  const second=await pending(f,c);f.engine.cancel(GUILD,HOST,second.eid);await f.engine.processJobs();view=c.history.get(second.request.message_id);assert.match(JSON.stringify(view),/취소/);assert.match(JSON.stringify(view),new RegExp(HOST.userId));assert.equal(ids(view).some(id=>id.startsWith('eapprove:')),false);
});

test('편집 실패는 재시도하고 재시작 시 기존 처리 메시지를 갱신하며 삭제된 메시지를 재생성하지 않는다',async t=>{
  const f=fixture(t),c=discord(f),{eid,request}=await pending(f,c);
  c.editError(new Error('network'));f.engine.approveEvent(GUILD,MANAGER,eid);await f.engine.processJobs();assert.ok(f.store.get("SELECT id FROM jobs WHERE kind='applicationUpdate' AND status='PENDING' AND error_code='EDIT_RETRY'"));
  c.editError(null);f.advance(60001);f.engine.recover();await f.engine.processJobs();assert.match(JSON.stringify(c.history.get(request.message_id)),/승인 완료/);
  c.history.delete(request.message_id);const count=c.sent.length;f.engine.stopEvent(GUILD,MANAGER,eid);await f.engine.processJobs();assert.equal(c.sent.filter(m=>m.embeds?.[0]?.footer?.text===`job:application:${eid}`).length,1);assert.ok(f.store.get("SELECT id FROM jobs WHERE kind='applicationUpdate' AND error_code='MESSAGE_DELETED'"));assert.ok(c.sent.length>=count);
});

test('승인 요청 전송 결과 불명 직후 승인해도 원본을 찾아 처리 상태로 갱신한다',async t=>{
  const f=fixture(t),c=discord(f),eid=await f.event({start:false});f.engine.setNotices(HOST,false);f.engine.submit(GUILD,HOST,eid);c.unknown();await f.engine.processJobs();
  assert.equal(f.store.get('SELECT status FROM jobs WHERE id=?',`application:${eid}`).status,'UNKNOWN');f.engine.approveEvent(GUILD,MANAGER,eid);f.advance(60001);await f.engine.processJobs();await f.engine.processJobs();
  const job=f.store.get('SELECT * FROM jobs WHERE id=?',`application:${eid}`);assert.equal(job.status,'DONE');assert.match(JSON.stringify(c.history.get(job.message_id)),/승인 완료/);assert.equal(c.sent.filter(m=>m.embeds?.[0]?.footer?.text===`job:application:${eid}`).length,1);
});

test('gon bump는 초기설정·최신 관리자 권한을 확인하고 진행 중인 같은 서버만 중복 없이 예약한다',async t=>{
  const f=fixture(t),handle=handler(f.engine,f.transport);
  assert.ok(commands[0].toJSON().options.some(c=>c.name==='bump'));
  const notReady=interaction(MANAGER,'bump',{},'chat');await handle(notReady);assert.match(notReady.replies[0].content,/gon init/);
  f.store.run("INSERT INTO panels(guild_id,channel_id,message_id,state,updated_at) VALUES (?,?,?,'READY',?)",GUILD,'panel-channel','panel',f.now());
  const user=actor(4),eid=await f.event({participants:[user]}),before=f.store.event(eid),other=await f.event();f.store.guild(OTHER_GUILD);f.store.run('UPDATE events SET guild_id=? WHERE id=?',OTHER_GUILD,other);await f.event({start:false});
  const denied=interaction(HOST,'bump',{},'chat');await handle(denied);assert.match(denied.replies[0].content,/관리자만/);
  const allowed=interaction(MANAGER,'bump',{},'chat');await handle(allowed);assert.match(allowed.replies[0].content,/1개/);assert.deepEqual(f.engine.bumpEvents(GUILD,OWNER),{queued:0,pending:1});
  assert.deepEqual(f.store.event(eid),before);assert.equal(f.store.get('SELECT count(*) n FROM entries WHERE event_id=?',eid).n,1);assert.equal(f.store.get("SELECT count(*) n FROM jobs WHERE kind='bump'").n,1);
  f.add({...MANAGER,roles:[]});const removed=interaction(MANAGER,'bump',{},'chat');await handle(removed);assert.match(removed.replies[0].content,/관리자만/);
});

test('최신 재게시 후 참가·마감·상품을 유지하고 이전 글은 링크로 바꾸며 멘션을 재전송하지 않는다',async t=>{
  const f=fixture(t),c=discord(f),{eid}=await pending(f,c);f.engine.approveEvent(GUILD,MANAGER,eid);await f.engine.tick();await f.engine.tick();
  const user=actor(4);f.add(user);f.engine.join(GUILD,user,eid);const before=f.store.event(eid),secrets=f.store.all('SELECT * FROM prizes WHERE event_id=?',eid);
  f.engine.configure(GUILD,OWNER,'event_channel','new-setting-channel');f.engine.bumpEvents(GUILD,MANAGER);await f.engine.tick();await f.engine.tick();
  const after=f.store.event(eid),posted=c.history.get(after.public_message_id),old=c.history.get(before.public_message_id);
  assert.notEqual(after.public_message_id,before.public_message_id);for(const key of ['ends_at','started_at','status','winner_count'])assert.equal(after[key],before[key]);assert.deepEqual(f.store.all('SELECT * FROM prizes WHERE event_id=?',eid),secrets);assert.equal(f.store.get('SELECT count(*) n FROM entries WHERE event_id=?',eid).n,1);
  assert.deepEqual(posted.allowedMentions.parse,[]);assert.ok((posted.allowedMentions.users||[]).every(id=>id===HOST.userId));assert.equal((posted.allowedMentions.roles||[]).length,0);
  // The repost is sent without user mentions; only later card edits (which never ping) list the host.
  assert.ok(c.edits.filter(edit=>edit.id===after.public_message_id).every(edit=>!(edit.allowedMentions.roles||[]).length&&(edit.allowedMentions.users||[]).every(id=>id===HOST.userId)));assert.equal(posted.channelId,'original-channel');assert.match(JSON.stringify(old),/최신 이벤트 보기/);assert.match(JSON.stringify(old),new RegExp(after.public_message_id));assert.equal(ids(old).length,0);assert.ok(!c.fetched.includes('new-setting-channel'));
  const winner={id:'winner:fake',kind:'winner'};f.store.run("INSERT INTO claims(id,event_id,slot,user_id,claim_deadline,created_at,delivery_nonce) VALUES (?,?,1,?,?,?,?)",'fake',eid,user.userId,f.now()+60000,f.now(),'nonce');await c.transport.sendNotification(winner,after,f.store.claim('fake'));assert.equal(c.sent.at(-1).reply.messageReference,after.public_message_id);
});

test('이벤트 게시 후 별도 역할 알림을 한 번만 보내고 전송 응답 유실·재게시에서 다시 멘션하지 않는다',async t=>{
  const f=fixture(t),c=discord(f),eid=await f.event({start:false});
  const role='100000000000030',alertId=`startAlert:${eid}`;
  f.engine.setNotices(HOST,false);
  f.engine.configure(GUILD,OWNER,'mention_roles',[role]);
  f.engine.updateDraftDetails(GUILD,HOST,eid,{title:'테스트 상품',description:'테스트 설명',durationMinutes:5,claimMinutes:1,winners:1});
  f.engine.submit(GUILD,HOST,eid);
  await f.engine.processJobs();
  f.engine.approveEvent(GUILD,MANAGER,eid);
  await f.engine.processJobs();
  const event=f.store.event(eid),card=c.history.get(event.public_message_id);
  assert.equal(event.status,'RUNNING');
  assert.deepEqual(card.allowedMentions,{parse:[],users:[],roles:[]});
  assert.ok(c.sent.every(message=>!message.allowedMentions.roles?.length));
  assert.equal(f.store.get('SELECT status FROM jobs WHERE id=?',alertId).status,'PENDING');

  f.engine.configure(GUILD,OWNER,'event_channel','new-setting-channel');
  c.unknown();
  await f.engine.processJobs();
  const alerts=()=>c.sent.filter(message=>message.allowedMentions.roles?.includes(role));
  const [alert]=alerts();
  assert.equal(alerts().length,1);
  assert.deepEqual(alert.allowedMentions,{parse:[],roles:[role],users:[]});
  assert.equal(alert.channelId,card.channelId);
  assert.equal(alert.content,`<@&${role}>`);
  assert.equal(f.store.get('SELECT status FROM jobs WHERE id=?',alertId).status,'UNKNOWN');
  f.advance(60_001);
  await f.engine.processJobs();
  assert.equal(f.store.get('SELECT status FROM jobs WHERE id=?',alertId).status,'DONE');
  f.engine.bumpEvents(GUILD,MANAGER);
  await f.engine.processJobs();
  await f.engine.processJobs();
  assert.equal(alerts().length,1);
  assert.ok(!c.fetched.includes('new-setting-channel'));
});

test('재게시 전송 결과 불명·재시작은 동일 nonce 글만 찾아 연결하고 다시 보내지 않는다',async t=>{
  const f=fixture(t),c=discord(f),{eid}=await pending(f,c);f.engine.approveEvent(GUILD,MANAGER,eid);await f.engine.tick();await f.engine.tick();const old=f.store.event(eid).public_message_id;
  f.engine.bumpEvents(GUILD,MANAGER);c.unknown();await f.engine.processJobs();assert.equal(f.store.get("SELECT status FROM jobs WHERE kind='bump'").status,'UNKNOWN');const sent=c.sent.length;
  f.engine.recover();f.advance(60001);await f.engine.processJobs();await f.engine.processJobs();assert.equal(c.sent.length,sent);assert.notEqual(f.store.event(eid).public_message_id,old);assert.match(JSON.stringify(c.history.get(old)),/최신 이벤트 보기/);assert.equal(f.store.get("SELECT status FROM jobs WHERE kind='bump'").status,'DONE');
});

test('마감된 대기 재게시는 게시하지 않고 원본 편집은 봇 작성자만 허용한다',async t=>{
  const f=fixture(t),c=discord(f),{eid,request}=await pending(f,c);f.engine.approveEvent(GUILD,MANAGER,eid);await f.engine.tick();await f.engine.tick();
  f.engine.bumpEvents(GUILD,MANAGER);const sent=c.sent.length;f.advance(60001);await f.engine.processJobs();assert.equal(c.sent.length,sent);assert.equal(f.store.get("SELECT status FROM jobs WHERE kind='bump'").status,'DONE');
  c.history.get(request.message_id).author.id='someone-else';await assert.rejects(c.transport.updateApplication(f.store.event(eid)),/IDENTITY/);
});

async function winnerFixture(t,options={}) {
  const users=Array.from({length:options.users??2},(_,index)=>actor(index+30));
  const f=fixture(t),eid=await f.event({participants:users,proof:options.proof});
  const c=discord(f);
  c.transport.member=f.transport.member.bind(f.transport);
  await f.engine.processJobs();
  if(options.uncertain)c.unknown();
  f.advance(60_001);await f.engine.tick();
  const [claim]=f.claims(eid),notice=winnerNotice(c,claim.id);
  assert.ok(notice);
  return {f,c,eid,claim,notice,owner:f.members.get(claim.user_id)};
}

test('수령 기한이 지난 기존 버튼은 서버에서 차단하고 재추첨 결과만 원본과 새 당첨 안내로 표시한다',async t=>{
  const {f,c,eid,claim,notice,owner}=await winnerFixture(t);
  await f.engine.processJobs();
  assert.equal(winnerButton(notice,claim.id).disabled,false);
  const clock=f.store.claim(claim.id).claim_deadline;
  f.advance(clock-f.now());
  const action=interaction(owner,`claim:${claim.id}`);
  await handler(f.engine,c.transport)(action);
  assert.match(action.replies[0].content,/수령 기한이 지났어요/);
  assert.equal(f.store.claim(claim.id).status,'CLAIMABLE'); // no scheduler tick yet
  assert.equal(f.transport.sends,0);

  const rng=f.engine.rng;
  f.engine.rng=()=>{throw new Error('Temporary draw failure');};
  await f.engine.tick();
  const view=()=>noticeText(c.history.get(notice.id));
  assert.match(view(),/수령 기한 만료/);
  assert.match(view(),/재추첨 진행 중/);
  assert.equal(winnerButton(notice,claim.id).disabled,true);
  assert.equal(notice.components[1].accent_color,0x949ba4);
  assert.equal(f.store.get('SELECT status FROM jobs WHERE id=?',`expired:${claim.id}`).status,'DONE');
  assert.equal(f.claims(eid).length,1);
  assert.equal(c.sent.filter(m=>json(m).embeds?.some(e=>e.footer?.text===`job:expired:${claim.id}`)).length,0);

  f.engine.rng=rng;
  f.advance(5_000);await f.engine.tick();
  const replacement=f.claims(eid).find(current=>current.id!==claim.id);
  assert.ok(replacement);assert.notEqual(replacement.user_id,claim.user_id);
  assert.match(view(),/## 수령 기한 만료\n-# .+ · 재추첨 완료/);
  assert.doesNotMatch(view(),/\\n/);
  assert.doesNotMatch(view(),/재추첨 진행 중|당첨 번호:/);
  assert.equal(winnerButton(notice,claim.id).disabled,true);
  assert.ok(c.edits.filter(edit=>edit.id===notice.id).every(edit=>edit.allowedMentions.parse.length===0&&!edit.allowedMentions.users?.length));
  const newNotice=winnerNotice(c,replacement.id);
  assert.match(noticeText(newNotice),/재추첨 당첨/);
  assert.equal(winnerButton(newNotice,replacement.id).label,'상품 수령하기');
  assert.equal(winnerButton(newNotice,replacement.id).disabled,false);
  assert.deepEqual(newNotice.allowedMentions.users,[replacement.user_id]);
  assert.equal(newNotice.reply.messageReference,f.store.event(eid).public_message_id);
  assert.equal(newNotice.enforceNonce,true);
  assert.equal(f.engine.lookup(GUILD,owner,`job:winner:${claim.id}`).claim.id,claim.id);
  await f.engine.processJobs();
  assert.equal(c.sent.filter(m=>noticeText(m).includes('job:winner:')).length,2);
  assert.equal(f.store.claim(claim.id).status,'EXPIRED');
});

for(const deleted of [false,true]){
  test(deleted?'삭제된 당첨 원본은 새 알림으로 교체하지 않는다':'재추첨 후보가 없으면 당첨 원본에 종료 이유를 표시한다',async t=>{
    const {f,c,eid,claim,notice}=await winnerFixture(t,{users:1});
    await f.engine.processJobs();
    if(deleted)c.history.delete(notice.id);
    f.advance(f.store.claim(claim.id).claim_deadline-f.now());await f.engine.tick();
    const job=f.store.get('SELECT * FROM jobs WHERE id=?',`expired:${claim.id}`);
    assert.equal(f.store.event(eid).status,'COMPLETED');
    assert.equal(job.status,'DONE');
    if(deleted)assert.equal(job.error_code,'MESSAGE_DELETED');
    else{
      assert.match(noticeText(notice),/수령 기한 만료/);
      assert.match(noticeText(notice),/재추첨 후보 없음/);
      assert.equal(winnerButton(notice,claim.id).disabled,true);
    }
    assert.equal(c.sent.filter(m=>noticeText(m).includes('job:winner:')).length,1);
    assert.equal(c.sent.filter(m=>m.embeds?.some(e=>e.footer?.text===`job:expired:${claim.id}`)).length,0);
  });
}

test('DM 지급 후 원본을 완료로 바꾸고 이전 편집의 재시도가 수령 버튼을 다시 열지 않는다',async t=>{
  const {f,c,claim,notice,owner}=await winnerFixture(t,{users:1});
  c.editError(new Error('Temporary Discord edit failure'));
  await f.engine.processJobs();
  assert.equal(f.store.get('SELECT status FROM jobs WHERE id=?',`winnerDeadline:${claim.id}`).status,'PENDING');
  c.editError(null);
  await f.engine.startClaim(GUILD,owner,claim.id);
  assert.equal(f.store.claim(claim.id).status,'DELIVERED');
  await f.engine.processJobs();
  assert.match(noticeText(notice),/디지털 지급 완료/);
  assert.equal(winnerButton(notice,claim.id).disabled,true);
  f.advance(60_001);f.engine.recover();await f.engine.processJobs();
  assert.match(noticeText(notice),/디지털 지급 완료/);
  assert.equal(winnerButton(notice,claim.id).disabled,true);
  assert.equal(c.sent.filter(m=>m.embeds?.some(e=>e.footer?.text===`giveaway-delivery:${claim.id}`)).length,1);
});

test('발송 결과 불명인 당첨을 재추첨해도 뒤늦게 찾은 원본을 복구하고 수령 기한은 시작하지 않는다',async t=>{
  const {f,c,eid,claim,notice}=await winnerFixture(t,{users:1,uncertain:true});
  delete notice.nonce;
  assert.equal(f.store.claim(claim.id).status,'ANNOUNCING');
  await f.engine.reroll(GUILD,MANAGER,claim.id);
  f.advance(60_001);await f.engine.processJobs();await f.engine.processJobs();
  const job=f.store.get('SELECT * FROM jobs WHERE id=?',`winner:${claim.id}`);
  assert.equal(job.message_id,notice.id);
  assert.equal(f.store.claim(claim.id).claim_deadline,0);
  assert.equal(f.store.claim(claim.id).status,'EXPIRED');
  assert.match(noticeText(notice),/당첨 종료/);
  assert.match(noticeText(notice),/재추첨 후보 없음/);
  assert.equal(winnerButton(notice,claim.id).disabled,true);
  assert.equal(f.claims(eid).length,1);
  assert.equal(c.sent.filter(m=>noticeText(m).includes('job:winner:')).length,1);
});


test('V2 당첨 안내를 확인할 때 채널·작성자·식별자가 일치해야 수령을 열 수 있다',async t=>{
  const {f,c,eid,claim,notice}=await winnerFixture(t,{users:1,uncertain:true});
  const channelId='100000000000020',messageId='100000000000077';
  const gateway={...notice,id:messageId,channelId};
  f.store.run('UPDATE jobs SET channel_id=? WHERE id=?',channelId,`winner:${claim.id}`);
  assert.equal(Boolean(confirmPublicNotice(f.engine,GUILD,'bot',{...gateway,author:{id:'other'}})),false);
  assert.equal(Boolean(confirmPublicNotice(f.engine,GUILD,'bot',{...gateway,channelId:'100000000000098'})),false);
  assert.equal(Boolean(confirmPublicNotice(f.engine,OTHER_GUILD,'bot',gateway)),false);
  const impostor=json(gateway);impostor.components[1].components.at(-1).content='-# another notice';
  assert.equal(Boolean(confirmPublicNotice(f.engine,GUILD,'bot',impostor)),false);
  assert.equal(f.store.claim(claim.id).status,'ANNOUNCING');
  assert.equal(confirmPublicNotice(f.engine,GUILD,'bot',gateway),true);
  assert.equal(f.store.claim(claim.id).status,'CLAIMABLE');
  assert.equal(f.store.claim(claim.id).claim_deadline,f.now()+f.store.event(eid).claim_ms);
  assert.equal(Boolean(confirmPublicNotice(f.engine,GUILD,'bot',gateway)),false);
});

test('재추첨 대기 중 이벤트가 강제 종료되면 원본에 재추첨 종료를 표시한다',async t=>{
  const {f,c,eid,claim,notice}=await winnerFixture(t);
  await f.engine.processJobs();
  f.engine.rng=()=>{throw new Error('Temporary draw failure');};
  f.advance(f.store.claim(claim.id).claim_deadline-f.now());await f.engine.tick();
  assert.match(noticeText(notice),/재추첨 진행 중/);
  f.engine.stopEvent(GUILD,MANAGER,eid);
  await f.engine.processJobs();
  assert.match(noticeText(notice),/재추첨 종료/);
  assert.doesNotMatch(noticeText(notice),/재추첨 진행 중|재추첨 후보 없음/);
  assert.equal(winnerButton(notice,claim.id).disabled,true);
});

test('이전 줄바꿈으로 게시된 진행 중 당첨 안내는 재시작 후 원본만 한 번 수정한다',async t=>{
  const {f,c,claim,notice}=await winnerFixture(t);
  await f.engine.processJobs();
  for(const part of nodes(notice.components))if(part.content)part.content=part.content.replaceAll('\n','\\n');
  assert.match(noticeText(notice),/\\n-#/);
  f.store.queue('winnerUpdate',claim.id,f.now(),':layout-v1');
  f.store.run("UPDATE jobs SET status='DONE' WHERE id=?",`winnerUpdate:${claim.id}:layout-v1`);
  const edits=()=>c.edits.filter(edit=>edit.id===notice.id).length;
  const before=edits();
  f.engine.recover();await f.engine.processJobs();
  assert.equal(edits(),before+1);
  assert.match(noticeText(notice),/## 당첨을 축하해요!\n-# /);
  assert.doesNotMatch(noticeText(notice),/\\n/);
  f.engine.recover();await f.engine.processJobs();
  assert.equal(edits(),before+1);
  assert.equal(c.sent.filter(message=>noticeText(message).includes(`job:winner:${claim.id}`)).length,1);
});
