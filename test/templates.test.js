import test from 'node:test';
import assert from 'node:assert/strict';
import {EmbedBuilder,MessageFlags} from 'discord.js';
import {fixture,actor,content,GUILD,OTHER_GUILD,HOST,MANAGER,ALLOW_ROLE,DENY_ROLE} from './helpers.js';
import {handler} from '../src/interactions.js';
import {DraftFlow} from '../src/drafts.js';
import {templateCreateModal} from '../src/ui.js';
import {entryPanel} from '../src/panel.js';

function setup(t){
  const f=fixture(t);f.engine.configure(GUILD,MANAGER,'condition_roles',[ALLOW_ROLE,DENY_ROLE]);
  f.transport.eventEmbed=e=>new EmbedBuilder().setTitle(e.title).setDescription(e.description);
  return {...f,handle:handler(f.engine,f.transport),flow:new DraftFlow(f.engine,f.transport)};
}
function request(user,id,fields={},type='button'){
  return{customId:id,guildId:GUILD,user:{id:user.userId,bot:false},replies:[],
    inGuild:()=>true,isChatInputCommand:()=>false,isButton:()=>type==='button',isModalSubmit:()=>type==='modal',isAnySelectMenu:()=>type==='select',values:fields.values||[],
    fields:{getTextInputValue:key=>fields[key]||'',getStringSelectValues:key=>[fields[key]||'public'],getUploadedFiles:()=>null},
    async deferReply(options){this.deferred=true;this.deferOptions=options;},async editReply(value){this.replies.push(value);},async reply(value){this.replied=true;this.replies.push(value);},async showModal(value){this.modal=value;this.replied=true;}};
}
function template(f){
  const tid=f.engine.createTemplate(GUILD,MANAGER,'30렙','30레벨 이상 참여 가능합니다. 역할 갱신은 지정 채널에서 진행해주세요.');
  f.engine.updateTemplate(GUILD,MANAGER,tid,{allow_roles:[ALLOW_ROLE],deny_roles:[DENY_ROLE],proof_instructions:'인증 메시지 또는 사진을 제출해주세요.',enabled:true});return tid;
}
const options={title:'상품',durationMinutes:45,claimMinutes:12,winners:2};

test('같은 역할의 참여·차단 중복과 공통 차단 역할의 참여 허용을 저장 단계에서 막는다',async t=>{
  const f=setup(t),eid=await f.event({start:false});f.engine.replaceConditions(GUILD,HOST,eid,'allow_roles',[ALLOW_ROLE]);
  assert.throws(()=>f.engine.replaceConditions(GUILD,HOST,eid,'deny_roles',[ALLOW_ROLE]),/동시에/);
  assert.throws(()=>f.engine.setCondition(GUILD,HOST,eid,'deny_roles',ALLOW_ROLE),/동시에/);
  f.engine.replaceConditions(GUILD,HOST,eid,'allow_roles',[]);f.engine.replaceConditions(GUILD,HOST,eid,'deny_roles',[DENY_ROLE]);
  assert.throws(()=>f.engine.replaceConditions(GUILD,HOST,eid,'allow_roles',[DENY_ROLE]),/동시에/);
  f.engine.configure(GUILD,MANAGER,'blocked_roles',[ALLOW_ROLE]);
  assert.throws(()=>f.engine.replaceConditions(GUILD,HOST,eid,'allow_roles',[ALLOW_ROLE]),/공통 참여 금지/);
});

test('템플릿은 문구·역할·인증만 보관하며 시간·인원·상품 원문은 받지 않는다',t=>{
  const f=setup(t),tid=template(f),value=f.engine.template(tid,GUILD);
  assert.deepEqual(JSON.parse(value.allow_roles),[ALLOW_ROLE]);assert.equal(value.proof_required,1);
  const columns=f.store.columns('event_templates');
  for(const forbidden of ['duration_ms','claim_ms','winner_count','secret','proof'])assert.equal(columns.includes(forbidden),false);
  assert.throws(()=>f.engine.updateTemplate(GUILD,MANAGER,tid,{duration_ms:5000}),/지원하지 않는/);
  assert.throws(()=>f.engine.createTemplate(GUILD,HOST,'다른','문구'),/관리자만/);
});

