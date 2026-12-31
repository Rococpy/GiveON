import { ButtonStyle, MessageFlags, PermissionFlagsBits,StringSelectMenuBuilder,ContainerBuilder,TextDisplayBuilder } from 'discord.js';
import { isMessageChannel } from './channel-types.js';
import { UserError } from './engine.js';
import { readContent } from './media.js';
import { btn, row, back, payload, createModal, applicationNotesModal, contentModal, reasonModal, proofSettingsModal, roleMenu, channelMenu, listView, eventView, participantsView, claimView,templateCreateModal,templateMetaModal,templateProofModal,productModal,productsView,repeatLimitModal,timeLimitsModal,applicationLimitsModal,roleSelectionVersion } from './ui.js';
import { timeLimitsText } from './time-limits.js';
import { applicationLimitsText } from './application-limits.js';
import { confirmPublicNotice } from './discord-transport.js';
import { editMentions } from './message-format.js';
import { DraftFlow } from './drafts.js';
import { SetupFlow } from './setup.js';
import { ProofFlow } from './proof-flow.js';
import { ModerationFlow } from './moderation.js';
import { commandAction } from './commands.js';
import { statuses,statusLabel,messageColors } from './presentation.js';

const requireThat = (condition,message) => { if (!condition) throw new UserError(message); };
const ROLES = { manager_roles:'관리 역할',condition_roles:'조건에 사용할 역할 목록',blocked_roles:'공통 참여 금지 역할',mention_roles:'이벤트 알림 역할' };
const staleRolesNotice='현재 역할 목록을 다시 불러왔어요. 선택을 확인한 뒤 다시 비워주세요.';
const withRoleNotice=view=>({...view,content:staleRolesNotice+'\n\n'+view.content});
import { parseTimeInput } from './time-limits.js';

const parseInteger = value => /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
const pageNumber = value => { const n=parseInteger(value || '0'); requireThat(Number.isSafeInteger(n)&&n>=0&&n<=50000,'페이지 번호가 잘못되었어요.'); return n; };
// Discord sends the clicking member's roles and permissions with every guild interaction.
// Modals must be opened within 3 seconds, so modal-opening paths use this instead of a REST lookup;
// every submission is checked again with a fresh REST lookup.
const interactionActor = i => {
  const member=i.member,roles=Array.isArray(member?.roles)?member.roles:member?.roles?.cache?[...member.roles.cache.keys()]:null;
  if(!roles||!i.memberPermissions)return null;
  const admin=i.guild?.ownerId===i.user.id||i.memberPermissions.has(PermissionFlagsBits.Administrator)||i.memberPermissions.has(PermissionFlagsBits.ManageGuild);
  return {userId:i.user.id,roles,isBot:Boolean(i.user.bot),adminGuildIds:admin?[i.guildId]:[]};
};
const contentFromModal = i => readContent(i.fields.getTextInputValue('text'), [...(i.fields.getUploadedFiles('images')?.values() || [])]);

