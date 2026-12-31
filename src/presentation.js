export const statuses=Object.freeze({
  DRAFT:'초안', PENDING:'승인 대기', STARTING:'승인 완료 · 게시 대기', RUNNING:'참여 진행 중',
  DRAWN:'추첨 완료 · 수령 진행 중', COMPLETED:'이벤트 종료', CANCELLED:'취소', REJECTED:'신청 반려',
  ANNOUNCING:'당첨 안내 게시 대기', CLAIMABLE:'수령 대기', SUBMITTING:'인증 제출 중',
  UPLOADING:'인증 파일 처리 중', REVIEW:'인증 검수 대기', READY:'자동 전달 대기',
  PREPARING:'전달 준비 중', SENDING:'전달 중', DELIVERED:'전달 처리 완료', EXPIRED:'당첨 종료',
  DENIED:'당첨 종료', DELIVERY_FAILED:'DM 전송 실패', DELIVERY_UNKNOWN:'전송 결과 확인 필요',
});

export const deliveryStatus=direct=>direct?'실물 연락 안내 완료':'디지털 지급 완료';
export const statusLabel=(status,direct)=>status==='DELIVERED'&&typeof direct==='boolean'?deliveryStatus(direct):statuses[status]||status;

export const messageColors=Object.freeze({active:0x57f287,pending:0xfee75c,ended:0x949ba4,error:0xed4245,info:0x5865f2});
export function eventColor(status){
  if(['COMPLETED','CANCELLED','EXPIRED'].includes(status))return messageColors.ended;
  if(['REJECTED','DENIED','DELIVERY_FAILED'].includes(status))return messageColors.error;
  if(['PENDING','STARTING','REVIEW','SUBMITTING','DELIVERY_UNKNOWN'].includes(status))return messageColors.pending;
  if(['RUNNING','DELIVERED','CLAIMABLE'].includes(status))return messageColors.active;
  return messageColors.info;
}

export const stageTitle=(step,total,label)=>`${step}/${total} · ${label}`;
