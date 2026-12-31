import { randomBytes } from 'node:crypto';
import { draw } from './draw.js';
import { isDirect,deliverySummary,productInfo,dmErrorCode } from './delivery.js';
import { DEFAULT_TIME_LIMITS,timeRangeText } from './time-limits.js';
import { DEFAULT_APPLICATION_LIMITS,APPLICATION_LIMIT_RANGES,attachmentBytes } from './application-limits.js';
import { EventUpdates } from './event-updates.js';
import { MAX_EXTRA_DESCRIPTION,MAX_REVIEW_NOTE } from './message-format.js';

export const PROOF_MS = 5 * 60_000;
export const PARTICIPANTS_PER_PAGE = 15;
export const HOST_NOTICE_KINDS = new Set(['hostCreated','hostStarted','hostReceived','hostDraftExpired','hostCancelled']);
export class UserError extends Error {}
const fail = message => { throw new UserError(message); };
const list = value => JSON.parse(value || '[]');
const hasRole = (actor, roles) => roles.some(id => actor.roles.includes(id));
const id = () => randomBytes(8).toString('hex');
const activeClaim = "status NOT IN ('EXPIRED','DENIED','DELIVERED')";
const winnerEditKinds = new Set(['winnerDeadline','winnerUpdate','expired']);
export const DRAFT_TITLE='새 이벤트 (상품 등록 전)';
// Event title made from product 1: "상품명" or "상품명 외 n개". A private name shows as "비공개 상품"
// and becomes the real name only when it is revealed after delivery. Fits the 100-character title.
export function productTitle(product,winners){
  if(!product?.named)return DRAFT_TITLE;
  const rest=winners>1?` 외 ${winners-1}개`:'',room=100-rest.length,name=product.name.trim();
  return (name.length>room?`${name.slice(0,room-1)}…`:name)+rest;
}

