import test from 'node:test';
import assert from 'node:assert/strict';
import { Collection,EmbedBuilder } from 'discord.js';
import { fixture,content,interaction,GUILD,OTHER_GUILD,HOST,MANAGER } from './helpers.js';
import { handler } from '../src/interactions.js';

const options={title:'격리 검수',description:'실제 사용자 데이터 없음',durationMinutes:1,claimMinutes:1,winners:2};
const png=Buffer.from([137,80,78,71,13,10,26,10]);
const image=size=>({text:'',images:[{ext:'png',data:Buffer.concat([png,Buffer.alloc(size-png.length)]).toString('base64')}]});
const snapshot=(f,eid)=>({prizes:f.store.all('SELECT * FROM prizes WHERE event_id=? ORDER BY slot',eid),usage:f.store.all('SELECT * FROM prize_uploads WHERE event_id=? ORDER BY slot',eid),activity:f.store.get('SELECT * FROM draft_activity WHERE event_id=?',eid)});
function prepare(t){const f=fixture(t);f.transport.eventEmbed=e=>new EmbedBuilder().setTitle(e.title);return {...f,handle:handler(f.engine,f.transport)};}

test('첨부 한도 초과로 실물→디지털 변경이 실패하면 이름·공개 여부·방식·내용·사용량이 모두 원복된다',t=>{
  const f=prepare(t),eid=f.engine.create(GUILD,HOST,options);
  f.engine.saveProduct(GUILD,HOST,eid,1,{name:'디지털',publicName:false,direct:false,content:image(600*1024)});
  f.engine.saveProduct(GUILD,HOST,eid,2,{name:'실물',publicName:false,direct:true});
  f.engine.setApplicationLimits(GUILD,MANAGER,{prize_mib:1});const before=snapshot(f,eid);f.advance(10000);
  assert.throws(()=>f.engine.saveProduct(GUILD,HOST,eid,2,{name:'변경 이름',publicName:true,direct:false,content:image(600*1024)}),/전체 상품 첨부/);
  assert.deepEqual(snapshot(f,eid),before);
});

test('한도 축소 후 용량이 감소하는 상품 교체는 허용하고 다른 상품은 그대로 보존한다',t=>{
  const f=prepare(t),eid=f.engine.create(GUILD,HOST,options);
  for(const slot of [1,2])f.engine.saveProduct(GUILD,HOST,eid,slot,{name:'상품 '+slot,publicName:true,direct:false,content:image(600*1024)});
  const other=Buffer.from(f.store.get('SELECT secret FROM prizes WHERE event_id=? AND slot=2',eid).secret);
  f.engine.setApplicationLimits(GUILD,MANAGER,{prize_mib:1});
  f.engine.saveProduct(GUILD,HOST,eid,1,{name:'작은 상품',publicName:true,direct:false,content:image(400*1024)});
  assert.equal(Number(f.store.get('SELECT sum(attachment_bytes) n FROM prize_uploads WHERE event_id=?',eid).n),1000*1024);
  assert.deepEqual(Buffer.from(f.store.get('SELECT secret FROM prizes WHERE event_id=? AND slot=2',eid).secret),other);
  f.engine.submit(GUILD,HOST,eid);assert.equal(f.store.event(eid).status,'PENDING');
});

test('관리자·다른 서버·승인 대기·잘못된 슬롯의 상품 변경은 저장하지 않는다',t=>{
  const f=prepare(t),eid=f.engine.create(GUILD,HOST,options),value={name:'상품',publicName:true,direct:false,content:content('TEST')};
  for(const slot of [1,2])f.engine.saveProduct(GUILD,HOST,eid,slot,value);
  const before=snapshot(f,eid);
  assert.throws(()=>f.engine.saveProduct(GUILD,MANAGER,eid,1,value),/본인의/);
  assert.throws(()=>f.engine.saveProduct(OTHER_GUILD,HOST,eid,1,value),/이 서버/);
  for(const slot of [0,3,NaN])assert.throws(()=>f.engine.saveProduct(GUILD,HOST,eid,slot,value),/상품 번호/);
  assert.deepEqual(snapshot(f,eid),before);f.engine.submit(GUILD,HOST,eid);
  assert.throws(()=>f.engine.saveProduct(GUILD,HOST,eid,1,value),/본인의/);assert.deepEqual(snapshot(f,eid),before);
});

