import { UserError } from './engine.js';
import { confirmPublicNotice } from './discord-transport.js';

// Message Content 특권 없이도 봇을 멘션한 답장의 본문은 Discord에서 제공합니다.
export function replyHandler(engine,transport,client) {
  const busy=new Set();
  return async message=>{
    if(message.author?.id===client.user.id){
      confirmPublicNotice(engine,message.guildId,client.user.id,message);
      return;
    }
    if(message.author?.bot||!message.inGuild()||!message.reference?.messageId)return;
    const text=(message.content||'').trim().replace(new RegExp(`^<@!?${client.user.id}>\\s*`),'');
    const stop=/^(중단|중지|종료)$/.test(text);
    const reroll=/^(?:reroll|리롤|재추첨)(?:\s+([1-9]\d{0,2})(?:번)?)?$/i.exec(text);
    if(!stop&&!reroll)return;
    let changed=false;
    const respond=content=>message.reply({content,allowedMentions:{parse:[],repliedUser:false}});
    try {
      engine.guard();
      const actor=await transport.member(message.guildId,message.author.id);
      if(!actor)return;
      engine.requireManager(message.guildId,actor);
      if(stop){
        const target=engine.store.get(`SELECT e.id FROM events e JOIN jobs j ON j.ref_id=e.id
          WHERE j.kind IN ('start','bump') AND j.message_id=? AND j.channel_id=? AND e.guild_id=?`,message.reference.messageId,message.channelId,message.guildId);
        if(!target)return await respond('GiveON이 게시한 원 이벤트 메시지에 답장으로 중단, 중지 또는 종료를 입력해주세요.');
        const key=`stop:${target.id}`;if(busy.has(key))return;
        const original=await message.fetchReference();if(original.author?.id!==client.user.id)return;
        const current=await transport.member(message.guildId,message.author.id);if(!current)return;
        engine.requireManager(message.guildId,current);
        if(busy.has(key))return;
        busy.add(key);
        try{
          engine.stopEvent(message.guildId,current,target.id);changed=true;
          await respond('이벤트를 강제 종료했어요. 추가 추첨·수령을 중단하고 미지급 상품과 인증 원문을 삭제했습니다. 이미 전달된 상품은 유지됩니다.');
        }finally{busy.delete(key);}
        return;
      }
      const source=[message.reference.messageId,message.channelId,message.guildId];
      const grouped=engine.store.get(`SELECT j.ref_id FROM jobs j JOIN events e ON e.id=j.ref_id
        WHERE j.kind='winnerList' AND j.message_id=? AND j.channel_id=? AND e.guild_id=?`,...source);
      let target;
      if(grouped){
        if(!reroll[1])return await respond('당첨 안내에 답장으로 재추첨과 상품 번호를 입력해주세요. 예시 `재추첨 2`');
        target=engine.store.get(`SELECT id,slot FROM claims WHERE event_id=? AND slot=? AND status NOT IN ('EXPIRED','DENIED')`,grouped.ref_id,Number(reroll[1]));
        if(!target)return await respond('이 번호에 재추첨할 당첨이 없어요. 당첨 안내에서 상품 번호를 확인해주세요.');
      }else{
        const targets=engine.store.all(`SELECT c.id,c.slot FROM jobs j JOIN claims c ON c.id=j.ref_id JOIN events e ON e.id=c.event_id
          WHERE j.kind IN ('winner','winnerPing') AND j.message_id=? AND j.channel_id=? AND e.guild_id=?`,...source);
        if(!targets.length)return await respond('GiveON이 게시한 당첨 안내 메시지에 답장으로 재추첨을 입력해주세요. (reroll도 사용할 수 있어요.)');
        if(targets.length>1&&!reroll[1])return await respond('재추첨할 상품 번호를 함께 입력해주세요. 예시 `재추첨 2`');
        target=reroll[1]?targets.find(item=>item.slot===Number(reroll[1])):targets[0];
        if(!target)return await respond('답장한 메시지의 상품 번호를 확인해주세요.');
      }
      if(busy.has(target.id))return;
      const original=await message.fetchReference();
      if(original.author?.id!==client.user.id)return;
      // 최신 역할 확인과 원본 대조를 마친 뒤 해당 당첨 자리만 변경합니다.
      const current=await transport.member(message.guildId,message.author.id);
      if(!current)return;
      engine.requireManager(message.guildId,current);
      if(busy.has(target.id))return;
      const {claim}=engine.claim(target.id,message.guildId);
      if(grouped&&claim.status==='ANNOUNCING')throw new UserError('새 당첨 안내를 게시한 뒤 다시 추첨할 수 있어요.');
      if(claim.status==='DELIVERED')throw new UserError('이미 지급 완료된 상품은 다시 추첨할 수 없어요.');
      busy.add(target.id);
      try {
        await engine.reroll(message.guildId,current,target.id);changed=true;
        const next=engine.store.get("SELECT id FROM claims WHERE event_id=? AND slot=? AND status NOT IN ('EXPIRED','DENIED')",claim.event_id,claim.slot);
        const prize=engine.store.get('SELECT status FROM prizes WHERE event_id=? AND slot=?',claim.event_id,claim.slot);
        await respond(next?`${claim.slot}번 상품을 재추첨했어요. 새 당첨 안내를 확인해주세요.`:
          prize?.status==='AVAILABLE'?`${claim.slot}번 상품을 재추첨하고 있어요. 이 메시지에서 결과를 확인할 수 있어요.`:
            `${claim.slot}번 상품은 다시 추첨할 참가자가 없어 마감했어요.`);
      } finally {busy.delete(target.id);}
    } catch(error) {
      if(!(error instanceof UserError))console.error(`[답장 ${stop?'종료':'재추첨'}] ${typeof error.code==='number'?error.code:'INTERNAL_OR_NETWORK'}`);
      if(changed)return; // 처리 결과 알림 실패로 같은 당첨을 다시 처리하지 않습니다.
      try{await respond(error instanceof UserError?error.message:stop?'강제 종료를 확인하지 못했어요. 이벤트 상태를 확인한 뒤 다시 시도해주세요.':'재추첨 결과를 확인하지 못했어요. 당첨 상태를 확인한 뒤 다시 시도해주세요.');}catch{ /* 본문·비밀자료는 기록하지 않습니다. */ }
    }
  };
}