export class Engine {
  constructor(store, vault, transport, { owners = [], now = Date.now, guard = () => {}, rng, publicUpdates={} } = {}) {
    Object.assign(this, { store, vault, transport, owners, now, guard, rng });
    this.dirty = new Set();
    this.ticking = false;
    transport.guard=guard;
    this.eventUpdates=new EventUpdates({...publicUpdates,now,settled:eventId=>this.dirty.delete(eventId),terminal:eventId=>['COMPLETED','CANCELLED','REJECTED'].includes(this.store.event(eventId)?.status),update:async(eventId,context)=>{
      this.guard();const event=this.store.event(eventId);this.queueApplicationUpdate(eventId);
      if(!event?.public_message_id)return {remove:true};
      return this.transport.updateEvent(event,context);
    }});
  }
  markDirty(eventId,urgent=true){this.dirty.add(eventId);this.eventUpdates.mark(eventId,urgent);}
  startPublicUpdates(){this.eventUpdates.start();}
  stopPublicUpdates(){this.eventUpdates.stop();this.transport.stats?.close();this.transport.publicViews?.clear();}
  serverAdmin(guildId,actor) { return actor?.adminGuildIds?.includes(guildId)===true; }
  noticesEnabled(userId){return this.store.get('SELECT enabled FROM notification_prefs WHERE user_id=?',userId)?.enabled!==0;}
  setNotices(actor,enabled){
    this.guard();if(actor.isBot||!/^\d{15,22}$/.test(actor.userId)||typeof enabled!=='boolean')fail('본인의 알림 설정을 확인해주세요.');
    this.store.run('INSERT INTO notification_prefs(user_id,enabled,updated_at) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET enabled=excluded.enabled,updated_at=excluded.updated_at',actor.userId,Number(enabled),this.now());
  }
  manager(guildId, actor) {
    return this.serverAdmin(guildId,actor) || hasRole(actor, list(this.store.guild(guildId).manager_roles));
  }
  requireManager(guildId, actor) {
    if (!this.manager(guildId, actor)) fail('이 작업은 지정된 관리자만 할 수 있어요.');
  }
  event(eventId, guildId) {
    const event = this.store.event(eventId);
    if (!event || event.guild_id !== guildId) fail('이 서버의 이벤트를 찾을 수 없어요.');
    return event;
  }
  visibleEvent(guildId,actor,eventId) {
    const event=this.event(eventId,guildId);
    if(event.owner_id!==actor.userId&&!this.manager(guildId,actor)&&!(event.public_message_id&&['RUNNING','DRAWN','COMPLETED','CANCELLED'].includes(event.status)))fail('이 이벤트를 조회할 수 없어요.');
    return event;
  }
  participants(guildId,actor,eventId,page=0) {
    this.guard();this.visibleEvent(guildId,actor,eventId);
    if(!Number.isSafeInteger(page)||page<0)fail('참여자 페이지 번호가 잘못되었어요.');
    const total=Number(this.store.get('SELECT count(*) n FROM entries WHERE event_id=?',eventId).n);
    const pages=Math.max(1,Math.ceil(total/PARTICIPANTS_PER_PAGE)),current=Math.min(page,pages-1);
    const users=this.store.all('SELECT user_id FROM entries WHERE event_id=? ORDER BY joined_at,user_id LIMIT ? OFFSET ?',eventId,PARTICIPANTS_PER_PAGE,current*PARTICIPANTS_PER_PAGE).map(row=>row.user_id);
    return {total,page:current,pages,users};
  }
  claim(claimId, guildId) {
    const claim = this.store.claim(claimId);
    if (!claim) fail('당첨 정보를 찾을 수 없어요.');
    return { claim, event: this.event(claim.event_id, guildId) };
  }
  validateConditionRoles(guildId, roleIds) {
    const allowed = new Set(list(this.store.guild(guildId).condition_roles));
    if (roleIds.some(role => !allowed.has(role))) fail('관리자가 등록하지 않은 조건 역할이 포함되어 있어요. 참여 조건을 다시 선택해주세요.');
  }
  validateConditionPair(guildId,allowed,denied) {
    this.validateConditionRoles(guildId,[...allowed,...denied]);
    if(allowed.some(role=>denied.includes(role))) fail('같은 역할을 참여 가능과 차단 조건에 동시에 넣을 수 없어요.');
    if(allowed.some(role=>list(this.store.guild(guildId).blocked_roles).includes(role))) fail('공통 참여 금지 역할은 참여 가능 조건으로 사용할 수 없어요.');
  }
  requireCustomDraft(event) {
    if(this.store.get('SELECT template_id FROM draft_steps WHERE event_id=?',event.id)?.template_id) fail('템플릿의 문구·역할·인증은 함께 적용됩니다. 다른 템플릿을 선택하거나 직접 설정으로 전환해주세요.');
  }
  template(templateId,guildId) {
    const value=this.store.get('SELECT * FROM event_templates WHERE id=? AND guild_id=?',templateId,guildId);
    if(!value) fail('이 서버의 템플릿을 찾을 수 없어요.');
    return value;
  }
  templateForUse(templateId,guildId) {
    const value=this.template(templateId,guildId);
    if(!value.enabled) fail('현재 사용 중인 템플릿이 아니에요. 다른 템플릿을 선택해주세요.');
    this.validateConditionPair(guildId,list(value.allow_roles),list(value.deny_roles));
    return value;
  }
  validateEventTemplate(event) {
    const selected=this.store.get('SELECT * FROM draft_steps WHERE event_id=?',event.id);
    if(selected?.template_id) {
      const template=this.templateForUse(selected.template_id,event.guild_id);
      if(template.revision!==selected.template_revision) fail('선택한 템플릿이 변경됐어요. 최신 템플릿을 다시 선택해 내용을 확인해주세요.');
    }
  }
  createTemplate(guildId,actor,name,description) {
    this.guard();this.requireManager(guildId,actor);
    if(!name?.trim()||name.length>80||!description?.trim()||description.length>1800) fail('템플릿 이름은 80자, 안내 문구는 1,800자 이내로 입력해주세요.');
    const templateId=id();
    this.store.run("INSERT INTO event_templates(id,guild_id,name,description,proof_instructions,updated_at,created_by) VALUES (?,?,?,?,'',?,?)",templateId,guildId,name.trim(),description.trim(),this.now(),actor.userId);
    return templateId;
  }
  updateTemplate(guildId,actor,templateId,changes) {
    this.guard();this.requireManager(guildId,actor);
    const current=this.template(templateId,guildId);
    const allowedKeys=['name','description','allow_roles','deny_roles','proof_instructions','enabled'];
    if(Object.keys(changes).some(key=>!allowedKeys.includes(key))) fail('지원하지 않는 템플릿 설정이에요.');
    const next={...current,...changes};
    if(!next.name?.trim()||next.name.length>80||!next.description?.trim()||next.description.length>1800||typeof next.proof_instructions!=='string'||next.proof_instructions.length>1000) fail('템플릿 이름·문구·인증 안내 길이를 확인해주세요.');
    const permitted=Array.isArray(next.allow_roles)?next.allow_roles:list(next.allow_roles),denied=Array.isArray(next.deny_roles)?next.deny_roles:list(next.deny_roles);
    if(permitted.length>20||denied.length>20) fail('조건 역할은 각각 최대 20개예요.');
    if(!(Object.keys(changes).length===1&&changes.enabled===false))this.validateConditionPair(guildId,permitted,denied);
    this.store.run('UPDATE event_templates SET name=?,description=?,allow_roles=?,deny_roles=?,proof_required=?,proof_instructions=?,enabled=?,revision=revision+1,updated_at=? WHERE id=?',next.name.trim(),next.description.trim(),JSON.stringify([...new Set(permitted)]),JSON.stringify([...new Set(denied)]),Number(Boolean(next.proof_instructions.trim())),next.proof_instructions.trim(),Number(Boolean(next.enabled)),this.now(),templateId);
  }
  applyTemplate(guildId,actor,eventId,templateId) {
    this.guard();const event=this.event(eventId,guildId);
    if(event.owner_id!==actor.userId||event.status!=='DRAFT') fail('본인의 초안에서만 템플릿을 선택할 수 있어요.');
    const template=templateId?this.templateForUse(templateId,guildId):null;
    this.store.tx(()=>{
      if(template) this.store.run('UPDATE events SET description=?,allow_roles=?,deny_roles=?,proof_required=?,proof_instructions=? WHERE id=?',template.description,template.allow_roles,template.deny_roles,template.proof_required,template.proof_instructions,eventId);
      this.store.run(`INSERT INTO draft_steps(event_id,step,slot,template_id,template_revision) VALUES (?,?,1,?,?)
        ON CONFLICT(event_id) DO UPDATE SET step=excluded.step,template_id=excluded.template_id,template_revision=excluded.template_revision`,eventId,template?'items':'conditions',template?.id||null,template?.revision||null);
      this.touchDraft(eventId);
    });
  }
  configure(guildId, actor, key, value) {
    this.guard();
    this.requireManager(guildId, actor);
    const allowed = ['manager_channel', 'event_channel', 'manager_roles', 'condition_roles', 'blocked_roles', 'mention_roles'];
    if (!allowed.includes(key)) fail('지원하지 않는 설정이에요.');
    if (key === 'manager_roles' && !this.serverAdmin(guildId,actor)) fail('관리 역할은 이 서버의 서버 관리 권한 보유자만 변경할 수 있어요.');
    this.store.guild(guildId);
    if (key.endsWith('_roles')) {
      if (!Array.isArray(value) || value.length > 20 || value.some(role => !/^\d{15,22}$/.test(role) || role === guildId)) {
        fail('역할은 @everyone을 제외하고 최대 20개까지 설정할 수 있어요.');
      }
      value = JSON.stringify([...new Set(value)]);
    }
    this.store.run(`UPDATE guilds SET ${key}=? WHERE id=?`, value, guildId);
  }
  setRepeatLimit(guildId,actor,lookback) {
    this.guard();this.requireManager(guildId,actor);
    if(!Number.isInteger(lookback)||lookback<0||lookback>100)fail('연속 당첨 제한은 0~100 사이의 정수로 입력해주세요.');
    if(this.store.repeatLimit(guildId)===lookback)return;
    this.store.run(`INSERT INTO guild_draw_rules(guild_id,lookback,updated_by,updated_at) VALUES (?,?,?,?)
      ON CONFLICT(guild_id) DO UPDATE SET lookback=excluded.lookback,updated_by=excluded.updated_by,updated_at=excluded.updated_at`,
      guildId,lookback,actor.userId,this.now());
    for(const event of this.store.all("SELECT id FROM events WHERE guild_id=? AND status='RUNNING'",guildId))this.markDirty(event.id);
  }
  timeLimits(guildId) {
    const saved=this.store.get('SELECT duration_min,duration_max,claim_min,claim_max FROM guild_time_limits WHERE guild_id=?',guildId);
    return {...DEFAULT_TIME_LIMITS,...saved};
  }
  setTimeLimits(guildId,actor,limits) {
    this.guard();this.requireManager(guildId,actor);
    if(!limits||Object.keys(limits).length!==4||Object.keys(DEFAULT_TIME_LIMITS).some(key=>!Number.isSafeInteger(limits[key])))fail('시간 범위 네 가지를 분 단위 정수로 입력해주세요.');
    if(limits.duration_min<1||limits.duration_max>DEFAULT_TIME_LIMITS.duration_max||limits.duration_min>limits.duration_max)fail('진행 시간은 1분~30일 안에서 최소 ≤ 최대로 설정해주세요. 입력 단위는 분이에요.');
    if(limits.claim_min<1||limits.claim_max>DEFAULT_TIME_LIMITS.claim_max||limits.claim_min>limits.claim_max)fail('수령 시간은 1분~7일 안에서 최소 ≤ 최대로 설정해주세요. 입력 단위는 분이에요.');
    this.store.guild(guildId);
    this.store.run(`INSERT INTO guild_time_limits(guild_id,duration_min,duration_max,claim_min,claim_max,updated_by,updated_at) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(guild_id) DO UPDATE SET duration_min=excluded.duration_min,duration_max=excluded.duration_max,claim_min=excluded.claim_min,claim_max=excluded.claim_max,updated_by=excluded.updated_by,updated_at=excluded.updated_at`,
    guildId,limits.duration_min,limits.duration_max,limits.claim_min,limits.claim_max,actor.userId,this.now());
  }
  validateTimes(guildId,durationMinutes,claimMinutes,pending=false) {
    const limits=this.timeLimits(guildId);
    const guidance=pending?'승인 대기 신청을 취소한 뒤 다시 신청해주세요.':'기본 정보를 수정해주세요.';
    if(!Number.isSafeInteger(durationMinutes)||durationMinutes<limits.duration_min||durationMinutes>limits.duration_max)fail(`이 서버의 진행 시간은 ${timeRangeText(limits.duration_min,limits.duration_max)}이에요. ${guidance}`);
    if(!Number.isSafeInteger(claimMinutes)||claimMinutes<limits.claim_min||claimMinutes>limits.claim_max)fail(`이 서버의 수령 시간은 ${timeRangeText(limits.claim_min,limits.claim_max)}이에요. ${guidance}`);
  }
  applicationLimits(guildId) {
    const saved=this.store.get('SELECT max_drafts,max_pending,cooldown_minutes,daily_limit,draft_idle_days,prize_mib FROM guild_application_limits WHERE guild_id=?',guildId);
    return {...DEFAULT_APPLICATION_LIMITS,...saved};
  }
  setApplicationLimits(guildId,actor,changes) {
    this.guard();this.requireManager(guildId,actor);
    if(!changes||!Object.keys(changes).length||Object.keys(changes).some(key=>!Object.hasOwn(APPLICATION_LIMIT_RANGES,key)))fail('지원하지 않는 신청 제한 설정이에요.');
    const next={...this.applicationLimits(guildId),...changes};
    for(const [key,[min,max]] of Object.entries(APPLICATION_LIMIT_RANGES))if(!Number.isSafeInteger(next[key])||next[key]<min||next[key]>max)fail('신청 개수는 1~100개, 생성 간격은 0~1440분, 24시간 생성은 1~10000회, 초안 보관은 1~365일, 첨부 총량은 1~1024MiB로 입력해주세요.');
    this.store.guild(guildId);
    this.store.run(`INSERT INTO guild_application_limits(guild_id,max_drafts,max_pending,cooldown_minutes,daily_limit,draft_idle_days,prize_mib,updated_by,updated_at) VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(guild_id) DO UPDATE SET max_drafts=excluded.max_drafts,max_pending=excluded.max_pending,cooldown_minutes=excluded.cooldown_minutes,daily_limit=excluded.daily_limit,draft_idle_days=excluded.draft_idle_days,prize_mib=excluded.prize_mib,updated_by=excluded.updated_by,updated_at=excluded.updated_at`,guildId,next.max_drafts,next.max_pending,next.cooldown_minutes,next.daily_limit,next.draft_idle_days,next.prize_mib,actor.userId,this.now());
  }
  touchDraft(eventId) {
    const event=this.store.event(eventId),activity=this.store.get('SELECT updated_at FROM draft_activity WHERE event_id=?',eventId);
    if(event?.status==='DRAFT'&&activity&&activity.updated_at+this.applicationLimits(event.guild_id).draft_idle_days*86400000<=this.now())fail('초안 보관 기한이 만료됐어요. 내 신청을 다시 열어 새 신청을 진행해주세요.');
    this.store.run('INSERT INTO draft_activity(event_id,updated_at) VALUES (?,?) ON CONFLICT(event_id) DO UPDATE SET updated_at=excluded.updated_at',eventId,this.now());
  }
  expireDrafts(guildId=null,userId=null) {
    this.guard();const clauses=["e.status='DRAFT'",'a.updated_at+COALESCE(l.draft_idle_days,7)*86400000<=?'],args=[this.now()];
    if(guildId){clauses.push('e.guild_id=?');args.push(guildId);}if(userId){clauses.push('e.owner_id=?');args.push(userId);}
    const expired=this.store.all(`SELECT e.id FROM events e JOIN draft_activity a ON a.event_id=e.id LEFT JOIN guild_application_limits l ON l.guild_id=e.guild_id WHERE ${clauses.join(' AND ')} ORDER BY a.updated_at,e.id LIMIT 100`,...args);
    for(const {id:eventId} of expired)this.store.tx(()=>{
      if(this.store.event(eventId)?.status!=='DRAFT')return;
      this.store.run("UPDATE events SET status='CANCELLED' WHERE id=?",eventId);
      this.store.run("UPDATE prizes SET secret=NULL,status='EXHAUSTED' WHERE event_id=?",eventId);
      this.store.run("UPDATE jobs SET status='DONE',error_code='DRAFT_EXPIRED' WHERE kind='hostCreated' AND ref_id=? AND status='PENDING'",eventId);
      this.store.audit(eventId,null,'DRAFT_EXPIRED',null,this.now());
      this.store.queue('hostDraftExpired',eventId,this.now());
    });
  }
  draftAtLimit(guildId,userId,limits=this.applicationLimits(guildId)) {
    const count=this.store.get("SELECT count(*) n FROM events WHERE guild_id=? AND owner_id=? AND status='DRAFT'",guildId,userId).n;
    return count>=limits.max_drafts?this.store.get("SELECT * FROM events WHERE guild_id=? AND owner_id=? AND status='DRAFT' ORDER BY created_at DESC,id DESC LIMIT 1",guildId,userId):null;
  }
  resumableDraft(guildId,actor) {
    this.guard();this.requireHostAllowed(guildId,actor.userId);this.expireDrafts(guildId,actor.userId);
    return this.draftAtLimit(guildId,actor.userId);
  }
  ensurePrizeUsage(eventId) {
    for(const {slot} of this.store.all('SELECT p.slot FROM prizes p WHERE p.event_id=? AND p.secret IS NOT NULL AND NOT EXISTS (SELECT 1 FROM prize_uploads u WHERE u.event_id=p.event_id AND u.slot=p.slot)',eventId)) {
      const {secret}=this.store.get('SELECT secret FROM prizes WHERE event_id=? AND slot=?',eventId,slot);
      const content=this.vault.open(secret,`prize:${eventId}:${slot}`);
      this.store.run('INSERT OR IGNORE INTO prize_uploads(event_id,slot,attachment_bytes) VALUES (?,?,?)',eventId,slot,attachmentBytes(content));
    }
  }
  replaceDraft(guildId,actor,eventId,options) {return this.create(guildId,actor,options,eventId);}
  create(guildId, actor, options, replaceDraftId=null) {
    this.guard();
    this.requireHostAllowed(guildId,actor.userId);
    const template=options.templateId?this.templateForUse(options.templateId,guildId):null;
    const { title, description, durationMinutes, claimMinutes, winners, proofRequired = false, proofInstructions = '' } = template?{...options,description:template.description,proofRequired:Boolean(template.proof_required),proofInstructions:template.proof_instructions}:options;
    // The application form no longer asks for a title: it is made from the product names.
    const titleAuto=title===undefined;
    if ((!titleAuto&&(!title?.trim() || title.length > 100)) || !description?.trim() || description.length > 1800) fail('이벤트명은 100자, 설명은 1,800자 이내로 입력해주세요.');
    if (!Number.isInteger(winners) || winners < 1 || winners > 100) fail('당첨 인원은 1~100명이에요.');
    this.validateTimes(guildId,durationMinutes,claimMinutes);
    if (proofInstructions.length > 1000 || (proofRequired && !proofInstructions.trim())) fail('인증 이벤트에는 1,000자 이내 인증 안내가 필요해요.');
    this.store.guild(guildId);
    this.expireDrafts(guildId,actor.userId);
    const eventId = id();
    this.store.tx(() => {
      if(replaceDraftId){
        const previous=this.event(replaceDraftId,guildId);
        if(previous.owner_id!==actor.userId||previous.status!=='DRAFT')fail('본인의 작성 중인 초안만 새 신청으로 교체할 수 있어요.');
        this.store.run("UPDATE events SET status='CANCELLED' WHERE id=?",replaceDraftId);
        this.store.run("UPDATE prizes SET secret=NULL,name=NULL,status='EXHAUSTED' WHERE event_id=?",replaceDraftId);
        for(const table of ['prize_uploads','draft_steps','draft_activity'])this.store.run(`DELETE FROM ${table} WHERE event_id=?`,replaceDraftId);
        this.store.run("UPDATE jobs SET status='DONE',error_code='DRAFT_REPLACED' WHERE ref_id=? AND kind='hostCreated' AND status='PENDING'",replaceDraftId);
        this.store.audit(replaceDraftId,null,'DRAFT_REPLACED',actor.userId,this.now());
        this.store.queue('hostCancelled',replaceDraftId,this.now());
      }
      const limits=this.applicationLimits(guildId),draft=this.draftAtLimit(guildId,actor.userId,limits);
      if(draft){const error=new UserError('작성 중인 초안이 있어요. 내 신청에서 이어서 작성해주세요.');error.resumeEventId=draft.id;throw error;}
      const recent=this.store.get('SELECT count(*) n,max(created_at) latest,min(created_at) earliest FROM events WHERE guild_id=? AND owner_id=? AND created_at>?',guildId,actor.userId,this.now()-86400000);
      if(recent.n>=limits.daily_limit)fail(`최근 24시간에는 ${limits.daily_limit}회까지 만들 수 있어요. 취소·거절된 신청도 포함됩니다. <t:${Math.floor((Number(recent.earliest)+86400000)/1000)}:R> 다시 신청해주세요.`);
      if(recent.latest!==null&&Number(recent.latest)+limits.cooldown_minutes*60000>this.now())fail(`새 신청은 ${limits.cooldown_minutes}분 간격으로 만들 수 있어요. 잠시 후 다시 신청해주세요.`);
      this.store.run(`INSERT INTO events(id,guild_id,owner_id,title,title_auto,description,duration_ms,claim_ms,
        winner_count,proof_required,proof_instructions,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      eventId, guildId, actor.userId, titleAuto?DRAFT_TITLE:title.trim(), Number(titleAuto), description.trim(), durationMinutes * 60000,
      claimMinutes * 60000, winners, Number(proofRequired), proofInstructions, this.now());
      for (let slot = 1; slot <= winners; slot++) this.store.run('INSERT INTO prizes(event_id,slot) VALUES (?,?)', eventId, slot);
      if(template) {
        this.store.run('UPDATE events SET allow_roles=?,deny_roles=? WHERE id=?',template.allow_roles,template.deny_roles,eventId);
        this.store.run("INSERT INTO draft_steps(event_id,step,slot,template_id,template_revision) VALUES (?,'items',1,?,?)",eventId,template.id,template.revision);
      }
      this.store.audit(eventId, null, 'CREATED', actor.userId, this.now());
      this.touchDraft(eventId);
      this.store.queue('hostCreated',eventId,this.now());
    });
    return eventId;
  }
  validateContent(content) {
    if (!content || typeof content.text !== 'string' || content.text.length > 1800 || !Array.isArray(content.images) || content.images.length > 2) fail('텍스트 1,800자와 이미지 최대 2장을 입력할 수 있어요.');
    if (!content.text.trim() && !content.images.length) fail('텍스트나 이미지를 하나 이상 입력해주세요.');
    let size = 0;
    for (const image of content.images) {
      if (!/^(png|jpg|gif|webp)$/.test(image.ext) || typeof image.data !== 'string') fail('지원하지 않는 이미지예요.');
      size += Buffer.byteLength(image.data, 'base64');
    }
    if (size > 8 * 1024 * 1024) fail('이미지 합계는 8MiB 이하여야 해요.');
  }
  updateDraftDetails(guildId, actor, eventId, options) {
    this.guard();
    const event=this.event(eventId,guildId);
    if(event.owner_id!==actor.userId||event.status!=='DRAFT') fail('본인의 초안에서만 기본 정보를 바꿀 수 있어요.');
    const {durationMinutes,claimMinutes,winners}=options,title=event.title_auto||options.title===undefined?event.title:options.title;
    const description=this.store.get('SELECT template_id FROM draft_steps WHERE event_id=?',eventId)?.template_id?event.description:options.description;
    if(!title?.trim()||title.length>100||!description?.trim()||description.length>1800) fail('이벤트명은 100자, 설명은 1,800자 이내로 입력해주세요.');
    this.validateTimes(guildId,durationMinutes,claimMinutes);
    if(!Number.isInteger(winners)||winners<1||winners>100)fail('당첨 인원은 1~100명이에요.');
    if(this.store.get("SELECT slot FROM prizes WHERE event_id=? AND slot>? AND secret IS NOT NULL AND delivery_mode!='DIRECT' LIMIT 1",eventId,winners)) fail('줄어드는 자리에 등록된 상품이 있어 당첨 인원을 줄일 수 없어요. 등록한 상품 내용은 유지됩니다.');
    this.store.tx(()=>{
      this.store.run('UPDATE events SET title=?,description=?,duration_ms=?,claim_ms=?,winner_count=? WHERE id=?',title.trim(),description.trim(),durationMinutes*60000,claimMinutes*60000,winners,eventId);
      for(let slot=1;slot<=winners;slot++) this.store.run('INSERT OR IGNORE INTO prizes(event_id,slot) VALUES (?,?)',eventId,slot);
      this.store.run("UPDATE prizes SET secret=NULL WHERE event_id=? AND slot>? AND delivery_mode='DIRECT'",eventId,winners);
      this.store.run('DELETE FROM prizes WHERE event_id=? AND slot>? AND secret IS NULL',eventId,winners);
      this.refreshTitle(eventId);
      this.touchDraft(eventId);
    });
  }
  updateDraftNotes(guildId,actor,eventId,descriptionExtra,reviewNote) {
    this.guard();
    const event=this.event(eventId,guildId);
    if(event.owner_id!==actor.userId||event.status!=='DRAFT')fail('본인의 초안에서만 추가 내용을 바꿀 수 있어요.');
    if(typeof descriptionExtra!=='string'||descriptionExtra.length>MAX_EXTRA_DESCRIPTION)fail(`공개 추가 설명은 ${MAX_EXTRA_DESCRIPTION}자 이내로 입력해주세요.`);
    if(typeof reviewNote!=='string'||reviewNote.length>MAX_REVIEW_NOTE)fail(`검수 요청사항은 ${MAX_REVIEW_NOTE}자 이내로 입력해주세요.`);
    this.store.tx(()=>{
      this.store.run('UPDATE events SET description_extra=?,review_note=? WHERE id=?',descriptionExtra.trim(),reviewNote.trim(),eventId);
      this.touchDraft(eventId);
    });
  }
  // Recompute an automatic title (no-op for events whose host typed a title).
  refreshTitle(eventId){
    const event=this.store.event(eventId);
    if(!event?.title_auto)return false;
    const next=productTitle(productInfo(this.store,this.vault,event,1),event.winner_count);
    if(next===event.title)return false;
    this.store.run('UPDATE events SET title=? WHERE id=?',next,eventId);return true;
  }
  setPrize(guildId, actor, eventId, slot, content) {
    this.guard();
    const event = this.event(eventId, guildId);
    if (event.owner_id !== actor.userId) fail('상품 내용은 주최자만 등록할 수 있어요.');
    if (event.status !== 'DRAFT') fail('신청 전 초안에서만 상품을 등록할 수 있어요.');
    if (!Number.isInteger(slot) || slot < 1 || slot > event.winner_count) fail('당첨 인원 안의 상품 번호를 입력해주세요.');
    if(this.direct(eventId,slot))fail('직접 전달 방식은 개별 상품 대신 주최자 연락 안내를 전달해요.');
    this.validateContent(content);
    const size=attachmentBytes(content),secret=this.vault.seal(content,`prize:${eventId}:${slot}`);
    this.store.tx(()=>{
      this.ensurePrizeUsage(eventId);
      const total=Number(this.store.get('SELECT COALESCE(sum(u.attachment_bytes),0) n FROM prize_uploads u JOIN prizes p ON p.event_id=u.event_id AND p.slot=u.slot WHERE u.event_id=? AND p.secret IS NOT NULL',eventId).n);
      const old=Number(this.store.get('SELECT attachment_bytes n FROM prize_uploads WHERE event_id=? AND slot=?',eventId,slot)?.n||0),next=total-old+size,limit=this.applicationLimits(guildId).prize_mib;
      if(next>limit*1024*1024&&next>total)fail(`이벤트 전체 상품 첨부는 ${limit}MiB까지 등록할 수 있어요. 기존 상품은 유지됩니다.`);
      this.store.run('UPDATE prizes SET secret=? WHERE event_id=? AND slot=?',secret,eventId,slot);
      this.store.run('INSERT INTO prize_uploads(event_id,slot,attachment_bytes) VALUES (?,?,?) ON CONFLICT(event_id,slot) DO UPDATE SET attachment_bytes=excluded.attachment_bytes',eventId,slot,size);
      this.touchDraft(eventId);
    });
  }
  setProductInfo(guildId,actor,eventId,slot,name,publicName,revealAfterDelivery=false) {
    this.guard();const event=this.event(eventId,guildId);
    if(event.owner_id!==actor.userId||event.status!=='DRAFT')fail('본인의 초안에서만 상품 정보를 바꿀 수 있어요.');
    if(!Number.isInteger(slot)||slot<1||slot>event.winner_count||typeof name!=='string'||!name.trim()||name.length>100||typeof publicName!=='boolean'||typeof revealAfterDelivery!=='boolean'||(publicName&&revealAfterDelivery))fail('상품 번호·상품명(1~100자)·공개 여부를 확인해주세요.');
    this.store.tx(()=>{this.store.run('UPDATE prizes SET name=?,name_public=? WHERE event_id=? AND slot=?',this.vault.seal({text:name.trim(),revealAfterDelivery},`product-name:${eventId}:${slot}`),Number(publicName),eventId,slot);this.refreshTitle(eventId);this.touchDraft(eventId);});
  }
  // 상품 입력창 하나의 제출(상품명·공개 설정·전달 방식·디지털 내용)을 한 트랜잭션으로 저장합니다.
  // direct가 undefined이면 현재 방식을 유지하고, content가 null이면 기존 디지털 내용을 유지합니다.
  saveProduct(guildId,actor,eventId,slot,{name,publicName,revealAfterDelivery=false,direct,content=null}) {
    this.guard();const event=this.event(eventId,guildId);
    if(event.owner_id!==actor.userId||event.status!=='DRAFT')fail('본인의 초안에서만 상품 정보를 바꿀 수 있어요.');
    if(!Number.isInteger(slot)||slot<1||slot>event.winner_count||typeof name!=='string'||!name.trim()||name.length>100||typeof publicName!=='boolean'||typeof revealAfterDelivery!=='boolean'||(publicName&&revealAfterDelivery))fail('상품 번호·상품명(1~100자)·공개 여부를 확인해주세요.');
    if(direct!==undefined&&typeof direct!=='boolean')fail('상품 자리와 전달 방식을 확인해주세요.');
    const current=this.direct(eventId,slot),mode=direct===undefined?current:direct,prize=!mode&&content?content:null;
    if(prize)this.validateContent(prize);
    const size=prize?attachmentBytes(prize):0,secret=prize?this.vault.seal(prize,`prize:${eventId}:${slot}`):null;
    this.store.tx(()=>{
      this.store.run('UPDATE prizes SET name=?,name_public=? WHERE event_id=? AND slot=?',this.vault.seal({text:name.trim(),revealAfterDelivery},`product-name:${eventId}:${slot}`),Number(publicName),eventId,slot);
      if(mode!==current){
        this.store.run('UPDATE prizes SET delivery_mode=?,secret=? WHERE event_id=? AND slot=?',mode?'DIRECT':'DIGITAL',mode?this.vault.seal(this.contactContent(event,slot),`prize:${eventId}:${slot}`):null,eventId,slot);
        this.store.run('DELETE FROM prize_uploads WHERE event_id=? AND slot=?',eventId,slot);
      }
      if(prize){
        this.ensurePrizeUsage(eventId);
        const total=Number(this.store.get('SELECT COALESCE(sum(u.attachment_bytes),0) n FROM prize_uploads u JOIN prizes p ON p.event_id=u.event_id AND p.slot=u.slot WHERE u.event_id=? AND p.secret IS NOT NULL',eventId).n);
        const old=Number(this.store.get('SELECT attachment_bytes n FROM prize_uploads WHERE event_id=? AND slot=?',eventId,slot)?.n||0),next=total-old+size,limit=this.applicationLimits(guildId).prize_mib;
        if(next>limit*1024*1024&&next>total)fail(`이벤트 전체 상품 첨부는 ${limit}MiB까지 등록할 수 있어요. 기존 상품은 유지됩니다.`);
        this.store.run('UPDATE prizes SET secret=? WHERE event_id=? AND slot=?',secret,eventId,slot);
        this.store.run('INSERT INTO prize_uploads(event_id,slot,attachment_bytes) VALUES (?,?,?) ON CONFLICT(event_id,slot) DO UPDATE SET attachment_bytes=excluded.attachment_bytes',eventId,slot,size);
      }
      this.refreshTitle(eventId);
      this.touchDraft(eventId);
    });
  }
  product(event,slot,revealPrivate=false){return productInfo(this.store,this.vault,event,slot,revealPrivate);}
  products(guildId,actor,eventId,page=0){
    this.guard();const event=this.visibleEvent(guildId,actor,eventId);
    if(!Number.isSafeInteger(page)||page<0)fail('상품 목록 페이지를 확인해주세요.');
    const pages=Math.max(1,Math.ceil(event.winner_count/10)),current=Math.min(page,pages-1),reveal=event.owner_id===actor.userId||this.manager(guildId,actor);
    const products=this.store.all('SELECT slot FROM prizes WHERE event_id=? ORDER BY slot LIMIT 10 OFFSET ?',eventId,current*10).map(p=>this.product(event,p.slot,reveal));
    return {event,products,page:current,pages,revealPrivate:reveal};
  }
  setCondition(guildId, actor, eventId, type, roleId, remove = false) {
    this.guard();
    const event = this.event(eventId, guildId);
    if (event.owner_id !== actor.userId && !this.manager(guildId, actor)) fail('다른 사람의 이벤트 조건은 변경할 수 없어요.');
    if (event.status !== 'DRAFT') fail('초안에서만 조건을 변경할 수 있어요.');
    this.requireCustomDraft(event);
    if (!['allow_roles', 'deny_roles'].includes(type) || !/^\d{15,22}$/.test(roleId) || roleId === guildId) fail('조건 역할이 잘못되었어요.');
    const roles = new Set(list(event[type]));
    if (remove) roles.delete(roleId); else roles.add(roleId);
    if (roles.size > 20) fail('각 조건 역할은 최대 20개예요.');
    this.validateConditionRoles(guildId,[...roles]);
    if([...roles].some(role=>list(event[type==='allow_roles'?'deny_roles':'allow_roles']).includes(role))) fail('같은 역할을 참여 가능과 차단 조건에 동시에 넣을 수 없어요.');
    if(type==='allow_roles'&&[...roles].some(role=>list(this.store.guild(guildId).blocked_roles).includes(role))) fail('공통 참여 금지 역할은 참여 가능 조건으로 사용할 수 없어요.');
    this.store.tx(()=>{this.store.run(`UPDATE events SET ${type}=? WHERE id=?`, JSON.stringify([...roles]), eventId);this.touchDraft(eventId);});
  }
  submit(guildId, actor, eventId) {
    this.guard();
    this.expireDrafts(guildId,actor.userId);
    const event = this.event(eventId, guildId);
    if (event.owner_id !== actor.userId || event.status !== 'DRAFT') fail('본인의 초안만 신청할 수 있어요.');
    this.requireHostAllowed(guildId,event.owner_id);
    this.validateTimes(guildId,event.duration_ms/60000,event.claim_ms/60000);
    const settings = this.store.guild(guildId);
    if (!settings.manager_channel || !settings.event_channel) fail('관리자가 먼저 관리 채널과 이벤트 채널을 설정해야 해요.');
    this.validateConditionPair(guildId,list(event.allow_roles),list(event.deny_roles));
    this.validateEventTemplate(event);
    if (this.store.get('SELECT count(*) n FROM prizes WHERE event_id=? AND secret IS NOT NULL', eventId).n !== event.winner_count) fail('당첨 인원만큼 상품 전달 내용을 모두 등록해주세요.');
    if(this.store.get('SELECT count(*) n FROM prizes WHERE event_id=? AND name IS NOT NULL',eventId).n!==event.winner_count)fail('모든 상품의 상품명과 공개 여부를 입력해주세요.');
    this.store.tx(() => {
      const limits=this.applicationLimits(guildId);
      if(this.store.get("SELECT count(*) n FROM events WHERE guild_id=? AND owner_id=? AND status='PENDING'",guildId,actor.userId).n>=limits.max_pending)fail(`승인 대기 신청은 ${limits.max_pending}개까지 보낼 수 있어요. 기존 신청 처리를 기다려주세요.`);
      this.ensurePrizeUsage(eventId);
      const total=Number(this.store.get('SELECT COALESCE(sum(u.attachment_bytes),0) n FROM prize_uploads u JOIN prizes p ON p.event_id=u.event_id AND p.slot=u.slot WHERE u.event_id=? AND p.secret IS NOT NULL',eventId).n);
      if(total>limits.prize_mib*1024*1024)fail(`이벤트 전체 상품 첨부는 ${limits.prize_mib}MiB까지예요. 상품을 수정하거나 관리자에게 문의해주세요.`);
      this.store.run("UPDATE events SET status='PENDING' WHERE id=?", eventId);
      this.store.queue('application', eventId, this.now());
      this.store.audit(eventId, null, 'SUBMITTED', actor.userId, this.now());
    });
  }
  setProofRequirement(guildId, actor, eventId, instructions) {
    this.guard();
    const event = this.event(eventId, guildId);
    if (event.owner_id !== actor.userId || event.status !== 'DRAFT') fail('본인의 초안에서만 인증 설정을 바꿀 수 있어요.');
    this.requireCustomDraft(event);
    if (typeof instructions !== 'string' || instructions.length > 1000) fail('인증 안내는 1,000자 이내로 입력해주세요.');
    const value = instructions.trim();
    this.store.tx(()=>{this.store.run('UPDATE events SET proof_required=?,proof_instructions=? WHERE id=?', Number(Boolean(value)), value, eventId);this.touchDraft(eventId);});
  }
  replaceConditions(guildId, actor, eventId, type, roleIds) {
    this.guard();
    const event = this.event(eventId, guildId);
    if (event.owner_id !== actor.userId && !this.manager(guildId, actor)) fail('다른 사람의 이벤트 조건은 변경할 수 없어요.');
    if (event.status !== 'DRAFT') fail('초안에서만 조건을 변경할 수 있어요.');
    this.requireCustomDraft(event);
    if (!['allow_roles','deny_roles'].includes(type) || !Array.isArray(roleIds) || roleIds.length > 20 ||
      roleIds.some(role => !/^\d{15,22}$/.test(role) || role === guildId)) fail('조건 역할은 @everyone을 제외하고 최대 20개까지 설정해주세요.');
    this.validateConditionRoles(guildId,roleIds);
    if(roleIds.some(role=>list(event[type==='allow_roles'?'deny_roles':'allow_roles']).includes(role))) fail('같은 역할을 참여 가능과 차단 조건에 동시에 넣을 수 없어요.');
    if(type==='allow_roles'&&roleIds.some(role=>list(this.store.guild(guildId).blocked_roles).includes(role))) fail('공통 참여 금지 역할은 참여 가능 조건으로 사용할 수 없어요.');
    this.store.tx(()=>{this.store.run(`UPDATE events SET ${type}=? WHERE id=?`, JSON.stringify([...new Set(roleIds)]), eventId);this.touchDraft(eventId);});
  }
  clearConditions(guildId,actor,eventId) {
    this.guard();const event=this.event(eventId,guildId);
    if(event.status!=='DRAFT'||(event.owner_id!==actor.userId&&!this.manager(guildId,actor)))fail('초안의 조건을 변경할 권한이 없어요.');
    this.requireCustomDraft(event);
    this.store.tx(()=>{this.store.run("UPDATE events SET allow_roles='[]',deny_roles='[]' WHERE id=?",eventId);this.touchDraft(eventId);});
  }
  approveEvent(guildId, actor, eventId) {
    this.guard();
    this.requireManager(guildId, actor);
    const event = this.event(eventId, guildId);
    if (event.status !== 'PENDING') fail('승인 대기 중인 이벤트가 아니에요.');
    this.requireHostAllowed(guildId,event.owner_id);
    this.validateTimes(guildId,event.duration_ms/60000,event.claim_ms/60000,true);
    this.validateConditionPair(guildId,list(event.allow_roles),list(event.deny_roles));
    this.validateEventTemplate(event);
    this.store.tx(() => {
      this.store.run("UPDATE events SET status='STARTING',approved_by=? WHERE id=?", actor.userId, eventId);
      this.store.queue('start', eventId, this.now());
      this.store.audit(eventId, null, 'APPROVED', actor.userId, this.now());
      this.queueApplicationUpdate(eventId);
    });
  }
  rejectEvent(guildId, actor, eventId, reason = '관리자 검토 결과 거절되었습니다.') {
    this.guard();
    this.requireManager(guildId, actor);
    const event = this.event(eventId, guildId);
    if (event.status !== 'PENDING') fail('승인 대기 중인 이벤트가 아니에요.');
    if (reason.length > 500) fail('사유는 500자 이내로 입력해주세요.');
    this.store.tx(() => {
      this.store.run("UPDATE events SET status='REJECTED',rejection_reason=? WHERE id=?", reason, eventId);
      this.store.run('UPDATE prizes SET secret=NULL WHERE event_id=?',eventId);
      this.store.queue('rejected', eventId, this.now());
      this.store.audit(eventId, null, 'REJECTED', actor.userId, this.now());
      this.queueApplicationUpdate(eventId);
    });
  }
  eligibility(event, actor) {
    if (!actor || actor.isBot) return false;
    const settings = this.store.guild(event.guild_id);
    if (hasRole(actor, list(settings.blocked_roles)) || hasRole(actor, list(event.deny_roles))) return false;
    const allowed = list(event.allow_roles);
    return !allowed.length || hasRole(actor, allowed);
  }
  join(guildId, actor, eventId) {
    this.guard();
    const event = this.event(eventId, guildId);
    if(event.status==='STARTING')fail('이벤트 게시를 마무리하고 있어요. 잠시 후 다시 눌러주세요.');
    if (event.status !== 'RUNNING' || event.ends_at <= this.now()) fail('참여가 마감된 이벤트예요.');
    if (!this.eligibility(event, actor)) fail('이 이벤트의 참여 조건을 충족하지 못했어요.');
    const result = this.store.run('INSERT OR IGNORE INTO entries(event_id,user_id,joined_at) VALUES (?,?,?)', eventId, actor.userId, this.now());
    if(result.changes)this.markDirty(eventId,false);
    return Boolean(result.changes);
  }
  leave(guildId, actor, eventId) {
    this.guard();
    const event = this.event(eventId, guildId);
    if(event.status==='STARTING')fail('이벤트 게시를 마무리하고 있어요. 잠시 후 다시 눌러주세요.');
    if (event.status !== 'RUNNING' || event.ends_at <= this.now()) fail('참여 마감 전까지만 취소할 수 있어요.');
    const result=this.store.run('DELETE FROM entries WHERE event_id=? AND user_id=?', eventId, actor.userId);
    if(result.changes)this.markDirty(eventId,false);
  }
  async fillVacancies(eventId) {
    this.guard();
    const event = this.store.event(eventId);
    if (event?.status !== 'DRAWN') return;
    const vacant = this.store.all("SELECT slot FROM prizes WHERE event_id=? AND status='AVAILABLE' ORDER BY slot", eventId);
    if (!vacant.length) return this.closeIfDone(eventId);
    this.store.tx(() => {
      const excluded=[eventId,...this.store.drawExclusions(event)];
      const entries=this.store.all(`SELECT user_id FROM entries e WHERE event_id=? AND NOT EXISTS
        (SELECT 1 FROM claims c WHERE c.event_id IN (${excluded.map(()=>'?').join(',')}) AND c.user_id=e.user_id)`,eventId,...excluded);
      const winners = draw(entries.map(entry => entry.user_id), vacant.length, this.rng);
      const grouped = this.store.winnerList(eventId);
      // Events with older individual notices keep that format for their remaining awards.
      const firstGroup = !grouped && event.winner_count > 1 && winners.length > 0 &&
        !this.store.get('SELECT id FROM claims WHERE event_id=? LIMIT 1', eventId);
      const now = this.now();
      if (firstGroup) this.store.queue('winnerList', eventId, now);
      const replacements = [];
      for (let i = 0; i < vacant.length; i++) {
        const slot = vacant[i].slot;
        const winner = winners[i];
        const previousClaim=this.store.get(`SELECT a.claim_id FROM audit a JOIN claims c ON c.id=a.claim_id
          WHERE c.event_id=? AND c.slot=? AND a.action IN ('EXPIRED','MANUAL_REROLL','PROOF_DENY')
          ORDER BY a.id DESC LIMIT 1`,eventId,slot);
        if(previousClaim)this.store.queue('winnerUpdate',previousClaim.claim_id,now,':reroll-result');
        if (!winner) {
          this.store.run("UPDATE prizes SET status='EXHAUSTED',secret=NULL WHERE event_id=? AND slot=?", eventId, slot);
          continue;
        }
        const claimId = id();
        this.store.run(`INSERT INTO claims(id,event_id,slot,user_id,status,claim_deadline,created_at,delivery_nonce)
          VALUES (?,?,?,?,'ANNOUNCING',0,?,?)`, claimId, eventId, slot, winner, now, id());
        this.store.run("UPDATE prizes SET status='ASSIGNED' WHERE event_id=? AND slot=?", eventId, slot);
        if (grouped) replacements.push(claimId);
        else if (!firstGroup) this.store.queue('winner', claimId, now);
        this.store.audit(eventId, claimId, 'DRAWN', winner, now);
      }
      this.store.queueWinnerPings(replacements, now);
    });
    this.markDirty(eventId);
    this.closeIfDone(eventId);
  }
  requireClaimUnexpired(claim,now=this.now()) {
    if (claim.status==='EXPIRED') fail('이 당첨은 종료됐어요. 내 당첨에서 상태를 확인해주세요.');
    if (claim.status==='CLAIMABLE' && claim.claim_deadline<=now) fail('수령 기한이 지났어요. 내 당첨에서 상태를 확인해주세요.');
  }
  ownEventClaim(guildId, actor, eventId) {
    const event = this.event(eventId, guildId);
    const claim = this.store.get('SELECT id FROM claims WHERE event_id=? AND user_id=?', event.id, actor.userId);
    if (!claim) fail('이 이벤트의 당첨자만 상품을 수령할 수 있어요.');
    return claim.id;
  }
  async startClaim(guildId, actor, claimId) {
    this.guard();
    const { claim, event } = this.claim(claimId, guildId);
    if (claim.user_id !== actor.userId) fail('당첨자 본인만 수령할 수 있어요.');
    const now=this.now();
    this.requireClaimUnexpired(claim,now);
    if (claim.status!=='CLAIMABLE') fail('이미 처리 중이거나 수령할 수 없는 당첨이에요. 내 당첨에서 상태를 확인해주세요.');
    if (!this.eligibility(event, actor)) fail('현재 참여 자격을 충족하지 못해 수령할 수 없어요.');
    if (event.proof_required) {
      this.store.tx(()=>{
        this.store.run("UPDATE claims SET status='SUBMITTING',submit_deadline=? WHERE id=? AND status='CLAIMABLE'", now+PROOF_MS, claimId);
        this.store.audit(event.id, claimId, 'PROOF_STARTED', actor.userId, now);
        this.store.queue('winnerUpdate',claimId,now,':claim');
      });
      return 'SUBMITTING';
    }
    this.store.tx(()=>{
      this.store.run("UPDATE claims SET status='READY' WHERE id=? AND status='CLAIMABLE'", claimId);
      this.store.queue('winnerUpdate',claimId,now,':claim');
    });
    await this.deliver(claimId);
    return this.store.claim(claimId).status;
  }
  reserveProof(guildId, actor, claimId) {
    this.guard();
    const { claim } = this.claim(claimId, guildId);
    if (claim.user_id !== actor.userId) fail('본인의 당첨 건에만 제출할 수 있어요.');
    if (claim.status !== 'SUBMITTING' || claim.submit_deadline <= this.now()) fail('인증 제출 가능 시간이 아니에요.');
    const ticket = id();
    this.store.run("UPDATE claims SET status='UPLOADING',upload_until=?,upload_token=? WHERE id=? AND status='SUBMITTING'", this.now() + 60_000, ticket, claimId);
    return ticket;
  }
  abortProof(claimId, ticket) {
    this.guard();
    this.store.run("UPDATE claims SET status='SUBMITTING',upload_until=NULL,upload_token=NULL WHERE id=? AND status='UPLOADING' AND upload_token=?", claimId, ticket);
  }
  submitProof(guildId, actor, claimId, content, ticket = null) {
    this.guard();
    const { claim, event } = this.claim(claimId, guildId);
    if (claim.user_id !== actor.userId) fail('본인의 당첨 건에만 제출할 수 있어요.');
    const uploading = ticket && claim.status === 'UPLOADING' && claim.upload_token === ticket && claim.upload_until > this.now();
    if (!uploading && (ticket || claim.status !== 'SUBMITTING' || claim.submit_deadline <= this.now())) fail('인증 제출 가능 시간이 아니에요.');
    this.validateContent(content);
    const version = claim.proof_version + 1;
    this.store.tx(() => {
      this.store.run("UPDATE claims SET status='REVIEW',proof=?,feedback=NULL,proof_version=?,submit_deadline=NULL,upload_until=NULL,upload_token=NULL WHERE id=?",
        this.vault.seal(content, `proof:${claimId}:${version}`), version, claimId);
      this.store.queue('proof', claimId, this.now(), `:host:${version}`);
      this.store.audit(event.id, claimId, 'PROOF_SUBMITTED', actor.userId, this.now());
      this.store.queue('winnerUpdate',claimId,this.now(),`:proof:${version}`);
    });
  }
  proofReviewer(guildId,actor,claimId) {
    const value=this.claim(claimId,guildId);
    if(value.event.owner_id!==actor.userId)fail('이 이벤트의 주최자만 인증을 검수할 수 있어요.');
    return value;
  }
  viewProof(guildId, actor, claimId) {
    this.guard();
    const { claim } = this.proofReviewer(guildId,actor,claimId);
    if (claim.status !== 'REVIEW' || !claim.proof) fail('검수 대기 중인 인증 자료가 없어요.');
    return { content: this.vault.open(claim.proof, `proof:${claimId}:${claim.proof_version}`), version: claim.proof_version };
  }
  async review(guildId, actor, claimId, version, action, reason = '') {
    this.guard();
    const { claim, event } = this.proofReviewer(guildId,actor,claimId);
    if (claim.status !== 'REVIEW' || claim.proof_version !== version) fail('이미 처리되었거나 새 인증 자료가 제출되었어요. 다시 조회해주세요.');
    if (!['approve', 'rework', 'deny'].includes(action)) fail('지원하지 않는 검수 작업이에요.');
    if (reason.length > 500) fail('사유는 500자 이내로 입력해주세요.');
    this.store.tx(() => {
      if (action === 'approve') {
        this.store.run("UPDATE claims SET status='READY',proof=NULL,feedback=NULL,reviewer_id=? WHERE id=?", actor.userId, claimId);
      } else if (action === 'rework') {
        this.store.run("UPDATE claims SET status='SUBMITTING',proof=NULL,feedback=?,submit_deadline=?,reviewer_id=? WHERE id=?",
          this.vault.seal({ text: reason || '인증 내용을 보완해 다시 제출해주세요.' }, `feedback:${claimId}`),
          this.now() + PROOF_MS, actor.userId, claimId);
        this.store.queue('rework', claimId, this.now(), `:dm:${version}`);
      } else {
        this.store.run("UPDATE claims SET status='DENIED',proof=NULL,feedback=NULL,reviewer_id=? WHERE id=?", actor.userId, claimId);
        this.store.run("UPDATE prizes SET status='AVAILABLE' WHERE event_id=? AND slot=?", event.id, claim.slot);
        this.store.queue('denied', claimId, this.now());
      }
      this.store.audit(event.id, claimId, `PROOF_${action.toUpperCase()}`, actor.userId, this.now());
      this.store.queue('winnerUpdate',claimId,this.now(),`:review:${version}`);
    });
    if (action === 'approve') await this.deliver(claimId);
    if (action === 'deny') await this.fillVacancies(event.id);
  }
  async retry(guildId, actor, claimId) {
    this.guard();
    const { claim } = this.claim(claimId, guildId);
    if (claim.user_id !== actor.userId) fail('당첨자만 재전송을 요청할 수 있어요.');
    if (claim.status !== 'DELIVERY_FAILED') fail('확실히 전송에 실패한 건만 재전송할 수 있어요. 전송 결과 불명 상태는 관리자의 지급 확인이 필요해요.');
    await this.deliver(claimId);
    return this.store.claim(claimId).status;
  }
  recordDeliveryIssue(claim,code,now) {
    this.store.audit(claim.event_id,claim.id,`DM:${code}`,null,now);
    if(!this.store.deliveryNotice(claim.id))this.store.queue('deliveryIssue',claim.id,now);
    else this.store.queue('deliveryEdit',claim.id,now,`:${this.store.deliveryErrors(claim.id).latest}`);
  }
  failDelivery(claim,expected,status,code) {
    this.guard();
    const now=this.now();
    this.store.tx(()=>{
      if(!this.store.run('UPDATE claims SET status=?,last_error=? WHERE id=? AND status=?',status,code,claim.id,expected).changes)return;
      this.recordDeliveryIssue(claim,code,now);
      this.store.queue('winnerUpdate',claim.id,now,`:failed:${now}`);
    });
  }
  async deliver(claimId) {
    this.guard();
    const acquired = this.store.run("UPDATE claims SET status='PREPARING' WHERE id=? AND status IN ('READY','DELIVERY_FAILED')", claimId);
    if (!acquired.changes) return;
    let claim = this.store.claim(claimId);
    const event = this.store.event(claim.event_id);
    if(claim.last_error)this.store.audit(claim.event_id,claim.id,'DM_RETRY',claim.user_id,this.now());
    let channelId, content;
    try {
      channelId = await this.transport.prepareDM(claim.user_id);
      this.guard();
      const prize = this.store.get('SELECT secret FROM prizes WHERE event_id=? AND slot=?', claim.event_id, claim.slot);
      content = this.vault.open(prize.secret, `prize:${claim.event_id}:${claim.slot}`);
    } catch(error) {
      this.failDelivery(claim,'PREPARING','DELIVERY_FAILED',channelId?'PRIZE_PREPARE_FAILED':dmErrorCode(error,'PREPARE_FAILED'));
      return;
    }
    this.store.run("UPDATE claims SET status='SENDING',dm_channel_id=?,send_started=?,last_error=NULL WHERE id=? AND status='PREPARING'", channelId, this.now(), claimId);
    claim = this.store.claim(claimId);
    let message;
    try { message = await this.transport.sendPrize(channelId, event, claim, content); }
    catch (error) {
      this.guard();
      const status = error.definite ? 'DELIVERY_FAILED' : 'DELIVERY_UNKNOWN';
      this.failDelivery(claim,'SENDING',status,dmErrorCode(error,error.definite?'DISCORD_REJECTED':'RESULT_UNKNOWN'));
      return;
    }
    this.guard();
    this.finishDelivery(claimId, message.id);
  }
  finishDelivery(claimId, messageId) {
    const claim = this.store.claim(claimId);
    if (!claim || !['SENDING', 'DELIVERY_UNKNOWN'].includes(claim.status)) return;
    this.store.tx(() => {
      this.store.run("UPDATE claims SET status='DELIVERED',proof=NULL,feedback=NULL,completed_at=?,dm_message_id=?,last_error=NULL WHERE id=?", this.now(), messageId, claimId);
      this.store.run("UPDATE prizes SET status='DELIVERED',secret=NULL WHERE event_id=? AND slot=?", claim.event_id, claim.slot);
      // A product 1 name chosen as "수령 후 공개" is now public, so an automatic title shows it.
      if(claim.slot===1)this.refreshTitle(claim.event_id);
      this.store.audit(claim.event_id, claimId, 'DELIVERED', claim.user_id, this.now());
      // Persist the last receipt together with completion, even if several sends finish in one tick.
      const final=this.completeIfSettled(claim.event_id);
      this.store.queue(final?'receivedFinal':'received', claimId, this.now());
      if(this.store.deliveryNotice(claimId))this.store.queue('deliveryEdit',claimId,this.now(),':resolved');
      this.store.queue('winnerUpdate',claimId,this.now(),':delivered');
      this.store.queue('hostReceived',claimId,this.now());
    });
    this.markDirty(claim.event_id);
  }
  async reconcile(guildId, actor, claimId) {
    this.guard();
    this.requireManager(guildId, actor);
    const { claim } = this.claim(claimId, guildId);
    if (claim.status !== 'DELIVERY_UNKNOWN') fail('전송 결과 확인이 필요한 상태가 아니에요.');
    const message = await this.transport.findPrize(claim);
    this.guard();
    if (!message) fail('최근 DM에서 지급 기록을 확인하지 못했어요. 중복 지급을 막기 위해 자동 재전송하지 않습니다. 운영 문서를 확인해주세요.');
    this.finishDelivery(claimId, message.id);
  }
  expireClaim(claimId, manual = false, actorId = null) {
    this.guard();
    const claim = this.store.claim(claimId);
    if (!claim || !['ANNOUNCING', 'CLAIMABLE', 'SUBMITTING', 'UPLOADING', 'REVIEW'].includes(claim.status)) fail('재추첨할 수 없는 상태예요.');
    this.store.tx(() => {
      this.store.run("UPDATE claims SET status='EXPIRED',proof=NULL,feedback=NULL,submit_deadline=NULL,upload_until=NULL,upload_token=NULL WHERE id=?", claimId);
      this.store.run("UPDATE prizes SET status='AVAILABLE' WHERE event_id=? AND slot=?", claim.event_id, claim.slot);
      this.store.audit(claim.event_id, claimId, manual ? 'MANUAL_REROLL' : 'EXPIRED', actorId, this.now());
      this.store.queue('expired', claimId, this.now());
    });
  }
  async reroll(guildId, actor, claimId) {
    this.requireManager(guildId, actor);
    const { claim } = this.claim(claimId, guildId);
    this.expireClaim(claimId, true, actor.userId);
    await this.fillVacancies(claim.event_id);
  }
  cancellableEvent(guildId,actor,eventId) {
    const event = this.event(eventId, guildId);
    if (event.owner_id !== actor.userId && !this.manager(guildId, actor)) fail('주최자나 관리자만 취소할 수 있어요.');
    if (['COMPLETED', 'CANCELLED'].includes(event.status)) fail('이미 종료된 이벤트예요.');
    if(event.public_message_id||['STARTING','RUNNING','DRAWN'].includes(event.status))fail('시작된 이벤트는 취소할 수 없어요. 관리자가 원 이벤트 메시지에 답장으로 중단, 중지 또는 종료를 입력해주세요.');
    return event;
  }
  cancel(guildId,actor,eventId) {
    this.guard();this.#cancelEvent(this.cancellableEvent(guildId,actor,eventId),actor,false);
  }
  stopEvent(guildId,actor,eventId) {
    this.guard();this.requireManager(guildId,actor);
    const event=this.event(eventId,guildId);
    if(!['STARTING','RUNNING','DRAWN'].includes(event.status))fail('진행 중인 이벤트만 강제 종료할 수 있어요.');
    this.#cancelEvent(event,actor,true);
  }
  #cancelEvent(event,actor,forced) {
    const eventId=event.id;
    if (this.store.get("SELECT id FROM claims WHERE event_id=? AND status IN ('PREPARING','SENDING','DELIVERY_UNKNOWN')", eventId)) fail('상품 전송 중이거나 결과 확인이 필요해 지금은 취소할 수 없어요.');
    this.store.tx(() => {
      this.store.run("UPDATE events SET status='CANCELLED' WHERE id=?", eventId);
      for(const claim of this.store.all(`SELECT c.id FROM claims c WHERE c.event_id=? AND (${activeClaim} OR EXISTS
        (SELECT 1 FROM prizes p WHERE p.event_id=c.event_id AND p.slot=c.slot AND p.status='AVAILABLE'))`,eventId))
        this.store.queue('winnerUpdate',claim.id,this.now(),':cancelled');
      this.store.run(`UPDATE claims SET status='DENIED',proof=NULL,feedback=NULL,upload_until=NULL,upload_token=NULL WHERE event_id=? AND ${activeClaim}`, eventId);
      this.store.run("UPDATE prizes SET status='EXHAUSTED',secret=NULL WHERE event_id=? AND status IN ('ASSIGNED','AVAILABLE')", eventId);
      this.store.audit(eventId, null, forced?'FORCE_ENDED':'CANCELLED', actor.userId, this.now());
      this.store.queue('hostCancelled',eventId,this.now());
      if(event.public_message_id)this.store.queue('closed', eventId, this.now());
      else this.store.run("UPDATE jobs SET status='DONE',error_code='CANCELLED_BEFORE_PUBLICATION' WHERE ref_id=? AND kind='hostCreated' AND status='PENDING'",eventId);
      this.queueApplicationUpdate(eventId);
    });
    this.markDirty(eventId);
  }
  direct(eventId,slot) {return isDirect(this.store,eventId,slot);}
  deliverySummary(eventId){return deliverySummary(this.store,eventId);}
  contactContent(event,slot) {return {text:`${slot}번 실물·직접 전달 상품입니다.\n주최자 <@${event.owner_id}>에게 아래 프로필 버튼을 열어 개인 DM으로 연락해주세요.\n이름·주소·연락처는 주최자와 직접 주고받고 봇에 제출하지 마세요.\n이 안내는 배송·실물 수령 완료를 뜻하지 않습니다.\n\n이벤트 번호: ${event.id}`,images:[]};}
  setDeliveryMode(guildId,actor,eventId,slot,direct) {
    this.guard();const event=this.event(eventId,guildId);
    if(event.owner_id!==actor.userId||event.status!=='DRAFT')fail('본인의 초안에서만 전달 방식을 바꿀 수 있어요.');
    if(!Number.isInteger(slot)||slot<1||slot>event.winner_count||typeof direct!=='boolean')fail('상품 자리와 전달 방식을 확인해주세요.');
    if(this.direct(eventId,slot)===direct)return;
    this.store.tx(()=>{this.store.run('UPDATE prizes SET delivery_mode=?,secret=? WHERE event_id=? AND slot=?',direct?'DIRECT':'DIGITAL',direct?this.vault.seal(this.contactContent(event,slot),`prize:${eventId}:${slot}`):null,eventId,slot);this.store.run('DELETE FROM prize_uploads WHERE event_id=? AND slot=?',eventId,slot);this.touchDraft(eventId);});
  }
  requireHostAllowed(guildId,userId) {
    if(this.store.get('SELECT user_id FROM host_blocks WHERE guild_id=? AND user_id=? AND active=1',guildId,userId))fail('이 서버에서 이벤트 주최가 제한된 계정이에요. 관리자에게 문의해주세요.');
  }
  restrictHost(guildId,actor,userId,blocked,reason='') {
    this.guard();this.requireManager(guildId,actor);
    if(!/^\d{15,22}$/.test(userId))fail('대상 사용자를 확인해주세요.');
    if(typeof blocked!=='boolean')fail('주최 제한 여부를 확인해주세요.');
    if(blocked) {
      if(typeof reason!=='string'||!reason.trim()||reason.length>500)fail('주최 제한 사유를 1~500자로 입력해주세요.');
      this.store.run('INSERT INTO host_blocks(guild_id,user_id,actor_id,created_at,reason,active) VALUES (?,?,?,?,?,1) ON CONFLICT(guild_id,user_id) DO UPDATE SET actor_id=excluded.actor_id,created_at=excluded.created_at,reason=excluded.reason,active=1,released_by=NULL,released_at=NULL',guildId,userId,actor.userId,this.now(),reason.trim());
    } else {
      const changed=this.store.run('UPDATE host_blocks SET active=0,released_by=?,released_at=? WHERE guild_id=? AND user_id=? AND active=1',actor.userId,this.now(),guildId,userId);
      if(!changed.changes)fail('현재 주최 제한 중인 사용자가 아니에요.');
    }
  }
  lookup(guildId,actor,query) {
    this.guard();const raw=query.trim();
    const match=/^(?:(giveaway-delivery|job:winner(?:List|Ping)?):)?([a-f0-9]{16})$/.exec(raw);
    if(!match)fail('이벤트 번호, 당첨 번호 또는 메시지의 job 식별자를 입력해주세요.');
    const [,kind,key]=match,claim=kind==='job:winnerList'?null:this.store.claim(key);
    if(claim) {
      const event=this.event(claim.event_id,guildId);
      if(actor.userId!==claim.user_id&&actor.userId!==event.owner_id&&!this.manager(guildId,actor))fail('본인과 관련된 기록만 조회할 수 있어요.');
      return {event,claim,audit:this.store.all('SELECT action,actor_id,created_at FROM audit WHERE claim_id=? ORDER BY created_at DESC,id DESC LIMIT 8',key)};
    }
    return {event:this.visibleEvent(guildId,actor,key),claim:null,audit:[]};
  }
  completeIfSettled(eventId) {
    return this.store.run(`UPDATE events SET status='COMPLETED' WHERE id=? AND status='DRAWN'
      AND NOT EXISTS (SELECT 1 FROM prizes WHERE event_id=? AND status IN ('AVAILABLE','ASSIGNED'))`,eventId,eventId).changes>0;
  }
  closeIfDone(eventId) {
    const closed=this.store.tx(()=>{
      if(!this.completeIfSettled(eventId))return false;
      this.store.queue('closed', eventId, this.now());
      return true;
    });
    if(closed)this.markDirty(eventId);
  }
  recover() {
    this.guard();
    for(const row of this.store.all("SELECT e.id FROM events e WHERE e.status='DRAFT' AND NOT EXISTS (SELECT 1 FROM draft_activity a WHERE a.event_id=e.id)"))this.store.run('INSERT OR IGNORE INTO draft_activity(event_id,updated_at) VALUES (?,?)',row.id,this.now());
    this.expireDrafts();
    this.store.run("UPDATE prizes SET secret=NULL WHERE event_id IN (SELECT id FROM events WHERE status IN ('REJECTED','CANCELLED','COMPLETED'))");
    this.store.run("UPDATE prizes SET secret=NULL WHERE status IN ('EXHAUSTED','RETURNED','DELIVERED')");
    this.store.tx(()=>{
      const interrupted=this.store.all("SELECT id FROM claims WHERE status IN ('PREPARING','UPLOADING','SENDING')");
      this.store.run("UPDATE claims SET status='DELIVERY_FAILED',last_error='RESTART_BEFORE_SEND' WHERE status='PREPARING'");
      this.store.run("UPDATE claims SET status='SUBMITTING',upload_until=NULL,upload_token=NULL WHERE status='UPLOADING'");
      this.store.run("UPDATE claims SET status='DELIVERY_UNKNOWN',last_error='RESTART_DURING_SEND' WHERE status='SENDING'");
      const now=this.now();
      for(const claim of interrupted){
        const current=this.store.claim(claim.id);
        if(current.status!=='SUBMITTING')this.recordDeliveryIssue(current,current.last_error,now);
        this.store.queue('winnerUpdate',claim.id,now,`:recovered:${now}`);
      }
    });
    this.store.run("UPDATE jobs SET status='UNKNOWN' WHERE status='SENDING'");
    // Refresh still-open notices once per layout revision without sending another announcement.
    for(const claim of this.store.all("SELECT c.id,c.status FROM claims c JOIN jobs j ON j.ref_id=c.id WHERE c.status NOT IN ('DELIVERED','EXPIRED','DENIED') AND j.kind='winner' AND j.status='DONE' AND j.channel_id IS NOT NULL AND j.message_id IS NOT NULL")) {
      if(claim.status==='CLAIMABLE')this.store.queue('winnerDeadline',claim.id,this.now());
      this.store.queue('winnerUpdate',claim.id,this.now(),':layout-v2');
    }
    for(const claim of this.store.all("SELECT id,proof_version FROM claims WHERE status='REVIEW' AND proof IS NOT NULL"))this.store.queue('proof',claim.id,this.now(),`:host:${claim.proof_version}`);
    for(const claim of this.store.all("SELECT id,proof_version FROM claims WHERE status='SUBMITTING' AND feedback IS NOT NULL"))this.store.queue('rework',claim.id,this.now(),`:dm:${claim.proof_version}`);
    for (const row of this.store.all('SELECT id FROM events WHERE public_message_id IS NOT NULL')) this.markDirty(row.id);
    for(const job of this.store.all("SELECT ref_id FROM jobs WHERE kind='application' AND message_id IS NOT NULL"))this.queueApplicationUpdate(job.ref_id);
  }
  queueApplicationUpdate(eventId) {
    const event=this.store.event(eventId),application=this.store.get("SELECT message_id FROM jobs WHERE kind='application' AND ref_id=?",eventId);
    if(event&&application?.message_id)this.store.queue('applicationUpdate',eventId,this.now(),`:${event.status}:${event.public_message_id||'unposted'}:v5`);
  }
  bumpEvents(guildId,actor) {
    this.guard();this.requireManager(guildId,actor);
    let queued=0,pending=0;
    this.store.tx(()=>{
      for(const event of this.store.all("SELECT id,public_message_id FROM events WHERE guild_id=? AND status='RUNNING' AND ends_at>? AND public_message_id IS NOT NULL ORDER BY created_at,id",guildId,this.now())) {
        if(this.store.get("SELECT id FROM jobs WHERE kind='bump' AND ref_id=? AND status<>'DONE'",event.id)){pending++;continue;}
        if(!this.store.get("SELECT channel_id FROM jobs WHERE kind='start' AND ref_id=?",event.id)?.channel_id)continue;
        // 이전 메시지 번호는 재시작 후에도 동일 원본을 정리하기 위한 비밀 없는 작업 식별자입니다.
        const jobId=`bump:${event.id}:${event.public_message_id}`;
        if(this.store.get('SELECT id FROM jobs WHERE id=?',jobId)){pending++;continue;}
        this.store.queue('bump',event.id,this.now(),`:${event.public_message_id}`);
        this.store.audit(event.id,null,'BUMP_REQUESTED',actor.userId,this.now());queued++;
      }
    });
    return {queued,pending};
  }
  // Gateway delivery or an interaction on the original can confirm an uncertain send.
  confirmPosted(guildId,kind,refId,message) {
    if(!['start','startAlert','winner','winnerList','winnerPing'].includes(kind)||!/^\d{15,22}$/.test(message?.id||'')||!/^\d{15,22}$/.test(message?.channelId||''))return false;
    const job=this.store.get("SELECT * FROM jobs WHERE id=? AND kind=? AND status IN ('SENDING','UNKNOWN')",`${kind}:${refId}`,kind);
    if(!job||job.channel_id!==message.channelId)return false;
    this.guard();
    if(kind==='winner'||kind==='winnerPing'){
      const claim=this.store.claim(refId),event=claim&&this.store.event(claim.event_id);
      if(event?.guild_id!==guildId)return false;
    }else{
      const event=this.store.event(refId);
      if(event?.guild_id!==guildId||(kind==='start'&&event.status!=='STARTING'))return false;
    }
    this.finishJob(job,message);
    return true;
  }
  finishJob(job, message) {
    this.store.tx(() => {
      const finished=this.store.run("UPDATE jobs SET status='DONE',message_id=?,channel_id=?,error_code=NULL WHERE id=? AND status<>'DONE'", message.id, message.channelId, job.id);
      if(!finished.changes)return;
      if(job.kind==='deliveryIssue'&&job.status==='UNKNOWN')this.store.queue('deliveryEdit',job.ref_id,this.now(),':recovered');
      if (job.kind === 'start') {
        const event = this.store.event(job.ref_id);
        this.store.run('UPDATE events SET public_message_id=? WHERE id=?', message.id, event.id);
        if (event.status === 'STARTING') {
          // A delayed HTTP send must not consume time before the card exists.
          // Recovering an older card uses its posting time, never the click time.
          const started=Number.isSafeInteger(message.createdTimestamp)?message.createdTimestamp:(event.started_at??job.created_at);
          this.store.run("UPDATE events SET status='RUNNING',started_at=?,ends_at=? WHERE id=?",started,started+event.duration_ms,event.id);
        }
        if (event.status === 'CANCELLED') this.store.queue('closed',event.id,this.now());
        this.store.queue('hostStarted',event.id,this.now());
        this.markDirty(event.id);
      }
      if(job.kind==='bump') {
        const oldId=job.id.split(':')[2];
        this.store.run('UPDATE events SET public_message_id=? WHERE id=?',message.id,job.ref_id);
        this.store.queue('retireEvent',job.ref_id,this.now(),`:${oldId}`);
        this.store.run('UPDATE jobs SET channel_id=?,message_id=? WHERE id=?',message.channelId,oldId,`retireEvent:${job.ref_id}:${oldId}`);
        this.markDirty(job.ref_id);
      }
      if(['application','start','bump'].includes(job.kind))this.queueApplicationUpdate(job.ref_id);
      if (job.kind === 'winnerPing') {
        const members = this.store.winnerPingClaims(job.ref_id);
        const event = this.store.event(this.store.claim(job.ref_id).event_id);
        const now = this.now();
        this.store.run(`UPDATE jobs SET status='DONE',message_id=?,channel_id=?
          WHERE id LIKE ? AND status='GROUPED'`, message.id, message.channelId, `${job.id}:%`);
        for (const member of members) {
          this.store.run("UPDATE claims SET status='CLAIMABLE',claim_deadline=? WHERE id=? AND status='ANNOUNCING'",
            now + event.claim_ms, member.id);
        }
        this.store.queue('winnerDeadline',job.ref_id,now);
        this.store.queue('pingDeadline',job.ref_id,now);
      }
      if (job.kind === 'winner') {
        const claim = this.store.claim(job.ref_id);
        const event = this.store.event(claim.event_id);
        const now=this.now();
        const opened=this.store.run("UPDATE claims SET status='CLAIMABLE',claim_deadline=? WHERE id=? AND status='ANNOUNCING'", now + event.claim_ms, claim.id);
        if(opened.changes)this.store.queue('winnerDeadline',claim.id,now);
        else this.store.queue('winnerUpdate',claim.id,now,':posted');
      }
      if (job.kind === 'winnerList') {
        const event = this.store.event(job.ref_id);
        const now = this.now();
        this.store.run(`UPDATE claims SET status='CLAIMABLE',claim_deadline=?
          WHERE event_id=? AND status='ANNOUNCING' AND id NOT IN (SELECT ref_id FROM jobs WHERE kind='winnerPing')`,
        now + event.claim_ms, event.id);
        const claim = this.store.get('SELECT id FROM claims WHERE event_id=? LIMIT 1', event.id);
        if (claim) this.store.queue('winnerUpdate', claim.id, now, ':list-posted');
      }
    });
  }
  async processJobs() {
    const editedWinners=new Set();
    for (const job of this.store.all("SELECT * FROM jobs WHERE status IN ('PENDING','UNKNOWN') AND next_at<=? ORDER BY created_at,id LIMIT 25", this.now())) {
      this.guard();
      const claim = winnerEditKinds.has(job.kind)||['winner','winnerPing','pingDeadline','proof','rework','denied','received','receivedFinal','deliveryIssue','deliveryEdit','hostReceived'].includes(job.kind) ? this.store.claim(job.ref_id) : null;
      const event = this.store.event(claim?.event_id || job.ref_id);
      if (!event) continue;
      if(job.kind==='startAlert') {
        if(event.status==='STARTING') {
          this.store.run('UPDATE jobs SET next_at=? WHERE id=?',this.now()+5000,job.id);
          continue;
        }
        if(event.status!=='RUNNING'||event.ends_at<=this.now()) {
          this.store.run("UPDATE jobs SET status='DONE',error_code='EVENT_ENDED' WHERE id=?",job.id);
          continue;
        }
      }
      if(job.kind==='closed'&&!event.public_message_id){
        this.store.run("UPDATE jobs SET status='DONE',error_code='UNPUBLISHED_EVENT' WHERE id=?",job.id);continue;
      }
      if(job.kind==='deliveryIssue'&&job.status==='PENDING'&&claim.status==='DELIVERED'){
        this.store.run("UPDATE jobs SET status='DONE',error_code='RESOLVED' WHERE id=?",job.id);
        continue;
      }
      if(winnerEditKinds.has(job.kind)||['applicationUpdate','retireEvent','pingDeadline','deliveryEdit'].includes(job.kind)) {
        try {
          if(job.kind==='deliveryEdit'){
            const notice=this.store.deliveryNotice(claim.id);
            if(notice?.message_id)await this.transport.updateDeliveryIssue(notice,event,claim);
          }else if(winnerEditKinds.has(job.kind)){
            const grouped = this.store.winnerList(event.id);
            const key = grouped?.id || claim.id;
            // Each edit reads the latest state, so one edit handles the jobs in this batch.
            if(!editedWinners.has(key)){
              if (grouped) await this.transport.updateWinnerList(event, grouped);
              else await this.transport.updateWinnerNotice(claim);
              editedWinners.add(key);
            }
            if(grouped&&job.kind!=='winnerDeadline'){
              const ping=this.store.get("SELECT id FROM jobs WHERE kind='winnerPing' AND ref_id=? AND status='DONE'",claim.id);
              if(ping){
                const first=ping.id.split(':')[1];
                if(!editedWinners.has(`ping:${first}`)){
                  await this.transport.updatePingDeadline(this.store.claim(first),this.now());
                  editedWinners.add(`ping:${first}`);
                }
              }
            }
          }else if(job.kind==='pingDeadline')await this.transport.updatePingDeadline(claim,this.now());
          else if(job.kind==='applicationUpdate')await this.transport.updateApplication(event);
          else await this.transport.retireEvent(job,event);
          this.guard();this.store.run("UPDATE jobs SET status='DONE',error_code=NULL WHERE id=?",job.id);
        } catch(error) {
          this.guard();
          this.store.run('UPDATE jobs SET status=?,error_code=?,next_at=? WHERE id=?',error.code===10008?'DONE':'PENDING',error.code===10008?'MESSAGE_DELETED':'EDIT_RETRY',this.now()+60_000,job.id);
        }
        continue;
      }
      if(HOST_NOTICE_KINDS.has(job.kind)&&!this.noticesEnabled(event.owner_id)) {
        this.store.run("UPDATE jobs SET status='DONE',error_code='NOTICE_DISABLED' WHERE id=?",job.id);continue;
      }
      if ((job.kind === 'application' && event.status !== 'PENDING'&&job.status!=='UNKNOWN') ||
        (job.kind==='bump'&&job.status!=='UNKNOWN'&&(event.status!=='RUNNING'||event.ends_at<=this.now())) ||
        (job.kind === 'start' && event.status !== 'STARTING' && job.status!=='UNKNOWN') ||
        (job.kind==='winner' && claim.status !== 'ANNOUNCING' && job.status!=='UNKNOWN') ||
        (job.kind === 'winnerList' && event.status === 'CANCELLED' && job.status!=='UNKNOWN') ||
        (job.kind === 'proof' && (claim.status !== 'REVIEW' || !job.id.includes(':host:') || !job.id.endsWith(`:${claim.proof_version}`))) ||
        (job.kind === 'rework' && (claim.status !== 'SUBMITTING' || !job.id.includes(':dm:') || !job.id.endsWith(`:${claim.proof_version}`)))) {
        this.store.run("UPDATE jobs SET status='DONE' WHERE id=?", job.id);
        continue;
      }
      if (job.kind === 'winnerPing' && !this.store.winnerList(event.id)?.message_id) {
        this.store.run('UPDATE jobs SET next_at=? WHERE id=?', this.now() + 5000, job.id);
        continue;
      }
      try {
        if (job.status === 'UNKNOWN') {
          const found = await this.transport.findNotification(job, event, claim);
          this.guard();
          if (found) this.finishJob(job, found);
          else this.store.run('UPDATE jobs SET next_at=? WHERE id=?', this.now() + 60_000, job.id);
          continue;
        }
        if(job.kind==='start') {
          // Record that this attempt sends the role alert separately before posting the card.
          // Recovering a pre-upgrade send must not enqueue a second role ping.
          this.store.tx(()=>{
            const now=this.now();
            this.store.run('UPDATE events SET started_at=?,ends_at=? WHERE id=?',now,now+event.duration_ms,event.id);
            this.store.run("UPDATE jobs SET status='SENDING' WHERE id=? AND status='PENDING'",job.id);
            if(list(this.store.guild(event.guild_id).mention_roles).length)this.store.queue('startAlert',event.id,now);
          });
        }else this.store.run("UPDATE jobs SET status='SENDING' WHERE id=? AND status='PENDING'",job.id);
        const message = await this.transport.sendNotification(job, this.store.event(event.id), claim);
        this.guard();
        this.finishJob(job, message);
      } catch (error) {
        this.guard();
        const skippedNotice=error.code==='NOTICE_DISABLED'&&(HOST_NOTICE_KINDS.has(job.kind)||job.kind==='startAlert');
        if(job.kind==='winnerPing'&&error.code==='WINNER_ENDED'){
          this.store.run("UPDATE jobs SET status='DONE',error_code='WINNER_ENDED' WHERE id=? OR (id LIKE ? AND status='GROUPED')",job.id,`${job.id}:%`);
          continue;
        }
        if(skippedNotice||(job.kind==='startAlert'&&error.code==='EVENT_ENDED')||
          (['winnerList','winnerPing'].includes(job.kind)&&error.code==='WINNER_ENDED')) {
          this.store.run("UPDATE jobs SET status='DONE',error_code=? WHERE id=?",error.code,job.id);continue;
        }
        // A click on the posted message may have finished this job meanwhile (confirmPosted); keep it DONE.
        this.store.run("UPDATE jobs SET status=?,error_code=?,next_at=? WHERE id=? AND status<>'DONE'", job.status === 'UNKNOWN' ? 'UNKNOWN' : error.definite ? 'PENDING' : 'UNKNOWN', error.definite ? 'DISCORD_REJECTED' : 'RESULT_UNKNOWN', this.now() + 60_000, job.id);
      }
    }
  }
  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      this.guard();
      this.expireDrafts();
      for (const claim of this.store.all(`SELECT id FROM claims WHERE
        (status='CLAIMABLE' AND claim_deadline<=?) OR (status='SUBMITTING' AND submit_deadline<=?)
        OR (status='UPLOADING' AND upload_until<=?)`, this.now(), this.now(), this.now())) this.expireClaim(claim.id);
      const ended=this.store.all("SELECT id FROM events WHERE status='RUNNING' AND ends_at<=?",this.now());
      this.store.run("UPDATE events SET status='DRAWN' WHERE status='RUNNING' AND ends_at<=?", this.now());
      for(const event of ended)this.markDirty(event.id,true);
      for (const event of this.store.all("SELECT id FROM events WHERE status='DRAWN' ORDER BY ends_at,started_at,id")) {
        try { await this.fillVacancies(event.id); }
        catch {
          this.guard();
          this.store.queue('drawIssue', event.id, this.now());
        }
      }
      for (const claim of this.store.all("SELECT id FROM claims WHERE status='READY'")) await this.deliver(claim.id);
      for (const claim of this.store.all("SELECT * FROM claims WHERE status='DELIVERY_UNKNOWN'")) {
        try {
          const found = await this.transport.findPrize(claim);
          this.guard();
          if (found) this.finishDelivery(claim.id, found.id);
        } catch { /* 결과 불명인 상품은 확인될 때까지 지급·리롤하지 않습니다. */ }
      }
      await this.processJobs();
      for(const eventId of this.dirty)if(!this.eventUpdates.pending(eventId))this.eventUpdates.mark(eventId,true);
      if(this.eventUpdates.enabled)void this.eventUpdates.flush().catch(()=>{});
      else await this.eventUpdates.flush({force:true});
    } finally { this.ticking = false; }
  }
}