test('이미지만 등록한 통합 팝업은 암호화 저장하고 최종 확인에 원문을 노출하지 않는다',async t=>{
  const f=prepare(t),eid=f.engine.create(GUILD,HOST,{...options,winners:1});
  t.mock.method(globalThis,'fetch',async()=>new Response(png));
  const i=interaction(HOST,`form:product:${eid}:1`,{name:'이미지 상품',visibility:'private',delivery:'digital',text:''},'modal');
  i.fields.getUploadedFiles=()=>new Collection([['one',{url:'https://cdn.discordapp.com/attachments/test/image.png',size:png.length}]]);
  await f.handle(i);const sealed=f.store.get('SELECT secret FROM prizes WHERE event_id=? AND slot=1',eid).secret;
  assert.ok(sealed);assert.equal(f.encryption.open(sealed,`prize:${eid}:1`).images[0].data,png.toString('base64'));
  assert.match(i.replies.at(-1).content,/최종 확인/);assert.ok(!JSON.stringify(i.replies).includes(png.toString('base64')));
});

test('실물 팝업의 첨부는 내려받거나 원문으로 보관하지 않는다',async t=>{
  const f=prepare(t),eid=f.engine.create(GUILD,HOST,{...options,winners:1});let fetched=0;
  t.mock.method(globalThis,'fetch',async()=>{fetched++;throw new Error('must not fetch');});
  const i=interaction(HOST,`form:product:${eid}:1`,{name:'실물',visibility:'public',delivery:'direct',text:'DISCARD-TEST-TEXT'},'modal');
  i.fields.getUploadedFiles=()=>new Collection([['one',{url:'https://example.invalid/private.png',size:12}]]);
  await f.handle(i);assert.equal(fetched,0);assert.equal(f.engine.direct(eid,1),true);
  const clear=f.encryption.open(f.store.get('SELECT secret FROM prizes WHERE event_id=? AND slot=1',eid).secret,`prize:${eid}:1`);
  assert.equal(clear.images.length,0);assert.ok(!clear.text.includes('DISCARD-TEST-TEXT'));
});

test('실물에서 디지털로 바꿀 때 내용을 비우면 연락 안내를 상품으로 전송하지 않고 미완성 상태로 남긴다',t=>{
  const f=prepare(t),eid=f.engine.create(GUILD,HOST,{...options,winners:1});
  f.engine.saveProduct(GUILD,HOST,eid,1,{name:'실물',publicName:true,direct:true});
  f.engine.saveProduct(GUILD,HOST,eid,1,{name:'디지털',publicName:true,direct:false});
  assert.equal(f.engine.direct(eid,1),false);assert.equal(f.store.get('SELECT secret FROM prizes WHERE event_id=? AND slot=1',eid).secret,null);
  assert.throws(()=>f.engine.submit(GUILD,HOST,eid),/상품 전달 내용/);assert.equal(f.store.event(eid).status,'DRAFT');
});

test('첨부를 읽는 도중 이벤트가 취소되거나 실행 잠금을 잃으면 상품 정보를 저장하지 않는다',async t=>{
  const f=prepare(t),eid=f.engine.create(GUILD,HOST,{...options,winners:1}),before=snapshot(f,eid);let guarded=false;
  f.engine.guard=()=>{if(guarded)throw new Error('test lease revoked');};
  t.mock.method(globalThis,'fetch',async()=>{guarded=true;return new Response(png);});
  const i=interaction(HOST,`form:product:${eid}:1`,{name:'변경',visibility:'public',delivery:'digital',text:'TEST'},'modal');
  i.fields.getUploadedFiles=()=>new Collection([['one',{url:'https://cdn.discordapp.com/attachments/test/image.png',size:png.length}]]);
  await f.handle(i);assert.deepEqual(snapshot(f,eid),before);assert.ok(i.replies.length);
});
