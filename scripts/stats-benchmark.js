// Development-only: isolated in-memory SQLite and mock Discord. No tokens/network.
import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';
import {mkdir,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {Collection} from 'discord.js';
import {StatsCards} from '../src/stats-card.js';
import {DiscordTransport} from '../src/discord-transport.js';
import {fixture,actor,GUILD} from '../test/helpers.js';

if(process.env.GIVEON_TEST_DRIVER==='mysql')throw Error('Benchmark requires isolated in-memory SQLite');
const output=process.argv[2]&&resolve(process.argv[2]),cleanups=[],context={after:fn=>cleanups.push(fn)};
const sleep=ms=>new Promise(r=>setTimeout(r,ms)),mean=a=>a.reduce((s,n)=>s+n,0)/a.length;
const percentile=(a,p)=>[...a].sort((a,b)=>a-b)[Math.min(a.length-1,Math.ceil(a.length*p)-1)];
const memory=()=>({rss:process.memoryUsage().rss,heapUsed:process.memoryUsage().heapUsed,external:process.memoryUsage().external});
const report={node:process.version,platform:process.platform,arch:process.arch,measuredAt:new Date().toISOString(),api:'mock only, 3ms edit latency',render:{},bursts:[]};
try{
  const cards=new StatsCards(),base={winners:2,participants:0,durationMs:60_000,claimMs:120_000};cleanups.push(()=>cards.close());
  const cpuStart=process.cpuUsage(),wallStart=performance.now(),before=memory(),times=[],sizes=[];
  for(let n=0;n<101;n++){const start=performance.now(),image=await cards.render({...base,participants:n});if(n===0)report.render.coldMs=performance.now()-start;else times.push(performance.now()-start);sizes.push(image.buffer.length);}
  const wallMs=performance.now()-wallStart,cpu=process.cpuUsage(cpuStart);
  report.render={...report.render,samples:times.length,averageMs:mean(times),p95Ms:percentile(times,.95),maxMs:Math.max(...times),minBytes:Math.min(...sizes),maxBytes:Math.max(...sizes),wallMs,cpuUserMs:cpu.user/1000,cpuSystemMs:cpu.system/1000,cpuPercentOneCore:(cpu.user+cpu.system)/1000/wallMs*100,before,after:memory(),cache:cards.snapshot()};delete report.render.cache.renderMs;
  const f=fixture(context),messages=new Map(),edits=[];let fileSequence=0;
  const channel={messages:{fetch:async id=>messages.get(id),edit:async(id,body)=>{
    await sleep(3);const message=messages.get(id),attachments=new Collection();
    for(const a of body.attachments||[])if(message.attachments.has(a.id))attachments.set(a.id,message.attachments.get(a.id));
    for(const file of body.files||[]){const aid=`mock-file-${++fileSequence}`;attachments.set(aid,{id:aid,name:file.name});}
    message.attachments=attachments;message.components=body.components.map(c=>c.toJSON());edits.push({id,at:performance.now(),participants:f.store.get('SELECT count(*) n FROM entries WHERE event_id=(SELECT ref_id FROM jobs WHERE kind=\'start\' AND message_id=?)',id)?.n});return message;
  }}};
  const transport=new DiscordTransport({user:{id:'bot'},channels:{fetch:async()=>channel}},f.store,f.encryption,{stats:cards});
  f.transport.updateEvent=(event,context)=>messages.has(event.public_message_id)?transport.updateEvent(event,context):undefined;
  const event=async()=>{const id=await f.event({winners:2}),messageId=f.store.event(id).public_message_id;messages.set(messageId,{id:messageId,author:{id:'bot'},attachments:new Collection(),components:[],content:''});await transport.updateEvent(f.store.event(id));return id;};
  for(const count of [1,10,100,1000]){
    const id=await event(),startEdits=edits.length,startRenders=cards.snapshot().renders,latencies=[],started=performance.now();
    for(let n=0;n<count;n++){const start=performance.now();assert.equal(f.engine.join(GUILD,actor(100+n),id),true);latencies.push(performance.now()-start);}
    const dataMs=performance.now()-started;assert.equal(f.store.get('SELECT count(*) n FROM entries WHERE event_id=?',id).n,count);assert.equal(edits.length,startEdits);
    f.advance(2000);const uiStart=performance.now();await f.engine.eventUpdates.flush({force:true});const uiMs=performance.now()-uiStart;
    assert.equal(edits.length-startEdits,1);report.bursts.push({requests:count,dataTotalMs:dataMs,joinAverageMs:mean(latencies),joinP95Ms:percentile(latencies,.95),joinMaxMs:Math.max(...latencies),edits:edits.length-startEdits,renders:cards.snapshot().renders-startRenders,virtualWaitMs:2000,renderAndMockEditMs:uiMs});
  }
  const ids=[];for(let n=0;n<10;n++)ids.push(await event());const startEdits=edits.length,startRenders=cards.snapshot().renders,start=performance.now();
  for(const id of ids)for(let n=0;n<100;n++){f.engine.join(GUILD,actor(200+n),id);if(n%2===0)f.engine.leave(GUILD,actor(200+n),id);}
  const dataMs=performance.now()-start;f.advance(2000);const uiStart=performance.now();await f.engine.eventUpdates.flush({force:true});
  for(const id of ids)assert.equal(f.store.get('SELECT count(*) n FROM entries WHERE event_id=?',id).n,50);
  report.concurrent={events:10,joins:1000,cancellations:500,dataMs,renderAndMockEditMs:performance.now()-uiStart,edits:edits.length-startEdits,renders:cards.snapshot().renders-startRenders,queue:f.engine.eventUpdates.snapshot()};
  // Real wall-clock timer, continuous arrivals across multiple throttle windows.
  const liveId=await event();f.engine.eventUpdates.entries.delete(liveId);f.engine.dirty.delete(liveId);f.engine.now=Date.now;f.engine.eventUpdates.now=Date.now;f.engine.startPublicUpdates();const liveStart=performance.now(),liveEdits=edits.length;let joins=0;
  while(performance.now()-liveStart<4250){f.engine.join(GUILD,actor(1000+joins++),liveId);await sleep(20);}
  await sleep(2100);const ticks=edits.slice(liveEdits).filter(e=>e.id===f.store.event(liveId).public_message_id).map(e=>e.at-liveStart);
  assert.ok(ticks.length>=2);for(let n=1;n<ticks.length;n++)assert.ok(ticks[n]-ticks[n-1]>=1990);report.continuous={wallMs:performance.now()-liveStart,joins,edits:ticks.length,displayAtMs:ticks,firstDisplayMs:ticks[0],neverWaitedForQuiet:true};f.engine.stopPublicUpdates();
  // Unique-image stress: cache must plateau; TTL uses a deterministic clock.
  let clock=0;const stress=new StatsCards({now:()=>clock,cache:{maxEntries:24,maxBytes:512*1024,ttlMs:1000,maxQueue:192}});cleanups.push(()=>stress.close());const memorySamples=[];
  for(let round=0;round<4;round++){await Promise.all(Array.from({length:150},(_,n)=>stress.render({...base,participants:round*150+n})));global.gc?.();const snapshot=stress.snapshot();assert.ok(snapshot.entries<=24&&snapshot.bytes<=512*1024);memorySamples.push({round,...memory(),cacheEntries:snapshot.entries,cacheBytes:snapshot.bytes});}
  clock=1001;assert.equal(stress.snapshot().entries,0);assert.equal(stress.snapshot().bytes,0);report.cacheStress={uniqueImages:600,memorySamples,afterTTL:stress.snapshot(),gcAvailable:Boolean(global.gc)};delete report.cacheStress.afterTTL.renderMs;
  report.success=true;if(output){await mkdir(output,{recursive:true});await writeFile(resolve(output,'performance.json'),JSON.stringify(report,null,2));}console.log(JSON.stringify(report,null,2));
}finally{for(const cleanup of cleanups.reverse())await cleanup();}
