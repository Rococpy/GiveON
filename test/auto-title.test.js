import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture,actor,interaction,GUILD,HOST,MANAGER,content } from './helpers.js';
import { handler } from '../src/interactions.js';
import { productTitle,DRAFT_TITLE } from '../src/engine.js';

const base={description:'설명',durationMinutes:1,claimMinutes:1};
const title=(f,eid)=>f.store.event(eid).title;

test('제목은 1번 상품명 하나 또는 "1번 상품명 외 n개"이며 100자를 넘지 않는다',()=>{
  assert.equal(productTitle(null,3),DRAFT_TITLE);assert.equal(productTitle({named:false},1),DRAFT_TITLE);
  assert.equal(productTitle({named:true,name:'치킨 쿠폰'},1),'치킨 쿠폰');
  assert.equal(productTitle({named:true,name:'치킨 쿠폰'},3),'치킨 쿠폰 외 2개');
  const long=productTitle({named:true,name:'가'.repeat(100)},100);
  assert.equal(long.length,100);assert.match(long,/… 외 99개$/);
  assert.equal(productTitle({named:true,name:'가'.repeat(100)},1),'가'.repeat(100));
});

test('신청 입력창에는 이벤트명이 없고 상품명을 저장하거나 인원을 바꾸면 제목이 따라 바뀐다',async t=>{
  const f=fixture(t),handle=handler(f.engine,f.transport);
  await handle(interaction(HOST,'form:create',{description:'설명',duration:'60',claim:'30',winners:'3'},'modal'));
  const eid=f.store.get('SELECT id FROM events WHERE owner_id=?',HOST.userId).id;
  assert.equal(title(f,eid),DRAFT_TITLE);assert.equal(f.store.event(eid).title_auto,1);
  await handle(interaction(HOST,`form:product:${eid}:2`,{name:'키보드',visibility:'public',delivery:'digital',text:'B'},'modal'));
  assert.equal(title(f,eid),DRAFT_TITLE);
  await handle(interaction(HOST,`form:product:${eid}:1`,{name:'치킨 쿠폰',visibility:'public',delivery:'digital',text:'A'},'modal'));
  assert.equal(title(f,eid),'치킨 쿠폰 외 2개');
  // Slot 3 is still empty, so the count can shrink; a title typed in an older open form is ignored.
  await handle(interaction(HOST,`form:details:${eid}`,{description:'설명',duration:'60',claim:'30',winners:'2',title:'예전 입력창의 제목'},'modal'));
  assert.equal(title(f,eid),'치킨 쿠폰 외 1개');
});

test('1번 상품이 비공개면 "비공개 상품"으로 쓰고, 수령 후 공개는 지급되는 순간 실제 이름으로 바꾼다',async t=>{
  const f=fixture(t),winner=actor(60);f.add(winner);
  const hidden=f.engine.create(GUILD,HOST,{...base,winners:2});
  f.engine.setProductInfo(GUILD,HOST,hidden,1,'비밀 상품',false,false);assert.equal(title(f,hidden),'비공개 상품 외 1개');

  const eid=f.engine.create(GUILD,HOST,{...base,winners:1});
  f.engine.setProductInfo(GUILD,HOST,eid,1,'깜짝 선물',false,true);f.engine.setPrize(GUILD,HOST,eid,1,content('CODE'));
  assert.equal(title(f,eid),'비공개 상품');
  f.engine.submit(GUILD,HOST,eid);await f.engine.tick();f.engine.approveEvent(GUILD,MANAGER,eid);await f.engine.tick();
  f.engine.join(GUILD,winner,eid);f.advance(60001);await f.engine.tick();
  assert.equal(title(f,eid),'비공개 상품');
  const [claim]=f.claims(eid);await f.engine.startClaim(GUILD,winner,claim.id);
  assert.equal(f.store.claim(claim.id).status,'DELIVERED');assert.equal(title(f,eid),'깜짝 선물');
});

test('예전에 제목을 입력해 만든 이벤트는 상품명을 바꿔도 제목을 그대로 둔다',async t=>{
  const f=fixture(t),eid=f.engine.create(GUILD,HOST,{...base,title:'직접 입력한 제목',winners:2});
  assert.equal(f.store.event(eid).title_auto,0);
  f.engine.setProductInfo(GUILD,HOST,eid,1,'치킨 쿠폰',true);
  await handler(f.engine,f.transport)(interaction(HOST,`form:details:${eid}`,{description:'설명',duration:'1',claim:'1',winners:'3'},'modal'));
  assert.equal(title(f,eid),'직접 입력한 제목');assert.equal(f.store.event(eid).winner_count,3);
});