test('템플릿 신청은 문구·역할·인증을 함께 적용하고 시간·인원은 신청자의 입력을 사용한다',t=>{
  const f=setup(t),tid=template(f),eid=f.engine.create(GUILD,HOST,{...options,templateId:tid,description:'바꿔치기',proofRequired:false});
  const e=f.store.event(eid);assert.equal(e.duration_ms,45*60000);assert.equal(e.claim_ms,12*60000);assert.equal(e.winner_count,2);
  assert.equal(e.description,f.engine.template(tid,GUILD).description);assert.equal(e.proof_required,1);assert.deepEqual(JSON.parse(e.allow_roles),[ALLOW_ROLE]);
  assert.throws(()=>f.engine.replaceConditions(GUILD,HOST,eid,'allow_roles',[]),/템플릿/);
  assert.throws(()=>f.engine.setProofRequirement(GUILD,HOST,eid,''),/템플릿/);
  f.engine.updateDraftDetails(GUILD,HOST,eid,{...options,title:'이름 수정',description:'변경 시도',durationMinutes:90});
  assert.equal(f.store.event(eid).duration_ms,90*60000);assert.equal(f.store.event(eid).description,e.description);
});

test('미등록·겹치는 역할의 템플릿을 막고 중지·타 서버 템플릿은 신청할 수 없다',t=>{
  const f=setup(t),tid=template(f);
  assert.throws(()=>f.engine.updateTemplate(GUILD,MANAGER,tid,{deny_roles:[ALLOW_ROLE]}),/동시에/);
  assert.throws(()=>f.engine.create(OTHER_GUILD,HOST,{...options,templateId:tid}),/이 서버의 템플릿/);
  f.engine.updateTemplate(GUILD,MANAGER,tid,{enabled:false});assert.throws(()=>f.engine.create(GUILD,HOST,{...options,templateId:tid}),/사용 중/);
});

test('템플릿 변경은 재확인하게 하며 다시 선택해도 입력 시간과 등록 상품은 보존한다',t=>{
  const f=setup(t),tid=template(f),eid=f.engine.create(GUILD,HOST,{...options,templateId:tid});
  for(const slot of [1,2]){f.engine.setProductInfo(GUILD,HOST,eid,slot,`상품 ${slot}`,true);f.engine.setPrize(GUILD,HOST,eid,slot,content('PRIVATE-'+slot));}
  const secret=Buffer.from(f.store.get('SELECT secret FROM prizes WHERE event_id=? AND slot=1',eid).secret);
  f.engine.updateTemplate(GUILD,MANAGER,tid,{description:'변경된 공개 문구'});assert.throws(()=>f.engine.submit(GUILD,HOST,eid),/변경/);
  f.engine.applyTemplate(GUILD,HOST,eid,tid);const e=f.store.event(eid);
  assert.equal(e.duration_ms,45*60000);assert.equal(e.claim_ms,12*60000);assert.equal(e.winner_count,2);assert.equal(e.description,'변경된 공개 문구');
  assert.deepEqual(Buffer.from(f.store.get('SELECT secret FROM prizes WHERE event_id=? AND slot=1',eid).secret),secret);
  f.engine.submit(GUILD,HOST,eid);assert.equal(f.store.event(eid).status,'PENDING');
});

