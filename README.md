# BLOOM Compiler

게임 로직은 일반 JavaScript 클래스로 작성하고, 빌드할 때 검증된 유닛 연산을 필드별 배열 접근으로 바꿉니다.

[슬라임 원본](examples/slime.js) · [변환기](compiler.cjs) · [지원 범위와 검증](docs/handoff.md)

## 실행

Node.js 24에서 아래 명령으로 시작합니다.

```sh
npm ci
npm run check
```

- `npm run build`는 `dist/slime.js`와 변환 내역 `dist/report.json`을 생성합니다. 기존 목업 A·C·D 비교 HTML도 lab에 생성합니다.
- `node build.cjs --off`는 일반 클래스 원문을 그대로 출력합니다.
- `npm run verify:large`는 10만 유닛의 320틱 전투를 비교합니다.
- `npm run bench`는 별도 성능 실험입니다. 렌더링은 제외하며 결과는 `lab/times.json`에 저장합니다.

## 빌드에 연결

```js
const { compile } = require('bloom-compiler');
const { code, report } = compile(source, { enabled: true });
```

로컬 패키지로 연결한 뒤 독립 스크립트 문자열을 넘깁니다. 변환할 수 없으면 `report.status`가 `original`이고 `code`는 입력과 같습니다. 빌드 결과를 실행하는 데 컴파일러가 필요하지 않습니다.

현재 전체 전투 변환은 슬라임 예제의 검토된 코드 구조에 한정됩니다. 임의의 게임을 받아 자동으로 안전성을 판정하는 기능은 아직 없습니다. 작은 숫자 연산 루프를 문법만으로 판정하는 [별도 실험](lab/plain-compiler.cjs)도 포함합니다.
