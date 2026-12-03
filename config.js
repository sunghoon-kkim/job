/**
 * 대시보드 연동 설정
 * ------------------------------------------------------------------
 * 1) backend/Code.gs를 Google Apps Script에 붙여넣고 setup()을 실행한 뒤
 * 2) [배포] ▸ [새 배포] ▸ 유형 '웹 앱' (실행: 나, 액세스: 모든 사용자)로 배포하면
 *    https://script.google.com/macros/s/XXXXXXXX/exec 형태의 '웹앱 URL'이 나옵니다.
 * 3) 그 URL을 아래 API_URL 따옴표 안에 붙여넣고 커밋하면 바로 연동됩니다.
 *
 * - 비워 두면 샘플 데이터로 동작하는 '데모 모드'로 열립니다.
 * - API_TOKEN(스크립트 속성)은 여기에 적지 마세요. 공개 저장소에 노출됩니다.
 *   대시보드의 [⚙ 조건 설정 ▸ 연결] 탭에 한 번 입력하면 이 브라우저에만 저장됩니다.
 */
window.APP_CONFIG = {
  API_URL: 'https://script.google.com/macros/s/AKfycbzISSPfBljzL6yWTujjEHFzZWN1a2AdeBSN3M64OTM-4X0kpQYbvCkJi_ywfRdh9dB-sg/exec',

  // 대시보드를 열어 둔 동안 자동 새로고침 간격(분). 0이면 끔
  AUTO_REFRESH_MIN: 30,
};
