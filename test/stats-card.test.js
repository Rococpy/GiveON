import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {StatsCards,statsSvg,statsText,statsKey,statsDesign,xml} from '../src/stats-card.js';
const base={winners:2,participants:1000,durationMs:3_660_000,claimMs:120_000};
const luminance=hex=>{const c=hex.match(/[a-f0-9]{2}/ig).map(v=>parseInt(v,16)/255).map(v=>v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4);return c[0]*0.2126+c[1]*0.7152+c[2]*0.0722;};

test('800×320 PNG는 네 카드의 내부가 불투명하고 카드 밖은 투명하다',async t=>{
  const cards=new StatsCards();t.after(()=>cards.close());const image=await cards.render(base);
  const metadata=await sharp(image.buffer).metadata();assert.equal(metadata.width,800);assert.equal(metadata.height,320);assert.equal(metadata.hasAlpha,true);assert.ok(image.buffer.length<50*1024);
  const {data,info}=await sharp(image.buffer).ensureAlpha().raw().toBuffer({resolveWithObject:true}),alpha=(x,y)=>data[(y*info.width+x)*4+3];
  for(const [x,y]of [[0,0],[399,100],[100,159]])assert.equal(alpha(x,y),0);
  for(const [x,y]of [[20,20],[420,20],[20,188],[420,188]])assert.equal(alpha(x,y),255);
  assert.match(image.description,/당첨 예정 인원 2명/);assert.match(image.description,/참여 인원 1,000명/);
  const d=cards.design;for(const key of ['labelColor','valueColor','unitColor'])assert.ok((luminance(d[key])+0.05)/(luminance(d.cardColor)+0.05)>=4.5);
});
test('큰 인원과 긴 기간도 카드 안에 맞추며 SVG 입력·포맷을 검증한다',()=>{
  for(const participants of [0,10,1000,999999999,Number.MAX_SAFE_INTEGER]){
    const {bounds,svg}=statsSvg({...base,participants,durationMs:2_678_399_000,claimMs:604_800_000});
    assert.ok(bounds.every(b=>b.right<=b.cardRight+0.01&&b.numberSize>0));assert.doesNotMatch(svg,/<text|http[s]?:\/\/(?!www.w3.org)/);
  }
  assert.match(statsText({...base,durationMs:61_000}),/1분 1초/);
  assert.notEqual(statsKey(base),statsKey({...base,participants:1001}));assert.notEqual(statsKey(base),statsKey(base,{...statsDesign(),width:808}));
  assert.notEqual(statsKey(base),statsKey(base,{...statsDesign(),locale:'en-US'}));
  assert.throws(()=>statsSvg({...base,participants:'<svg/>'}));assert.throws(()=>statsDesign({cardColor:'url(https://example.com)'}));
  assert.equal(xml('<&"\''),'&lt;&amp;&quot;&apos;');
});
test('같은 이미지의 동시 요청을 병합하고 TTL·개수·바이트 수를 제한한다',async t=>{
  let now=0,calls=0,active=0,peak=0;
  const cards=new StatsCards({now:()=>now,cache:{maxEntries:2,maxBytes:12,ttlMs:100,concurrency:2},rasterize:async()=>{calls++;active++;peak=Math.max(peak,active);await new Promise(r=>setTimeout(r,2));active--;return Buffer.alloc(5);}});t.after(()=>cards.close());
  const same=await Promise.all(Array.from({length:30},()=>cards.render(base)));assert.equal(calls,1);assert.ok(same.every(v=>v===same[0]));assert.equal(cards.snapshot().merged,29);
  await Promise.all([1,2,3,4,5].map(participants=>cards.render({...base,participants})));assert.ok(peak<=2);assert.ok(cards.snapshot().entries<=2);assert.ok(cards.snapshot().bytes<=12);
  now=101;assert.equal(cards.snapshot().entries,0);await cards.render(base);assert.equal(calls,7);
});
test('렌더링 실패는 캐시하지 않고 복구하며 종료 시 이미지와 대기 상태를 해제한다',async()=>{
  let calls=0;const cards=new StatsCards({rasterize:async()=>{if(++calls===1)throw Error('temporary');return Buffer.alloc(5);}});
  await assert.rejects(cards.render(base),/temporary/);assert.equal(cards.snapshot().pending,0);await cards.render(base);await cards.render(base);assert.equal(calls,2);
  cards.close();assert.equal(cards.snapshot().bytes,0);assert.equal(cards.snapshot().entries,0);await assert.rejects(cards.render(base),/CLOSED/);
});
test('렌더링 대기열이 가득 차면 즉시 실패하고 종료 시 대기 Promise를 해제한다',async()=>{
  let release;const cards=new StatsCards({cache:{concurrency:1,maxQueue:1},rasterize:()=>new Promise(resolve=>release=()=>resolve(Buffer.alloc(5)))});
  const first=assert.rejects(cards.render(base),/CLOSED/),second=assert.rejects(cards.render({...base,participants:1001}),/CLOSED/);
  while(!release)await new Promise(r=>setImmediate(r));await assert.rejects(cards.render({...base,participants:1002}),/QUEUE_FULL/);
  assert.equal(cards.snapshot().queued,1);cards.close();release();await Promise.all([first,second]);
  assert.equal(cards.snapshot().pending,0);assert.equal(cards.snapshot().active,0);assert.equal(cards.snapshot().queued,0);
});
