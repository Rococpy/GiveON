import test from 'node:test';
import assert from 'node:assert/strict';
import { ContainerBuilder,TextDisplayBuilder,SectionBuilder,EmbedBuilder } from 'discord.js';
import { fixture,actor,interaction,GUILD,HOST,MANAGER } from './helpers.js';
import { editMentions } from '../src/message-format.js';
import { handler } from '../src/interactions.js';
import { ProofFlow } from '../src/proof-flow.js';

const A='100000000000000101',B='100000000000000102',C='100000000000000103',ROLE='100000000000000901';

test('수정용 멘션 허용은 본문과 V2 텍스트의 사용자만 모으고 역할·임베드·제외 대상은 넣지 않는다',()=>{
  const card=new ContainerBuilder().addTextDisplayComponents(new TextDisplayBuilder().setContent(`주최자 <@${A}> <@&${ROLE}>`))
    .addSectionComponents(new SectionBuilder().addTextDisplayComponents(new TextDisplayBuilder().setContent(`옛 형식 <@!${B}>`)).setButtonAccessory(button=>button.setCustomId('x').setLabel('x')));
  const value={content:`<@${A}> 중복과 <@${C}>`,components:[card],embeds:[new EmbedBuilder().setDescription('<@100000000000000104>')]};
  assert.deepEqual(editMentions(value),{parse:[],users:[A,C,B]});
  assert.deepEqual(editMentions(value,{exclude:[A]}),{parse:[],users:[C,B]});
  assert.deepEqual(editMentions({content:`<@&${ROLE}> @everyone <@12>`}),{parse:[]});
  const many=Array.from({length:120},(_,n)=>`<@1000000000000${String(n).padStart(5,'0')}>`).join(' ');
  assert.equal(editMentions({content:many}).users.length,100);
});

test('관리 화면 응답은 표시한 사용자를 허용하되 보는 사람 자신은 빼고 역할은 허용하지 않는다',async t=>{
  const f=fixture(t),target=actor(50);f.add(target);f.engine.restrictHost(GUILD,MANAGER,target.userId,true,'테스트 사유');
  const i=interaction(MANAGER,`host:view:${target.userId}`);await handler(f.engine,f.transport)(i);
  const reply=i.replies.at(-1);assert.match(reply.content,new RegExp(`<@${target.userId}>`));
  assert.deepEqual(reply.allowedMentions,{parse:[],users:[target.userId]});
});

test('인증 화면 응답도 같은 규칙으로 당첨자 이름을 표시한다',async()=>{
  const flow=new ProofFlow({store:{}}),edits=[];
  await flow.respond({user:{id:HOST.userId},editReply:async value=>edits.push(value)},{content:`당첨자: <@${A}>\n주최자: <@${HOST.userId}>`});
  assert.deepEqual(edits[0].allowedMentions,{parse:[],users:[A]});
});
