import { createHash } from 'node:crypto';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, LabelBuilder, TextInputBuilder, TextInputStyle, TextDisplayBuilder, FileUploadBuilder, StringSelectMenuBuilder, RoleSelectMenuBuilder, ChannelSelectMenuBuilder, escapeMarkdown,ContainerBuilder,SeparatorBuilder,MessageFlags } from 'discord.js';
import { MESSAGE_CHANNEL_TYPES } from './channel-types.js';
import { statuses, deadline } from './discord-transport.js';
import { DEFAULT_TIME_LIMITS,timeLimitsText,timeRangeText } from './time-limits.js';
import { applicationLimitsText } from './application-limits.js';
import { productNameLabel } from './delivery.js';
import { PARTICIPANTS_PER_PAGE } from './engine.js';
import { eventColor } from './message-format.js';

export const btn = (id,label,style=ButtonStyle.Primary) => new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);
export const row = (...components) => new ActionRowBuilder().addComponents(components);
export const back = () => row(btn('ui:home','닫기',ButtonStyle.Secondary));
export const payload = (content,components=[],embeds=[]) => ({content,components,embeds,allowedMentions:{parse:[]}});
// Fit up to two lists of 20 role IDs into Discord's 100-character custom_id.
export function roleSelectionVersion(...storedLists) {
  const lists=storedLists.map(value=>JSON.parse(value).sort());
  return createHash('sha256').update(JSON.stringify(lists)).digest('base64url');
}
const input = (id,label,max=100,paragraph=false,required=true,value,description) => {
  const field = new TextInputBuilder().setCustomId(id).setStyle(paragraph ? TextInputStyle.Paragraph : TextInputStyle.Short).setMaxLength(max).setRequired(required);
  if (value) field.setValue(value);
  const item=new LabelBuilder().setLabel(label).setTextInputComponent(field);
  return description?item.setDescription(description):item;
};
export function createModal(event=null,limits=DEFAULT_TIME_LIMITS,replaceDraftId=null) {
  return new ModalBuilder().setCustomId(replaceDraftId?`form:replacecreate:${replaceDraftId}`:event?`form:details:${event.id}`:'form:create').setTitle(replaceDraftId?'기존 초안 취소 후 새 신청':'1/4 · 이벤트 기본 정보').addLabelComponents(
    input('title','이벤트명',100,false,true,event?.title,replaceDraftId?'제출하면 기존 초안은 취소되고 등록한 상품 내용은 삭제됩니다. 닫으면 기존 초안이 유지됩니다.':undefined), input('description','상세 설명',1800,true,true,event?.description),
    input('duration','진행 시간 (분 단위 입력)',5,false,true,String(event?event.duration_ms/60000:Math.min(limits.duration_max,Math.max(limits.duration_min,60))),`허용 범위: ${timeRangeText(limits.duration_min,limits.duration_max)}`),
    input('claim','수령 시간 (분 단위 입력)',5,false,true,String(event?event.claim_ms/60000:Math.min(limits.claim_max,Math.max(limits.claim_min,30))),`허용 범위: ${timeRangeText(limits.claim_min,limits.claim_max)}`),
    input('winners','당첨 인원 / 등록할 상품 수',3,false,true,String(event?.winner_count||1)),
  );
}
export function templateCreateModal(template,event=null,limits=DEFAULT_TIME_LIMITS,replaceDraftId=null) {
  return new ModalBuilder().setCustomId(replaceDraftId?`form:replacetemplate:${replaceDraftId}:${template.id}`:event?`form:templatedetails:${event.id}`:`form:templatecreate:${template.id}`).setTitle(replaceDraftId?'기존 초안 취소 후 새 신청':'1/3 · 이벤트 기본 정보')
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`${replaceDraftId?'제출하면 기존 초안은 취소되고 등록 상품 내용이 삭제됩니다. 닫으면 기존 초안이 유지됩니다.\n\n':''}**${template.name}**\n${template.description}\n\n등록된 참여·차단 역할과 인증 설정이 함께 적용됩니다.`))
    .addLabelComponents(input('title','이벤트명',100,false,true,event?.title),input('duration','진행 시간 (분 단위 입력)',5,false,true,String(event?event.duration_ms/60000:Math.min(limits.duration_max,Math.max(limits.duration_min,60))),`허용 범위: ${timeRangeText(limits.duration_min,limits.duration_max)}`),input('claim','수령 시간 (분 단위 입력)',5,false,true,String(event?event.claim_ms/60000:Math.min(limits.claim_max,Math.max(limits.claim_min,30))),`허용 범위: ${timeRangeText(limits.claim_min,limits.claim_max)}`),input('winners','당첨 인원',3,false,true,String(event?.winner_count||1)));
}
export function timeLimitsModal(limits) {
  return new ModalBuilder().setCustomId('form:timelimits').setTitle('진행·수령 시간 범위 설정')
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`현재: ${timeLimitsText(limits)}\n분 단위 정수로 입력해주세요. 이미 진행 중인 이벤트의 시간은 유지됩니다.`))
    .addLabelComponents(input('duration_min','최소 진행 시간 (분 단위 입력)',5,false,true,String(limits.duration_min),'허용 범위: 1분~30일'),input('duration_max','최대 진행 시간 (분 단위 입력)',5,false,true,String(limits.duration_max),'허용 범위: 1분~30일'),input('claim_min','최소 수령 시간 (분 단위 입력)',5,false,true,String(limits.claim_min),'허용 범위: 1분~7일'),input('claim_max','최대 수령 시간 (분 단위 입력)',5,false,true,String(limits.claim_max),'허용 범위: 1분~7일'));
}
export function applicationLimitsModal(limits,storage=false) {
  const modal=new ModalBuilder().setCustomId(storage?'form:applicationstorage':'form:applicationlimits').setTitle(storage?'초안 보관·상품 용량':'사용자별 신청 제한')
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`${applicationLimitsText(limits)}\n${storage?'보관 기간을 줄이면 기존 초안에도 적용합니다. 만료 시 전달 원문을 삭제하고 기록만 남깁니다.':'서버·사용자별 제한입니다. 취소·거절도 최근 24시간 생성 횟수에 포함합니다.'}`));
  return storage?modal.addLabelComponents(input('draft_idle_days','미수정 초안 보관 기간 (일)',3,false,true,String(limits.draft_idle_days),'1~365일. 화면 조회만으로 보관 기간을 연장하지 않습니다.'),input('prize_mib','이벤트 상품 첨부 총량 (MiB)',4,false,true,String(limits.prize_mib),'1~1024MiB. 개별 상품의 8MiB 제한은 유지합니다.')):
    modal.addLabelComponents(input('max_drafts','작성 중 초안 최대 개수',3,false,true,String(limits.max_drafts),'1~100개. 한도에 도달하면 기존 초안을 이어씁니다.'),input('max_pending','승인 대기 최대 개수',3,false,true,String(limits.max_pending),'1~100개'),input('cooldown_minutes','새 초안 생성 간격 (분)',4,false,true,String(limits.cooldown_minutes),'0~1440분. 0은 간격 제한 없음'),input('daily_limit','최근 24시간 초안 생성 횟수',5,false,true,String(limits.daily_limit),'1~10000회. 취소·거절해도 횟수는 유지합니다.'));
}
export function productModal(event,product,registered=false) {
  const digital=!product.direct,kept=digital&&registered;
  return new ModalBuilder().setCustomId(`form:product:${event.id}:${product.slot}`).setTitle(`${product.slot}번 상품`)
    .addLabelComponents(input('name','상품명 (당첨자에게는 항상 표시)',100,false,true,product.named?product.name:undefined),
      new LabelBuilder().setLabel('상품명 공개 설정').setDescription('수령 후 공개는 상품명만 해당합니다. 실물은 주최자 연락 안내 완료 기준입니다.').setStringSelectMenuComponent(new StringSelectMenuBuilder().setCustomId('visibility').setRequired(true).setMinValues(1).setMaxValues(1)
        .addOptions({label:'공개',value:'public',default:product.publicName},{label:'수령 완료 후 공개',value:'after_delivery',default:!product.publicName&&product.revealAfterDelivery},{label:'비공개',value:'private',default:!product.publicName&&!product.revealAfterDelivery})),
      new LabelBuilder().setLabel('전달 방식').setDescription(kept?'실물로 바꾸면 이 자리에 등록한 디지털 내용이 삭제됩니다.':'실물은 주최자 연락 안내를 자동으로 준비합니다.').setStringSelectMenuComponent(new StringSelectMenuBuilder().setCustomId('delivery').setRequired(true).setMinValues(1).setMaxValues(1)
        .addOptions({label:'디지털 · 봇이 DM으로 자동 전달',value:'digital',default:digital},{label:'실물·직접 전달 · 주최자와 직접 연락',value:'direct',default:!digital})),
      input('text','전달 메시지 (디지털만 · 이미지만 첨부해도 됨)',1800,true,false,undefined,kept?'비워두면 기존 내용을 유지합니다. 실물이면 비워두세요.':'실물·직접 전달이면 비워두세요.'),
      new LabelBuilder().setLabel('이미지 첨부 (디지털만)').setDescription('최대 2장, 합계 8MiB. PNG·JPG·GIF·WebP')
        .setFileUploadComponent(new FileUploadBuilder().setCustomId('images').setMinValues(0).setMaxValues(2).setRequired(false).setFileTypes('.png','.jpg','.jpeg','.gif','.webp')));
}
export function templateMetaModal(template=null) {
  return new ModalBuilder().setCustomId(template?`form:templatemeta:${template.id}`:'form:templatenew').setTitle('안내 템플릿')
    .addLabelComponents(input('name','템플릿 이름',80,false,true,template?.name),input('description','공개 안내 문구',1800,true,true,template?.description));
}
export function templateProofModal(template) {
  return new ModalBuilder().setCustomId(`form:templateproof:${template.id}`).setTitle('템플릿 인증 설정')
    .addLabelComponents(input('instructions','인증 안내 (비우면 인증 없음)',1000,true,false,template.proof_instructions));
}
export function contentModal(id,title,slot=null,instructions='') {
  const modal = new ModalBuilder().setCustomId(id).setTitle(title);
  if(instructions) modal.addTextDisplayComponents(new TextDisplayBuilder().setContent(instructions));
  if (slot !== null) modal.addLabelComponents(input('slot','상품 번호',3,false,true,String(slot)));
  return modal.addLabelComponents(
    input('text',id.startsWith('form:proof:')?'인증 메시지 (사진만 제출해도 됩니다)':'전달할 메시지 (이미지만 첨부해도 됩니다)',1800,true,false),
    new LabelBuilder().setLabel('이미지 첨부').setDescription('최대 2장, 합계 8MiB. PNG·JPG·GIF·WebP')
      .setFileUploadComponent(new FileUploadBuilder().setCustomId('images').setMinValues(0).setMaxValues(2).setRequired(false).setFileTypes('.png','.jpg','.jpeg','.gif','.webp')),
  );
}
export function reasonModal(id,title,label='사유',value='') {
  return new ModalBuilder().setCustomId(id).setTitle(title).addLabelComponents(input('reason',label,500,true,true,value));
}
export function proofSettingsModal(event) {
  return new ModalBuilder().setCustomId(`form:proofsettings:${event.id}`).setTitle('수령 전 인증 설정')
    .addLabelComponents(input('instructions','인증 안내 (비우면 인증 없이 수령)',1000,true,false,event.proof_instructions));
}
export function slotModal(id,title) { return new ModalBuilder().setCustomId(id).setTitle(title).addLabelComponents(input('slot','상품 번호',3)); }
export function roleMenu(id,placeholder,roles=[]) {
  const menu = new RoleSelectMenuBuilder().setCustomId(id).setPlaceholder(placeholder).setMinValues(0).setMaxValues(20);
  if (roles.length) menu.setDefaultRoles(...roles);
  return row(menu);
}
export function conditionMenu(id,placeholder,roles,selected=[]) {
  const defaults=new Set(selected);
  return row(new StringSelectMenuBuilder().setCustomId(id).setPlaceholder(placeholder).setMinValues(0).setMaxValues(roles.length)
    .addOptions(roles.map(role=>({label:role.name.slice(0,100),value:role.id,default:defaults.has(role.id)}))));
}
export function channelMenu(key,label,current,context='condition_roles') {
  // Current channels are shown in the settings text. No default chip to clear first.
  const menu = new ChannelSelectMenuBuilder().setCustomId(`ui:channelset:${key}:${context}`).setPlaceholder(label).setChannelTypes(...MESSAGE_CHANNEL_TYPES).setMinValues(0).setMaxValues(1);
  return row(menu);
}
export function listView(title,rows,page,prefix,optionPrefix,format) {
  const components=[];
  const shown=rows.slice(0,20);
  if (shown.length) components.push(row(new StringSelectMenuBuilder().setCustomId(optionPrefix).setPlaceholder('항목을 선택해주세요').addOptions(shown.map(record => ({
    label:(record.title || record.id).slice(0,100),value:record.id,description:format(record).slice(0,100),
  })))));
  const nav=[];
  if (page>0) nav.push(btn(`${prefix}:${page-1}`,'이전',ButtonStyle.Secondary));
  if (rows.length>20) nav.push(btn(`${prefix}:${page+1}`,'다음',ButtonStyle.Secondary));
  nav.push(btn('ui:home','닫기',ButtonStyle.Secondary)); components.push(row(...nav));
  return payload(`**${title} · ${page+1}페이지**\n${shown.length ? '아래 목록에서 선택하세요.' : '표시할 항목이 없어요.'}`,components);
}
// The list is always an ephemeral reply, so only the viewer receives it and nobody listed is notified.
// Allowing the listed users makes Discord send their user objects with the message; with parse:[]
// alone, clients that have not cached a member render the mention as "@알 수 없는 사용자".
export function participantsView(event,people,viewerId=null) {
  const safe=value=>escapeMarkdown(String(value).replace(/[<>\r\n]/g,' '));
  const valid=id=>/^\d{15,22}$/.test(id);
  const lines=people.users.map((id,index)=>`${people.page*PARTICIPANTS_PER_PAGE+index+1}. ${valid(id)?`<@${id}>`:'사용자 정보 확인 불가'}`);
  const resolved=[...new Set(people.users.filter(id=>valid(id)&&id!==viewerId))];
  const card=new ContainerBuilder().setAccentColor(eventColor(event.status))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`**참가자 목록 · ${safe(event.title)}**`))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(lines.join('\n')||'아직 참가자가 없어요.'))
    .addSeparatorComponents(new SeparatorBuilder())
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# 총 ${people.total}명 · ${people.page+1}/${people.pages}페이지`));
  return {flags:MessageFlags.IsComponentsV2,allowedMentions:{parse:[],users:resolved},components:[card,row(
    btn(`ui:participants:${event.id}:${people.page-1}`,'이전',ButtonStyle.Secondary).setDisabled(people.page===0),
    btn(`ui:participants:${event.id}:${people.page+1}`,'다음',ButtonStyle.Secondary).setDisabled(people.page+1>=people.pages),
    btn(`ui:participants:${event.id}:${people.page}`,'새로고침',ButtonStyle.Secondary),btn('ui:home','닫기',ButtonStyle.Secondary),
  )]};
}
export function eventView(engine,transport,guildId,actor,eventId,page=0,manage=false) {
  if(manage)engine.requireManager(guildId,actor);
  const event=engine.visibleEvent(guildId,actor,eventId), own=event.owner_id===actor.userId,isManager=engine.manager(guildId,actor), manager=manage&&isManager;
  const components=[];
  const count=engine.store.get('SELECT count(*) n FROM prizes WHERE event_id=? AND secret IS NOT NULL',eventId).n;
  if (own && event.status==='DRAFT') components.push(row(
    btn(`ui:prizeform:${eventId}`,'상품 등록',ButtonStyle.Success),btn(`ui:proofsettings:${eventId}`,'인증 설정'),
    btn(`ui:submit:${eventId}`,'승인 요청',ButtonStyle.Success),
  ));
  if (event.status==='DRAFT' && (own||manager)) components.push(row(btn(`ui:conditions:${eventId}`,'참여 역할 조건')));
  if (manager && event.status==='PENDING') components.push(row(btn(`eapprove:${eventId}`,'승인·시작',ButtonStyle.Success),btn(`ereject:${eventId}`,'신청 거절',ButtonStyle.Danger)));
  const management=[];
  if(!manage&&event.status==='PENDING')management.push(btn(`ui:event:${eventId}`,'상태 새로고침',ButtonStyle.Secondary));
  if (manager) management.push(btn(`ui:eventclaims:${eventId}:0`,'당첨 관리'));
  if ((own||manager) && !event.public_message_id && ['DRAFT','PENDING','REJECTED'].includes(event.status)) management.push(btn(`ui:cancel:${eventId}`,'이벤트 취소',ButtonStyle.Danger));
  if (management.length) components.push(row(...management));
  const embed=transport.eventEmbed(event,{revealPrivate:own||isManager});
  components.push(row(btn(`ui:${manage?'manageproducts':'products'}:${eventId}:0`,'상품 목록',ButtonStyle.Secondary),...(event.public_message_id?[btn(`ui:participants:${eventId}:0`,'참가자 목록',ButtonStyle.Secondary)]:[]),btn('ui:home','닫기',ButtonStyle.Secondary)));
  return payload(`${!manage&&event.status==='PENDING'?'**관리자 승인 대기 중**\n관리자의 승인을 기다리고 있어요.':''}${event.status==='DRAFT'&&(own||manager)?`\n상품 등록 ${count}/${event.winner_count}건`:''}${event.rejection_reason ? `\n거절 사유: ${event.rejection_reason}` : ''}`.trim(),components,[embed]);
}
export function claimView(engine,guildId,actor,claimId,managerView=false) {
  const {claim,event}=engine.claim(claimId,guildId);
  let description=`## ${claim.status==='DELIVERED'&&engine.direct(event.id,claim.slot)?'주최자 연락 안내 완료':statuses[claim.status]}\n**${event.title}**\n\n${claim.slot}번 상품: **${engine.product(event,claim.slot,true).name}**\n당첨 번호: \`${claim.id}\``;
  const actions=[];
  if (!managerView) {
    if (claim.status==='CLAIMABLE') { description+=`\n수령 기한: ${deadline(claim.claim_deadline)}`; actions.push(btn(`claim:${claimId}`,'수령',ButtonStyle.Success)); }
    if (claim.status==='SUBMITTING') {
      description+=`\n제출 기한: ${deadline(claim.submit_deadline)}\n인증 안내: ${event.proof_instructions}`;
      if (claim.feedback) description+=`\n보완 요청: ${engine.vault.open(claim.feedback,`feedback:${claimId}`).text}`;
      actions.push(btn(`ui:proofupload:${claimId}`,'인증 자료 제출',ButtonStyle.Success));
    }
    if (claim.status==='DELIVERY_FAILED') { description+='\nDM을 허용한 뒤 다시 시도해주세요.'; actions.push(btn(`ui:retry:${claimId}`,'상품 전달 다시 시도')); }
    if (claim.status==='DELIVERY_UNKNOWN') description+='\n관리자에게 지급 확인을 요청해주세요.';
  } else {
    description+=`\n당첨자: <@${claim.user_id}>`;
    if (claim.status==='REVIEW'&&event.owner_id===actor.userId) actions.push(btn(`pview:${claimId}`,'인증 검수'));
    if (claim.status==='DELIVERY_UNKNOWN') actions.push(btn(`ui:reconcile:${claimId}`,'기존 지급 확인'));
    if (['ANNOUNCING','CLAIMABLE','SUBMITTING','REVIEW'].includes(claim.status)) actions.push(btn(`ui:reroll:${claimId}`,'이 자리 리롤',ButtonStyle.Danger));
  }
  return payload(description,[row(...actions,btn('ui:home','닫기',ButtonStyle.Secondary))]);
}

export function productsView(engine,guildId,actor,eventId,page=0,manage=false){
  if(manage)engine.requireManager(guildId,actor);
  const data=engine.products(guildId,actor,eventId,page),nav=[],prefix=manage?'manageproducts':'products';
  if(data.page>0)nav.push(btn(`ui:${prefix}:${eventId}:${data.page-1}`,'이전',ButtonStyle.Secondary));
  if(data.page+1<data.pages)nav.push(btn(`ui:${prefix}:${eventId}:${data.page+1}`,'다음',ButtonStyle.Secondary));
  nav.push(btn(`ui:${manage?'manageevent':'event'}:${eventId}`,'이벤트로',ButtonStyle.Secondary));
  return payload(`**${data.event.title} · 상품 목록 (${data.page+1}/${data.pages})**\n`+data.products.map(p=>`${p.slot}번 상품: **${productNameLabel(p,data.revealPrivate)}**\n${p.direct?'실물·직접 전달':'디지털 자동 전달'}${p.publicName?'':p.revealAfterDelivery?' · 수령 후 상품명 공개':' · 상품명 비공개'}`).join('\n\n'),[row(...nav),back()]);
}
