import test from 'node:test';
import assert from 'node:assert/strict';
import {Collection,MessageFlags,ContainerComponent} from 'discord.js';
import {fixture,actor,GUILD,HOST,MANAGER} from './helpers.js';
import {DiscordTransport} from '../src/discord-transport.js';
import {StatsCards,isStatsAttachment} from '../src/stats-card.js';

function discord(f,stats){
  const edits=[],message={id:null,author:{id:'bot'},content:'',components:[],attachments:new Collection()},channel={};let sequence=0,failImage=false;
  channel.messages={async fetch(id){assert.equal(id,message.id);return message;},async edit(id,body){
    if(failImage&&body.files?.length){failImage=false;throw Object.assign(Error('upload failed'),{status:413});}
    for(const c of body.components)assert.doesNotThrow(()=>c.toJSON());
    edits.push(body);message.components=body.components.map(c=>c.toJSON());
    const attachments=new Collection();for(const item of body.attachments||[])if(message.attachments.has(item.id))attachments.set(item.id,message.attachments.get(item.id));
    for(const file of body.files||[]){const id='file-'+(++sequence);attachments.set(id,{id,name:file.name});}
    message.attachments=attachments;return message;
  }};
  const transport=new DiscordTransport({user:{id:'bot'},channels:{async fetch(){return channel;}}},f.store,f.encryption,{stats});
  return {transport,channel,edits,message,setFailImage:()=>{failImage=true;}};
}
const gallery=body=>body.components.flatMap(c=>c.toJSON().components||[]).find(c=>c.type===12);
const contents=body=>JSON.stringify(body.components.map(c=>c.toJSON()));

