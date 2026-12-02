// Development-only schematic of native Discord components, NOT a screenshot.
// Production rasterizes only the statistics gallery. This script never logs in.
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import sharp from 'sharp';
import {fixture,actor,GUILD,HOST,ALLOW_ROLE} from '../test/helpers.js';
import {DiscordTransport} from '../src/discord-transport.js';
import {StatsCards,xml} from '../src/stats-card.js';

if(process.env.GIVEON_TEST_DRIVER==='mysql')throw Error('Preview requires isolated in-memory SQLite');
const out=resolve(process.argv[2]||'output/stats-preview'),fontPath=process.argv[3],cleanup=[];
await mkdir(out,{recursive:true});
try{
  const f=fixture({after:fn=>cleanup.push(fn)}),id=await f.event({winners:2}),cards=new StatsCards();cleanup.push(()=>cards.close());
  f.engine.setNotices(HOST,false);
  // Synthetic metadata only; no live Discord/user/database content is read.
  f.store.run('UPDATE events SET title=?,description=?,duration_ms=?,claim_ms=?,ends_at=?,allow_roles=? WHERE id=?','함께하는 겨울 이벤트','올 한 해 함께해 주셔서 감사합니다!\n버튼을 눌러 참여하고 행운의 주인공이 되어보세요.',3_600_000,600_000,Date.UTC(2026,11,2,12,30,0),JSON.stringify([ALLOW_ROLE]),id);
  for(let n=0;n<128;n++)f.store.run('INSERT INTO entries(event_id,user_id,joined_at) VALUES(?,?,?)',id,actor(100+n).userId,f.now());
  // Use the same encrypted product metadata API, before public render.
  f.store.run("UPDATE events SET status='DRAFT' WHERE id=?",id);
  f.engine.setProductInfo(GUILD,HOST,id,1,'치킨 쿠폰',true);f.engine.setProductInfo(GUILD,HOST,id,2,'배달 상품권',true);
  f.store.run("UPDATE events SET status='RUNNING' WHERE id=?",id);
  const transport=new DiscordTransport({},f.store,f.encryption,{stats:cards}),event=f.store.event(id),rendered=await transport.eventMessage(event,['100000000000099']);
  const payload=rendered.body.components.map(c=>c.toJSON());await writeFile(resolve(out,'native-components.json'),JSON.stringify({flags:rendered.body.flags,components:payload},null,2));
  const image=rendered.body.files[0].attachment;await writeFile(resolve(out,'statistics-transparent.png'),image);
  const format=text=>text.replace(/<@&100000000000099>/g,'@이벤트 알림').replace(/<@&\d+>/g,'@참여 가능 역할').replace(/<@\d+>/g,'@김주희').replace(/<t:\d+:D> <t:\d+:T> \(<t:\d+:R>\)/g,'2026년 12월 2일 오후 9:30:00 (1시간 후)');
  const text=format(JSON.stringify(payload))+'미리보기 실제 통계 이미지 / 주변은 네이티브 메시지 재현 당첨 예정 인원 참여 인원 진행 시간 수령 제한 PC 다크 PC 라이트 모바일 다크 모바일 라이트';
  await writeFile(resolve(out,'preview-characters.txt'),text);
  if(!fontPath){console.log('Prepared statistics and characters; rerun with preview glyph JSON.');process.exitCode=0;}
  else{
    const font=JSON.parse(await readFile(resolve(fontPath),'utf8'));
    const widthOf=(text,size,weight=400)=>[...text].reduce((x,c)=>x+(font.weights[weight][c]?.advance??500)*size/font.unitsPerEm,0);
    const paths=(text,x,y,size,color,weight=400)=>{let svg='';for(const c of text){const g=font.weights[weight][c];if(!g)throw Error(`Preview glyph missing: ${c}`);if(g.d)svg+=`<path d="${g.d}" transform="translate(${x} ${y}) scale(${size/font.unitsPerEm} ${-size/font.unitsPerEm})" fill="${color}"/>`;x+=g.advance*size/font.unitsPerEm;}return svg;};
    async function preview(width,theme){
      const light=theme==='light',outer=light?'#F2F3F5':'#313338',surface=light?'#FFFFFF':'#2B2D31',fg=light?'#202225':'#F2F3F5',muted=light?'#4E5058':'#B5BAC1',line=light?'#E1E3E6':'#42454A';
      const mobile=width<450,margin=16,padding=18,left=margin+padding,inner=width-margin*2-padding*2,blocks=[],composites=[];let y=24;
      const lineText=(raw,size,color,weight=400)=>{
        const tokens=[...format(raw).replace(/\*\*/g,'').replace(/#+ /g,'')];let part='';
        for(const c of tokens){if(widthOf(part+c,size,weight)>inner&&part){blocks.push(paths(part.trimEnd(),left,y+size,size,color,weight));y+=size*1.52;part='';}part+=c;}
        if(part){blocks.push(paths(part.trimEnd(),left,y+size,size,color,weight));y+=size*1.52;}
      };
      for(const item of payload[0].components){
        if(item.type===10){for(const raw of item.content.split('\n')){if(!raw){y+=8;continue;}const title=raw.startsWith('## '),section=raw.startsWith('### '),small=raw.startsWith('-# '),role=raw.startsWith('<@&');lineText(raw.replace(/^-# /,''),title?24:section?17:small?12:mobile?15:16,small?muted:role?(light?'#414CA8':'#BBC1FF'):fg,title||section||raw.startsWith('**')?600:400);}y+=10;}
        else if(item.type===14){blocks.push(`<path d="M ${left} ${y} H ${width-left}" stroke="${line}"/>`);y+=17;}
        else if(item.type===12){const height=Math.round(inner*.4);composites.push({input:await sharp(image).resize(inner,height).toBuffer(),left,top:Math.round(y)});y+=height+14;}
        else if(item.type===1){let x=left;for(const button of item.components){const size=mobile?13:14,bw=Math.ceil(widthOf(button.label,size,600)+24);if(x+bw>width-left){x=left;y+=44;}const fill=button.style===3?'#248046':light?'#E3E5E8':'#45474F';blocks.push(`<rect x="${x}" y="${y}" width="${bw}" height="36" rx="7" fill="${fill}"/>`);blocks.push(paths(button.label,x+12,y+24,size,button.style===3?'#FFFFFF':fg,600));x+=bw+8;}y+=48;}
      }
      const height=Math.ceil(y+18),svg=`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><title>${xml('Preview mock, actual stats PNG')}</title><rect width="100%" height="100%" fill="${outer}"/><rect x="${margin}" y="8" width="${width-margin*2}" height="${height-16}" rx="10" fill="${surface}"/><path d="M ${margin+2} 18 V ${height-18}" stroke="#57F287" stroke-width="4"/>${blocks.join('')}</svg>`;
      return sharp(Buffer.from(svg)).composite(composites).png().toBuffer();
    }
    for(const [name,width,theme] of [['desktop-dark',600,'dark'],['desktop-light',600,'light'],['mobile-dark',390,'dark'],['mobile-light',390,'light']])await writeFile(resolve(out,`${name}.png`),await preview(width,theme));
    const large=await cards.render({winners:100,participants:1234567,durationMs:2_678_399_000,claimMs:10_800_000});await writeFile(resolve(out,'statistics-large.png'),large.buffer);
    const a=await preview(390,'dark'),b=await preview(390,'light'),height=Math.max((await sharp(a).metadata()).height,(await sharp(b).metadata()).height);
    await sharp({create:{width:804,height,channels:4,background:'#91949A'}}).composite([{input:a,left:0,top:0},{input:b,left:414,top:0}]).png().toFile(resolve(out,'preview-comparison.png'));
    console.log(JSON.stringify({output:out,statsBytes:image.length,previews:5,runtimeImageOnly:'statistics-transparent.png',nativeSurround:'schematic, not Discord client screenshot'}));
  }
}finally{for(const fn of cleanup.reverse())await fn();}
