# BLOOM Compiler

개발자가 주석으로 최적화할 메서드를 고릅니다. BLOOM은 지정된 메서드와 그 의존성에만 변환을 시도합니다. 주석이 없는 소스는 그대로 실행됩니다.

```js
/** @bloom entity */
class Unit {
    x = 0;
}

class World {
    #slots;
    #at(i) {
        return this.#slots[i];
    }
    constructor() {
        this.#slots = new Array(1).fill(null);
        this.#slots[0] = new Unit();
    }
    /** @bloom optimize */
    step(i) {
        this.#at(i).x++;
    }
    inspect(i) {
        return this.#at(i).x;
    }
}
```

위 예제에서 `step`과 풀 저장에 필요한 코드는 변환할 수 있습니다. `inspect` 본문은 유지합니다. [주석 규칙과 전환 실측](docs/opt-in.md)

[v0.15 분석 구조와 비교 방법](docs/analysis-plan.md) · [WASM 계약 주석](docs/contracts.md) · [v0.14 메서드별 실측](docs/methods.md) · [v0.13 혼합 자료형과 수동 전용판 비교](docs/typed-storage.md) · [v0.12 정적 배열 접근과 실측](docs/static-arrays.md) · [슬라임 원본](examples/slime.js) · [컴파일러](compiler.cjs) · [지원 범위와 재현 방법](docs/handoff.md)

[기기별 선택과 첫 실행 실측](docs/startup.md) · [공통 IR과 검증](docs/handoff.md) · [WASM 최적화별 성능 비교](docs/passes.md) · [Rust 및 WASM 설정](wasm/README.md)

## 바로 실행하기

Node.js 24에서 실행합니다.

```sh
npm ci
npm run check
```

생성된 `dist/slime.html`을 브라우저에서 열면 수동 배열 A, 클래스 원본 P, 자동 변환 E를 같은 전투로 비교할 수 있습니다. `dist/slime.js`와 `dist/report.json`에서 실행 코드와 메서드별 판정 이유를 확인할 수 있습니다.

## 빌드에 연결하기

```js
const { compile } = require('bloom-compiler');
const { code, report } = compile(source, { enabled: true });
console.table(report.methods);
if (report.numeric) console.table(report.numeric);
```

로컬 패키지로 연결한 후 독립 스크립트 문자열을 넘깁니다. 출력은 별도 런타임 설치 없이 실행됩니다. `enabled: false`나 분석 실패 시 원문을 반환합니다.

| 빌드 판정     | 동작                                                                                                                              |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| columns       | 필드별 배열을 생성합니다. 원본 메서드가 객체를 요청하면 그때 같은 데이터를 읽고 쓰는 인스턴스를 만듭니다.                         |
| objects       | 원본 반복문이 유닛을 직접 조회하거나 생성·삭제를 변환할 수 없을 때 객체를 유지하고 안전한 메서드의 조회만 배열 접근으로 바꿉니다. |
| accessors     | 기존 배열 래퍼에서 단순한 getter와 setter 쌍을 찾아 클래스 내부 접근을 바꿉니다.                                                  |
| original 상태 | 공유 저장소의 계약을 확인하기 어렵거나 변환할 곳이 없으면 입력을 그대로 사용합니다.                                               |

현재 필드별 변환 대상은 비공개 배열 하나에 같은 클래스의 인스턴스를 저장하고 비공개 메서드로 조회하는 구조입니다. 클래스명, 필드명, 전체 파일 지문과 게임 밸런스 값에 의존하지 않습니다.

## 필드별 숫자 타입

필드별 배열 모드에서는 기본적으로 [숫자 분석](numeric.cjs)을 수행합니다. 예상 범위를 벗어난 쓰기는 해당 필드만 일반 배열로 바꿔 값을 보존합니다. `typed: false`로 숫자 변환만 끄거나 `enabled: false`로 전체 변환을 끌 수 있습니다.

## 검증 명령

- `npm run build`는 예제와 비교 HTML을 빌드합니다. `node build.cjs --off`는 JS 원문을 출력합니다.
- `npm run verify:large`는 10만 유닛의 전투를 320틱 대조합니다.
- `npm run bench`는 P·E·A의 순서를 바꿔 여섯 번 측정합니다.
- `npm run bench -- --mixed`는 스냅샷 메서드가 원본으로 남는 경우를 양쪽 순서로 측정합니다.
- `npm run bench -- --typed`는 클래스, 일반 배열, TypedArray를 같은 입력으로 비교합니다.
- `npm run paired`는 두 배열 구현의 실행 순서를 매 틱 교대합니다.
- `npm run memory`는 생성 직후 메모리 증가량을 비교합니다.
