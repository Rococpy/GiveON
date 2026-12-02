// UI-only work queue. Database mutations and prize jobs never wait for this timer.
export class EventUpdates {
  constructor({update,settled=()=>{},terminal=()=>false,now=Date.now,intervalMs=2000,concurrency=2,setTimer=setTimeout,clearTimer=clearTimeout}={}){
    if(!Number.isInteger(intervalMs)||intervalMs<1000||intervalMs>2000||!Number.isInteger(concurrency)||concurrency<1||concurrency>4)throw Error('INVALID_PUBLIC_UPDATE_LIMIT');
    Object.assign(this,{update,settled,terminal,now,intervalMs,concurrency,setTimer,clearTimer});this.entries=new Map();this.enabled=false;this.closed=false;this.active=0;this.timer=null;this.timerDue=null;
    this.metrics={marks:0,attempts:0,stale:0,errors:0,completed:0,peakActive:0};
  }
  pending(id){const entry=this.entries.get(id);return Boolean(entry&&(entry.dirty||entry.inFlight));}
  mark(id,urgent=false){
    if(this.closed)return;let entry=this.entries.get(id);
    if(!entry){entry={id,revision:0,dirty:false,inFlight:false,lastSent:0,rateUntil:0,failures:0};this.entries.set(id,entry);}
    const due=urgent?this.now():Math.max(this.now()+this.intervalMs,entry.lastSent+this.intervalMs);
    entry.due=Math.max(entry.rateUntil,entry.dirty?Math.min(entry.due,due):due);entry.dirty=true;entry.urgent=entry.urgent||urgent;entry.revision++;this.metrics.marks++;this.arm();
  }
  start(){if(this.closed)return;this.enabled=true;this.arm();}
  arm(){
    if(!this.enabled||this.closed||this.active>=this.concurrency)return;
    const ready=[...this.entries.values()].filter(e=>e.dirty&&!e.inFlight),due=ready.length?Math.min(...ready.map(e=>e.due)):null;
    if(this.timer&&this.timerDue===due)return;
    if(this.timer)this.clearTimer(this.timer);this.timer=null;this.timerDue=due;
    if(due!==null){this.timer=this.setTimer(()=>{this.timer=null;this.timerDue=null;void this.flush().catch(()=>{});},Math.max(0,due-this.now()));this.timer?.unref?.();}
  }
  async run(entry){
    if(entry.inFlight||!entry.dirty||this.closed)return;
    entry.inFlight=true;entry.urgent=false;this.active++;this.metrics.peakActive=Math.max(this.metrics.peakActive,this.active);
    let revision=entry.revision;
    try{
      this.metrics.attempts++;let outcome;
      for(let attempt=0;attempt<3;attempt++){
        revision=entry.revision;
        const textOnly=attempt===2;
        outcome=await this.update(entry.id,{textOnly,refreshRevision:()=>{revision=entry.revision;},isCurrent:()=>!this.closed&&this.entries.get(entry.id)===entry&&entry.revision===revision});
        if(!outcome?.stale)break;this.metrics.stale++;
      }
      if(this.closed)return;
      const current=entry.revision===revision;
      entry.failures=0;entry.lastSent=this.now();if(current)entry.urgent=false;
      if(outcome?.gone||outcome?.remove||(current&&!outcome?.stale&&!outcome?.retry&&this.terminal(entry.id))){
        this.entries.delete(entry.id);this.settled(entry.id);this.metrics.completed++;return;
      }
      if(entry.revision===revision&&!outcome?.stale){
        if(outcome?.retry){entry.dirty=true;entry.due=this.now()+Math.max(this.intervalMs,outcome.retryAfterMs||5000);}
        else{entry.dirty=false;this.settled(entry.id);this.metrics.completed++;}
      }else{entry.dirty=true;entry.due=Math.max(entry.rateUntil,entry.urgent?this.now():this.now()+this.intervalMs);}
    }catch(error){
      if(this.closed)return;this.metrics.errors++;entry.failures++;
      if(error.code===10008){this.entries.delete(entry.id);this.settled(entry.id);return;}
      const retry=Number(error.retryAfterMs||error.rawError?.retry_after*1000||error.data?.retry_after*1000||0);
      if(error.status===429||retry>0)entry.rateUntil=this.now()+Math.max(this.intervalMs,Number.isFinite(retry)?retry:0);
      entry.dirty=true;entry.due=Math.max(entry.rateUntil,this.now()+Math.min(30000,this.intervalMs*2**Math.min(entry.failures-1,4)));
    }finally{entry.inFlight=false;this.active--;this.arm();}
  }
  async flush({force=false}={}){
    if(this.closed)return;
    const candidates=[...this.entries.values()].filter(e=>e.dirty&&!e.inFlight&&e.rateUntil<=this.now()&&(force||e.due<=this.now())).sort((a,b)=>Number(b.urgent)-Number(a.urgent)||a.due-b.due);
    const slots=Math.max(0,this.concurrency-this.active);
    if(force)await Promise.all(Array.from({length:Math.min(slots,candidates.length)},async()=>{while(candidates.length&&!this.closed)await this.run(candidates.shift());}));
    else await Promise.all(candidates.slice(0,slots).map(entry=>this.run(entry)));
    this.arm();
  }
  snapshot(){return {...this.metrics,entries:this.entries.size,dirty:[...this.entries.values()].filter(e=>e.dirty).length,active:this.active};}
  stop(){this.enabled=false;this.closed=true;if(this.timer)this.clearTimer(this.timer);this.timer=null;this.entries.clear();}
}