test('기존 공개 메시지를 V2 이미지 카드로 편집하고 기타 첨부를 보존·통계 첨부를 교체한다',async t=>{
  const f=fixture(t),eid=await f.event(),cards=new StatsCards(),c=discord(f,cards);t.after(()=>cards.close());c.message.id=f.store.event(eid).public_message_id;
  c.message.attachments.set('keep',{id:'keep',name:'keep.txt'});await c.transport.updateEvent(f.store.event(eid));
  const first=c.edits[0];assert.equal(first.flags,MessageFlags.IsComponentsV2);assert.equal(first.embeds.length,0);assert.equal(first.files.length,1);assert.ok(gallery(first));assert.match(gallery(first).items[0].description,/참여 인원 0명/);assert.ok(c.message.attachments.has('keep'));
  const user=actor(10);f.add(user);f.engine.join(GUILD,user,eid);await c.transport.updateEvent(f.store.event(eid));
  assert.equal(c.message.attachments.size,2);assert.equal([...c.message.attachments.values()].filter(a=>isStatsAttachment(a.name)).length,1);assert.ok(c.message.attachments.has('keep'));
  const image=c.message.attachments.find(a=>isStatsAttachment(a.name)),renders=cards.snapshot().renders;
  f.store.run('UPDATE events SET ends_at=ends_at+1000 WHERE id=?',eid);await c.transport.updateEvent(f.store.event(eid));
  assert.equal(cards.snapshot().renders,renders);assert.equal(c.edits.at(-1).files,undefined);assert.ok(c.edits.at(-1).attachments.some(a=>a.id===image.id));
  const count=c.edits.length;await c.transport.updateEvent(f.store.event(eid));assert.equal(c.edits.length,count);assert.deepEqual(c.edits.at(-1).allowedMentions,{parse:[],users:[HOST.userId]});
});
test('렌더링·이미지 업로드 실패는 텍스트로 대체하고 같은 데이터도 정상화 시 이미지를 복구한다',async t=>{
  const f=fixture(t),eid=await f.event();let broken=true;
  const real=new StatsCards(),cards=new StatsCards({rasterize:async svg=>{if(broken)throw Error('temporary image failure');return real.rasterize(svg);}}),c=discord(f,cards);t.after(()=>{real.close();cards.close();});c.message.id=f.store.event(eid).public_message_id;
  const fallback=await c.transport.updateEvent(f.store.event(eid));assert.equal(fallback.retry,true);assert.equal(gallery(c.edits[0]),undefined);assert.match(contents(c.edits[0]),/당첨 예정 인원 1명 · 참여 인원 0명/);
  broken=false;await c.transport.updateEvent(f.store.event(eid));assert.ok(gallery(c.edits.at(-1)));
  const user=actor(10);f.add(user);f.engine.join(GUILD,user,eid);c.setFailImage();const upload=await c.transport.updateEvent(f.store.event(eid));assert.equal(upload.retry,true);assert.equal(gallery(c.edits.at(-1)),undefined);assert.equal([...c.message.attachments.values()].filter(a=>isStatsAttachment(a.name)).length,0);
  await c.transport.updateEvent(f.store.event(eid));assert.ok(gallery(c.edits.at(-1)));
});
test('이미지 렌더링 도중 바뀐 revision은 공용 메시지에 보내지 않는다',async t=>{
  const f=fixture(t),eid=await f.event();let release,current=true;
  const cards=new StatsCards({rasterize:()=>new Promise(resolve=>{release=()=>resolve(Buffer.alloc(1));})}),c=discord(f,cards);t.after(()=>cards.close());c.message.id=f.store.event(eid).public_message_id;
  const pending=c.transport.updateEvent(f.store.event(eid),{isCurrent:()=>current});while(!release)await new Promise(r=>setImmediate(r));current=false;release();assert.deepEqual(await pending,{stale:true});assert.equal(c.edits.length,0);
});
test('종료 상태는 버튼을 비활성화하고 참가자 버튼·상품 비공개 정책·이벤트별 캐시 정리를 유지한다',async t=>{
  const f=fixture(t),eid=await f.event(),cards=new StatsCards(),c=discord(f,cards);t.after(()=>cards.close());c.message.id=f.store.event(eid).public_message_id;
  await c.transport.updateEvent(f.store.event(eid));assert.equal(c.transport.publicViews.size,1);f.engine.stopEvent(GUILD,MANAGER,eid);await c.transport.updateEvent(f.store.event(eid));
  const body=c.edits.at(-1),buttons=body.components.at(-1).toJSON().components.at(-1).components;
  assert.equal(buttons[0].disabled,true);assert.equal(buttons[1].disabled,true);assert.equal(buttons[2].disabled,false);assert.equal(c.transport.publicViews.size,0);assert.doesNotMatch(contents(body),/상품-.*-1|prize:|proof:/);
});
test('Discord 조회를 기다리는 사이 종료되면 DB 최신 상태로 텍스트 대체 화면을 만든다',async t=>{
  const f=fixture(t),eid=await f.event(),cards=new StatsCards(),c=discord(f,cards);t.after(()=>cards.close());c.message.id=f.store.event(eid).public_message_id;
  const stale=f.store.event(eid);let captures=0;
  await c.transport.updateEvent(stale,{textOnly:true,refreshRevision:()=>{captures++;f.engine.stopEvent(GUILD,MANAGER,eid);}});
  assert.equal(captures,1);assert.match(contents(c.edits[0]),/강제 종료/);assert.doesNotMatch(contents(c.edits[0]),/참여 진행 중/);
  assert.equal(c.edits[0].components[0].toJSON().components.at(-1).components[0].disabled,true);assert.equal(cards.snapshot().renders,0);
});
test('실제 Discord처럼 갤러리 첨부가 일반 attachments에서 제외돼도 같은 이미지를 재사용하고 다른 파일을 보존한다',async t=>{
  const f=fixture(t),eid=await f.event(),cards=new StatsCards(),c=discord(f,cards);t.after(()=>cards.close());c.message.id=f.store.event(eid).public_message_id;
  const filename='giveon-stats-v1-'+cards.key(c.transport.statistics(f.store.event(eid)))+'.png',imageId='100000000000031',fileId='100000000000032';
  c.message.attachments.set('keep',{id:'keep',name:'keep.txt'});
  c.message.components=[new ContainerComponent({type:17,components:[
    {type:12,items:[{media:{url:`https://cdn.discordapp.com/attachments/channel/${imageId}/${filename}?ex=mock`,attachment_id:imageId,width:800,height:320},description:'통계'}]},
    {type:13,file:{url:`https://cdn.discordapp.com/attachments/channel/${fileId}/other.txt`,attachment_id:fileId}},
  ]})];
  await c.transport.updateEvent(f.store.event(eid));
  assert.equal(cards.snapshot().renders,0);assert.equal(c.edits[0].files,undefined);
  assert.deepEqual(c.edits[0].attachments.map(a=>a.id).sort(),['keep',imageId,fileId].sort());
  assert.deepEqual(c.edits[0].attachments.find(a=>a.id===imageId),{id:imageId,filename});
  assert.equal(gallery(c.edits[0]).items[0].media.url,`attachment://${filename}`);
  // Changing stats replaces only the former statistics upload.
  c.message.components=[new ContainerComponent({type:17,components:[{type:12,items:[{media:{url:`https://cdn.discordapp.com/attachments/channel/${imageId}/${filename}`,attachment_id:imageId}}]}]})];
  f.engine.join(GUILD,actor(100),eid);await c.transport.updateEvent(f.store.event(eid));
  assert.equal(c.edits.at(-1).files.length,1);assert.equal(c.edits.at(-1).attachments.some(a=>a.id===imageId),false);assert.equal(c.edits.at(-1).attachments.some(a=>a.id==='keep'),true);
});
test('Discord가 기존 통계 첨부 참조를 거절해도 최신 상태를 텍스트로 갱신한다',async t=>{
  const f=fixture(t),eid=await f.event(),cards=new StatsCards(),c=discord(f,cards);t.after(()=>cards.close());
  c.message.id=f.store.event(eid).public_message_id;
  const filename='giveon-stats-v1-'+cards.key(c.transport.statistics(f.store.event(eid)))+'.png';
  c.message.components=[new ContainerComponent({type:17,components:[{type:12,items:[{media:{url:`https://cdn.discordapp.com/attachments/channel/100000000000031/${filename}`,attachment_id:'100000000000031'}}]}]})];
  c.message.attachments.set('keep',{id:'keep',name:'keep.txt'});
  const edit=c.channel.messages.edit;
  c.channel.messages.edit=async(id,body)=>{
    if(gallery(body)){
      assert.equal(body.files,undefined);assert.deepEqual(body.attachments.find(a=>a.id==='100000000000031'),{id:'100000000000031',filename});
      throw Object.assign(Error('retained attachment rejected'),{status:400,code:50035});
    }
    return edit(id,body);
  };
  f.engine.stopEvent(GUILD,MANAGER,eid);
  const outcome=await c.transport.updateEvent(f.store.event(eid));
  assert.equal(outcome.retry,true);assert.match(contents(c.edits[0]),/강제 종료/);
  assert.deepEqual(c.edits[0].attachments,[{id:'keep'}]);assert.deepEqual(c.edits[0].allowedMentions,{parse:[],users:[HOST.userId]});
  assert.equal(c.edits[0].components[0].toJSON().components.at(-1).components[0].disabled,true);
});
