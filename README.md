# ticet_auto_click

필요할 때 PC에서 직접 실행하는 **29CM·CGV 티켓 예매 준비 도구**입니다. CGV는 조건에 맞는 좌석을 선택하고 결제 직전에서 멈춥니다. 29CM는 기존 조회·대기열·좌석 선점·주문 처리 기능을 유지하며 결제 승인은 실행하지 않습니다.

용산 IMAX 오픈 알림 서비스는 별도 저장소 [ticket_notice](https://github.com/buyoung0q/ticket_notice)에서 운영합니다. 두 프로젝트는 독립적으로 설치되며 서버나 설정 파일을 공유할 필요가 없습니다.

## 설치

Node.js 22 이상과 설치된 Chrome이 필요합니다.

```powershell
npm ci
Copy-Item .env.example .env
npm test
```

macOS/Linux에서는 `cp .env.example .env`를 사용합니다. CGV 브라우저는 항상 화면이 있는 상태로 실행됩니다. Discord 설정은 필요하지 않습니다.

## CGV 실행

```powershell
npm run cgv -- login
npm run cgv -- inspect
npm run cgv -- plan
npm run cgv -- prepare --execute
```

- `login`: 별도 Chrome에서 직접 로그인하고 터미널 Enter로 종료합니다. 기존 Chrome이나 Codex 브라우저의 로그인 상태와는 별도입니다.
- `inspect`: 공개 상영표를 조회해 `runtime/cgv/latest-scan.json`에 저장합니다.
- `plan`: 원하는 회차의 실제 좌석표를 조회합니다. 좌석 선택은 하지 않습니다.
- `prepare --execute`: 조건에 맞는 좌석을 선택하고 가격을 검증한 뒤 브라우저를 유지합니다. 결제는 직접 진행합니다. 터미널 Enter를 누르면 브라우저가 닫힙니다.
- `wait --execute`: 직접 실행한 동안 조건을 반복 확인하고, 한 번 좌석 준비에 성공하면 멈춥니다. 감시 서버나 Discord에 의존하지 않습니다.
- `status`: 로컬 좌석 준비 기록을 확인합니다.

```powershell
npm run cgv -- wait --execute
npm run cgv -- status
```

`examples/cgv-booking.json`에서 조건을 변경합니다. 현재 예제는 용산 IMAX, 듄-파트 3, 날짜 무관, 시작 18시 미만, 일반 2명, G/H/I열 19~26 내 연속 2석, 합계 60,000원 이하입니다. `browser.pollSeconds`는 로컬 대기 중 전체 조회 후 기다리는 시간입니다. `--config <json>`으로 다른 설정 파일을 지정할 수 있습니다.

좌석 선택 결과가 불명확하면 기록을 남기고 중단합니다. `prepare.private.json`을 자동 삭제하거나 불명확한 선택을 반복하지 않습니다. `SEATS_SELECTED_PAYMENT_PENDING`은 화면의 좌석과 금액을 검증했다는 뜻이며 서버 선점·주문 생성·구매 성공을 보장하지 않습니다. 가격은 선택 후 확인되므로 예산을 초과한 경우 수동 확인을 위해 멈춥니다.

## 29CM 실행

```powershell
npm run 29cm -- help
npm run 29cm -- inspect --curl runtime/session-curl.txt --item <상품ID> --turn <회차ID>
npm run 29cm -- plan --curl runtime/session-curl.txt --config examples/29cm-practice-preferences.json
npm run 29cm -- prepare --curl runtime/session-curl.txt --config examples/29cm-practice-preferences.json --execute
```

cURL 파일은 정상 로그인한 본인 세션으로 준비하며 실행하지 않고 파싱합니다. 실제 실행 전 예제의 회차·좌석·수량·예산을 본인 조건으로 바꾸세요. 상세 내용은 [29CM 실행 안내](docs/29CM-RUNBOOK.md), [구역형 공연 안내](docs/BLACKCOMBAT-READINESS.md)를 참조하세요.

## 검증과 저장 정보

- 분리 후 자동 테스트 74개 통과: 예매 조건, 금액 제한, 불명확한 선택 중단, 로컬 대기, 저장·잠금, 29CM 회차/구역 처리.
- 원본 CGV 구현에서 정상 Chrome으로 32일 달력의 활성 날짜와 IMAX 52개 회차를 실조회했습니다. 분리 후 실제 좌석 선택·결제는 실행하지 않았습니다.
- 직접 HTTP/headless CGV 접근은 이 환경에서 제한됐습니다. 차단·보안 확인이 발생하면 중단하고 정상 브라우저에서 확인합니다.
- `.env`, `runtime/`, 쿠키, 로그인 프로필, cURL 캡처, 주문 기록은 Git 제외입니다. 원본 프로젝트의 로그인 상태나 실행 기록은 자동 복사하지 않습니다.
- CGV와 29CM의 예매 성공은 좌석 경쟁과 세션 상태에 따라 달라집니다. 프로그램은 결제 승인·취소·환불을 실행하지 않습니다.

원본 출처와 라이선스는 [NOTICE.md](NOTICE.md), [LICENSE](LICENSE)를 참조하세요.
