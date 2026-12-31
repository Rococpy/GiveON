// Never persist exception messages, request bodies or Discord URLs.
export function dmErrorCode(error,fallback) {
  if(Number.isSafeInteger(error?.code)&&error.code>0)return 'DISCORD_'+error.code;
  if(['ECONNRESET','ETIMEDOUT','ENOTFOUND','EAI_AGAIN','ECONNREFUSED','UND_ERR_CONNECT_TIMEOUT'].includes(error?.code))return error.code;
  if(Number.isInteger(error?.status)&&error.status>=400&&error.status<=599)return 'HTTP_'+error.status;
  return fallback;
}

export function dmSettingsHint(code) {
  return ['DISCORD_50007','DISCORD_50278'].includes(code)
    ? '이벤트가 열린 서버에서 **서버 이름 → 개인정보 보호 설정 → 다이렉트 메시지**를 확인해주세요.'
    : '';
}

export function dmErrorText(code) {
  const reason={
    DISCORD_50007:'Discord가 당첨자에게 DM을 보낼 수 없다고 응답했어요.',
    DISCORD_50278:'Discord가 공통 서버를 확인하지 못했어요. 서버별 DM 설정도 확인해주세요.',
    DISCORD_50013:'권한이 부족해요.', DISCORD_50001:'접근 권한이 없어요.',
    DISCORD_50035:'Discord가 메시지 형식을 거부했어요.',DISCORD_40005:'첨부 파일이 너무 커요.',
    DISCORD_10003:'DM 채널을 찾을 수 없어요.',DISCORD_10013:'사용자를 찾을 수 없어요.',
    PREPARE_FAILED:'DM 채널 준비 실패',PRIZE_PREPARE_FAILED:'상품 데이터 준비 실패',
    RESTART_BEFORE_SEND:'전송 준비 중 봇 재시작',RESTART_DURING_SEND:'전송 중 봇 재시작',
    DISCORD_REJECTED:'DM 전송 실패',RESULT_UNKNOWN:'Discord 응답 확인 불가',
  }[code] || (/^HTTP_|^DISCORD_/.test(code)?'Discord 요청 오류':'네트워크 연결 오류');
  return `${reason} (\`${code}\`)`;
}

export function isDirect(store,eventId,slot) {
  return store.get('SELECT delivery_mode FROM prizes WHERE event_id=? AND slot=?',eventId,slot)?.delivery_mode==='DIRECT';
}

export function productNameLabel(product,revealPrivate=false) {
  return revealPrivate&&!product.publicName?`비공개(${product.name})`:product.name;
}

export function productInfo(store,vault,event,slot,revealPrivate=false) {
  const prize=store.get('SELECT name,name_public,delivery_mode,status FROM prizes WHERE event_id=? AND slot=?',event.id,slot);
  if(!prize)return null;
  const named=Boolean(prize.name),metadata=named?vault.open(prize.name,`product-name:${event.id}:${slot}`):null;
  // 기존 암호문에는 이 설정이 없으므로 수령 뒤에도 비공개를 유지합니다.
  const revealAfterDelivery=metadata?.revealAfterDelivery===true;
  const publicName=Boolean(prize.name_public)||(revealAfterDelivery&&prize.status==='DELIVERED');
  const name=!publicName&&!revealPrivate?'비공개 상품':named?metadata.text:event.status==='DRAFT'?'상품명 미입력':event.title;
  return {slot,name,named,publicName,revealAfterDelivery,direct:prize.delivery_mode==='DIRECT'};
}

export function deliverySummary(store,eventId) {
  const slots=store.all('SELECT slot,delivery_mode FROM prizes WHERE event_id=? ORDER BY slot',eventId);
  const directSlots=slots.filter(p=>p.delivery_mode==='DIRECT').map(p=>p.slot),digitalSlots=slots.filter(p=>p.delivery_mode!=='DIRECT').map(p=>p.slot);
  return {directSlots,digitalSlots,total:slots.length,label:[directSlots.length?`실물·직접 전달 ${directSlots.length}개`:'',digitalSlots.length?`디지털 자동 전달 ${digitalSlots.length}개`:''].filter(Boolean).join(' · ')};
}
