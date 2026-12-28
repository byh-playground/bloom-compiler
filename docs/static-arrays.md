# v0.12 배열 접근의 정적 타입 확정

[계약 주석](contracts.md)과 명시된 TypedArray 생성식에서 원소 타입을 읽습니다. WASM 빌드는 선택한 메서드와 그 의존성에서 타입을 하나로 확정할 수 없는 배열 접근을 거절합니다. 주석 없는 파일의 원문 통과와 JS 빌드 정책은 유지합니다.

## 호출 지점과 접근 지점

```js
class Example {
    read(a, i) {
        return a[i];
    }

    /** @bloom optimize */
    sample(i) {
        return this.read(this.ids, i) + this.read(this.weights, i);
    }
}
```

위 코드는 풀 클래스의 메서드만 보여 줍니다. ids가 i32이고 weights가 f64라면 두 호출에서 각각 다른 read 구현을 생성합니다. 지역 별칭과 인수를 다른 헬퍼로 전달하는 경우에도 실제로 도달한 타입 조합만 생성합니다. 동일 조합은 재사용합니다. 구현 수가 늘면 코드 크기와 컴파일 비용도 늘 수 있습니다.

| 표현식                                 | WASM 빌드                                            |
| -------------------------------------- | ---------------------------------------------------- |
| `(flag ? this.a : this.b)[i]`          | 두 배열이 동일한 원소 타입과 저장 방식을 쓰면 허용   |
| `(flag ? this.ids : this.weights)[i]`  | 접근할 타입이 런타임에 결정되므로 위치와 함께 오류   |
| `flag ? this.ids[i] : this.weights[i]` | 각각 확정한 타입으로 읽은 숫자를 선택하므로 허용     |
| `this.data[i]`                         | 일반 배열에 선언이 없고 타입을 증명할 수 없으면 오류 |

[실행 예제와 오류 회귀 검사](../lab/static-arrays.cjs)에서 중첩 호출, 별칭, 타입 변경, 조건부 초기화와 잘못된 빌드의 산출물 제거를 확인합니다.

## 메모리

- `manifest.abi.dense`는 독립적인 정수 배열을 담습니다. 다른 타입을 추가해도 이 배열의 인덱스 전파와 탐색 구간 최적화를 유지합니다.
- `manifest.abi.spans`는 공유 가능한 영역의 위치, 길이와 동일성 정보를 사용합니다. [생성기](../wasm/arrays.cjs)가 고정 크기의 읽기, 쓰기, 채우기 코드를 타입별로 만듭니다. [Rust 저장소](../wasm/spans.rs.in)에 원소 타입 태그와 폭 필드는 없습니다. 혼용 시 공유 가능한 외부 i32 인수도 이 경로를 사용합니다.
- 생성자가 실제로 만든 입력은 초기화 시 선언과 대조합니다. 이때 실제 길이와 공유 관계를 확인하며 지원하지 않는 입력은 JS로 돌려보냅니다. 실행 중 배열을 읽을 때 타입을 검사하거나 다른 타입의 명령을 선택하지 않습니다.
- 고정 길이 숫자 배열을 지원합니다. 초기화에 임의의 동적 쓰기, 생성자 객체의 외부 전달, 저장소의 재할당 등이 있으면 보수적으로 거절합니다. 일반 i32 배열의 범위, 인덱스 및 용량은 개발자 계약입니다. 실제 공유 TypedArray의 범위 밖 쓰기는 무시합니다. 직접 반환과 지역 변수, 조건식, 내부 헬퍼를 통한 숫자 반환에는 범위 이탈 여부를 함께 보존합니다. 임의의 JS 값에 대한 undefined 전파는 지원하지 않습니다.

설계 참고 자료는 [Rust 타입별 코드 생성](https://rustc-dev-guide.rust-lang.org/backend/monomorph.html), [LLVM 함수 특수화](https://llvm.org/doxygen/FunctionSpecialization_8cpp_source.html), [WASM 메모리 명령](https://webassembly.github.io/spec/core/syntax/instructions.html), [ECMAScript TypedArray 쓰기](https://tc39.es/ecma262/multipage/ordinary-and-exotic-objects-behaviours.html#sec-typedarraysetelement)입니다.

## 슬라임 비교

Node 24.24.0, Rust 1.101.0, 초기 10만 개체에서 7가지 구현의 순서를 틱마다 순환했습니다. 각 320틱을 3회 실행하고 매회 첫 30틱을 시간 통계에서 제외했습니다. 단위는 입력 처리, step, pack을 합한 ms/틱입니다. 빌드, 초기화, 렌더링은 제외했습니다.

| 구현            | 중앙값 |    P95 |
| --------------- | -----: | -----: |
| 원본 JS         | 36.500 | 61.150 |
| v0.11 JS        | 16.253 | 28.586 |
| v0.12 JS        | 16.136 | 30.656 |
| v0.11 i32 WASM  |  5.968 |  9.878 |
| v0.12 i32 WASM  |  5.877 |  9.335 |
| v0.11 혼용 WASM | 14.792 | 24.064 |
| v0.12 혼용 WASM |  5.908 | 10.177 |

기본 빌드는 게임 파일 그대로 실행했습니다. 혼용 비교에서는 두 버전 모두 메모리에서 tech 주석만 f64로 바꾸고 나머지 7개 배열은 i32로 유지했습니다. 전체 960틱에서 유효 pack 바이트, 출력 개수, tick, ally, enemy, count, kills와 반환 슬롯 순서가 일치했습니다. 각 실행 종료 시 출력은 90,373개였습니다.

혼용 중앙값은 이전 혼용 대비 60.1% 감소했습니다. 같은 버전 전용판 대비 중앙값은 0.53%, P95는 9.02% 높았습니다. 두 버전의 전용판 바이너리는 46,175바이트로 동일하며 같은 코드에서도 측정 편차가 있습니다. 혼용 바이너리는 47,637바이트에서 47,691바이트로 변했습니다. 이 결과는 슬라임의 해당 구성에 한정되며 임의의 타입 배치에서 동등한 성능을 보장하지 않습니다.

재현하려면 wasm32-unknown-unknown 타깃과 rustfmt를 설치한 환경에서 실행합니다.

```sh
git worktree add --detach ../v11 83ee242
npm ci --ignore-scripts
npm ci --prefix ../v11 --ignore-scripts
BLOOM_BASELINE=../v11 npm run bench:opt-in -- --mixed
```

추가로 v0.12 전용판과 혼용판만 교대로 비교했습니다. 320틱씩 5회, 각 1,450개 시간 표본에서 전용판 중앙값과 P95는 6.108 / 9.859ms, 혼용판은 6.201 / 10.037ms였습니다. 1,600틱의 비교 항목이 일치했습니다. 혼용판 중앙값은 5회 모두 높았고 P95는 2회 높았습니다. 아래 옵션으로 같은 두 구현을 비교할 수 있습니다.

```sh
BLOOM_BASELINE=../v11 npm run bench:opt-in -- --pair
```
