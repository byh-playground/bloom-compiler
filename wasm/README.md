# WASM 백엔드

[빌드 API](build.cjs)는 JS 소스 또는 IR을 받아 Rust 소스, WASM, ES 모듈 어댑터와 manifest를 별도 출력 디렉터리에 생성합니다. Node.js 24, stable Rust, rustfmt, wasm32-unknown-unknown 타깃을 사용합니다.

```sh
npm ci --ignore-scripts
rustup target add wasm32-unknown-unknown
rustup component add rustfmt
npm run verify:portable
```

[주석 지정](../docs/opt-in.md)이 먼저입니다. `build`는 진입점 주석이 없는 소스에 대해 원문을 어댑터 경로에 복사하고 `module: null`을 반환합니다. 기존 출력 경로의 낡은 WASM은 삭제합니다. 주석이 잘못됐거나 변환을 지원하지 않으면 명시적 WASM 빌드는 진단 오류를 냅니다.

## 고정 크기 객체 풀

```js
const { build } = require('./wasm/build.cjs');
const { compile, ProgramIR } = require('./compiler.cjs');
const source = require('node:fs').readFileSync('examples/orbit.js', 'utf8');
const ir = new ProgramIR(source);
const js = compile(ir);
const wasm = build(ir, 'dist/orbit', { outputs: { draw: 3 } });
```

`dist/orbit/game.mjs`가 내보내는 `createOrbit(module, size)`에 WebAssembly.Module과 생성자 인수를 전달합니다. `null` 모듈이면 원본 JS로 실행합니다. 옵션은 게임의 입출력과 데이터 경계를 기술합니다.

| 옵션                | 의미                                                                                  |
| ------------------- | ------------------------------------------------------------------------------------- |
| outputs             | Float32Array에 연속 기록하고 개수를 반환하는 메서드별 개체당 원소 수                  |
| arrays              | 고정 길이 수치 배열 이름. [TypedArray와 공유 뷰](../docs/array-memory.md)는 자동 추론 |
| stacks              | 풀 용량 이하의 i32 인덱스 스택 이름                                                   |
| host                | JS에서 실행할 입력 메서드. 공유 스칼라와 내보낸 메서드만 접근                         |
| constructorDefaults | 어댑터에서 생략된 생성자 인수에 적용할 기본값. null은 그대로 생략                     |
| integers            | 사용자가 i32 범위를 보증하는 소유자 필드                                              |

[분석기](abi.cjs)가 소유자 상태, 메서드 호출 규약과 반환형을 구합니다. [생성기](emit.cjs)는 공통 IR의 슬롯 생성·삭제, 필드 및 참조를 사용합니다. 범위를 증명할 수 없는 수치 열은 f64를 사용합니다. [런타임](runtime.rs.in)은 생존 비트, 열, 배열, 스택과 출력 메모리를 할당합니다. 원본 생성자는 JS에서 한 번 실행하며 초기값을 표현할 수 없으면 JS 인스턴스를 반환합니다. 한 인스턴스가 한 월드를 소유합니다.

## ES 모듈의 정적 숫자 메서드

```js
const { build } = require('./wasm/build.cjs');
const source = `export class Physics {
    /** @bloom optimize */
    static height(time, gravity = 9.8) { return gravity * time * time / 2 }
}`;
const result = build(source, 'dist/batch');
```

`static height(time, gravity = 9.8)`처럼 입력과 결과가 숫자인 메서드를 선택합니다. 생성된 `createPhysics(module, capacity, 2)`의 `buffers`에 입력과 출력용 Float64Array 두 개가 준비됩니다. `api.height(output, input)`에 외부 배열을 넘기면 복사하며 해당 인스턴스의 버퍼를 넘기면 직접 읽고 씁니다. 숫자를 넘기면 모든 행에 같은 값을 적용합니다. 호출 시점에 불변인 숫자 정적 필드만 상수로 사용합니다. 선택하지 않은 모듈 코드나 import를 빌드 중 실행하지 않습니다.

## 정밀도와 수명 분석

두 패스는 기본으로 활성화됩니다. `build(source, dir, { precision: false, lifetime: false })`로 각각 제어할 수 있습니다. [분석기](specialize.cjs)의 결과를 manifest의 `passes`에서 확인합니다.

- `precision`은 모든 쓰기, 내부 호출 인수와 감소 직전의 조건을 검사합니다. 범위를 증명한 정수는 바이트로 저장하고 인덱스 연산은 i32로 유지합니다. 0에서도 감소할 수 있는 필드는 f64를 유지합니다.
- `lifetime`은 배열 수를 고정하고, 출력 위치와 역순 순회 인덱스를 분석합니다. 선택적 읽기가 있는 열은 슬롯을 지울 때 비웁니다. 0과 빈 슬롯이 같은 결과를 내는 조건에서만 바이트 열의 0으로 검사를 대신합니다. 다른 경우에는 생존 배열을 조회합니다. Rust의 배열 경계 검사는 유지합니다.

게임별 선언은 [실험 설정](../lab/slime.cjs)에 둡니다. `entryPoints`는 외부 호출을 허용하는 메서드입니다. 설정하면 이 목록과 JS에 남긴 host 메서드만 외부에서 사용합니다. 나머지는 내부 호출 분석 대상입니다. 생략하면 기존 내보내기 규칙을 사용합니다.

