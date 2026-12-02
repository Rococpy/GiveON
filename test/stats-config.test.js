import test from 'node:test';
import assert from 'node:assert/strict';
import {config} from '../src/config.js';
const env={DISCORD_TOKEN:'test-only',APPLICATION_ID:'100000000000001',DATA_KEY:'07'.repeat(32)};
test('공용 갱신 기본값과 제한된 환경 설정을 검증한다',()=>{
  assert.deepEqual(config(env).publicUpdates,{intervalMs:2000,concurrency:2});
  assert.deepEqual(config({...env,PUBLIC_EVENT_UPDATE_MS:'1000',PUBLIC_EVENT_UPDATE_CONCURRENCY:'4'}).publicUpdates,{intervalMs:1000,concurrency:4});
  for(const value of ['0','999','2001','Infinity','oops'])assert.throws(()=>config({...env,PUBLIC_EVENT_UPDATE_MS:value}));
  for(const value of ['0','5','1.5','oops'])assert.throws(()=>config({...env,PUBLIC_EVENT_UPDATE_CONCURRENCY:value}));
});
