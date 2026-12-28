# v0.10 WASM 계약 주석

[슬라임](../examples/slime.js)과 [Orbit](../examples/orbit.js)의 빌드 호출은 같습니다.

```js
const { compile, ProgramIR } = require('./compiler.cjs');
const { build } = require('./wasm/build.cjs');
const source = require('node:fs').readFileSync('examples/slime.js', 'utf8');
const ir = new ProgramIR(source);
const js = compile(ir);
const wasm = build(ir, 'dist/game');
```

WASM만 만들 때는 `build(source, 'dist/game')`으로 충분합니다. 실행 시 생성된 팩터리에 모듈과 생성자 인수를 넘깁니다. 자동 엔진 선택에는 검증용 리플레이가 필요합니다.

## 직접 지정하는 것

[진입점](opt-in.md)은 계속 `@bloom optimize`로만 선택합니다. 아래 계약은 JSDoc 한 줄씩 대상 바로 위에 둡니다.

| 주석                                             | 위치                                     | 슬라임 적용 대상                                                    |
| ------------------------------------------------ | ---------------------------------------- | ------------------------------------------------------------------- |
| `/** @bloom i32 */`                              | 엔티티 필드 또는 생성자·host의 직접 대입 | targetId, partnerId, cellId와 tick, count, gw, cap, st, mt          |
| `/** @bloom array i32 */`                        | 생성자의 배열 대입                       | tech, a/e/food 초기화 루프, next, guard, front, queue               |
| `/** @bloom stack i32 */`                        | 생성자의 스택 대입                       | free                                                                |
| `/** @bloom defaults [null, 0, [0, 0, 0], 0] */` | 생성자                                   | 어댑터 인수 생략 또는 undefined 전달 시 적용. null 자리는 그대로 둠 |
| `/** @bloom host */`                             | JS에 남길 입력 메서드                    | input                                                               |
| `/** @bloom output f32 */`                       | optimize 주석 바로 위                    | pack                                                                |

[공통 IR](../ir.cjs)의 contracts와 manifest의 abi에서 선언 및 출력 폭·상한을 확인할 수 있습니다. 기본값은 매번 복제합니다. 정수 배열과 스택은 서로 독립적이어야 합니다. 일반 수치 배열에는 `array f64`도 쓸 수 있습니다. 한 월드에서 전용 i32 배열 경로와 f64 배열 또는 자동 추론한 TypedArray 뷰를 섞으면 빌드를 거절합니다. 계약이 있는 소스에 이전 ABI 옵션을 덧붙일 수 없습니다. 계약 주석이 없는 기존 소스에는 호환 옵션이 남아 있습니다.

## 자동으로 판정하는 것

- TypedArray와 공유 뷰는 [기존 메모리 분석](array-memory.md)을 사용합니다. 일반 배열의 0 초기화로 정수 범위를 가정하지 않습니다. 여러 배열의 키는 문자열 리터럴 목록을 직접 순회하며 같은 키에 대입할 때만 읽습니다.
- 출력은 0에서 시작하는 커서, 단일 정방향 또는 역방향 루프, 끝에 연속된 쓰기, 같은 커서를 쓰기 횟수로 나눈 반환식을 확인합니다. 슬라임은 6개, Orbit은 3개입니다. 폭이 불명확하거나 상한이 소유자 필드가 아니면 거절합니다. 호출 시 풀 용량을 초과하면 RangeError가 발생합니다.
- 호스트에서 공유 상태와 내보낸 메서드는 this로 직접 접근합니다. 별칭과 구조 분해는 거절합니다. 유효하지 않은 초기 정수나 희소 배열은 원본 JS로 실행합니다. 실행 중 내부 쓰기, 인덱스 범위와 스택 용량은 개발자가 보장합니다. [검사 코드](../lab/inline.cjs)

## 슬라임 실측

기준은 v0.9 `8e06a8a`입니다. Node 24.24.0, Rust 1.101.0, Linux x86-64에서 10만 개체로 320틱을 3회 재생했습니다. 같은 프로세스에서 실행 순서를 순환하고 매회 처음 30틱을 시간 집계에서 뺐습니다. 표는 입력 처리, step, pack의 합계입니다. 렌더링과 빌드 시간은 제외했습니다.

| 경로        | 중앙값(ms) | P95(ms) |
| ----------- | ---------: | ------: |
| 원본 클래스 |     28.682 |  47.240 |
| v0.9 JS     |     13.228 |  24.224 |
| v0.10 JS    |     13.105 |  23.158 |
| v0.9 WASM   |      5.304 |   8.678 |
| v0.10 WASM  |      5.275 |   8.803 |

960틱 모두 출력 개수와 유효 바이트, tick·ally·enemy·count·kills, 반환 슬롯 목록이 일치했습니다. 추가된 19줄은 모두 주석입니다. 생성 JS는 주석 제거 후 일치했습니다. 처음에 선언순으로 배열을 배치했을 때 WASM 중앙값은 4.628→4.789ms였습니다. 같은 길이에서 파생된 배열을 묶고 외부 인수를 뒤에 배치해 최종 WASM 바이너리가 기존과 같아졌습니다. 측정별 부하 차이가 있으며 중앙값 차이로 속도 개선을 주장하지 않습니다.

```sh
git worktree add --detach ../v09 8e06a8a
npm ci --ignore-scripts --prefix ../v09
npm ci --ignore-scripts
BLOOM_BASELINE=../v09 npm run bench:opt-in
npm run check
npm run verify:portable
npm run verify:passes
```
