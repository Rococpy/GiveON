// SQLite와 MySQL에서 공유하는 저장소 동작입니다. 트랜잭션 콜백은 동기 함수입니다.
export class StoreBase {
  guild(id) {
    this.run('INSERT OR IGNORE INTO guilds(id) VALUES (?)',id);
    return this.get('SELECT * FROM guilds WHERE id=?',id);
  }
  repeatLimit(guildId) {
    return this.get('SELECT lookback FROM guild_draw_rules WHERE guild_id=?',guildId)?.lookback??0;
  }
  // 첫 추첨 순서와 당시의 제한 횟수를 고정한다. 재추첨은 회차를 추가하지 않는다.
  drawExclusions(event) {
    const gid=event.guild_id;
    let rule=this.get('SELECT seq,lookback FROM event_draw_rules WHERE event_id=?',event.id);
    if(!rule){
      if(this.get('SELECT id FROM claims WHERE event_id=? LIMIT 1',event.id))return [];
      // 업데이트 이전 당첨 이력은 서버별 최초 추첨 순서로 한 번만 가져온다.
      if(!this.get('SELECT seq FROM event_draw_rules WHERE guild_id=? LIMIT 1',gid)){
        this.run(`INSERT INTO event_draw_rules(event_id,guild_id,lookback)
          SELECT a.event_id,e.guild_id,0 FROM audit a JOIN events e ON e.id=a.event_id
          WHERE e.guild_id=? AND a.action='DRAWN'
          GROUP BY a.event_id,e.guild_id ORDER BY MIN(a.id)`,gid);
      }
      const lookback=this.repeatLimit(gid);
      this.run('INSERT INTO event_draw_rules(event_id,guild_id,lookback) VALUES (?,?,?)',event.id,gid,lookback);
      rule=this.get('SELECT seq,lookback FROM event_draw_rules WHERE event_id=?',event.id);
    }
    if(!rule.lookback)return [];
    if(!Number.isInteger(rule.lookback)||rule.lookback<1||rule.lookback>100)throw new Error('Invalid draw window');
    return this.all(`SELECT event_id FROM event_draw_rules WHERE guild_id=? AND seq<? ORDER BY seq DESC LIMIT ${rule.lookback}`,gid,rule.seq)
      .map(row=>row.event_id);
  }
  event(id) {return this.get('SELECT * FROM events WHERE id=?',id);}
  claim(id) {return this.get('SELECT * FROM claims WHERE id=?',id);}
  winnerList(eventId) {return this.get('SELECT * FROM jobs WHERE id=?',`winnerList:${eventId}`);}
  // One send job owns the batch. Member rows survive restarts but never send independently.
  queueWinnerPings(claimIds, now) {
    // Reserve space for both mentions, per-slot reasons and the deadline within 2,000 characters.
    const batchSize = 20;
    for (let offset = 0; offset < claimIds.length; offset += batchSize) {
      const [first, ...others] = claimIds.slice(offset, offset + batchSize);
      this.queue('winnerPing', first, now);
      for (const member of others) {
        this.run(`INSERT INTO jobs(id,kind,ref_id,status,created_at)
          VALUES (?,'winnerPing',?,'GROUPED',?)`, `winnerPing:${first}:${member}`, member, now);
      }
    }
  }
  deliveryNotice(id) {
    return this.get("SELECT * FROM jobs WHERE kind='deliveryIssue' AND ref_id=? ORDER BY created_at DESC,id DESC LIMIT 1",id);
  }
  deliveryErrors(id) {
    return this.get("SELECT COUNT(*) AS total,MAX(id) AS latest FROM audit WHERE claim_id=? AND action LIKE 'DM:%'",id);
  }
  winnerPingClaims(first) {
    return this.all(`SELECT c.id,c.slot,c.user_id,c.status,c.claim_deadline,c.submit_deadline FROM jobs j
      JOIN claims c ON c.id=j.ref_id WHERE j.kind='winnerPing'
      AND (j.id=? OR j.id LIKE ?) ORDER BY c.slot`, `winnerPing:${first}`, `winnerPing:${first}:%`);
  }
  audit(eventId,claimId,action,actorId,now) {this.run('INSERT INTO audit(event_id,claim_id,action,actor_id,created_at) VALUES (?,?,?,?,?)',eventId,claimId,action,actorId,now);}
  queue(kind,refId,now,suffix='') {this.run('INSERT OR IGNORE INTO jobs(id,kind,ref_id,created_at) VALUES (?,?,?,?)',`${kind}:${refId}${suffix}`,kind,refId,now);}
  acquireLease(token,now) {
    return this.tx(()=>{
      const lock=this.get('SELECT * FROM runtime_lock WHERE id=1');
      if(lock&&lock.heartbeat>now-60_000)throw new Error('이미 봇이 실행 중입니다. 비정상 종료했다면 60초 후 다시 실행해주세요.');
      this.run('INSERT OR REPLACE INTO runtime_lock(id,token,heartbeat) VALUES (1,?,?)',token,now);
    });
  }
  heartbeat(token,now) {
    const result=this.run('UPDATE runtime_lock SET heartbeat=? WHERE id=1 AND token=? AND heartbeat>?',now,token,now-60_000);
    if(!result.changes)this.checkLease(token,now);
  }
  checkLease(token,now) {
    const lock=this.get('SELECT * FROM runtime_lock WHERE id=1');
    if(lock?.token!==token||lock.heartbeat<=now-60_000)throw new Error('DB 실행 잠금을 잃었습니다.');
  }
  releaseLease(token) {this.run('DELETE FROM runtime_lock WHERE token=?',token);}
}
