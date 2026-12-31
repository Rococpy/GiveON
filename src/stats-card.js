import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';
import { STATS_DESIGN,STATS_CACHE } from './stats-design.js';

const require=createRequire(import.meta.url);let font,sharp;
const loadFont=()=>font||(font=JSON.parse(readFileSync(new URL('../assets/stats-font/glyphs.json',import.meta.url),'utf8')));
// A missing native image library/font must never prevent the bot from starting.
function loadSharp(){if(!sharp){sharp=require('sharp');sharp.cache({memory:8,files:0,items:8});sharp.concurrency(1);}return sharp;}
export const xml=value=>String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]));
const integer=value=>{const n=Number(value);if(!Number.isSafeInteger(n)||n<0)throw Error('INVALID_STATS_VALUE');return n;};
export const normalizeStats=value=>({winners:integer(value.winners),...(value.registeredProducts===undefined?{participants:integer(value.participants)}:{registeredProducts:integer(value.registeredProducts)}),durationMs:integer(value.durationMs),claimMs:integer(value.claimMs)});
export function statsDesign(overrides={}){
  if(Object.keys(overrides).some(key=>!Object.hasOwn(STATS_DESIGN,key)))throw Error('UNKNOWN_STATS_DESIGN_OPTION');
  const d={...STATS_DESIGN,...overrides};
  for(const key of ['cardColor','labelColor','valueColor','unitColor'])if(!/^#[a-f0-9]{6}$/i.test(d[key]))throw Error('INVALID_STATS_COLOR');
  for(const [key,min,max]of [['width',400,1600],['height',160,640],['gap',4,32],['radius',0,24],['padding',12,48],['labelSize',16,36],['valueSize',28,64],['unitSize',18,40],['templateVersion',1,1000],['formatVersion',1,1000]])if(!Number.isInteger(d[key])||d[key]<min||d[key]>max)throw Error('INVALID_STATS_DESIGN_SIZE');
  if(!['ko-KR','en-US'].includes(d.locale)||typeof d.groupDigits!=='boolean')throw Error('INVALID_STATS_FORMAT');return Object.freeze(d);
}
const count=(value,d)=>new Intl.NumberFormat(d.locale,{useGrouping:d.groupDigits,maximumFractionDigits:0}).format(value);
function duration(ms,d){
  let remaining=Math.floor(ms/1000);const parts=[];
  for(const [size,ko,en]of [[86400,'일','d'],[3600,'시간','h'],[60,'분','m'],[1,'초','s']]){const value=Math.floor(remaining/size);remaining%=size;if(value)parts.push({number:count(value,d),unit:d.locale==='ko-KR'?ko:en});}
  return parts.length?parts:[{number:'0',unit:d.locale==='ko-KR'?'초':'s'}];
}
export function statsFields(value,design=STATS_DESIGN){
  const s=normalizeStats(value),ko=design.locale==='ko-KR',unit=ko?'명':' people';
  return [
    {label:ko?'당첨 예정 인원':'Winner slots',parts:[{number:count(s.winners,design),unit}]},
    s.registeredProducts===undefined?{label:ko?'참여 인원':'Participants',parts:[{number:count(s.participants,design),unit}]}:
      {label:ko?'등록 상품':'Registered prizes',parts:[{number:count(s.registeredProducts,design),unit:ko?'개':' prizes'}]},
    {label:ko?'진행 시간':'Duration',parts:duration(s.durationMs,design)},
    {label:ko?'수령 제한':'Claim limit',parts:duration(s.claimMs,design)},
  ];
}
export function statsText(value,design=STATS_DESIGN){const fields=statsFields(value,design).map(field=>`${field.label} ${field.parts.map(p=>p.number+p.unit).join(' ')}`);return fields.slice(0,2).join(' · ')+'\n'+fields.slice(2).join(' · ');}
export function statsKey(value,design=STATS_DESIGN){return createHash('sha256').update(JSON.stringify({stats:normalizeStats(value),design:statsDesign(design),glyphs:1})).digest('hex').slice(0,32);}
export const statsFilename=key=>`giveon-stats-v1-${key}.png`;
export const isStatsAttachment=name=>/^giveon-stats-v1-[a-f0-9]{32}\.png$/.test(name||'');
function measure(text,size,weight){return [...text].reduce((width,c)=>{const glyph=font.weights[weight][c];if(!glyph)throw Error('UNSUPPORTED_STATS_GLYPH');return width+glyph.advance*size/font.unitsPerEm;},0);}
function glyphText(text,x,y,size,weight,color){let output='';for(const c of text){const glyph=font.weights[weight][c];if(!glyph)throw Error('UNSUPPORTED_STATS_GLYPH');if(glyph.d)output+=`<path d="${glyph.d}" transform="translate(${x.toFixed(3)} ${y.toFixed(3)}) scale(${(size/font.unitsPerEm).toFixed(6)} ${(-size/font.unitsPerEm).toFixed(6)})" fill="${color}"/>`;x+=glyph.advance*size/font.unitsPerEm;}return output;}
export function statsSvg(value,overrides={}){
  loadFont();
  const d=statsDesign(overrides),fields=statsFields(value,d),width=(d.width-d.gap)/2,height=(d.height-d.gap)/2,available=width-2*d.padding;
  const bounds=[];let content='';
  for(const [index,field]of fields.entries()){
    const x=(index%2)*(width+d.gap),y=Math.floor(index/2)*(height+d.gap),labelSize=Math.min(d.labelSize,available/measure(field.label,1,400));
    content+=`<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${d.radius}" fill="${d.cardColor}"/>`;
    content+=glyphText(field.label,x+d.padding,y+d.padding+labelSize, labelSize,400,d.labelColor);
    const initial=field.parts.reduce((sum,p)=>sum+measure(p.number,d.valueSize,600)+6+measure(p.unit,d.unitSize,400),0)+Math.max(0,field.parts.length-1)*12;
    const scale=Math.min(1,available/initial,(height-d.padding*2-labelSize-10)/d.valueSize),numberSize=d.valueSize*scale,unitSize=d.unitSize*scale,baseline=y+height-d.padding-4;
    let cursor=x+d.padding;
    for(const p of field.parts){content+=glyphText(p.number,cursor,baseline,numberSize,600,d.valueColor);cursor+=measure(p.number,numberSize,600)+6*scale;content+=glyphText(p.unit,cursor,baseline,unitSize,400,d.unitColor);cursor+=measure(p.unit,unitSize,400)+12*scale;}
    bounds.push({label:field.label,left:x+d.padding,right:cursor-12*scale,cardRight:x+width-d.padding,numberSize,unitSize});
  }
  const description=statsText(value,d);
  return {svg:`<svg xmlns="http://www.w3.org/2000/svg" width="${d.width}" height="${d.height}" viewBox="0 0 ${d.width} ${d.height}" role="img"><title>${xml(description)}</title>${content}</svg>`,description,bounds,design:d};
}

export class StatsCards {
  constructor({design={},cache={},now=Date.now,rasterize}={}){
    this.design=statsDesign(design);this.limits={...STATS_CACHE,maxQueue:128,...cache};this.now=now;
    for(const key of ['maxEntries','maxBytes','ttlMs','concurrency','maxQueue'])if(!Number.isSafeInteger(this.limits[key])||this.limits[key]<1)throw Error('INVALID_STATS_CACHE_LIMIT');
    this.entries=new Map();this.pending=new Map();this.queue=[];this.bytes=0;this.active=0;this.closed=false;this.metrics={renders:0,hits:0,merged:0,failures:0,peakActive:0,renderMs:[]};
    this.rasterize=rasterize||((svg)=>loadSharp()(Buffer.from(svg),{limitInputPixels:this.design.width*this.design.height}).png({compressionLevel:6,palette:true,effort:3}).toBuffer());
  }
  key(value){return statsKey(value,this.design);}
  sweep(){for(const [key,item]of this.entries)if(item.until<=this.now()){this.entries.delete(key);this.bytes-=item.buffer.length;}}
  async slot(){if(this.closed)throw Error('STATS_CLOSED');if(this.active>=this.limits.concurrency){if(this.queue.length>=this.limits.maxQueue)throw Error('STATS_QUEUE_FULL');await new Promise((resolve,reject)=>this.queue.push({resolve,reject}));}else{this.active++;this.metrics.peakActive=Math.max(this.metrics.peakActive,this.active);}}
  release(){const next=this.queue.shift();if(next)next.resolve();else this.active--;}
  async render(value){
    if(this.closed)throw Error('STATS_CLOSED');const stats=normalizeStats(value),key=this.key(stats);this.sweep();
    const hit=this.entries.get(key);if(hit){this.entries.delete(key);this.entries.set(key,hit);this.metrics.hits++;return hit;}
    if(this.pending.has(key)){this.metrics.merged++;return this.pending.get(key);}
    const pending=(async()=>{
      await this.slot();try{
        const started=performance.now(),{svg,description}=statsSvg(stats,this.design),buffer=await this.rasterize(svg);if(this.closed)throw Error('STATS_CLOSED');
        this.metrics.renders++;this.metrics.renderMs.push(performance.now()-started);if(this.metrics.renderMs.length>1024)this.metrics.renderMs.shift();
        const item={key,filename:statsFilename(key),description,buffer,until:this.now()+this.limits.ttlMs};
        if(buffer.length<=this.limits.maxBytes){this.entries.set(key,item);this.bytes+=buffer.length;while(this.entries.size>this.limits.maxEntries||this.bytes>this.limits.maxBytes){const oldest=this.entries.keys().next().value;this.bytes-=this.entries.get(oldest).buffer.length;this.entries.delete(oldest);}}
        return item;
      }catch(error){this.metrics.failures++;throw error;}finally{this.release();}
    })();this.pending.set(key,pending);try{return await pending;}finally{this.pending.delete(key);}
  }
  snapshot(){this.sweep();return {...this.metrics,renderMs:[...this.metrics.renderMs],entries:this.entries.size,bytes:this.bytes,pending:this.pending.size,queued:this.queue.length,active:this.active};}
  close(){this.closed=true;this.entries.clear();this.bytes=0;for(const item of this.queue.splice(0))item.reject(Error('STATS_CLOSED'));}
}
