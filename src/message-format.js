import { productInfo,productNameLabel } from './delivery.js';

export const messageColors={active:0x57f287,pending:0xfee75c,ended:0x949ba4,error:0xed4245,info:0x5865f2};
export function eventColor(status){
  if(['CANCELLED','REJECTED','DENIED','DELIVERY_FAILED','DELIVERY_UNKNOWN'].includes(status))return messageColors.error;
  if(['COMPLETED','EXPIRED'].includes(status))return messageColors.ended;
  if(['DRAFT','PENDING','STARTING','REVIEW','SUBMITTING'].includes(status))return messageColors.pending;
  if(status==='DRAWN')return messageColors.info;
  return messageColors.active;
}
export function clip(value,max){
  const text=String(value||'');if(text.length<=max)return text;
  let head=text.slice(0,Math.max(0,max-1));if(/[\uD800-\uDBFF]$/.test(head))head=head.slice(0,-1);
  return head+'…';
}
export function roleConditions(event,limit=20){
  const lines=[];
  for(const [key,label]of [['allow_roles','참여 가능 · 하나 이상'],['deny_roles','참여 차단']]){
    const ids=JSON.parse(event[key]||'[]');if(!ids.length)continue;
    lines.push(`${label}: ${ids.slice(0,limit).map(id=>`<@&${id}>`).join(' ')}${ids.length>limit?` 외 ${ids.length-limit}개 · 전체 조건은 상세 보기`:''}`);
  }
  return lines.join('\n');
}
export function roleConditionFields(event){
  const text=roleConditions(event);if(!text)return [];
  if(text.length<=1024)return [{name:'참여 조건',value:text}];
  return [['allow_roles','참여 가능 · 하나 이상'],['deny_roles','참여 차단']].map(([key,name])=>({name,value:JSON.parse(event[key]||'[]').map(id=>`<@&${id}>`).join(' ')})).filter(field=>field.value);
}
export function productSummary(store,vault,event,{revealPrivate=false,limit=5}={}){
  const rows=store.all('SELECT slot FROM prizes WHERE event_id=? ORDER BY slot LIMIT ?',event.id,limit);
  const lines=rows.map(({slot})=>{const p=productInfo(store,vault,event,slot,revealPrivate);return `**${slot}번 · ${productNameLabel(p,revealPrivate)}** · ${p.direct?'실물':'디지털'}`;});
  if(rows.length<event.winner_count)lines.push(`외 ${event.winner_count-rows.length}개 · 전체 상품은 상품 목록에서 확인하세요.`);
  return lines.join('\n');
}