test('직접 신청은 기본 정보→참여 설정→상품(입력창 하나)→최종 확인 4단계로 이어지고 중간 상태를 복구한다',async t=>{
  const f=setup(t),create=request(HOST,'form:create',{title:'순차 신청',description:'설명',duration:'60',claim:'30',winners:'2'},'modal');await f.handle(create);
  const e=f.store.get('SELECT * FROM events WHERE owner_id=?',HOST.userId);assert.match(create.replies[0].content,/2\/4 · 참여 설정/);assert.match(create.replies[0].content,/수령 전 인증\*\*\n없음/);
  const proof=request(HOST,`form:proofsettings:${e.id}`,{instructions:'사진 제출'},'modal');await f.handle(proof);
  assert.match(proof.replies[0].content,/2\/4/);assert.match(proof.replies[0].content,/필요 · 사진 제출/);assert.ok(JSON.stringify(proof.replies[0].components).includes('인증 해제'));
  const keep=request(HOST,`flow:step:${e.id}:items`);await f.handle(keep);assert.match(keep.replies[0].content,/3\/4 · 상품 등록\*\*\n0\/2개 등록/);assert.equal(f.store.event(e.id).proof_required,1);
  const legacy=request(HOST,`flow:step:${e.id}:verification`);await f.handle(legacy);assert.match(legacy.replies[0].content,/2\/4/);
  const off=request(HOST,`flow:noproof:${e.id}`);await f.handle(off);assert.match(off.replies[0].content,/2\/4/);assert.equal(f.store.event(e.id).proof_required,0);
  const open=request(HOST,`flow:product:${e.id}:1`);await f.handle(open);const form=open.modal.toJSON();
  assert.deepEqual(form.components.map(c=>c.component.custom_id),['name','visibility','delivery','text','images']);
  const one=request(HOST,`form:product:${e.id}:1`,{name:'상품 1',visibility:'public',delivery:'digital',text:'SECRET-ONE'},'modal');await f.handle(one);assert.match(one.replies[0].content,/2번 상품/);assert.match(one.replies[0].content,/1\/2개 등록/);
  const resumed=await new DraftFlow(f.engine,f.transport).view(GUILD,HOST,e.id);assert.match(resumed.content,/2번 상품/);
  const two=request(HOST,`form:product:${e.id}:2`,{name:'상품 2',visibility:'private',delivery:'digital',text:'SECRET-TWO'},'modal');await f.handle(two);assert.match(two.replies[0].content,/4\/4 · 최종 확인/);assert.equal(JSON.stringify(two.replies).includes('SECRET-'),false);
  const submit=request(HOST,`ui:submit:${e.id}`);await f.handle(submit);assert.equal(f.store.event(e.id).status,'PENDING');
});

test('상품 입력창은 내용이 비면 기존 내용을 유지하고, 상품명만 저장하면 같은 자리에 머물며, 실물 전환은 그 자리 내용만 지운다',async t=>{
  const f=setup(t),create=request(HOST,'form:create',{title:'입력창',description:'설명',duration:'60',claim:'30',winners:'2'},'modal');await f.handle(create);
  const eid=f.store.get('SELECT id FROM events WHERE owner_id=?',HOST.userId).id,secret=slot=>f.store.get('SELECT secret FROM prizes WHERE event_id=? AND slot=?',eid,slot).secret;
  const nameOnly=request(HOST,`form:product:${eid}:1`,{name:'이름만',visibility:'public',delivery:'digital'},'modal');await f.handle(nameOnly);
  assert.match(nameOnly.replies[0].content,/1번 상품 · 이름만/);assert.match(nameOnly.replies[0].content,/전달 메시지 또는 이미지 필요/);assert.equal(secret(1),null);
  const filled=request(HOST,`form:product:${eid}:1`,{name:'이름만',visibility:'public',delivery:'digital',text:'SECRET-ONE'},'modal');await f.handle(filled);assert.match(filled.replies[0].content,/2번 상품/);
  const sealed=Buffer.from(secret(1));
  const rename=request(HOST,`form:product:${eid}:1`,{name:'바뀐 이름',visibility:'public',delivery:'digital'},'modal');await f.handle(rename);
  assert.deepEqual(Buffer.from(secret(1)),sealed);assert.equal(f.engine.product(f.store.event(eid),1,true).name,'바뀐 이름');
  const two=request(HOST,`form:product:${eid}:2`,{name:'실물',visibility:'public',delivery:'direct',text:'무시되는 내용'},'modal');await f.handle(two);
  assert.equal(f.engine.direct(eid,2),true);assert.match(two.replies[0].content,/4\/4/);
  const toDirect=request(HOST,`form:product:${eid}:1`,{name:'바뀐 이름',visibility:'public',delivery:'direct'},'modal');await f.handle(toDirect);
  assert.equal(f.engine.direct(eid,1),true);assert.notDeepEqual(Buffer.from(secret(1)),sealed);assert.equal(f.store.get('SELECT count(*) n FROM prize_uploads WHERE event_id=? AND slot=1',eid).n,0);
  const denied=request(MANAGER,`form:product:${eid}:1`,{name:'남의 이름',visibility:'public',delivery:'digital',text:'X'},'modal');await f.handle(denied);
  assert.match(denied.replies[0].content,/본인의/);assert.equal(f.engine.product(f.store.event(eid),1,true).name,'바뀐 이름');
  const legacy=request(HOST,`form:product:${eid}:2`,{name:'구 입력창',visibility:'public'},'modal');legacy.fields.getTextInputValue=key=>{if(key==='text')throw new Error('missing');return key==='name'?'구 입력창':'';};
  legacy.fields.getStringSelectValues=key=>{if(key==='delivery')throw new Error('missing');return ['public'];};await f.handle(legacy);assert.equal(f.engine.direct(eid,2),true);assert.equal(f.engine.product(f.store.event(eid),2,true).name,'구 입력창');
});

