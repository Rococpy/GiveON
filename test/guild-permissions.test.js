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
  assert.equal(f.engine.manager(GUILD,MANAGER),true);assert.throws(()=>f.engine.configure(GUILD,MANAGER,'manager_roles',[]),/서버 관리 권한/);
});

test('서버 관리 권한까지 허용하고 채널 관리·권한 회수·다른 서버는 허용하지 않는다',async()=>{
  const uid='100000000000001';let admin=false,owner=false,manageGuild=false,manageChannels=false,calls=0;
  const member={id:uid,user:{bot:false},roles:{cache:new Collection()},permissions:{has:permission=>(permission===PermissionFlagsBits.Administrator&&admin)||(permission===PermissionFlagsBits.ManageGuild&&manageGuild)||(permission===PermissionFlagsBits.ManageChannels&&manageChannels)}};
  const guild={get ownerId(){return owner?uid:'100000000009999';},members:{async fetch(options){assert.equal(options.force,true);calls++;return member;}}};
  const transport=new DiscordTransport({guilds:{async fetch(){return guild;}}});
  assert.deepEqual((await transport.member(GUILD,uid)).adminGuildIds,[]);
  admin=true;assert.deepEqual((await transport.member(GUILD,uid)).adminGuildIds,[GUILD]);
  admin=false;owner=true;assert.deepEqual((await transport.member(OTHER_GUILD,uid)).adminGuildIds,[OTHER_GUILD]);
  owner=false;manageChannels=true;assert.deepEqual((await transport.member(GUILD,uid)).adminGuildIds,[]);
  manageGuild=true;assert.deepEqual((await transport.member(GUILD,uid)).adminGuildIds,[GUILD]);
  manageGuild=false;assert.deepEqual((await transport.member(GUILD,uid)).adminGuildIds,[]);assert.equal(calls,6);
});
