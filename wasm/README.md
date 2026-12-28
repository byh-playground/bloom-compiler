# WASM 백엔드

[빌드 API](build.cjs)는 JS 소스 또는 IR을 받아 Rust 소스, WASM, ES 모듈 어댑터와 manifest를 별도 출력 디렉터리에 생성합니다. Node.js 24, stable Rust, rustfmt, wasm32-unknown-unknown 타깃을 사용합니다.

```sh
npm ci --ignore-scripts
rustup target add wasm32-unknown-unknown
rustup component add rustfmt
npm run verify:portable
```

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

| 옵션                | 의미                                                                 |
| ------------------- | -------------------------------------------------------------------- |
| outputs             | Float32Array에 연속 기록하고 개수를 반환하는 메서드별 개체당 원소 수 |
| arrays              | 독립적인 고정 길이 수치 배열 이름. WASM에서 Float64로 보관           |
| stacks              | 풀 용량 이하의 i32 인덱스 스택 이름                                  |
| host                | JS에서 실행할 입력 메서드. 공유 스칼라와 내보낸 메서드만 접근        |
| constructorDefaults | 어댑터에서 생략된 생성자 인수에 적용할 기본값. null은 그대로 생략    |
| integers            | 사용자가 i32 범위를 보증하는 소유자 필드                             |

[분석기](abi.cjs)가 소유자 상태, 메서드 호출 규약과 반환형을 구합니다. [생성기](emit.cjs)는 공통 IR의 슬롯 생성·삭제, 필드 및 참조를 사용합니다. 정밀도가 불명확한 숫자 쓰기와 증감이 있으면 해당 열에 f64를 사용합니다. [런타임](runtime.rs.in)은 생존 비트, 열, 배열, 스택과 출력 메모리를 할당합니다. 원본 생성자는 JS에서 한 번 실행하며 초기값을 표현할 수 없으면 JS 인스턴스를 반환합니다. 한 인스턴스가 한 월드를 소유합니다.

## ES 모듈의 정적 숫자 메서드

```js
const { build } = require('./wasm/build.cjs');
const result = build(source, 'dist/batch', { className: 'Physics', kernels: ['height'] });
```

`static height(time, gravity = 9.8)`처럼 입력과 결과가 숫자인 메서드를 선택합니다. 생성된 `createPhysics(module, capacity, 2)`의 `buffers`에 입력과 출력용 Float64Array 두 개가 준비됩니다. `api.height(output, input)`에 외부 배열을 넘기면 복사하며 해당 인스턴스의 버퍼를 넘기면 직접 읽고 씁니다. 숫자를 넘기면 모든 행에 같은 값을 적용합니다. 호출 시점에 불변인 숫자 정적 필드만 상수로 사용합니다. 선택하지 않은 모듈 코드나 import를 빌드 중 실행하지 않습니다.

## 적용 범위

검증 대상은 신뢰하는 수치 시뮬레이션입니다. 숫자와 불리언, 구조화된 조건과 for 루프, 일부 Math 연산, 열 기반 접근을 지원합니다. 슬롯·배열 인덱스는 i32 범위의 정수여야 합니다. 동적 용량 확장, 삭제 후 참조 사용, 외부 객체로의 참조 유출, 런타임 타입 변경, 임의의 콜백과 비동기 코드는 지원 범위 밖입니다. 선택적 숫자 읽기와 배열 범위 밖 읽기는 NaN으로 처리하므로 undefined 자체를 관찰하는 코드는 제외합니다. 논리식은 참거짓 판정에만 사용합니다. 출력 개수와 폭은 할당한 용량을 넘을 수 없습니다.

지원하지 않는 구문을 감지하면 빌드를 중단합니다. 모든 JS 의미 차이를 정적으로 검출하지는 못합니다. 적용 전 원본과 같은 입력으로 대조하고 검증한 진입점에만 모듈을 전달하세요. 실행 중 상태를 다른 엔진으로 이전하지 않습니다.

[비교 실험과 재현 방법](../docs/portable.md)