test('템플릿 선택 화면은 사용 중인 목록만 노출하며 선택 후 시간 입력창을 연다',async t=>{
  const f=setup(t),tid=template(f);f.engine.createTemplate(GUILD,MANAGER,'비공개 준비','문구');
  const picker=request(HOST,'ui:create');await f.handle(picker);const serialized=JSON.stringify(picker.replies);
  assert.ok(serialized.includes('30렙'));assert.equal(serialized.includes('비공개 준비'),false);assert.equal(picker.modal,undefined);
  const choose=request(HOST,'flow:template:new',{values:[tid]},'select');await f.handle(choose);
  const modal=choose.modal.toJSON();assert.equal(modal.custom_id,`form:templatecreate:${tid}`);assert.equal(modal.components.length,4);
  const fields=modal.components.filter(c=>c.type===18).map(c=>c.component.custom_id);assert.deepEqual(fields,['duration','claim','winners']);
  const create=request(HOST,`form:templatecreate:${tid}`,{title:'템플릿 상품',duration:'123',claim:'15',winners:'1'},'modal');await f.handle(create);
  assert.match(create.replies[0].content,/2\/3 · 상품 등록/);assert.equal(modal.title,'1/3 · 기본 정보');const made=f.store.get('SELECT duration_ms,title,title_auto FROM events WHERE owner_id=? ORDER BY created_at DESC,id DESC LIMIT 1',HOST.userId);assert.equal(made.duration_ms,123*60000);assert.equal(made.title,'새 이벤트 (상품 등록 전)');assert.equal(made.title_auto,1);
});

test('설정은 채널 두 개와 역할 종류·목록을 한 화면에서 고른다',async t=>{
  const f=setup(t),i=request(MANAGER,'ui:channels');await f.handle(i);
  const rows=i.replies[0].components.map(c=>c.toJSON());assert.equal(rows.length,5);
  assert.deepEqual(rows.slice(0,4).map(r=>r.components[0].type),[8,8,3,6]);
});

test('상품이 등록된 자리를 인원 축소로 지우지 않고 빈 자리만 안전하게 조정한다',async t=>{
  const f=setup(t),eid=await f.event({winners:2,start:false});
  assert.throws(()=>f.engine.updateDraftDetails(GUILD,HOST,eid,{...options,winners:1,description:'설명'}),/등록된 상품/);
  f.engine.updateDraftDetails(GUILD,HOST,eid,{...options,winners:3,description:'설명'});assert.equal(f.store.get('SELECT count(*) n FROM prizes WHERE event_id=?',eid).n,3);
  assert.ok(f.store.get('SELECT secret FROM prizes WHERE event_id=? AND slot=1',eid).secret);
});

test('임베드가 없는 안내를 제공하고 템플릿 관리에서도 반대쪽 역할은 후보에서 제외한다',async t=>{
  const f=setup(t),tid=template(f),panel=entryPanel(GUILD);assert.deepEqual(panel.embeds,[]);assert.ok(panel.content.startsWith('## GiveON'));
  const view=await f.flow.templateView(GUILD,MANAGER,tid),menus=view.components.slice(0,2).map(r=>r.toJSON().components[0]);
  assert.deepEqual(menus[0].options.map(o=>o.value),[ALLOW_ROLE]);assert.deepEqual(menus[1].options.map(o=>o.value),[DENY_ROLE]);
});

