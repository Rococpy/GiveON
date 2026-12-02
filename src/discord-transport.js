import { createHash } from 'node:crypto';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType, EmbedBuilder,ContainerBuilder,TextDisplayBuilder,SeparatorBuilder,MediaGalleryBuilder,MediaGalleryItemBuilder,MessageFlags,PermissionFlagsBits } from 'discord.js';
import { files } from './media.js';
import { HOST_NOTICE_KINDS } from './engine.js';
import { isDirect,deliverySummary,productInfo } from './delivery.js';
import { eventTimesText,formatMinutes } from './time-limits.js';
import { clip,eventColor,messageColors,roleConditions,roleConditionFields,productSummary,editMentions } from './message-format.js';
import { StatsCards,statsText,statsFilename,isStatsAttachment } from './stats-card.js';

export const statuses = {
  DRAFT: '초안', PENDING: '승인 대기', STARTING: '시작 게시 대기', RUNNING: '참여 중', DRAWN: '추첨 완료·수령 진행',
  COMPLETED: '마감', CANCELLED: '취소', REJECTED: '신청 거절', ANNOUNCING: '당첨 알림 대기',
  CLAIMABLE: '수령 대기', SUBMITTING: '인증 제출 중', UPLOADING: '제출 파일 처리 중', REVIEW: '인증 검수 대기', READY: '자동 전달 대기',
  PREPARING: '전달 준비 중', SENDING: '전달 중', DELIVERED: '수령 완료', EXPIRED: '기한 초과·리롤',
  DENIED: '당첨 종료', DELIVERY_FAILED: 'DM 실패·재시도 가능', DELIVERY_UNKNOWN: '전송 결과 확인 필요',
};
export const time = ms => `<t:${Math.floor(ms / 1000)}:R>`;
export const deadline = ms => {const stamp=Math.floor(ms/1000);return `<t:${stamp}:D> <t:${stamp}:T> (${time(ms)})`;};
const button = (id, label, style = ButtonStyle.Primary) => new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);
const row = (...buttons) => new ActionRowBuilder().addComponents(buttons);
const roleAlertId=41001;
function eventDescription(description, alertRoles) {
  if (!alertRoles.size) return description;
  let inCodeBlock = false;
  const lines = [];
  for (const line of description.split('\n')) {
    if (/^\s*```/.test(line)) {
      inCodeBlock = !inCodeBlock;
      lines.push(line);
      continue;
    }
    const words = line.trim().split(/\s+/);
    if (inCodeBlock || !words.every(word => /^<@&\d+>$/.test(word))) {
      lines.push(line);
      continue;
    }
    const others = words.filter(word => !alertRoles.has(word));
    if (others.length === words.length) lines.push(line);
    else if (others.length) lines.push(others.join(' '));
  }
  return lines.join('\n').trim();
}
const attachmentError=error=>[400,413].includes(error.status)||error.code==='IMAGE_UPLOAD_FAILED';
// Discord excludes component-referenced uploads from Message.attachments.
// Include Unfurled Media attachment_id values when retaining/replacing files.
function messageAttachments(message){
  const attachments=new Map(Array.from(message?.attachments?.values?.()||[]).map(a=>[a.id,a]));
  const visit=value=>{
    if(!value||typeof value!=='object')return;
    const raw=value.toJSON?value.toJSON():value.data||value;
    if(raw.attachment_id&&/^\d{15,22}$/.test(String(raw.attachment_id))&&!attachments.has(raw.attachment_id)){
      let name='';try{name=decodeURIComponent(new URL(raw.url).pathname.split('/').at(-1));}catch{}
      attachments.set(raw.attachment_id,{id:raw.attachment_id,name});
    }
    for(const key of ['components','items','accessory','media','file']){
      const child=raw[key];if(Array.isArray(child))child.forEach(visit);else visit(child);
    }
  };
  for(const component of message?.components||[])visit(component);
  return [...attachments.values()];
}
const profileButton = (userId,label) => new ButtonBuilder().setLabel(label).setStyle(ButtonStyle.Link).setURL(`https://discord.com/users/${userId}`);
const nonce = value => createHash('sha256').update(value).digest('hex').slice(0, 24);
const startAlertLink = (guildId,channelId,messageId) => `[이벤트 보기](<https://discord.com/channels/${guildId}/${channelId}/${messageId}>)`;

// A role-only alert has no visible identifier, so confirm it from its Gateway nonce.
// For cards and winner notices, check the original components.
export function confirmPublicNotice(engine,guildId,botId,message) {
  if(!guildId||!botId||message?.author?.id!==botId||message.webhookId||message.flags?.has?.(MessageFlags.Ephemeral))return;
  const messageNonce=String(message.nonce||'');
  if(/^[a-f0-9]{24}$/.test(messageNonce)&&/^\d{15,22}$/.test(message.channelId||'')&&/^<@&\d{15,22}>(?: <@&\d{15,22}>)*$/.test(message.content||'')){
    const jobs=engine.store.all("SELECT id,ref_id FROM jobs WHERE kind='startAlert' AND channel_id=? AND status IN ('SENDING','UNKNOWN')",message.channelId);
    const job=jobs.find(candidate=>nonce(candidate.id)===messageNonce);
    if(job)return engine.confirmPosted(guildId,'startAlert',job.ref_id,message);
  }
  for(const component of message.components||[]){
    const root=component.toJSON?.()??component;
    const rows=root.type===ComponentType.Container?root.components:[root];
    for(const row of rows){
      if(row.type!==ComponentType.ActionRow)continue;
      const ids=row.components.map(button=>button.custom_id);
      for(const id of ids){
        const match=/^(join|claim):([a-f0-9]{16})$/.exec(id);
        if(!match)continue;
        const [,action,ref]=match;
        if(action==='join'&&ids.includes(`leave:${ref}`))return engine.confirmPosted(guildId,'start',ref,message);
        if(action==='claim'&&message.embeds?.some(embed=>embed.footer?.text===`job:winner:${ref}`))return engine.confirmPosted(guildId,'winner',ref,message);
      }
    }
  }
}

function markDefinite(error) {
  // 네트워크 타임아웃·5xx는 Discord가 수신했을 수도 있으므로 확정 실패로 취급하지 않습니다.
  if (typeof error.status === 'number' && error.status >= 400 && error.status < 500 && error.status !== 429) error.definite = true;
  return error;
}

export class DiscordTransport {
  constructor(client, store, vault,{stats}={}) { Object.assign(this, { client, store, vault });this.stats=stats||new StatsCards();this.publicViews=new Map();this.publicLocks=new Map(); }
  async publicLock(id,work){const previous=this.publicLocks.get(id)||Promise.resolve();let release;const gate=new Promise(resolve=>{release=resolve;});this.publicLocks.set(id,gate);await previous;try{return await work();}finally{release();if(this.publicLocks.get(id)===gate)this.publicLocks.delete(id);}}
  async roles(guildId,ids) {
    if(!ids.length) return [];
    const guild=await this.client.guilds.fetch(guildId),roles=await guild.roles.fetch();
    return ids.map(id=>roles.get(id)).filter(role=>role&&role.id!==guildId).map(role=>({id:role.id,name:role.name}));
  }
  async member(guildId, userId) {
    try {
      const guild = await this.client.guilds.fetch(guildId);
      const member = await guild.members.fetch({ user: userId, force: true });
      return { userId: member.id, roles: [...member.roles.cache.keys()], isBot: member.user.bot,
        adminGuildIds:guild.ownerId===member.id||member.permissions?.has(PermissionFlagsBits.Administrator)||member.permissions?.has(PermissionFlagsBits.ManageGuild)?[guildId]:[] };
    } catch (error) { if ([10007, 10013].includes(error.code)) return null; throw markDefinite(error); }
  }
  async participantNames(guildId,userIds) {
    if(!userIds.length)return [];
    const guild=await this.client.guilds.fetch(guildId).catch(()=>null);
    if(!guild)return userIds.map(()=>null);
    return Promise.all(userIds.map(async id=>{
      const member=guild.members.cache.get(id)||await guild.members.fetch(id).catch(()=>null);
      const user=member?.user||this.client.users?.cache?.get(id);
      return member?.displayName||user?.globalName||user?.username||null;
    }));
  }
  eventStatus(event) {
    return event.status==='CANCELLED'&&this.store.get("SELECT id FROM audit WHERE event_id=? AND action='FORCE_ENDED' LIMIT 1",event.id)?'강제 종료':statuses[event.status]||event.status;
  }
  eventEmbed(event,{revealPrivate=false}={}) {
    const entries = this.store.get('SELECT count(*) n FROM entries WHERE event_id=?', event.id).n;
    const embed = new EmbedBuilder().setColor(eventColor(event.status)).setTitle(event.title).setDescription(`**${this.eventStatus(event)}**\n\n${event.description}`)
      .addFields(
        { name: '주최자', value: `<@${event.owner_id}>`, inline: true },
        { name: '당첨 인원 / 참여자', value: `${event.winner_count}명 / ${entries}명`, inline: true },
        { name: '진행 시간 / 수령 시간', value: eventTimesText(event)+(event.ends_at?`\n참여 마감 ${deadline(event.ends_at)}`:''), inline: false },
        { name: '상품', value: productSummary(this.store,this.vault,event,{revealPrivate,limit:3}) },
      ).setFooter({ text: `GiveON · 이벤트 ${event.id}` });
    embed.addFields(...roleConditionFields(event));
    if (event.proof_required) embed.addFields({ name: '수령 전 인증 필요', value: event.proof_instructions },{name:'인증 제출 기한',value:'수령 버튼을 누른 후 5분 내 텍스트·이미지를 제출해주세요.'});
    return embed;
  }
  eventComponents(event) {
    const disabled = event.status !== 'RUNNING';
    return [row(button(`join:${event.id}`, '참여', ButtonStyle.Success).setDisabled(disabled), button(`leave:${event.id}`, '참여 취소', ButtonStyle.Secondary).setDisabled(disabled),button(`ui:participants:${event.id}:0`,'참가자 목록',ButtonStyle.Secondary).setDisabled(false))];
  }
  statistics(event){return {winners:event.winner_count,participants:Number(this.store.get('SELECT count(*) n FROM entries WHERE event_id=?',event.id).n),durationMs:event.duration_ms,claimMs:event.claim_ms};}
  publicEvent(event,notificationRoles=[],{image,stats=this.statistics(event)}={}) {
    const configured=JSON.parse(this.store.get('SELECT mention_roles FROM guilds WHERE id=?',event.guild_id)?.mention_roles||'[]');
    const alertRoles=new Set([...notificationRoles,...configured].map(id=>`<@&${id}>`));
    const mentions=notificationRoles.map(id=>`<@&${id}>`).join(' '),conditions=roleConditions(event);
    const state=event.status==='RUNNING'?'참여 진행 중':event.status==='DRAWN'?'당첨 결과 · 수령 진행':this.eventStatus(event);
    const header=`## ${event.title}\n-# ${state} · 주최자 <@${event.owner_id}>`;
    const details=statsText(stats,this.stats.design);
    const closes=event.ends_at?deadline(event.ends_at):event.status==='RUNNING'?`게시 후 ${formatMinutes(event.duration_ms/60_000)}`:'';
    const closing=closes?`**참여 마감** · ${closes}`:'';
    const products=`### 상품 (${event.winner_count}개)\n${productSummary(this.store,this.vault,event)}`;
    const guidance=[conditions?`**참여 조건**\n${conditions}`:'',event.proof_required?`**수령 전 인증 · 제출 기한 5분**\n${event.proof_instructions}`:'',deliverySummary(this.store,event.id).directSlots.length?'실물 상품은 주최자와 개인 DM으로 연락해주세요. 주소는 봇에 제출하지 마세요.':''].filter(Boolean).join('\n\n');
    const footer=`-# 이벤트 ID: ${event.id}`;
    // 알림 역할·재게시 식별자까지 포함해 Components V2의 텍스트 한도 안에 둡니다.
    const fixed=[mentions,header,details,closing,products,guidance,footer].reduce((n,s)=>n+s.length,0);
    const description=clip(eventDescription(event.description,alertRoles),Math.max(0,3900-fixed));
    const container=new ContainerBuilder().setAccentColor(eventColor(event.status));
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(header));
    if(description)container.addTextDisplayComponents(new TextDisplayBuilder().setContent(description));
    container.addSeparatorComponents(new SeparatorBuilder());
    if(image)container.addMediaGalleryComponents(new MediaGalleryBuilder().addItems(new MediaGalleryItemBuilder().setURL(`attachment://${image.filename}`).setDescription(image.description)));
    else container.addTextDisplayComponents(new TextDisplayBuilder().setContent(details));
    if(closing)container.addTextDisplayComponents(new TextDisplayBuilder().setContent(closing));
    container.addSeparatorComponents(new SeparatorBuilder()).addTextDisplayComponents(new TextDisplayBuilder().setContent(products));
    if(event.winner_count>5)container.addActionRowComponents(row(button(`ui:products:${event.id}:0`,'전체 상품 보기',ButtonStyle.Secondary)));
    if(guidance)container.addSeparatorComponents(new SeparatorBuilder()).addTextDisplayComponents(new TextDisplayBuilder().setContent(guidance));
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(footer));
    container.addActionRowComponents(...this.eventComponents(event));
    const alert=mentions?new TextDisplayBuilder().setId(roleAlertId).setContent(mentions):null;
    return {flags:MessageFlags.IsComponentsV2,components:alert?[alert,container]:[container]};
  }
  async eventMessage(event,roles=[],{message,textOnly=false,isCurrent=()=>true}={}){
    const stats=this.statistics(event),key=this.stats.key(stats),existing=messageAttachments(message),filename=statsFilename(key);
    let image,fallback=textOnly;
    if(!textOnly)try{image=existing.some(a=>(a.name||a.filename)===filename)?{key,filename,description:statsText(stats,this.stats.design)}:await this.stats.render(stats);}catch{fallback=true;}
    if(!isCurrent())return {stale:true};this.guard?.();
    const body=this.publicEvent(event,roles,{image,stats});
    if(image?.buffer)body.files=[{attachment:image.buffer,name:image.filename}];
    if(message){
      body.attachments=[];
      for(const attachment of existing){
        const filename=attachment.name||attachment.filename;
        // Discord resolves a retained attachment:// reference by filename.
        if(image&&filename===image.filename)body.attachments.push({id:attachment.id,filename});
        else if(!isStatsAttachment(filename))body.attachments.push({id:attachment.id});
      }
    }
    return {body,fallback,key};
  }
  async prepareDM(userId) {
    try { return (await (await this.client.users.fetch(userId)).createDM()).id; }
    catch (error) { throw markDefinite(error); }
  }
  applicationView(event) {
    const decision=this.store.get("SELECT action,actor_id,created_at FROM audit WHERE event_id=? AND action IN ('APPROVED','REJECTED','CANCELLED','FORCE_ENDED') ORDER BY id DESC LIMIT 1",event.id);
    const pending=event.status==='PENDING'||event.status==='DRAFT';
    const label=pending?'⏳ 승인 대기':event.status==='REJECTED'?'❌ 거절 완료':event.status==='CANCELLED'?'⚪ 취소됨':'✅ 승인 완료';
    const embed=new EmbedBuilder().setColor(eventColor(event.status))
      .setTitle(`이벤트 ${label}`).setDescription(`**${event.title}**\n\n${event.description}`)
      .setFooter({text:`job:application:${event.id}`})
      .addFields({name:'주최자',value:`<@${event.owner_id}>`,inline:true},
        {name:'당첨 인원',value:`${event.winner_count}명`,inline:true},
        {name:'진행 시간 / 수령 시간',value:eventTimesText(event),inline:false},
        {name:'상품',value:productSummary(this.store,this.vault,event,{revealPrivate:true,limit:3})});
    embed.addFields(...roleConditionFields(event));
    if(!pending)embed.addFields({name:'진행 상태',value:statuses[event.status]||event.status,inline:true});
    if(event.proof_required)embed.addFields({name:'인증 안내',value:event.proof_instructions||'없음'});
    if(decision)embed.addFields({name:'처리자',value:decision.actor_id?`<@${decision.actor_id}>`:'기록 없음',inline:true},{name:'처리 시각',value:`<t:${Math.floor(decision.created_at/1000)}:F>`,inline:true});
    if(event.status==='REJECTED')embed.addFields({name:'거절 사유',value:event.rejection_reason||'사유 없음'});
    const components=[button(`ui:manageevent:${event.id}`,'이벤트·상품 확인',ButtonStyle.Secondary)];
    if(pending)components.push(button(`eapprove:${event.id}`,'승인·시작',ButtonStyle.Success),button(`ereject:${event.id}`,'거절',ButtonStyle.Danger));
    const channel=this.store.get("SELECT channel_id FROM jobs WHERE kind='start' AND ref_id=?",event.id)?.channel_id;
    if(event.public_message_id&&channel)components.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('이벤트 바로가기').setURL(`https://discord.com/channels/${event.guild_id}/${channel}/${event.public_message_id}`));
    return {content:'',embeds:[embed],components:[row(...components)],allowedMentions:{parse:[],users:[],roles:[]}};
  }
  async updateApplication(event) {
    const job=this.store.get("SELECT message_id,channel_id FROM jobs WHERE kind='application' AND ref_id=?",event.id);
    if(!job?.message_id||!job.channel_id)return;
    const channel=await this.client.channels.fetch(job.channel_id),message=await channel.messages.fetch(job.message_id);
    if(message.author.id!==this.client.user.id)throw new Error('APPLICATION_MESSAGE_IDENTITY_MISMATCH');
    await channel.messages.edit(job.message_id,this.applicationView(this.store.event(event.id)));
  }
  async updateWinnerDeadline(claim) {
    const notice=this.store.get("SELECT channel_id,message_id FROM jobs WHERE id=? AND status='DONE'",`winner:${claim.id}`);
    const channel=await this.client.channels.fetch(notice.channel_id);
    const message=await channel.messages.fetch(notice.message_id);
    const embed=message.embeds[0];
    if(message.author.id!==this.client.user.id||embed?.footer?.text!==`job:winner:${claim.id}`)throw new Error('WINNER_MESSAGE_IDENTITY_MISMATCH');
    const index=embed.fields.findIndex(field=>field.name==='수령 기한');
    if(index<0)throw new Error('WINNER_DEADLINE_FIELD_MISSING');
    const field=embed.fields[index],value=deadline(claim.claim_deadline);
    if(field.value===value)return;
    const updated=EmbedBuilder.from(embed).spliceFields(index,1,{...field,value});
    await channel.messages.edit(message.id,{embeds:[updated],allowedMentions:{parse:[],repliedUser:false}});
  }
  async retireEvent(job,event) {
    return this.publicLock(event.id,async()=>{
    const channel=await this.client.channels.fetch(job.channel_id),message=await channel.messages.fetch(job.message_id);
    if(message.author.id!==this.client.user.id)throw new Error('EVENT_MESSAGE_IDENTITY_MISMATCH');
    const current=this.store.event(event.id);
    const url=`https://discord.com/channels/${event.guild_id}/${job.channel_id}/${current.public_message_id}`;
    const attachments=messageAttachments(message).filter(a=>!isStatsAttachment(a.name||a.filename)).map(a=>({id:a.id}));
    await channel.messages.edit(job.message_id,{flags:MessageFlags.IsComponentsV2,content:null,embeds:[],attachments,components:[new TextDisplayBuilder().setContent(`이 이벤트는 최신 메시지로 이동했어요.\n[${event.title} · 최신 이벤트 보기](${url})`)],allowedMentions:{parse:[]}});
    if(this.publicViews.get(event.id)?.messageId===job.message_id)this.publicViews.delete(event.id);
    });
  }
  async sendPrize(channelId, event, claim, content) {
    let sending = false;
    try {
      const product=productInfo(this.store,this.vault,event,claim.slot,true);
      const channel = await this.client.channels.fetch(channelId);
      sending = true;
      return await channel.send({
        embeds: [new EmbedBuilder().setColor(0x57f287).setTitle(`${event.title} · ${claim.slot}번 ${product.name}`)
          .setDescription(content.text || '첨부된 상품 이미지를 확인해주세요.')
          .setFooter({ text: `giveaway-delivery:${claim.id}` })],
        files: files(content, 'prize'),
        components:product.direct?[row(profileButton(event.owner_id,'주최자 프로필 열기'))]:[],
        allowedMentions: { parse: [] },
        nonce: claim.delivery_nonce, enforceNonce: true,
      });
    } catch (error) { if (!sending) error.definite = true; throw markDefinite(error); }
  }
  async channelFor(job, event, claim) {
    if(job.kind==='proof')return job.id.includes(':host:')&&job.channel_id?job.channel_id:this.prepareDM(event.owner_id);
    if (job.channel_id) return job.channel_id;
    if(['bump','startAlert'].includes(job.kind))return this.store.get("SELECT channel_id FROM jobs WHERE kind='start' AND ref_id=?",event.id)?.channel_id;
    if(HOST_NOTICE_KINDS.has(job.kind))return this.prepareDM(event.owner_id);
    const settings = this.store.guild(event.guild_id);
    if (['application', 'deliveryIssue', 'drawIssue'].includes(job.kind)) return settings.manager_channel;
    if (['rejected'].includes(job.kind)) return this.prepareDM(event.owner_id);
    if (['rework', 'denied'].includes(job.kind)) return this.prepareDM(claim.user_id);
    if(['winner','closed'].includes(job.kind)&&event.public_message_id) {
      const original=this.store.get("SELECT channel_id FROM jobs WHERE kind='start' AND ref_id=?",event.id);
      if(original?.channel_id)return original.channel_id;
    }
    return settings.event_channel;
  }
  async sendNotification(job, event, claim) {
    let sending = false;
    try {
      const channelId = await this.channelFor(job, event, claim);
      const channel = await this.client.channels.fetch(channelId);
      // 전송 전에 대상 채널을 기록해 설정 변경·재시작 후에도 동일한 메시지를 찾습니다.
      this.store.run('UPDATE jobs SET channel_id=? WHERE id=?', channelId, job.id);
      const marker = `job:${job.id}`;
      const embed = new EmbedBuilder().setColor(0x5865f2).setFooter({ text: marker });
      if(['winner','received','hostReceived','hostStarted'].includes(job.kind))embed.setColor(messageColors.active);
      if(['proof','rework','deliveryIssue','drawIssue'].includes(job.kind))embed.setColor(messageColors.pending);
      if(['denied','rejected'].includes(job.kind))embed.setColor(messageColors.error);
      if(['expired','closed','hostCancelled','hostDraftExpired'].includes(job.kind))embed.setColor(messageColors.ended);
      let components = [], content = '';
      const users = [], roles = [];
      switch (job.kind) {
        case 'hostCreated':
          embed.setTitle('이벤트 초안 생성').setDescription(`**${event.title}**\n\n초안을 저장했어요. **내 신청**에서 이어서 작성한 뒤 승인 요청을 보내주세요.`);break;
        case 'hostDraftExpired':
          embed.setTitle('작성 중인 이벤트 초안 만료').setDescription(`**${event.title}**\n\n보관 기간 동안 수정하지 않아 초안이 만료됐어요. 등록한 상품 전달 원문은 삭제되었습니다.\n새 이벤트는 신청 안내에서 만들 수 있어요.`);break;
        case 'hostCancelled': {
          const action=this.store.get("SELECT action,actor_id FROM audit WHERE event_id=? AND action IN ('CANCELLED','DRAFT_REPLACED','FORCE_ENDED') ORDER BY id DESC LIMIT 1",event.id);
          const stopped=action?.action==='FORCE_ENDED';
          embed.setTitle(stopped?'이벤트 강제 종료':'이벤트 취소').setDescription(`**${event.title}**\n${stopped?'종료 처리자':'취소자'}: ${action?.actor_id?`<@${action.actor_id}>`:'확인되지 않음'}\n\n${stopped?'관리자가 진행 중인 이벤트를 강제 종료했어요.':action?.action==='DRAFT_REPLACED'?'새 초안 작성으로 기존 초안이 취소됐어요.':'이벤트가 취소됐어요.'}\n**내 신청**에서 처리 상태를 확인할 수 있어요.`);break;
        }
        case 'hostStarted':
          embed.setTitle('이벤트 진행 승인·게시 완료').setDescription(`**${event.title}**\n\n승인되어 참여를 받기 시작했어요.\n**참여 마감** ${deadline(event.ends_at)}`);break;
        case 'hostReceived': {
          const direct=isDirect(this.store,event.id,claim.slot);
          embed.setTitle(direct?'당첨자에게 연락 안내 완료':'당첨자 상품 수령 완료').setDescription(`**${event.title}**\n${claim.slot}번 상품: **${productInfo(this.store,this.vault,event,claim.slot,true).name}**\n당첨자: <@${claim.user_id}>${direct?'\n\n당첨자 프로필에서 개인 DM으로 연락해 실물 전달을 진행해주세요.\n이름·주소·연락처는 당첨자와 직접 주고받고 봇에 제출하지 마세요.\n이 안내는 배송·실물 수령 완료를 뜻하지 않습니다.':''}\n\n당첨 번호: \`${claim.id}\``);
          if(direct)components=[row(profileButton(claim.user_id,'당첨자 프로필 열기'))];
          break;
        }
        case 'application':
          sending=true;
          return await channel.send({...this.applicationView(this.store.event(event.id)),nonce:nonce(job.id),enforceNonce:true});
        case 'bump': {
          const current=this.store.event(event.id);
          if(current.status!=='RUNNING'||current.ends_at<=Date.now())throw Object.assign(new Error('EVENT_ENDED'),{definite:true,code:'EVENT_ENDED'});
          return await this.publicLock(event.id,async()=>{
            const {body}=await this.eventMessage(this.store.event(event.id));
            body.components.push(new TextDisplayBuilder().setContent(`-# job:${job.id}`));sending=true;
            const options={allowedMentions:{parse:[],users:[],roles:[]},nonce:nonce(job.id),enforceNonce:true};
            try{return await channel.send({...body,...options});}catch(error){if(!body.files?.length||!attachmentError(error))throw error;const fallback=await this.eventMessage(this.store.event(event.id),[],{textOnly:true});fallback.body.components.push(new TextDisplayBuilder().setContent(`-# job:${job.id}`));return channel.send({...fallback.body,...options});}
          });
        }
        case 'start': {
          sending = true;
          return await this.publicLock(event.id,async()=>{
            // A successfully posted message is the start of the event. The DB
            // transition still waits for Discord to confirm the send.
            const publicState=()=>{
              const latest=this.store.event(event.id);
              return latest.status==='STARTING'?{...latest,status:'RUNNING',ends_at:null}:latest;
            };
            const {body}=await this.eventMessage(publicState(),roles);
            const options={allowedMentions:{parse:[],users,roles},nonce:nonce(job.id),enforceNonce:true};
            try{return await channel.send({...body,...options});}
            catch(error){
              if(!body.files?.length||!attachmentError(error))throw error;
              const fallback=await this.eventMessage(publicState(),roles,{textOnly:true});
              return channel.send({...fallback.body,...options});
            }
          });
        }
        case 'startAlert': {
          const latest=this.store.event(event.id);
          if(latest.status!=='RUNNING'||latest.ends_at<=Date.now())throw Object.assign(new Error('EVENT_ENDED'),{code:'EVENT_ENDED'});
          const original=this.store.get("SELECT message_id FROM jobs WHERE id=? AND status='DONE'",`start:${event.id}`);
          if(!original?.message_id)throw new Error('START_MESSAGE_UNCONFIRMED');
          const selected=JSON.parse(this.store.guild(event.guild_id).mention_roles);
          if(!selected.length)throw Object.assign(new Error('NOTICE_DISABLED'),{code:'NOTICE_DISABLED'});
          const mentions=selected.map(id=>`<@&${id}>`).join(' ');
          sending=true;
          return await channel.send({
            content:mentions,
            allowedMentions:{parse:[],roles:selected,users:[]},
            nonce:nonce(job.id),
            enforceNonce:true,
          });
        }
        case 'winner':
          content = `<@${claim.user_id}>`; users.push(claim.user_id);
          embed.setTitle('당첨을 축하해요!').setDescription(`**${event.title}**\n\n${claim.slot}번 상품: **${productInfo(this.store,this.vault,event,claim.slot).name}**\n${event.proof_required?'수령 버튼을 누른 뒤 **5분 안에 인증 자료**를 제출해주세요.':isDirect(this.store,event.id,claim.slot)?'수령 버튼을 누르면 주최자와 연락할 수 있도록 개인 DM으로 안내해요.':'수령 버튼을 누르면 개인 DM으로 상품을 보내드려요.'}\n\n당첨 번호: \`${claim.id}\``)
            .addFields({name:'수령 기한',value:claim.claim_deadline?deadline(claim.claim_deadline):`당첨 안내 게시 확인 후 ${formatMinutes(event.claim_ms/60_000)} 이내`,inline:true},{name:'전달 방식',value:isDirect(this.store,event.id,claim.slot)?'실물 · 주최자 연락':'디지털 · 개인 DM',inline:true});
          components = [row(button(`claim:${claim.id}`, '수령', ButtonStyle.Success))];
          break;
        case 'proof':
          embed.setTitle('주최자 인증 검수 요청').setDescription(`**${event.title}**\n${claim.slot}번 상품: **${productInfo(this.store,this.vault,event,claim.slot,true).name}**\n당첨자: <@${claim.user_id}>\n\n**인증 자료 확인·검수**에서 승인·보완 요청·거절을 선택해주세요.\nDM을 사용할 수 없으면 내 신청 → 내 이벤트 인증 대기에서 확인할 수 있어요.\n\n당첨 번호: \`${claim.id}\` · 제출 ${claim.proof_version}차`);
          components = [row(button(`pview:${claim.id}`, '인증 자료 확인·검수'))];
          break;
        case 'rework': {
          const feedback = claim.feedback ? this.vault.open(claim.feedback, `feedback:${claim.id}`).text : '자료를 보완해주세요.';
          embed.setTitle('인증 보완 요청').setDescription(`**${event.title}**\n${claim.slot}번 상품: **${productInfo(this.store,this.vault,event,claim.slot,true).name}**\n\n**보완할 내용**\n${feedback}\n\n이 DM의 **보완 제출** 버튼으로 사진·메시지를 다시 제출해주세요.\n당첨 번호: \`${claim.id}\``).addFields({name:'재제출 기한 · 5분',value:deadline(claim.submit_deadline)});
          components=[row(button(`ui:proofupload:${claim.id}:${claim.proof_version}`,'보완 제출',ButtonStyle.Success),button(`proofstatus:${claim.id}`,'상태 확인',ButtonStyle.Secondary))];
          break;
        }
        case 'denied': embed.setTitle('인증 거절').setDescription(`이벤트: ${event.title}\n당첨 번호: ${claim.id}\n해당 당첨 자리는 리롤됩니다.`); break;
        case 'expired': embed.setTitle('당첨 자리 리롤').setDescription(`이벤트: ${event.title}\n당첨 번호: ${claim.id}\n기존 당첨이 종료되어 해당 자리의 후보를 다시 추첨합니다.`); break;
        case 'received': embed.setTitle(isDirect(this.store,event.id,claim.slot)?'주최자 연락 안내 완료':'상품 수령 완료').setDescription(`**${event.title}**\n\n${claim.slot}번 상품: **${productInfo(this.store,this.vault,event,claim.slot).name}**\n당첨자: <@${claim.user_id}>\n-# 당첨 번호: ${claim.id}`); break;
        case 'deliveryIssue': embed.setTitle('상품 전달 상태 확인 필요').setDescription(`이벤트: ${event.title}\n당첨 번호: ${claim.id}\n상태: ${statuses[claim.status]}\n실패 건은 내 당첨의 다시 시도 버튼, 결과 불명 건은 관리자 메뉴의 지급 결과 확인 버튼을 사용해주세요.`); break;
        case 'drawIssue': embed.setTitle('추첨 지연').setDescription(`이벤트: ${event.title}\n이벤트 번호: ${event.id}\n참여자 역할 확인에 실패해 추첨을 보류했어요. 서버 접근 권한과 네트워크를 확인해주세요. 다음 주기에 재시도합니다.`); break;
        case 'rejected': embed.setTitle('이벤트 신청 거절').setDescription(`이벤트: ${event.title}\n이벤트 번호: ${event.id}\n사유: ${event.rejection_reason}\n봇의 상품 원문은 삭제되었습니다.`); break;
        case 'closed': {
          const sent = this.store.get("SELECT count(*) n FROM prizes WHERE event_id=? AND status='DELIVERED'", event.id).n;
          const directSent=this.store.get("SELECT count(*) n FROM prizes WHERE event_id=? AND status='DELIVERED' AND delivery_mode='DIRECT'",event.id).n;
          const results=[sent-directSent?`디지털 지급 완료: ${sent-directSent}건`:'',directSent?`실물 연락 안내 완료: ${directSent}건`:''].filter(Boolean).join('\n');
          embed.setTitle(this.eventStatus(event)==='강제 종료'?'이벤트 강제 종료':event.status === 'CANCELLED' ? '이벤트 취소' : '이벤트 마감').setDescription(`**${event.title}**\n\n**처리 완료 ${sent}/${event.winner_count}**${results?'\n'+results:''}\n\n${sent < event.winner_count ? '남은 미지급 상품 원문은 삭제되었습니다.' : directSent?'실물 전달은 주최자와 당첨자가 개인 DM으로 진행합니다.':'모든 상품이 지급되었습니다.'}`);
          break;
        }
        default: throw Object.assign(new Error('알림 종류 오류'), { definite: true });
      }
      if(HOST_NOTICE_KINDS.has(job.kind))embed.setDescription(embed.data.description+'\n\n-# 주최 알림 끄기: /gon alert off');
      if(HOST_NOTICE_KINDS.has(job.kind)&&this.store.get('SELECT enabled FROM notification_prefs WHERE user_id=?',event.owner_id)?.enabled===0)throw Object.assign(new Error('NOTICE_DISABLED'),{code:'NOTICE_DISABLED',definite:true});
      sending = true;
      const reply=['winner','closed'].includes(job.kind)&&event.public_message_id?{messageReference:event.public_message_id,failIfNotExists:false}:undefined;
      return await channel.send({ content, embeds: [embed], components, allowedMentions: { parse: [], users, roles, ...(reply?{repliedUser:false}:{}) }, ...(reply?{reply}:{}), nonce: nonce(job.id), enforceNonce: true });
    } catch (error) { if (!sending) error.definite = true; throw markDefinite(error); }
  }
  async findMessage(channelId, marker, since = 0, deliveryNonce = null,componentId=null,contentSuffix=null) {
    if (!channelId) return null;
    const channel = await this.client.channels.fetch(channelId);
    let before;
    for (let page = 0; page < 10; page++) {
      const messages = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
      const found = messages.find(message => message.author.id === this.client.user.id &&
        ((deliveryNonce && String(message.nonce) === deliveryNonce) || (contentSuffix&&message.content?.endsWith(contentSuffix)) || (componentId&&JSON.stringify((message.components||[]).map(c=>c.toJSON?c.toJSON():c)).includes(`"custom_id":"${componentId}"`)) || message.embeds?.some(embed => embed.footer?.text === marker || embed.footer?.text?.endsWith(` · ${marker}`)) || (marker.startsWith('job:bump:')&&(message.components||[]).some(c=>(c.content||c.data?.content)===`-# ${marker}`))));
      if (found) return found;
      if (!messages.size || messages.size < 100 || messages.last().createdTimestamp < since - 60_000) return null;
      before = messages.last().id;
    }
    return null;
  }
  findPrize(claim) { return this.findMessage(claim.dm_channel_id, `giveaway-delivery:${claim.id}`, claim.send_started, claim.delivery_nonce); }
  async findNotification(job, event, claim) {
    const channel=await this.channelFor(job,event,claim);
    if(job.kind==='startAlert') {
      const original=this.store.get("SELECT message_id FROM jobs WHERE id=? AND status='DONE'",`start:${event.id}`);
      if(!original?.message_id)return null;
      // Older sends may still need confirmation after upgrading.
      return this.findMessage(channel,`job:${job.id}`,job.created_at,nonce(job.id),null,`\n새 이벤트가 시작됐어요. ${startAlertLink(event.guild_id,channel,original.message_id)}`);
    }
    if(job.kind==='bump')return this.findMessage(channel,`job:${job.id}`,job.created_at,nonce(job.id));
    if(job.kind==='proof')return this.findMessage(channel,`job:${job.id}`,job.created_at,null,`papprove:${claim.id}:${claim.proof_version}`);
    if(job.kind==='rework')return this.findMessage(channel,`job:${job.id}`,job.created_at,null,`ui:proofupload:${claim.id}:${claim.proof_version}`);
    if(job.kind==='start') {
      const found=await this.findMessage(channel,`GiveON · 이벤트 ${event.id}`,job.created_at,null,`join:${event.id}`);
      if(found) return found;
    }
    return this.findMessage(channel,`job:${job.id}`,job.created_at);
  }
  async updateEvent(event,{isCurrent=()=>true,refreshRevision=()=>{},textOnly=false}={}) {
    return this.publicLock(event.id,async()=>{
    event=this.store.event(event.id)||event;
    const job = this.store.get("SELECT channel_id FROM jobs WHERE kind='start' AND ref_id=?", event.id);
    if (!job?.channel_id) return;
    const channel = await this.client.channels.fetch(job.channel_id);
    const messageId=event.public_message_id;
    let message;try{message=await channel.messages.fetch(messageId);}catch(error){if(error.code===10008)this.publicViews.delete(event.id);throw error;}
    if(message?.author?.id!==this.client.user.id) throw new Error('EVENT_MESSAGE_IDENTITY_MISMATCH');
    // Network fetches may have taken a while. Capture the current revision and
    // read the current DB snapshot together before rendering, including fallback.
    refreshRevision();event=this.store.event(event.id)||event;
    if(event.public_message_id!==messageId)return {stale:true};
    let alert='';const visit=c=>{const raw=c.data||c;if(raw.type===10&&raw.id===roleAlertId)alert=raw.content||c.content||'';for(const child of c.components||raw.components||[])visit(child);};for(const c of message.components||[])visit(c);
    const notificationText=alert||message.content||((message.components||[]).filter(c=>c.type===10).map(c=>c.content||c.data?.content||'').join(' '));
    const roles=[...notificationText.matchAll(/<@&(\d+)>/g)].map(match=>match[1]);
    const current=()=>isCurrent()&&this.store.event(event.id)?.public_message_id===event.public_message_id;
    let rendered=await this.eventMessage(event,roles,{message,isCurrent:current,textOnly});if(rendered.stale)return {stale:true};
    const fingerprint=body=>createHash('sha256').update(JSON.stringify(body.components.map(c=>c.toJSON()))).digest('hex');
    const digest=fingerprint(rendered.body),previous=this.publicViews.get(event.id);
    if(previous?.messageId===event.public_message_id&&previous.digest===digest)return {retry:rendered.fallback,retryAfterMs:5000,unchanged:true};
    if(!current())return {stale:true};this.guard?.();
    // The card is posted without user pings; edits list the host so every viewer sees the name.
    try{await channel.messages.edit(event.public_message_id,{...rendered.body,content:null,embeds:[],allowedMentions:editMentions(rendered.body)});}catch(error){
      if(rendered.fallback||!attachmentError(error))throw error;
      rendered=await this.eventMessage(this.store.event(event.id),roles,{message,textOnly:true,isCurrent:current});if(rendered.stale)return {stale:true};
      await channel.messages.edit(event.public_message_id,{...rendered.body,content:null,embeds:[],allowedMentions:editMentions(rendered.body)});rendered.fallback=true;
    }
    if(['COMPLETED','CANCELLED','REJECTED'].includes(event.status))this.publicViews.delete(event.id);else this.publicViews.set(event.id,{messageId:event.public_message_id,digest:fingerprint(rendered.body)});
    return {retry:rendered.fallback,retryAfterMs:5000};
    });
  }
}

export const buttons = { row, button };
