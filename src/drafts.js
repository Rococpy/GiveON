import { EmbedBuilder,ButtonStyle,StringSelectMenuBuilder } from 'discord.js';
import { UserError } from './engine.js';
import { btn,row,back,payload,listView,conditionMenu,roleSelectionVersion } from './ui.js';
import { stageTitle,messageColors } from './presentation.js';
import { statsText } from './stats-card.js';
import { roleConditionFields,productSummary,reviewNoteText } from './message-format.js';

const roles=value=>JSON.parse(value||'[]');
const mention=value=>roles(value).map(id=>`<@&${id}>`).join(', ')||'없음';
const fail=message=>{throw new UserError(message);};
const CLEAR_LABELS={allow_roles:'참여 가능 역할',deny_roles:'참여 차단 역할'};
const clearNotice=kind=>`선택을 모두 지워서 **${CLEAR_LABELS[kind]}**을 바꾸지 않았어요. 다른 역할을 고르거나, 정말 비우려면 **${CLEAR_LABELS[kind]} 비우기**를 눌러주세요.`;

export class DraftFlow {
  constructor(engine,transport){Object.assign(this,{engine,transport,store:engine.store});}
  draft(gid,a,eid){const e=this.engine.event(eid,gid);if(e.owner_id!==a.userId||e.status!=='DRAFT')fail('본인의 신청 전 초안만 진행할 수 있어요.');return e;}
  save(eid,step,slot=1){this.store.run('INSERT INTO draft_steps(event_id,step,slot) VALUES (?,?,?) ON CONFLICT(event_id) DO UPDATE SET step=excluded.step,slot=excluded.slot',eid,step,slot);}
  limitView(existing,notice='초안 한도에 도달했어요.'){
    return payload(`**작성 중인 초안이 있어요**\n${existing.title}\n${notice}\n이어서 작성하거나 기존 초안을 취소하고 새로 만들 수 있어요.`,[row(btn(`ui:event:${existing.id}`,'이어서 작성',ButtonStyle.Success),btn(`flow:replace:${existing.id}:0`,'초안 취소 후 새로 만들기',ButtonStyle.Danger)),row(btn('ui:mine:0','내 신청',ButtonStyle.Secondary)),back()]);
  }
  choose(gid,a,eid='new',page=0,replace=false){
    if(eid==='new'){
      const existing=this.engine.resumableDraft(gid,a);
      if(existing)return this.limitView(existing);
    }
    if(eid!=='new')this.draft(gid,a,eid);
    const templates=this.store.all('SELECT * FROM event_templates WHERE guild_id=? AND enabled=1 ORDER BY name,id LIMIT 21 OFFSET ?',gid,page*20);
    const components=[];
    if(templates.length)components.push(row(new StringSelectMenuBuilder().setCustomId(`flow:${replace?'replacetemplate':'template'}:${eid}`).setPlaceholder('템플릿 사용 · 적용할 템플릿 선택').addOptions(templates.slice(0,20).map(t=>({label:t.name,value:t.id,description:`참여 ${roles(t.allow_roles).length}개 · 차단 ${roles(t.deny_roles).length}개 · 인증 ${t.proof_required?'필요':'없음'}`})))));
    const buttons=[btn(`flow:${replace?'replacecustom':'custom'}:${eid}`,'직접 설정',ButtonStyle.Primary)];
    if(page>0)buttons.push(btn(`flow:${replace?'replace':'choose'}:${eid}:${page-1}`,'이전',ButtonStyle.Secondary));
    if(templates.length>20)buttons.push(btn(`flow:${replace?'replace':'choose'}:${eid}:${page+1}`,'다음',ButtonStyle.Secondary));
    buttons.push(eid!=='new'&&!replace?btn(`ui:event:${eid}`,'이전 단계',ButtonStyle.Secondary):btn('ui:home','닫기',ButtonStyle.Secondary));
    components.push(row(...buttons));
    const title=replace?'기존 초안 취소 후 새로 만들기':'이벤트 신청';
    const guide=templates.length?
      '**템플릿 사용 · 3단계**\n저장된 설명, 참여 조건, 인증을 적용하고 시간과 상품을 입력해요.\n**직접 설정 · 4단계**\n설명과 참여 조건부터 직접 정해요.':
      '**직접 설정 · 4단계**\n설명과 참여 조건부터 직접 정해요. 사용 가능한 템플릿이 없어요.';
    return payload(`**${title}**\n${guide}${replace?'\n새 초안을 저장하면 기존 초안과 상품 내용이 삭제돼요. 입력을 닫거나 저장이 실패하면 기존 초안을 유지해요.':''}`,components);
  }
  async conditions(gid,a,eid,clearing=null){
    const e=this.engine.event(eid,gid);if(e.status!=='DRAFT'||(e.owner_id!==a.userId&&!this.engine.manager(gid,a)))fail('참여 조건을 설정할 권한이 없어요.');
    if(this.store.get('SELECT template_id FROM draft_steps WHERE event_id=?',eid)?.template_id)return this.view(gid,a,eid,'review');
    const options=await this.transport.roles(gid,roles(this.store.guild(gid).condition_roles));
    const allowed=roles(e.allow_roles),denied=roles(e.deny_roles),blocked=roles(this.store.guild(gid).blocked_roles);
    const allowOptions=options.filter(r=>!denied.includes(r.id)&&!blocked.includes(r.id)),denyOptions=options.filter(r=>!allowed.includes(r.id));
    const components=[];
    const clearBoth=btn(`ui:conditionclear:${eid}:${roleSelectionVersion(e.allow_roles,e.deny_roles)}`,'조건 해제',ButtonStyle.Secondary);
    if(allowOptions.length)components.push(conditionMenu(`ui:condition:${eid}:allow_roles`,'참여 가능 · 하나 이상 필요한 역할',allowOptions,allowed));
    if(denyOptions.length)components.push(conditionMenu(`ui:condition:${eid}:deny_roles`,'참여 차단 · 하나만 있어도 제외할 역할',denyOptions,denied));
    if(e.owner_id===a.userId){
      this.save(eid,'conditions');
      const remaining=this.store.get('SELECT slot FROM prizes WHERE event_id=? AND (secret IS NULL OR name IS NULL) LIMIT 1',eid);
      components.push(row(btn(`ui:proofsettings:${eid}`,'수령 전 인증 설정',ButtonStyle.Secondary),...(e.proof_required?[btn(`flow:noproof:${eid}`,'인증 해제',ButtonStyle.Secondary)]:[])));
      components.push(row(btn(`flow:step:${eid}:${remaining?'items':'review'}`,remaining?'다음 단계 · 상품 등록':'다음 단계 · 최종 확인',ButtonStyle.Primary)));
      components.push(row(btn(`flow:details:${eid}`,'이전 단계',ButtonStyle.Secondary),clearBoth,btn('ui:home','나중에 이어하기',ButtonStyle.Secondary)));
    }
    else components.push(row(clearBoth,btn(`ui:event:${eid}`,'돌아가기',ButtonStyle.Secondary)));
    if(clearing)components.at(-1).addComponents(btn(`ui:conditionempty:${eid}:${clearing}:${roleSelectionVersion(e[clearing])}`,`${CLEAR_LABELS[clearing]} 비우기`,ButtonStyle.Danger));
    const stale=[...allowed,...denied].some(id=>!options.some(r=>r.id===id));
    const proof=e.proof_required?`필요 · ${e.proof_instructions.length>200?`${e.proof_instructions.slice(0,200)}…`:e.proof_instructions}`:'없음 · 당첨자가 바로 수령';
    const conditions=options.length?'참여 가능 역할을 하나 이상 가지고 있어야 해요. 참여 차단 역할은 하나만 있어도 참여할 수 없어요.':'고를 수 있는 역할이 없어요. 이벤트별 역할 조건 없이 진행할 수 있어요.';
    const custom=`**이벤트별 참여 조건**\n${conditions}${stale?'\n등록 목록에서 빠진 역할이 있어요. 다시 선택하거나 조건을 해제해주세요.':''}${options.length?'\n-# 역할을 선택하면 바로 저장돼요.':''}`;
    const common=blocked.length?`${mention(JSON.stringify(blocked))} · 모든 이벤트에서 참여할 수 없어요.`:'설정 없음';
    return payload(`**${stageTitle(2,4,'참여 설정')}**\n${clearing?`${clearNotice(clearing)}\n\n`:''}${custom}\n\n**서버 공통 차단**\n${common}\n\n**수령 전 인증**\n${proof}`,components);
  }
  async view(gid,a,eid,requestedStep=null,requestedSlot=null){
    const e=this.draft(gid,a,eid),saved=this.store.get('SELECT * FROM draft_steps WHERE event_id=?',eid);
    const remaining=this.store.get('SELECT slot FROM prizes WHERE event_id=? AND (secret IS NULL OR name IS NULL) ORDER BY slot LIMIT 1',eid)?.slot;
    let step=requestedStep||saved?.step||(remaining?'conditions':'review');
    if(!['conditions','verification','items','review'].includes(step))fail('진행 단계를 확인해주세요.');
    // 이전 버전의 3단계(인증)는 참여 설정 화면에 합쳐졌습니다. 저장된 단계·이전 메시지의 버튼도 같은 화면으로 연결합니다.
    if(step==='verification')step='conditions';
    if(step==='conditions'&&saved?.template_id)step=remaining?'items':'review';
    if(step==='conditions')return this.conditions(gid,a,eid);
    if(!requestedStep&&step==='review'&&remaining)step='items';
    const total=saved?.template_id?3:4;
    const slot=requestedSlot||remaining||Math.min(saved?.slot||1,e.winner_count);
    if(!Number.isInteger(slot)||slot<1||slot>e.winner_count)fail('상품 번호가 잘못되었어요.');
    this.save(eid,step,slot);
    if(step==='items'){
      const product=this.engine.product(e,slot,true),direct=product.direct,count=this.store.get('SELECT count(*) n FROM prizes WHERE event_id=? AND secret IS NOT NULL AND name IS NOT NULL',eid).n;
      const registered=Boolean(this.store.get('SELECT secret IS NOT NULL filled FROM prizes WHERE event_id=? AND slot=?',eid,slot)?.filled),done=product.named&&registered;
      const nav=[];if(slot>1)nav.push(btn(`flow:step:${eid}:items:${slot-1}`,'이전 상품',ButtonStyle.Secondary));
      if(done&&slot<e.winner_count)nav.push(btn(`flow:step:${eid}:items:${slot+1}`,'다음 상품',ButtonStyle.Secondary));
      if(count===e.winner_count)nav.push(btn(`flow:step:${eid}:review`,'다음 단계 · 최종 확인',ButtonStyle.Primary));
      const visibility=product.publicName?'상품명 공개':product.revealAfterDelivery?'상품명 비공개 · 수령 완료 후 공개':'상품명 비공개 (당첨자에게는 표시)';
      const status=!product.named?'상품 정보 입력을 눌러 등록하세요.':direct?'실물 · 주최자 연락 안내':registered?'디지털 · DM 자동 전달':'디지털 · 전달 메시지 또는 이미지 필요';
      const text=`**${stageTitle(total-1,total,'상품 등록')}**\n${count}/${e.winner_count}개 등록 · **${slot}번 상품${product.named?` · ${product.name}`:''}**\n${status}${product.named?` · ${visibility}`:''}`;
      return payload(text,[row(btn(`flow:product:${eid}:${slot}`,done?`${slot}번 상품 수정`:`${slot}번 상품 입력`,done?ButtonStyle.Secondary:ButtonStyle.Primary),btn(`flow:applicationnotes:${eid}`,'추가 설명·검수 요청',ButtonStyle.Secondary)),...(nav.length?[row(...nav)]:[]),row(btn(saved?.template_id?`flow:choose:${eid}:0`:`flow:step:${eid}:conditions`,'이전 단계',ButtonStyle.Secondary),btn('ui:home','나중에 이어하기',ButtonStyle.Secondary))]);
    }
    const template=saved?.template_id?this.engine.template(saved.template_id,gid):null;
    const registered=this.store.get('SELECT count(*) n FROM prizes WHERE event_id=? AND secret IS NOT NULL AND name IS NOT NULL',eid).n;
    const stats={winners:e.winner_count,registeredProducts:registered,durationMs:e.duration_ms,claimMs:e.claim_ms};
    const embed=new EmbedBuilder().setTitle(e.title).setDescription(e.description).setColor(messageColors.pending).addFields(
      {name:'신청 요약',value:statsText(stats,this.transport.stats?.design)},
      {name:'상품',value:productSummary(this.store,this.engine.vault,e,{revealPrivate:true,limit:5})},
    );
    embed.addFields(...roleConditionFields(e));
    const blocked=this.store.guild(gid).blocked_roles;
    if(roles(blocked).length)embed.addFields({name:'서버 공통 차단',value:mention(blocked)});
    if(e.proof_required)embed.addFields({name:'수령 전 인증',value:e.proof_instructions});
    if(template)embed.addFields({name:'적용 템플릿',value:template.name});
    const edit=new StringSelectMenuBuilder().setCustomId(`flow:reviewedit:${eid}`).setPlaceholder('수정할 항목 선택').addOptions(
      {value:'details',label:'기본 정보 수정'},
      {value:'items',label:'상품 수정'},
      {value:'notes',label:'추가 설명·검수 요청'},
      {value:'template',label:'템플릿 변경'},
      ...(!template?[{value:'conditions',label:'참여 설정 수정'}]:[]),
    );
    const summary=`**${stageTitle(total,total,'최종 확인')}**\n내용을 확인한 뒤 승인 요청을 보내세요.`;
    const extra=e.description_extra?`**공개 추가 설명**\n${e.description_extra}`:'';
    const review=payload([summary,extra,reviewNoteText(e)].filter(Boolean).join('\n\n'),[
      row(btn(`ui:submit:${eid}`,'승인 요청',ButtonStyle.Success)),
      row(edit),
      row(btn(`flow:step:${eid}:items`,'이전 단계',ButtonStyle.Secondary),btn('ui:home','나중에 이어하기',ButtonStyle.Secondary),btn(`ui:cancel:${eid}`,'신청 취소',ButtonStyle.Danger)),
    ],[embed]);
    // Keep a legacy reply so Back can still edit it into the earlier text and button steps.
    try{
      const image=await this.transport.stats?.render(stats);
      if(image)return {...review,embeds:[EmbedBuilder.from(embed).setImage(`attachment://${image.filename}`)],files:[{attachment:image.buffer,name:image.filename,description:image.description}],withoutImage:review};
    }catch{/* Keep the native text summary if the renderer is unavailable. */}
    return review;
  }
  templateList(gid,a,page=0){
    this.engine.requireManager(gid,a);
    const records=this.store.all('SELECT id,name title,enabled FROM event_templates WHERE guild_id=? ORDER BY name,id LIMIT 21 OFFSET ?',gid,page*20);
    const view=listView('안내 템플릿',records,page,'tpl:list','tpl:edit',t=>t.enabled?'사용 중':'준비·중지');
    view.components.unshift(row(btn('tpl:new','새 템플릿',ButtonStyle.Success),btn('ui:admin','관리자로',ButtonStyle.Secondary)));return view;
  }
  async templateView(gid,a,tid,clearing=null){
    this.engine.requireManager(gid,a);const t=this.engine.template(tid,gid);
    const options=await this.transport.roles(gid,roles(this.store.guild(gid).condition_roles));
    const allowed=roles(t.allow_roles),denied=roles(t.deny_roles),blocked=roles(this.store.guild(gid).blocked_roles);
    const permitted=options.filter(r=>!denied.includes(r.id)&&!blocked.includes(r.id)),forbidden=options.filter(r=>!allowed.includes(r.id));
    const components=[];
    if(permitted.length)components.push(conditionMenu(`tpl:roles:${tid}:allow_roles`,'참여 가능 역할',permitted,allowed));
    if(forbidden.length)components.push(conditionMenu(`tpl:roles:${tid}:deny_roles`,'참여 차단 역할',forbidden,denied));
    components.push(row(btn(`tpl:meta:${tid}`,'문구·이름 수정',ButtonStyle.Secondary),btn(`tpl:proof:${tid}`,'인증 설정',ButtonStyle.Secondary),btn(`tpl:toggle:${tid}`,t.enabled?'사용 중지':'사용 시작',t.enabled?ButtonStyle.Secondary:ButtonStyle.Success)));
    const clearRow=row(btn(`tpl:clear:${tid}:${roleSelectionVersion(t.allow_roles,t.deny_roles)}`,'역할 조건 해제',ButtonStyle.Secondary),btn('tpl:list:0','목록으로',ButtonStyle.Secondary));
    if(clearing)clearRow.addComponents(btn(`tpl:rolesempty:${tid}:${clearing}:${roleSelectionVersion(t[clearing])}`,`${CLEAR_LABELS[clearing]} 비우기`,ButtonStyle.Danger));
    components.push(clearRow);
    const embed=new EmbedBuilder().setTitle(t.name).setDescription(t.description).setColor(messageColors.info).addFields({name:'참여 가능',value:mention(t.allow_roles)},{name:'참여 차단',value:mention(t.deny_roles)},{name:'인증',value:t.proof_required?t.proof_instructions:'없음'});
    return payload(`${clearing?`${clearNotice(clearing)}\n\n`:''}**템플릿 ${t.enabled?'사용 중':'준비·중지'}**\n안내 문구, 역할, 인증을 이벤트 신청에 적용해요.`,components,[embed]);
  }
}