test('최종 확인의 수정 메뉴는 기존 단계·권한을 유지하고 이미지 오류 시 신청 요약을 남긴다',async t=>{
  const { StatsCards }=await import('../src/stats-card.js');
  const f=setup(t),cards=new StatsCards();t.after(()=>cards.close());f.transport.stats=cards;
  const id=await f.event({start:false});
  const select=(target,user=HOST)=>request(user,`flow:reviewedit:${id}`,{values:[target]},'select');
  const open=async()=>{const i=request(HOST,`flow:step:${id}:review`);await f.handle(i);return i.replies[0];};
  const view=await open(),rows=view.components.map(row=>row.toJSON().components);
  assert.deepEqual(rows[0].map(c=>[c.label,c.style]),[['승인 요청',3]]);
  assert.deepEqual(rows[1][0].options.map(o=>o.value),['details','items','notes','template','conditions']);
  assert.equal(view.embeds[0].toJSON().image.url,'attachment://'+view.files[0].name);
  assert.match(view.files[0].description,/등록 상품 1개/);assert.doesNotMatch(view.files[0].description,/참여 인원/);
  assert.equal(cards.snapshot().renders,1);await open();assert.equal(cards.snapshot().hits,1);
  const details=select('details');await f.handle(details);assert.equal(details.modal.toJSON().custom_id,`form:details:${id}`);assert.equal(details.deferred,undefined);
  for(const [action,label] of [['items','상품 등록'],['template','이벤트 신청'],['conditions','참여 설정']]){
    const i=select(action);await f.handle(i);assert.ok(i.replies[0].content.includes(label));
  }
  const forbidden=select('details',MANAGER);await f.handle(forbidden);assert.equal(forbidden.modal,undefined);assert.match(forbidden.replies[0].content,/본인의/);
  const tid=template(f);f.engine.applyTemplate(GUILD,HOST,id,tid);
  assert.deepEqual((await open()).components[1].toJSON().components[0].options.map(o=>o.value),['details','items','notes','template']);
  const unchanged=select('conditions');await f.handle(unchanged);assert.match(unchanged.replies[0].content,/수정할 항목/);
  const upload=request(HOST,`flow:step:${id}:review`);
  let attempts=0;upload.editReply=async value=>{attempts++;if(value.files?.length)throw Object.assign(new Error('attachment rejected'),{status:413});upload.replies.push(value);};
  await f.handle(upload);assert.equal(attempts,2);assert.equal(upload.replies[0].embeds[0].toJSON().image,undefined);
  f.transport.stats={async render(){throw new Error('sharp unavailable');}};
  const fallback=await open();assert.equal(fallback.files,undefined);assert.match(fallback.embeds[0].toJSON().fields[0].value,/등록 상품 1개/);
  assert.equal(f.store.get('SELECT count(*) n FROM prizes WHERE event_id=? AND secret IS NOT NULL',id).n,1);
});

test('최종 확인에서 당첨 인원을 늘리면 미등록 상품으로 이동하고 줄이면 저장된 상품 위치를 보정한다',async t=>{
  const f=setup(t),id=await f.event({start:false});
  await f.flow.view(GUILD,HOST,id,'review');
  const update=async winners=>{const i=request(HOST,`form:details:${id}`,{description:'공개 설명',duration:'10m',claim:'2',winners:String(winners)},'modal');await f.handle(i);return i.replies[0];};
  assert.match((await update(2)).content,/2번 상품/);
  assert.equal(f.store.get('SELECT slot FROM draft_steps WHERE event_id=?',id).slot,2);
  const direct=request(HOST,`form:product:${id}:2`,{name:'직접 전달',delivery:'direct',visibility:'public'},'modal');
  await f.handle(direct);assert.match(direct.replies[0].content,/4\/4 · 최종 확인/);
  const reduced=await update(1);assert.match(reduced.content,/4\/4 · 최종 확인/);
  assert.equal(f.store.get('SELECT slot FROM draft_steps WHERE event_id=?',id).slot,1);
  assert.match(reduced.embeds[0].toJSON().fields[0].value,/등록 상품 1개/);
});