`indexArrays: true`는 독립된 수치 배열을 부호 있는 32비트 정수 배열로 선언합니다. TypedArray 선언이 추론되면 뷰별 타입이 우선하며 월드 전체의 i32 배열 최적화는 끕니다. `indexFields`와 `indexState`는 각각 엔티티와 소유자의 정수 필드 목록입니다. 이 선언은 개발자가 보증하는 입력 조건입니다. 초기값을 그대로 옮길 수 없으면 원본 JS를 사용합니다. 실행 중 쓰기, 반복문의 경계·증분·중간 계산까지 i32 범위를 지켜야 합니다. 실행 중 자동 확장은 제공하지 않습니다. 정수 조건을 보장할 수 없으면 해당 옵션을 생략하세요.

## 실행 엔진 자동 선택

[선택 API](select.cjs)는 검증용 입력으로 두 엔진을 번갈아 실행합니다. 기본 기준은 중앙값 5% 초과 개선입니다. 비교 중 WASM에서 예외가 나거나 결과가 다르면 JS를 선택합니다. 실제 플레이 중에는 두 경로를 중복 실행하지 않습니다.

- 독립적인 순수 수치 메서드는 생성된 어댑터의 `createJS(Owner)`와 WASM 배치 API를 `selectBatches(js, wasm, fixtures)`에 전달합니다. 각 메서드의 `{ length, inputs }`로 측정합니다. 반환한 `api`에 엔진을 메서드별로 고정합니다. [실제 사용 예](../lab/pinmori.cjs)
- 상태를 공유하는 메서드는 `selectWorld({ js, wasm }, replay)`에서 두 팩터리로 별도의 테스트 월드를 생성합니다. `replay(world, tick, measure)`에서 `measure(name, fn)`으로 시간을 잴 메서드를 감싸고 해당 틱의 출력과 카운터를 반환합니다. 숫자, 배열, TypedArray로 비교하세요. 반환한 `report.methods`는 개별 측정 결과이며 `create()`는 전체 틱 시간이 유리한 엔진으로 새 월드를 생성합니다. [실제 사용 예](../lab/passes.cjs)

생성된 모듈에서 `executionPlan`을 가져와 선택기의 마지막 인수에 전달하면 기기별 측정 결과를 재사용합니다. 생략하면 기존처럼 매번 전체 측정을 수행합니다.

```js
const config = { plan: executionPlan, size: unitCount, variant: mode };
const { create, report } = selectWorld(factories, replay, config);
const world = create();
```

배치는 `selectBatches(js, wasm, fixtures, { plan: executionPlan, variant: mode })`로 호출하며 길이는 각 fixture에서 읽습니다. `report.source` 또는 배치별 `report[name].source`는 `measurement`나 `cache`입니다. `prediction`은 상대 비용 추정치이며 `js`와 `wasm`이 실측 중앙값(ms)입니다.

- 브라우저는 같은 출처의 localStorage, 미지원 환경은 프로세스 메모리를 사용합니다. Node 재시작 후에도 쓰려면 `storage: require('./wasm/file-cache.cjs').fileCache(localDir)`로 기기별 로컬 폴더를 지정합니다. 기기 간에 디렉터리를 공유하지 마세요.
- 같은 규모라도 리플레이나 입력 분포, 호스트 JS 구현이 다르면 `variant`를 구분하세요. `device`로 실행 환경을 추가 구분할 수 있습니다. `refresh: true`는 다시 측정하고 `ttl`은 유효 기간(ms, 기본 14일)입니다. 0은 읽기와 저장을 끕니다.
- `windows: false`와 `indexFlow: false` 빌드 옵션으로 각각 [직사각형 탐색 최적화](../docs/wasm-semantics.md)와 정수 전파를 끌 수 있습니다. 정수 배열을 선언한 경우에만 적용합니다. 주소식은 저장과 인덱싱에만 쓰이고 중간값까지 i32 계약을 지키는 경우를 대상으로 합니다.

[예측식, 벤치마크와 한계](../docs/startup.md)

자동 선택은 명시적으로 호출하는 초기화 단계입니다. 사용자 조작이나 외부 효과가 없는 별도 리플레이를 사용합니다.

## 적용 범위

검증 대상은 신뢰하는 수치 시뮬레이션입니다. 숫자와 불리언, 구조화된 조건과 for 루프, 일부 Math 연산, 열 기반 접근을 지원합니다. 슬롯·배열 인덱스는 i32 범위의 정수여야 합니다. 동적 용량 확장, 삭제 후 참조 사용, 외부 객체로의 참조 유출, 런타임 타입 변경, 임의의 콜백과 비동기 코드는 지원 범위 밖입니다. 선택적 숫자 읽기와 배열 범위 밖 읽기는 수식 안에서 NaN으로 처리합니다. 뷰를 직접 읽어 반환하는 공개 메서드는 범위 이탈 시 undefined를 반환합니다. 그 외 undefined 자체를 관찰하는 코드는 제외합니다. 논리식은 참거짓 판정에만 사용합니다. 출력 개수와 폭은 할당한 용량을 넘을 수 없습니다.

지원하지 않는 구문을 감지하면 빌드를 중단합니다. 모든 JS 의미 차이를 정적으로 검출하지는 못합니다. 적용 전 원본과 같은 입력으로 대조하고 검증한 진입점에만 모듈을 전달하세요. 실행 중 상태를 다른 엔진으로 이전하지 않습니다.

[최적화별 측정](../docs/passes.md) · [이전 범용판 비교](../docs/portable.md)
