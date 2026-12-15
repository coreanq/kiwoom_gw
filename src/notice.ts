/**
 * 책임 고지·개인정보 안내 문구와 고지 버전.
 * 고지를 바꾸면 NOTICE_VERSION 을 올린다 (사용자에게 저장된 동의 버전과 비교).
 */

export const NOTICE_VERSION = '2026-12-13';

/** 이 NOTICE_VERSION 이 효력을 갖기 시작한 때. 버전을 올릴 때 함께 바꾼다 (14일 유예는 여기서부터 센다) */
export const NOTICE_CHANGED_AT = Date.parse('2026-12-13T00:00:00+09:00');

/** 신청·키 입력 화면에서 항목마다 체크받는 책임 고지 (폼 이름은 notice_<id>) */
export const NOTICE_ITEMS: { id: string; text: string }[] = [
  { id: 'unaffiliated', text: '이 서버는 키움증권과 관계없는 개인이 운영합니다.' },
  {
    id: 'terms',
    text: '키움증권의 약관과 공지(개인 투자·매매 목적으로만 사용, 제3자 제공·정보 가공 서비스 금지)를 지키는 것과, 이 서버에 키를 맡겨도 되는지 판단하는 것은 본인 몫입니다.',
  },
  {
    id: 'transit',
    text: '요청마다 키움 앱 키와 시크릿 키가 이 서버와 Cloudflare 를 거쳐 키움으로 갑니다. 키 원문은 저장하지 않지만, 앱 키의 지문(SHA-256 해시)은 저장하고(같은 키를 다른 사용자가 쓰지 못하게 하고 등록한 키와 다른 키를 막는 데 씀, 시크릿 키는 들어가지 않음), 키움 접근 토큰은 만료될 때까지 서버 메모리에 둡니다.',
  },
  { id: 'liability', text: '이 서버를 쓰다 생긴 모든 손실과 오류는 본인 책임입니다. 이 서버는 투자 조언을 하지 않습니다.' },
  { id: 'change', text: '이 서버는 예고 없이 바뀌거나 중단될 수 있고, 사용이 정지될 수 있습니다.' },
  { id: 'mock-first', text: '실전투자 전에 모의투자로 먼저 시험합니다.' },
];

export const AGE_TEXT = '만 19세 이상입니다.';

export const PRIVACY_CONSENT_TEXT = '개인정보 수집·이용과 국외 이전(Cloudflare, 미국)에 동의합니다.';

/** /privacy 에 보여 줄 항목. 문의처는 설정(OPERATOR_CONTACT)에서 따로 붙인다 */
export const PRIVACY_ITEMS: { title: string; text: string }[] = [
  {
    title: '수집하는 정보',
    text: '메일 주소, 이름, 증권사, 희망 모드·기능, 신청 사유, 동의 기록(고지 버전·시각), 키움 앱 키의 지문(SHA-256 해시, 키 원문과 시크릿 키는 저장하지 않음) 또는 토스증권을 쓰는 경우 client_id 의 지문(SHA-256 해시, client_id 원문과 client_secret 은 저장하지 않음), 최근 사용 시각, 주문 기록, 접속 IP(신청 횟수 제한에만 쓰고 메모리에서 하루만 둠), Turnstile(자동 입력 방지)이 보는 기기 신호.',
  },
  {
    title: '처리 위탁·국외 이전',
    text: 'Cloudflare(미국): 서버 연결, 메일 발송, 자동 입력 방지 확인.',
  },
  {
    title: '보유 기간',
    text: '메일로 확인하지 않은 신청은 24시간, 30일 동안 처리되지 않은 신청은 자동 거절과 함께 삭제, 거절·취소된 신청은 바로 삭제합니다. 사용자 정보는 삭제를 요청할 때까지, 주문 기록은 1년 동안 두고 지난 것은 서버가 지웁니다.',
  },
  {
    title: '권리',
    text: '신청 취소: /recover 에 신청한 메일 주소를 넣으면 취소 링크를 보냅니다. 사용 중단·삭제 요청: 사용 중인 사용자는 /recover 에서 "사용 중단·삭제 요청"을 고르면 메일로 링크를 받고, 그 링크에서 확인하면 바로 사용이 멈춥니다. 삭제는 운영자가 처리합니다. 승인됐지만 아직 키를 넣지 않은 경우와 그 밖의 요청은 아래 문의처로 보내 주세요.',
  },
];

/** 지금 고지 판(NOTICE_VERSION)에 받은 동의인가. 초대·재발급 화면은 이런 사용자에게 동의를 다시 받지 않는다 */
export function consentIsCurrent(consent: { version: string } | null): boolean {
  return consent !== null && consent.version === NOTICE_VERSION;
}
