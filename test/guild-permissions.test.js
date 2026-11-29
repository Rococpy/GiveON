import test from 'node:test';
import assert from 'node:assert/strict';
import {Collection,PermissionFlagsBits} from 'discord.js';
import {fixture,GUILD,OTHER_GUILD,OWNER,MANAGER,actor} from './helpers.js';
import {DiscordTransport} from '../src/discord-transport.js';

test('봇 소유자 ID는 서버 관리 권한을 부여하지 않으며 서버 관리자 권한도 해당 서버에만 적용한다',t=>{
  const f=fixture(t),botOwner=actor(1);
  assert.ok(f.engine.owners.includes(botOwner.userId));
  for(const gid of [GUILD,OTHER_GUILD]){
    assert.equal(f.engine.manager(gid,botOwner),false);
    assert.throws(()=>f.engine.configure(gid,botOwner,'event_channel','100000000000020'),/관리자만/);
  }
  const admin={...botOwner,adminGuildIds:[GUILD]};
  assert.equal(f.engine.manager(GUILD,admin),true);assert.equal(f.engine.manager(OTHER_GUILD,admin),false);
  assert.throws(()=>f.engine.configure(OTHER_GUILD,admin,'manager_roles',[]),/관리자만/);
  f.engine.configure(GUILD,admin,'manager_roles',[]);assert.deepEqual(JSON.parse(f.store.guild(GUILD).manager_roles),[]);
  f.engine.configure(GUILD,OWNER,'manager_roles',MANAGER.roles);
  assert.equal(f.engine.manager(GUILD,MANAGER),true);assert.throws(()=>f.engine.configure(GUILD,MANAGER,'manager_roles',[]),/Discord 관리자만/);
});

test('Discord 권한은 매번 강제 조회하고 서버 소유자·Administrator만 현재 서버의 관리 권한으로 변환한다',async()=>{
  const uid='100000000000001';let admin=false,owner=false,calls=0;
  const member={id:uid,user:{bot:false},roles:{cache:new Collection()},permissions:{has:permission=>permission===PermissionFlagsBits.Administrator&&admin}};
  const guild={get ownerId(){return owner?uid:'100000000009999';},members:{async fetch(options){assert.equal(options.force,true);calls++;return member;}}};
  const transport=new DiscordTransport({guilds:{async fetch(){return guild;}}});
  assert.deepEqual((await transport.member(GUILD,uid)).adminGuildIds,[]);
  admin=true;assert.deepEqual((await transport.member(GUILD,uid)).adminGuildIds,[GUILD]);
  admin=false;owner=true;assert.deepEqual((await transport.member(OTHER_GUILD,uid)).adminGuildIds,[OTHER_GUILD]);
  owner=false;assert.deepEqual((await transport.member(GUILD,uid)).adminGuildIds,[]);assert.equal(calls,4);
});
