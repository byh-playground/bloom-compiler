# 슬라임 WASM 백엔드

[일반 클래스 예제](../examples/slime.js)의 Unit 메서드 4개와 Battle 메서드 12개를 Rust로 생성해 WebAssembly로 빌드합니다. `npm run build:both`로 JS와 같은 ProgramIR 인스턴스를 사용하거나 단독으로 빌드합니다. 기본 JS 빌드에는 Rust가 필요 없습니다.

## 빌드 및 검증

저장소 루트에서 Node.js 24, rustup과 stable Rust를 사용합니다.

```sh
npm ci
rustup target add wasm32-unknown-unknown
rustup component add rustfmt
node wasm/build.cjs
node wasm/test.cjs --large
node --expose-gc wasm/bench.cjs
```

- 빌드는 `dist/wasm/`에 `slime.rs`, `slime.wasm`, `slime.mjs`, `manifest.json`을 생성합니다. 지원하지 않는 구문을 발견하면 이전 빌드의 실행 파일을 제거한 상태로 실패합니다.
- 검증은 1천 개체의 원본과 속도·분열 조건을 바꾼 예제를 각각 320틱 실행합니다. `--large`는 양 진영 합계 10만 개체를 추가합니다. 매 틱 스냅샷 바이트, 집계, 빈 슬롯 순서를 비교합니다. 유닛 필드와 격자는 소규모에서 매 틱, 대규모에서 40틱 간격과 마지막 틱에 확인합니다.
- 벤치마크는 1만 개체로 200틱 예열 후 10만 개체로 320틱씩 JS 원본과 WASM을 각각 3회 실행합니다. 시간은 입력부터 스냅샷 작성까지의 ms입니다. 모듈 컴파일, 초기화, 렌더링과 Worker 전송 비용은 제외합니다.

## 브라우저 또는 모듈 워커에서 실행

같은 빌드에서 생성한 두 파일을 함께 배포합니다. 다음 코드는 해당 폴더에 놓은 모듈 기준입니다.

```js
import { createBattle } from './slime.mjs';

const response = await fetch(new URL('./slime.wasm', import.meta.url));
if (!response.ok) throw new Error('슬라임 WASM 로드 실패');
const module = await WebAssembly.compile(await response.arrayBuffer());
const battle = createBattle(module, 50000);
const frame = battle.out ?? new Float32Array(battle.cap * 6);
battle.input('move', [0, 1]);
battle.step();
const size = battle.pack(frame);
const visible = frame.subarray(0, size * 6);
```

`battle.out`은 WASM 메모리를 보는 뷰이며 다음 pack에서 덮어씁니다. 외부 버퍼에 기록할 때는 `pack(frame)`에 별도 Float32Array를 넘깁니다. 한 인스턴스는 한 전투만 소유합니다.

## 적용 경계

- 이 백엔드는 저장소의 신뢰된 슬라임 예제 전용입니다. 임의의 클래스에 대한 안전한 변환 판정은 제공하지 않습니다. 생성자는 JS에서 실행하며 생성된 어댑터에만 슬롯 접근자를 추가합니다. 초기 상태를 한 번 복사한 뒤 입력, 탐색, 전투, 스냅샷 작성을 WASM에서 실행합니다. 분열 시 sin과 cos는 JS Math를 호출합니다.
- 두 진영이 있는 양의 정수 n, stage 0, 연구 [0, 0, 0], kind 0에 특수화했습니다. 모듈 자리에 null을 전달하거나 다른 모드를 선택하면 원본 JS로 시작합니다. 실행 중인 전투를 다른 엔진으로 이관하지 않습니다.
- [생성기](emit.cjs)는 공통 IR에서 필드 저장 타입과 초기값, 메서드 연산과 원본 AST를 읽습니다. 호출 규약과 일부 지역 변수 타입은 명시적으로 지정합니다. JS의 동적 열 확장은 지원하지 않습니다. 삭제한 슬롯은 kind 0으로 식별하고 재사용 시 모든 필드를 초기화합니다. 개체 참조가 외부로 유출되지 않으며 정수 연산이 i32 범위에 머무는 예제를 전제합니다. JS 변환 결과나 전체 소스 해시에 의존하지 않습니다.
- [런타임](runtime.rs.in)은 열별 배열 할당과 메모리 접근을 담당합니다. [호스트](host.cjs)는 생성자와 입출력을 연결합니다. 게임 규칙을 변경할 때는 원본과의 동등성 검증을 다시 실행합니다.