export function handler(engine,transport) {
  const store=engine.store;
  const flow=new DraftFlow(engine,transport);
  const setup=new SetupFlow(engine,transport);
  const proof=new ProofFlow(engine),moderation=new ModerationFlow(engine,transport);
  const v2Replies=new WeakSet();
  const respond=async(i,{withoutImage,...value}) => {
    const nativeCard=Boolean(Number(value.flags||0)&MessageFlags.IsComponentsV2);
    if(nativeCard||v2Replies.has(i)){
      v2Replies.add(i);
      const components=nativeCard?value.components:[new ContainerBuilder().setAccentColor(messageColors.error).addTextDisplayComponents(new TextDisplayBuilder().setContent(value.content||'현재 상태를 다시 확인해주세요.')),...(value.components||[])];
      // A V2 reply cannot return to legacy content, including on pagination errors.
      return i.editReply({...(withoutImage||value),...(withoutImage?{files:[]}:{}),content:null,embeds:[],attachments:[],components,flags:MessageFlags.IsComponentsV2,allowedMentions:editMentions({components},{exclude:[i.user.id]})});
    }
    const edit=body=>i.editReply({content:'',embeds:[],components:[],attachments:[],...body,allowedMentions:editMentions(body,{exclude:[i.user.id]})});
    try{return await edit(value);}
    catch(error){
      if(!withoutImage||![400,403,413].includes(error.status))throw error;
      return edit(withoutImage);
    }
  };
  const draft=(gid,actor,eid) => {
    const event=engine.event(eid,gid);
    requireThat(event.owner_id===actor.userId&&event.status==='DRAFT','본인의 신청 전 초안에서만 설정할 수 있어요.');
    return event;
  };
  const own=(gid,actor,cid) => {
    const value=engine.claim(cid,gid);
    requireThat(value.claim.user_id===actor.userId,'당첨자 본인만 사용할 수 있어요.');
    return value;
  };
  const renderEvent=async(i,a,eid,page=0,manage=false,full=false) => {
    if(manage)engine.requireManager(i.guildId,a);
    const e=engine.visibleEvent(i.guildId,a,eid);
    return respond(i,e.status==='DRAFT'&&e.owner_id===a.userId?await flow.view(i.guildId,a,eid):eventView(engine,transport,i.guildId,a,eid,page,manage,full));
  };
  const renderClaim=(i,a,cid,manage=false) => {
    if (manage) engine.requireManager(i.guildId,a); else own(i.guildId,a,cid);
    return respond(i,claimView(engine,i.guildId,a,cid,manage));
  };
  function eventsList(i,a,mode,page) {
    if (mode!=='mine') engine.requireManager(i.guildId,a);
    const records=mode==='pending'?store.all("SELECT id,title,status FROM events WHERE guild_id=? AND status='PENDING' ORDER BY created_at DESC,id DESC LIMIT 21 OFFSET ?",i.guildId,page*20):mode==='events' ? store.all('SELECT id,title,status FROM events WHERE guild_id=? ORDER BY created_at DESC,id DESC LIMIT 21 OFFSET ?',i.guildId,page*20) :
      store.all('SELECT id,title,status FROM events WHERE guild_id=? AND owner_id=? ORDER BY created_at DESC,id DESC LIMIT 21 OFFSET ?',i.guildId,a.userId,page*20);
    const view=listView(mode==='events'?'전체 이벤트':mode==='pending'?'승인 대기':'내 신청',records,page,`ui:${mode}`,mode==='mine'?'pick:event':'pick:event:manage',e=>statuses[e.status]);
    if(mode==='mine')view.components.unshift(row(btn('ui:reviews:0','내 이벤트 인증 대기')));
    return respond(i,view);
  }
  function claimsList(i,a,mode,page,eid=null) {
    const clauses=['e.guild_id=?'],args=[i.guildId];
    if (mode==='wins') { clauses.push('c.user_id=?'); args.push(a.userId); }
    else if(mode==='reviews'){clauses.push("e.owner_id=? AND c.status='REVIEW'");args.push(a.userId);}
    else {
      engine.requireManager(i.guildId,a);
      if (mode==='reviews') clauses.push("c.status='REVIEW'");
      else if (mode==='issues') clauses.push("c.status='DELIVERY_UNKNOWN'");
      else { engine.event(eid,i.guildId); clauses.push('c.event_id=?'); args.push(eid); }
    }
    const records=store.all(`SELECT c.id,c.event_id,e.title,c.slot,c.status FROM claims c JOIN events e ON c.event_id=e.id WHERE ${clauses.join(' AND ')} ORDER BY c.created_at DESC,c.id DESC LIMIT 21 OFFSET ?`,...args,page*20);
    const prefix=mode==='eventclaims'?`ui:eventclaims:${eid}`:`ui:${mode}`;
    return respond(i,listView({wins:'내 당첨',reviews:'내 이벤트 인증 검수 대기',issues:'지급 누락 확인',eventclaims:'이벤트 당첨 관리'}[mode],records,page,prefix,`pick:claim:${mode==='wins'?'own':mode==='reviews'?'reviewer':'manager'}`,c=>`${c.slot}번 · ${statusLabel(c.status,c.status==='DELIVERED'?engine.direct(c.event_id,c.slot):undefined)}`));
  }
  function adminView(i,a) {
    setup.requireReady(i.guildId,a);
    const settings=store.guild(i.guildId);
    return respond(i,payload(`**GiveON 관리자**\n공개 채널: ${settings.event_channel?`<#${settings.event_channel}>`:'미설정'}\n이벤트 승인 채널: ${settings.manager_channel?`<#${settings.manager_channel}>`:'미설정'}\n심사·운영 업무를 선택하세요.`,[
      row(btn('ui:pending:0','승인 대기'),btn('ui:events:0','전체 이벤트',ButtonStyle.Secondary),btn('ui:issues:0','지급 누락 확인',ButtonStyle.Secondary)),
      row(btn('ui:channels','서버 설정',ButtonStyle.Secondary),btn('tpl:list:0','템플릿',ButtonStyle.Secondary)),
      row(btn('host:list:0','주최 제한',ButtonStyle.Secondary),btn('ui:home','닫기',ButtonStyle.Secondary)),
    ]));
  }
  function settingsView(i,a,key='condition_roles',notice='',confirmClear=false) {
    engine.requireManager(i.guildId,a);
    requireThat(Object.hasOwn(ROLES,key),'지원하지 않는 역할 설정이에요.');
    if(key==='manager_roles')requireThat(engine.serverAdmin(i.guildId,a),'관리 역할은 이 서버의 서버 관리 권한 보유자만 설정할 수 있어요.');
    const s=store.guild(i.guildId);
    const limited=store.repeatLimit(i.guildId);
    const roleHint=key==='condition_roles'?'\n참여 가능·차단 조건에 표시할 후보 목록입니다.':key==='mention_roles'?'\n이벤트가 게시된 뒤 별도 메시지로 멘션할 역할입니다. 모두 비우면(선택을 지운 뒤 **모두 비우기**) 시작 알림을 보내지 않습니다.':'';
    return respond(i,payload(`**서버 설정**${notice?`\n${notice}`:''}\n공개 채널: ${s.event_channel?`<#${s.event_channel}>`:'미설정'}\n승인 채널: ${s.manager_channel?`<#${s.manager_channel}>`:'미설정'}\n채널과 역할은 선택하면 바로 저장돼요. 채널을 비우면 기존 설정을 유지해요.\n현재 역할 설정: **${ROLES[key]}**${roleHint}\n연속 당첨 제한: **${limited?'최근 '+limited+'회':'꺼짐'}**\n시간 범위: **${timeLimitsText(engine.timeLimits(i.guildId))}**\n${applicationLimitsText(engine.applicationLimits(i.guildId))}`, [
      channelMenu('event_channel','이벤트 공개 채널',s.event_channel,key),channelMenu('manager_channel','이벤트 승인 채널',s.manager_channel,key),
      row(new StringSelectMenuBuilder().setCustomId('ui:settingskind').setPlaceholder('설정할 역할 종류').addOptions(Object.entries(ROLES).filter(([name])=>name!=='manager_roles'||engine.serverAdmin(i.guildId,a)).map(([name,label])=>({label,value:name,default:name===key})))),
      roleMenu(`ui:roleset:${key}`,ROLES[key],JSON.parse(s[key])),row(btn('ui:timelimits','시간 범위'),btn('ui:applicationlimits','신청 제한'),btn('ui:applicationstorage','보관·용량'),...(confirmClear?[]:[btn('ui:repeatlimit','연속 당첨 제한',ButtonStyle.Secondary)]),btn('ui:admin','관리자로',ButtonStyle.Secondary),...(confirmClear?[btn(`ui:roleclear:${key}:${roleSelectionVersion(s[key])}`,'모두 비우기',ButtonStyle.Danger)]:[])),
    ]));
  }
  async function configureChannel(i,a,key,roleKind='condition_roles') {
    engine.requireManager(i.guildId,a);
    requireThat(['event_channel','manager_channel'].includes(key),'지원하지 않는 채널 설정이에요.');
    requireThat(Object.hasOwn(ROLES,roleKind),'지원하지 않는 역할 설정이에요.');
    if(roleKind==='manager_roles')requireThat(engine.serverAdmin(i.guildId,a),'관리 역할은 이 서버의 서버 관리 권한 보유자만 설정할 수 있어요.');
    requireThat(Array.isArray(i.values)&&i.values.length<=1,'채널을 하나만 선택해주세요.');
    if(!i.values.length)return settingsView(i,a,roleKind,'기존 채널 설정을 유지했어요. 변경할 채널을 선택해주세요.');
    requireThat(/^\d{15,22}$/.test(i.values[0]),'채널을 다시 선택해주세요.');
    const guild=await i.client.guilds.fetch(i.guildId);
    const channel=await guild.channels.fetch(i.values[0]).catch(error=>{
      if([10003,50001,50013].includes(error.code))throw new UserError('채널이 삭제되었거나 봇이 접근할 수 없어요. 채널과 권한을 확인하고 다시 선택해주세요.');
      throw error;
    });
    const me=await guild.members.fetchMe();
    requireThat(isMessageChannel(channel)&&channel.guildId===i.guildId,'이 서버의 텍스트 채널 또는 공지 채널을 선택해주세요.');
    requireThat(channel.permissionsFor(me)?.has([PermissionFlagsBits.ViewChannel,PermissionFlagsBits.SendMessages,PermissionFlagsBits.EmbedLinks,PermissionFlagsBits.AttachFiles,PermissionFlagsBits.ReadMessageHistory]),'봇에게 채널 보기·전송·임베드·첨부·기록 읽기 권한이 필요해요.');
    a=await transport.member(i.guildId,i.user.id);
    requireThat(a,'서버 멤버 정보를 확인하지 못했어요.');
    engine.requireManager(i.guildId,a);
    if(roleKind==='manager_roles')requireThat(engine.serverAdmin(i.guildId,a),'관리 역할은 이 서버의 서버 관리 권한 보유자만 설정할 수 있어요.');
    const s=store.guild(i.guildId),other=key==='event_channel'?'manager_channel':'event_channel';
    requireThat(channel.id!==s[other],'공개 채널과 관리 채널은 서로 달라야 해요.');
    if(key==='manager_channel')requireThat(channel.id!==store.get('SELECT channel_id FROM panels WHERE guild_id=?',i.guildId)?.channel_id,'승인 채널은 신청 안내 채널과 달라야 해요.');
    if (key==='manager_channel') requireThat(!channel.permissionsFor(guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel),'관리 채널은 @everyone의 채널 보기 권한을 차단해주세요.');
    engine.configure(i.guildId,a,key,channel.id);
    return settingsView(i,a,roleKind);
  }
  function rolesView(i,a,key) {
    engine.requireManager(i.guildId,a);
    requireThat(Object.hasOwn(ROLES,key),'지원하지 않는 역할 설정이에요.');
    if (key==='manager_roles') requireThat(engine.serverAdmin(i.guildId,a),'관리 역할은 이 서버의 서버 관리 권한 보유자만 설정할 수 있어요.');
    return settingsView(i,a,key);
  }
  async function conditionView(i,a,eid) {
    return await respond(i,await flow.conditions(i.guildId,a,eid));
  }
  return async i => {
    const chat=i.isChatInputCommand(),button=i.isButton(),modal=i.isModalSubmit(),select=i.isAnySelectMenu?.()||false;
    if (!chat&&!button&&!modal&&!select) return;
    if(proof.matches(i))return proof.handle(i);
    if((i.customId||'').startsWith('mod:')||(i.customId||'').startsWith('form:report:')) {
      try{return await i.reply({...payload('이 버튼은 더 이상 사용하지 않습니다. 이벤트·당첨 번호는 서버의 /gon log로 조회해주세요.'),...(i.inGuild()?{flags:MessageFlags.Ephemeral}:{})});}catch{return;}
    }
    let a;
    try {
      requireThat(i.inGuild(),'이벤트가 열리는 서버에서 사용해주세요.');
      // 이용 안내는 DB 실행 잠금이나 멤버 조회를 기다리지 않고 즉시 응답합니다.
      if(button&&i.customId==='ui:help')return await i.reply({...payload('**GiveON 이용 안내**\n**참여** · 공개 이벤트의 참여 버튼을 누르세요. 한 이벤트에서 한 자리만 당첨될 수 있어요.\n**수령** · 당첨 안내에서 수령을 누르세요. 인증이나 보완 제출이 필요하면 5분 안에 제출하세요. 받은 상품은 DM에 보관하세요.\n**신청** · 상품을 등록하고 승인 요청을 보내세요. 내 신청과 내 당첨에서 이어서 진행할 수 있어요.',[back()]),flags:MessageFlags.Ephemeral});
      engine.guard();
      const parts=(i.customId||'').split(':'),[kind,action,arg,extra]=parts;
      const claimAction=button&&['claim','claimlist','claimping'].includes(kind);
      const command=chat?commandAction(i):null;
      const reviewEdit=select&&kind==='flow'&&action==='reviewedit'&&i.values.length===1?i.values[0]:null;
      const mayOpenModal=['details','notes'].includes(reviewEdit)||(chat&&command==='init')||claimAction||(button&&((kind==='host'&&['new','edit'].includes(action))||(kind==='setup'&&action==='open')||(kind==='ui'&&['prizeform','proofsettings','repeatlimit','timelimits','applicationlimits','applicationstorage'].includes(action))||kind==='ereject'||(kind==='flow'&&(['details','prize','product','replacecustom','applicationnotes'].includes(action)||(action==='custom'&&arg==='new')))||(kind==='tpl'&&['new','meta','proof'].includes(action))))||(select&&kind==='flow'&&(action==='replacetemplate'||(action==='template'&&arg==='new')));
      const defer=()=>{
        if(i.message?.flags?.has(MessageFlags.Ephemeral)&&typeof i.deferUpdate==='function'){
          if(i.message.flags.has(MessageFlags.IsComponentsV2))v2Replies.add(i);
          return i.deferUpdate();
        }
        return i.deferReply({flags:MessageFlags.Ephemeral});
      };
      if(!mayOpenModal) await defer();
      if(button)confirmPublicNotice(engine,i.guildId,i.client?.user?.id,i.message);
      a=modal&&kind==='form'&&action==='proof'?{userId:i.user.id,roles:[],isBot:i.user.bot}:(mayOpenModal&&interactionActor(i))||await transport.member(i.guildId,i.user.id);
      requireThat(a,'서버 멤버 정보를 확인하지 못했어요.');
      let claimId;
      if (claimAction) {
        if (kind==='claimping') {
          const notice=store.get("SELECT message_id,channel_id FROM jobs WHERE id=? AND status='DONE'",`winnerPing:${action}`);
          requireThat(notice?.message_id&&notice.message_id===i.message?.id&&notice.channel_id===i.channelId,'원래 재추첨 안내에서 상품 수령하기를 눌러주세요.');
          claimId=store.winnerPingClaims(action).find(member=>member.user_id===a.userId)?.id;
          requireThat(claimId,'이 안내에 표시된 새 당첨자만 수령할 수 있어요.');
        } else if (kind==='claimlist') {
          const notice=store.winnerList(action);
          requireThat(notice?.message_id&&notice.message_id===i.message?.id&&notice.channel_id===i.channelId,'원래 당첨 안내에서 상품 수령하기를 눌러주세요.');
          claimId=engine.ownEventClaim(i.guildId,a,action);
        } else claimId=action;
      }
      if(command==='reqblock')setup.requireReady(i.guildId,a);
      if(moderation.matches(i)){
        if(mayOpenModal)return await moderation.handle(i,a);
        return await respond(i,await moderation.handle(i,a));
      }
      if(chat&&command==='init')return await i.showModal(setup.start(i.guildId,a,i.channelId));
      if(button&&kind==='setup'&&action==='open')return await i.showModal(setup.modal(i.guildId,a,arg,extra));
      // 모달은 최초 응답으로 열어야 합니다. 데이터 접근 권한은 제출 시에도 다시 확인합니다.
      if (button||select) {
        let form;
        if(kind==='ui'&&['applicationlimits','applicationstorage'].includes(action)){setup.requireReady(i.guildId,a);form=applicationLimitsModal(engine.applicationLimits(i.guildId),action==='applicationstorage');}
        if(kind==='flow'&&arg==='new'&&['custom','template'].includes(action)&&engine.resumableDraft(i.guildId,a)){await defer();return await respond(i,flow.choose(i.guildId,a));}
        if(kind==='ui'&&action==='repeatlimit'){setup.requireReady(i.guildId,a);form=repeatLimitModal(store.repeatLimit(i.guildId));}
        if(kind==='ui'&&action==='timelimits'){setup.requireReady(i.guildId,a);form=timeLimitsModal(engine.timeLimits(i.guildId));}
        if(kind==='flow'&&action==='custom'&&arg==='new')form=createModal(null,engine.timeLimits(i.guildId));
        if(kind==='flow'&&['replacecustom','replacetemplate'].includes(action)){
          draft(i.guildId,a,arg);
          form=action==='replacecustom'?createModal(null,engine.timeLimits(i.guildId),arg):templateCreateModal(engine.templateForUse(i.values[0],i.guildId),null,engine.timeLimits(i.guildId),arg);
        }
        if(kind==='flow'&&(action==='details'||reviewEdit==='details')){
          const e=draft(i.guildId,a,arg),selected=store.get('SELECT template_id FROM draft_steps WHERE event_id=?',arg);
          form=selected?.template_id?templateCreateModal(engine.template(selected.template_id,i.guildId),e,engine.timeLimits(i.guildId)):createModal(e,engine.timeLimits(i.guildId));
        }
        if(kind==='flow'&&action==='template'&&arg==='new')form=templateCreateModal(engine.templateForUse(i.values[0],i.guildId),null,engine.timeLimits(i.guildId));
        if(kind==='flow'&&(action==='applicationnotes'||reviewEdit==='notes'))form=applicationNotesModal(draft(i.guildId,a,arg));
        if(kind==='flow'&&action==='product'){const e=draft(i.guildId,a,arg),slot=Number(extra);requireThat(Number.isInteger(slot)&&slot>=1&&slot<=e.winner_count,'상품 번호를 확인해주세요.');form=productModal(e,engine.product(e,slot,true),Boolean(store.get('SELECT secret IS NOT NULL filled FROM prizes WHERE event_id=? AND slot=?',e.id,slot)?.filled));}
        if(kind==='flow'&&action==='prize'){
          const e=draft(i.guildId,a,arg),slot=Number(extra);requireThat(Number.isInteger(slot)&&slot>=1&&slot<=e.winner_count,'상품 자리 번호가 잘못되었어요.');
          requireThat(!engine.direct(e.id,slot),'실물 자리는 연락 안내가 자동 준비되어 디지털 상품 입력이 필요하지 않아요.');
          form=contentModal(`form:prize:${arg}:${slot}`,`${slot}번 상품 내용`);
        }
        if(kind==='tpl'&&['new','meta','proof'].includes(action)){
          engine.requireManager(i.guildId,a);
          form=action==='new'?templateMetaModal():action==='meta'?templateMetaModal(engine.template(arg,i.guildId)):templateProofModal(engine.template(arg,i.guildId));
        }
        if (kind==='ui'&&action==='prizeform') {
          const e=draft(i.guildId,a,arg),slot=store.get("SELECT slot FROM prizes WHERE event_id=? AND delivery_mode='DIGITAL' ORDER BY secret IS NOT NULL,slot LIMIT 1",e.id)?.slot;
          requireThat(slot,'모든 자리가 실물·직접 전달이에요. 상품 단계에서 자리별 방식을 확인해주세요.');
          form=contentModal(`form:prize:${arg}`,'자리별 상품 전달 내용',slot);
        }
        if (kind==='ui'&&action==='proofsettings') form=proofSettingsModal(draft(i.guildId,a,arg));
        if (kind==='ereject') { engine.requireManager(i.guildId,a);engine.event(action,i.guildId);form=reasonModal(`form:reject:${action}`,'이벤트 신청 거절'); }
        if (claimAction) {
          const cid=claimId;
          const value=own(i.guildId,a,cid);
          engine.requireClaimUnexpired(value.claim);
          if (value.event.proof_required&&value.claim.status==='CLAIMABLE') await engine.startClaim(i.guildId,a,cid);
          const current=store.claim(cid);
          if (current.status==='SUBMITTING') {
            requireThat(current.submit_deadline>engine.now(),'인증 제출 시간이 지났어요.');
            form=contentModal(`form:proof:${cid}:${current.proof_version}`,'인증 자료 제출',null,`${current.slot}번 상품: ${engine.product(value.event,current.slot,true).name}\n${value.event.proof_instructions}`);
          }
        }
        if (form) return await i.showModal(form);
      }
      if(mayOpenModal){
        await defer();
        // No modal was opened: continue with the same fresh REST lookup as every other request.
        a=await transport.member(i.guildId,i.user.id);requireThat(a,'서버 멤버 정보를 확인하지 못했어요.');
      }
      if (chat) {
        if(command==='settings')return await adminView(i,a);
        if(command==='bump') {
          setup.requireReady(i.guildId,a);
          const result=engine.bumpEvents(i.guildId,a);
          return await respond(i,payload(`진행 중 이벤트 **${result.queued}개**의 최신 메시지 재게시를 예약했어요.${result.pending?`\n이미 처리 대기 중: ${result.pending}개`:''}\n각 이벤트의 원래 채널에 순서대로 게시합니다. 참가자·마감 시간은 유지하고 역할 알림은 다시 보내지 않아요.`,[back()]));
        }
        if(command==='alert:on'||command==='alert:off') {
          engine.setNotices(a,command==='alert:on');
          return await respond(i,payload(`내 이벤트 생성·진행 승인·취소·당첨자 수령 알림 DM을 **${command==='alert:on'?'켰어요':'껐어요'}**.\n계정별로 모든 서버에 적용됩니다.\n상품 전달과 인증·보완 안내는 별도로 수신합니다.`,[back()]));
        }
        throw new UserError('안내 메시지의 버튼을 사용해주세요.');
      }
      if(kind==='setup') {
        if(button&&action==='cancel')return await respond(i,setup.cancel(i.guildId,a,arg));
        if(button&&action==='finish') {
          const guild=await i.client.guilds.fetch(i.guildId);
          return await respond(i,await setup.finish(i.guildId,a,arg,guild));
        }
        throw new UserError('유효하지 않은 초기설정 요청이에요.');
      }
      if (modal) {
        requireThat(kind==='form','유효하지 않은 입력창이에요.');
        if(['applicationlimits','applicationstorage'].includes(action)){
          setup.requireReady(i.guildId,a);
          const keys=action==='applicationstorage'?['draft_idle_days','prize_mib']:['max_drafts','max_pending','cooldown_minutes','daily_limit'];
          engine.setApplicationLimits(i.guildId,a,Object.fromEntries(keys.map(key=>[key,parseInteger(i.fields.getTextInputValue(key))])));
          return await settingsView(i,a,'condition_roles','신청 제한을 저장했어요.');
        }
        if(action==='repeatlimit'){
          setup.requireReady(i.guildId,a);
          engine.setRepeatLimit(i.guildId,a,parseInteger(i.fields.getTextInputValue('lookback')));
          return await settingsView(i,a,'condition_roles','다음 최초 추첨부터 적용돼요. 이미 추첨한 이벤트의 재추첨 기준은 유지돼요.');
        }
        if(action==='timelimits') {
          setup.requireReady(i.guildId,a);
          const values=Object.fromEntries(['duration_min','duration_max','claim_min','claim_max'].map(key=>[key,parseInteger(i.fields.getTextInputValue(key))]));
          engine.setTimeLimits(i.guildId,a,values);
          return await settingsView(i,a,'condition_roles','시간 범위를 저장했어요.');
        }
        if(action==='setupchannels')return await respond(i,await setup.submitChannels(i.guildId,a,arg,i.fields,await i.client.guilds.fetch(i.guildId)));
        if(action==='setuproles')return await respond(i,setup.submitRoles(i.guildId,a,arg,i.fields));
        if (['create','templatecreate','replacecreate','replacetemplate'].includes(action)) {
          const replacing=['replacecreate','replacetemplate'].includes(action),templated=['templatecreate','replacetemplate'].includes(action);
          const values={...(templated?{templateId:replacing?extra:arg}:{description:i.fields.getTextInputValue('description')}),durationMinutes:parseTimeInput(i.fields.getTextInputValue('duration')),claimMinutes:parseTimeInput(i.fields.getTextInputValue('claim')),winners:parseInteger(i.fields.getTextInputValue('winners'))};
          const eid=replacing?engine.replaceDraft(i.guildId,a,arg,values):engine.create(i.guildId,a,values);
          return await renderEvent(i,a,eid);
        }
        if(action==='details'||action==='templatedetails'){
          const e=draft(i.guildId,a,arg);engine.updateDraftDetails(i.guildId,a,arg,{description:action==='details'?i.fields.getTextInputValue('description'):e.description,durationMinutes:parseTimeInput(i.fields.getTextInputValue('duration')),claimMinutes:parseTimeInput(i.fields.getTextInputValue('claim')),winners:parseInteger(i.fields.getTextInputValue('winners'))});
          return await renderEvent(i,a,arg);
        }
        if(action==='applicationnotes'){
          engine.updateDraftNotes(i.guildId,a,arg,i.fields.getTextInputValue('description_extra'),i.fields.getTextInputValue('review_note'));
          return await renderEvent(i,a,arg);
        }
        if(action==='product'){const visibility=i.fields.getStringSelectValues('visibility')[0];requireThat(['public','private','after_delivery'].includes(visibility),'상품명 공개 여부를 확인해주세요.');const slot=Number(extra);draft(i.guildId,a,arg);
          let delivery;try{delivery=i.fields.getStringSelectValues('delivery')?.[0];}catch{delivery=undefined;}
          const direct=delivery==='direct'?true:delivery==='digital'?false:undefined,toDigital=direct===false||(direct===undefined&&!engine.direct(arg,slot));
          // 이전 버전 입력창(상품명·공개 설정만)으로 제출하면 내용 칸이 없으므로 기존 내용을 유지합니다.
          let hasText=true;try{i.fields.getTextInputValue('text');}catch{hasText=false;}
          const content=toDigital&&hasText?await contentFromModal(i):null;
          engine.saveProduct(i.guildId,a,arg,slot,{name:i.fields.getTextInputValue('name'),publicName:visibility==='public',revealAfterDelivery:visibility==='after_delivery',direct,content:content&&(content.text.trim()||content.images.length)?content:null});
          const filled=store.get('SELECT secret IS NOT NULL AND name IS NOT NULL done FROM prizes WHERE event_id=? AND slot=?',arg,slot)?.done,next=store.get('SELECT slot FROM prizes WHERE event_id=? AND (secret IS NULL OR name IS NULL) ORDER BY slot LIMIT 1',arg)?.slot;
          return await respond(i,await flow.view(i.guildId,a,arg,filled&&!next?'review':'items',filled?next:slot));
        }
        if (action==='prize') {
          draft(i.guildId,a,arg);engine.setPrize(i.guildId,a,arg,extra?Number(extra):parseInteger(i.fields.getTextInputValue('slot')),await contentFromModal(i));
          const next=store.get('SELECT slot FROM prizes WHERE event_id=? AND (secret IS NULL OR name IS NULL) ORDER BY slot LIMIT 1',arg)?.slot;
          return await respond(i,await flow.view(i.guildId,a,arg,next?'items':'review',next||1));
        }
        if (action==='proofsettings') { engine.setProofRequirement(i.guildId,a,arg,i.fields.getTextInputValue('instructions'));return await respond(i,await flow.view(i.guildId,a,arg,'conditions')); }
        if(action==='templatenew'||action==='templatemeta'){
          let tid=arg;
          if(action==='templatenew')tid=engine.createTemplate(i.guildId,a,i.fields.getTextInputValue('name'),i.fields.getTextInputValue('description'));
          else engine.updateTemplate(i.guildId,a,tid,{name:i.fields.getTextInputValue('name'),description:i.fields.getTextInputValue('description')});
          return await respond(i,await flow.templateView(i.guildId,a,tid));
        }
        if(action==='templateproof'){engine.updateTemplate(i.guildId,a,arg,{proof_instructions:i.fields.getTextInputValue('instructions')});return await respond(i,await flow.templateView(i.guildId,a,arg));}
        if (action==='reject') {
          engine.rejectEvent(i.guildId,a,arg,i.fields.getTextInputValue('reason'));
          return await respond(i,payload('신청을 반려했어요.'));
        }
        throw new UserError('지원하지 않는 입력창이에요.');
      }
      if (select) {
        if(kind==='flow'&&action==='reviewedit'){
          draft(i.guildId,a,arg);
          if(reviewEdit==='items')return await respond(i,await flow.view(i.guildId,a,arg,'items',1));
          if(reviewEdit==='template')return await respond(i,flow.choose(i.guildId,a,arg));
          if(reviewEdit==='conditions'&&!store.get('SELECT template_id FROM draft_steps WHERE event_id=?',arg)?.template_id)return await conditionView(i,a,arg);
          throw new UserError('수정할 항목을 다시 선택해주세요.');
        }
        if(kind==='flow'&&action==='template'){engine.applyTemplate(i.guildId,a,arg,i.values[0]);return await renderEvent(i,a,arg);}
        if(kind==='tpl'&&action==='edit')return await respond(i,await flow.templateView(i.guildId,a,i.values[0]));
        if(kind==='tpl'&&action==='roles'){
          requireThat(['allow_roles','deny_roles'].includes(extra),'역할 조건을 확인해주세요.');
          if(!i.values.length&&JSON.parse(engine.template(arg,i.guildId)[extra]||'[]').length)return await respond(i,await flow.templateView(i.guildId,a,arg,extra));
          engine.updateTemplate(i.guildId,a,arg,{[extra]:i.values});return await respond(i,await flow.templateView(i.guildId,a,arg));
        }
        if (kind==='pick'&&action==='event') return await renderEvent(i,a,i.values[0],0,arg==='manage');
        if (kind==='pick'&&action==='claim') return await renderClaim(i,a,i.values[0],arg==='manager');
        if (kind==='ui'&&action==='channelset') return await configureChannel(i,a,arg,extra||'condition_roles');
        if(kind==='ui'&&action==='settingskind')return await settingsView(i,a,i.values[0]);
        // Clearing a multi-select (its X button) submits immediately. Keep the saved roles and ask for confirmation instead.
        if (kind==='ui'&&action==='roleset') {
          requireThat(Object.hasOwn(ROLES,arg),'역할 설정이 잘못되었어요.');
          if(!i.values.length&&JSON.parse(store.guild(i.guildId)[arg]||'[]').length){return await settingsView(i,a,arg,`선택을 모두 지워서 **${ROLES[arg]}**을 바꾸지 않았어요. 다른 역할을 고르거나, 정말 비우려면 **모두 비우기**를 눌러주세요.`,true);}
          engine.configure(i.guildId,a,arg,i.values);return await rolesView(i,a,arg);
        }
        if (kind==='ui'&&action==='condition') {
          requireThat(['allow_roles','deny_roles'].includes(extra),'역할 조건을 확인해주세요.');
          if(!i.values.length&&JSON.parse(engine.event(arg,i.guildId)[extra]||'[]').length)return await respond(i,await flow.conditions(i.guildId,a,arg,extra));
          engine.replaceConditions(i.guildId,a,arg,extra,i.values);return await conditionView(i,a,arg);
        }
        throw new UserError('지원하지 않는 선택 메뉴예요.');
      }
      if (kind==='eapprove') {
        engine.approveEvent(i.guildId,a,action);
        return await respond(i,payload('신청을 승인했어요.'));
      }
      if (claimAction) {
        const value=own(i.guildId,a,claimId);
        engine.requireClaimUnexpired(value.claim);
        if (value.claim.status==='CLAIMABLE') await engine.startClaim(i.guildId,a,claimId);
        return await renderClaim(i,a,claimId);
      }
      if (kind==='join') {const joined=engine.join(i.guildId,a,action);return await respond(i,payload(joined?'참여했어요!':'이미 참여했어요.',[back()]));}
      if (kind==='leave') {engine.leave(i.guildId,a,action);return await respond(i,payload('참여를 취소했어요.',[back()]));}
      if(kind==='flow'){
        if(action==='mode'||action==='modeok'){
          const e=draft(i.guildId,a,arg),slot=Number(extra),mode=parts[4];
          requireThat(Number.isInteger(slot)&&slot>=1&&slot<=e.winner_count&&['digital','direct'].includes(mode),'상품 자리와 전달 방식을 다시 선택해주세요.');
          const direct=mode==='direct';
          if(engine.direct(e.id,slot)===direct)return await respond(i,await flow.view(i.guildId,a,e.id,'items',slot));
          if(action==='mode'&&direct&&store.get('SELECT secret IS NOT NULL filled FROM prizes WHERE event_id=? AND slot=?',e.id,slot)?.filled) {
            return await respond(i,payload(`${slot}번을 실물·직접 전달로 바꾸면 이 자리의 디지털 상품 내용을 삭제합니다. 변경할까요?`,[row(btn(`flow:modeok:${arg}:${slot}:${mode}`,'이 자리 변경 확인',ButtonStyle.Danger),btn(`flow:step:${arg}:items:${slot}`,'돌아가기',ButtonStyle.Secondary))]));
          }
          engine.setDeliveryMode(i.guildId,a,arg,slot,direct);
          const next=direct?store.get('SELECT slot FROM prizes WHERE event_id=? AND (secret IS NULL OR name IS NULL) ORDER BY slot LIMIT 1',arg)?.slot:slot;
          return await respond(i,await flow.view(i.guildId,a,arg,next?'items':'review',next||slot));
        }
        if(action==='choose')return await respond(i,flow.choose(i.guildId,a,arg,pageNumber(extra)));
        if(action==='replace')return await respond(i,flow.choose(i.guildId,a,arg,pageNumber(extra),true));
        if(action==='custom'){engine.applyTemplate(i.guildId,a,arg,null);return await renderEvent(i,a,arg);}
        if(action==='step')return await respond(i,await flow.view(i.guildId,a,arg,extra,parts[4]?Number(parts[4]):null));
        if(action==='noproof'){engine.setProofRequirement(i.guildId,a,arg,'');return await respond(i,await flow.view(i.guildId,a,arg,'conditions'));}
      }
      if(kind==='tpl'){
        engine.requireManager(i.guildId,a);
        if(action==='list')return await respond(i,flow.templateList(i.guildId,a,pageNumber(arg)));
        if(action==='toggle'){const t=engine.template(arg,i.guildId);engine.updateTemplate(i.guildId,a,arg,{enabled:!t.enabled});return await respond(i,await flow.templateView(i.guildId,a,arg));}
        if(action==='clear'||action==='rolesempty'){
          const t=engine.template(arg,i.guildId);
          if(action==='rolesempty'){
            requireThat(['allow_roles','deny_roles'].includes(extra),'역할 조건을 확인해주세요.');
            if(parts[4]!==roleSelectionVersion(t[extra]))return await respond(i,withRoleNotice(await flow.templateView(i.guildId,a,arg)));
            engine.updateTemplate(i.guildId,a,arg,{[extra]:[]});
          }else{
            if(extra!==roleSelectionVersion(t.allow_roles,t.deny_roles))return await respond(i,withRoleNotice(await flow.templateView(i.guildId,a,arg)));
            engine.updateTemplate(i.guildId,a,arg,{allow_roles:[],deny_roles:[]});
          }
          return await respond(i,await flow.templateView(i.guildId,a,arg));
        }
      }
      requireThat(kind==='ui','유효하지 않은 버튼이에요.');
      if(action==='create')return await respond(i,flow.choose(i.guildId,a));
      if (action==='home') {
        try { await i.deleteReply();return; }
        catch { return await respond(i,payload('공개 안내 메시지의 버튼에서 계속 이용해주세요.')); }
      }
      if (['mine','events','pending'].includes(action)) return await eventsList(i,a,action,pageNumber(arg));
      if (['wins','reviews','issues'].includes(action)) return await claimsList(i,a,action,pageNumber(arg));
      if (action==='eventclaims') return await claimsList(i,a,action,pageNumber(extra),arg);
      if(action==='participants'){
        const event=engine.visibleEvent(i.guildId,a,arg),people=engine.participants(i.guildId,a,arg,pageNumber(extra));
        return await respond(i,participantsView(event,people));
      }
      if(action==='products'||action==='manageproducts')return await respond(i,productsView(engine,i.guildId,a,arg,pageNumber(extra),action==='manageproducts'));
      if(action==='manageevent')return await renderEvent(i,a,arg,pageNumber(extra),true);
      if (action==='event') return await renderEvent(i,a,arg,pageNumber(extra));
      if (action==='eventdetails') return await renderEvent(i,a,arg,0,false,true);
      if (action==='admin') return await adminView(i,a);
      if (action==='channels') return await settingsView(i,a);
      if (action==='rolehome') {
        engine.requireManager(i.guildId,a);
        return await settingsView(i,a);
      }
      if (action==='roles') return await rolesView(i,a,arg);
      if (action==='roleclear') {
        requireThat(Object.hasOwn(ROLES,arg),'역할 설정이 잘못되었어요.');
        if(extra!==roleSelectionVersion(store.guild(i.guildId)[arg]))return await settingsView(i,a,arg,staleRolesNotice);
        engine.configure(i.guildId,a,arg,[]);
        return await settingsView(i,a,arg,`**${ROLES[arg]}**을 모두 비웠어요.`);
      }
      if (action==='conditions') return await conditionView(i,a,arg);
      if (action==='conditionempty'||action==='conditionclear') {
        const e=engine.event(arg,i.guildId);
        if(action==='conditionempty'){
          requireThat(['allow_roles','deny_roles'].includes(extra),'역할 조건을 확인해주세요.');
          if(parts[4]!==roleSelectionVersion(e[extra]))return await respond(i,withRoleNotice(await flow.conditions(i.guildId,a,arg)));
          engine.replaceConditions(i.guildId,a,arg,extra,[]);
        }else{
          if(extra!==roleSelectionVersion(e.allow_roles,e.deny_roles))return await respond(i,withRoleNotice(await flow.conditions(i.guildId,a,arg)));
          engine.clearConditions(i.guildId,a,arg);
        }
        return await conditionView(i,a,arg);
      }
      if (action==='submit') {engine.submit(i.guildId,a,arg);return await renderEvent(i,a,arg);}
      if (action==='retry') {await engine.retry(i.guildId,a,arg);return await renderClaim(i,a,arg);}
      if (action==='reconcile') {await engine.reconcile(i.guildId,a,arg);return await renderClaim(i,a,arg,true);}
      if (action==='cancel') {
        engine.cancellableEvent(i.guildId,a,arg);
        return await respond(i,payload('**신청을 취소할까요?**\n취소하면 작성한 신청은 복구할 수 없고, 상품 전달 내용과 인증 자료는 삭제돼요.',[row(btn(`ui:cancelok:${arg}`,'신청 취소 확인',ButtonStyle.Danger),btn(`ui:event:${arg}`,'이전 화면',ButtonStyle.Secondary))]));
      }
      if (action==='cancelok') {engine.cancel(i.guildId,a,arg);return await renderEvent(i,a,arg);}
      if (action==='reroll') {
        engine.requireManager(i.guildId,a);engine.claim(arg,i.guildId);
        return await respond(i,payload('**이 상품을 다시 추첨할까요?**\n기존 당첨자는 이 이벤트의 추첨에서 제외돼요.',[row(btn(`ui:rerollok:${arg}`,'재추첨 확인',ButtonStyle.Danger),btn('ui:admin','관리자 메뉴',ButtonStyle.Secondary))]));
      }
      if (action==='rerollok') {await engine.reroll(i.guildId,a,arg);return await renderClaim(i,a,arg,true);}
      throw new UserError('유효하지 않은 버튼이에요.');
    } catch(error) {
      const message=error instanceof UserError?error.message:'처리 중 오류가 발생했어요. 잠시 후 다시 시도하거나 관리자에게 문의해주세요.';
      if (!(error instanceof UserError)) console.error(`[요청 오류] ${typeof error.code==='number'?error.code:'INTERNAL_OR_NETWORK'}`);
      try {
        const [kind,action,token]=(i.customId||'').split(':');
        if(a&&(kind==='setup'||(kind==='form'&&['setupchannels','setuproles'].includes(action)))) {
          let view;try{view=setup.view(i.guildId,a,token,message);}catch{ /* 권한 없는 설정은 복구 화면에도 노출하지 않습니다. */ }
          if(view) {
            if(i.deferred||i.replied)return await respond(i,view);
            return await i.reply({...view,flags:MessageFlags.Ephemeral});
          }
        }
        if(error instanceof UserError&&error.resumeEventId&&a){const e=engine.visibleEvent(i.guildId,a,error.resumeEventId);if(e.owner_id===a.userId&&e.status==='DRAFT'){const view=flow.limitView(e,message);if(i.deferred||i.replied)return await respond(i,view);return await i.reply({...view,flags:MessageFlags.Ephemeral});}}
        if(i.deferred||i.replied) await respond(i,payload(message,[back()]));
        else await i.reply({...payload(message,[back()]),flags:MessageFlags.Ephemeral});
      } catch { /* 만료된 요청과 비밀 본문은 출력하지 않습니다. */ }
    }
  };
}
