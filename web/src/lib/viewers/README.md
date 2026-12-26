# 문서 뷰어 (`web/src/lib/viewers/`)

문서함의 정적 파일을 보기 전용으로 표시한다. 모든 입력을 적대적 파일로 취급한다.
`index.ts`가 공개 인터페이스(`viewerKind`, `mountViewer`)이며, 형식별 구현과 무거운 라이브러리는
`mountViewer` 안에서 동적 `import()`로만 불러온다.

## 선택한 라이브러리

| 형식 | 라이브러리 (정확한 버전) | 라이선스 | GPL-2.0-only 호환 | 비고 |
| --- | --- | --- | --- | --- |
| hwp, hwpx | `@rhwp/core` **0.9.3** | MIT | 예 | Rust→WASM 파서/렌더러. `renderPageToCanvas`로 Canvas에만 그린다. 2026-12 유지보수 중, OSV 취약점 없음. 배포된 wasm 29.0 MB는 HWP를 처음 열 때만 내려받는다. |
| docx | `@silurus/ooxml/docx` **0.91.2** | MIT | 예 | Rust→WASM 파서 + Canvas 2D 렌더러. wasm 2.3 MB(해당 형식만 로드), 2026-09 유지보수 중, OSV 취약점 없음. |
| xlsx | `@silurus/ooxml/xlsx` **0.91.2** | MIT | 예 | 같은 패키지의 xlsx 진입점. wasm 1.9 MB. 시트 탭/캔버스 UI를 라이브러리가 제공한다. 컨테이너에 높이가 필요해 `height:60vh; min-height:320px` 호스트를 만든다. |
| pptx | `@silurus/ooxml/pptx` **0.91.2** | MIT | 예 | 같은 패키지의 pptx 진입점. wasm 2.0 MB. 미디어 재생과 링크를 끈다. |
| pdf | 기존 `pdfjs-dist` **6.5.438** (`../pdfDocument.ts`) | Apache-2.0(기존 의존성) | 기존과 동일 | 기존 `filePreview.ts`의 안전 규칙(캔버스 예산 16M 픽셀, wasm/XFA 끔, canvas 전용)을 그대로 따른다. |
| image (png/jpg/jpeg/gif/webp) | 브라우저 `<img>` + object URL | — | — | 기존 `filePreview.ts`의 매직 바이트 검사와 같은 규칙. SVG는 열지 않는다. |

빌드 산출물 기준 크기(공개 진입점이 뷰어를 import할 때): HWP wasm 29 MB, docx 2.3 MB,
xlsx 1.9 MB, pptx 2.0 MB, `@silurus/ooxml` 공용 렌더 청크 약 5 MB. 모두 첫 사용 시 Lazy-load된다.
빌드 때 두 라이브러리의 라이선스 고지를 `dist/licenses/`에 함께 담는다(`vite.config.ts`).
뷰어 자산에는 `vite.config.ts` 설정이 필요 없다. `@silurus/ooxml`은 `new URL('*_parser_bg.wasm', import.meta.url)`을
사용하고(Vite 8 지원), `@rhwp/core` wasm은 `?url` 자산으로 내보낸다.

### 보안 경계

- 문서 내용을 DOM HTML로 삽입하지 않는다. 모든 오피스/HWP 렌더링은 Canvas 2D에만 그린다
  (라이브러리 내부 `innerHTML`은 빈 문자열로 지우거나 고정 SVG 아이콘에만 쓴다).
- `@silurus/ooxml`은 `enableHyperlinks: false`, `enableTextSelection: false`(docx/pptx),
  `enableMediaPlayback: false`, `fonts: []`(외부 글꼴 요청 없음), `mode: 'main'`으로 생성한다.
  외부 관계(remote image/hyperlink)는 렌더러가 내려받지 않는다.
- `@rhwp/core`는 `renderPageToCanvas`만 사용하고 SVG/HTML 문자열을 DOM에 넣지 않는다.
- 미리보기 상한은 20 MiB(`MAX_PREVIEW_BYTES`). 초과·형식 불일치·매크로(`vbaProject.bin`)·손상 파일은
  짧은 한국어 `Error`를 던진다. UI는 다운로드를 안내하면 된다.
- 확장자와 내용을 모두 확인한다: PDF `%PDF-`, 래스터 매직 바이트, HWP OLE CFB 서명,
  HWPX `Contents/section0.xml`, docx `word/document.xml`, xlsx `xl/workbook.xml`,
  pptx `ppt/presentation.xml`, OOXML의 `vbaProject.bin` 거부.
- `@silurus/ooxml`에는 `maxArchiveEntryBytes 32 MiB`, `maxTotalInflatedBytes 64 MiB`,
  `maxArchiveEntries 2048` 제한을 건다.
- **CSP 요구:** WASM 컴파일 때문에 `script-src`에 `'wasm-unsafe-eval'`이 필요하다
  (`'unsafe-eval'` 불필요). 서버 CSP(`src/platform/http.rs`)에 반영되어 있다. 링크/외부 글꼴이
  꺼져 있어 `connect-src`/`font-src`에 외부 출처를 추가할 필요가 없다.

### 한계

- HWP는 HWP 5.0 CFB와 HWPX만 받는다(HML·암호 문서는 열지 않고 오류). 파싱/레이아웃은 메인 스레드에서
  동기 실행되므로 20 MiB 상한 안에서도 아주 복잡한 HWP는 잠깐 멈출 수 있다. 페이지 캐시는 8쪽으로 제한.
- `@silurus/ooxml`은 읽기 전용 부분집합만 렌더한다(일부 고급 차트/수식/Object는 생략 또는 자리표시).
  수식 엔진(`@silurus/ooxml/math`, 약 4 MB)과 TIFF/3D/지도 확장은 넣지 않았다.
- PDF/HWP/Office 모두 스크롤 대신 쪽/슬라이드 이동 버튼(`이전 쪽`/`다음 쪽`)을 쓴다.
- 미리보기는 20 MiB 상한이며, 그보다 큰 파일은 UI에서 다운로드만 제공해야 한다.

## 기각한 후보

- **`xlsx` (SheetJS npm) 0.18.5**: npm판이 오래되었고 알려진 미패치 취약점 2건
  (`GHSA-4r6h-8v6p-xvw6` 프로토타입 오염, `GHSA-5pgg-2g8v-p4x9` ReDoS)이 있다. 또한 Apache-2.0은
  GPL-2.0-only와 호환되지 않는다.
- **`exceljs` 4.4.0**: MIT, 알려진 취약점 없음. 하지만 Node 중심 의존성(`tmp`, `archiver`, `unzipper`,
  `fast-csv`)과 21.8 MB 패키지 크기, 브라우저 Canvas 렌더러 부재로 부적합. 마지막 배포 2024-12.
- **`docx-preview` 0.4.1**: Apache-2.0이라 GPL-2.0-only와 호환되지 않고, HTML DOM으로 렌더해
  살균 계층이 추가로 필요하다. `@silurus/ooxml`이 Canvas 렌더로 더 안전하고 MIT다.
- **`pptx-preview` 1.0.7**: `license` 필드는 ISC지만 README가 소스 비공개·개인 학습 외 사용 금지를
  명시해 자유 라이선스가 아니다. `echarts`/`lodash` 의존성과 2025-10 이후 정체도 이유.
- **`@rhwp/editor` 0.9.3**: 편집기 전체를 iframe으로 임베드한다. 보기 전용 요구에 과하고 iframe 경계가
  불필요해 `@rhwp/core`를 직접 쓴다.

## 시험 자료

`web/tests/viewers*.spec.ts`는 `vite` 개발 서버를 테스트 안에서 띄우고 운영과 같은 출처 제한 CSP
(`'wasm-unsafe-eval'` 포함, `'unsafe-eval'` 없음)로 각 뷰어를 검증한다. PDF·PDF 이미지·OOXML은
테스트에서 합성하고(한글 문구 포함), HWP/HWPX는 MIT 라이선스인
[edwardkim/rhwp v0.9.3](https://github.com/edwardkim/rhwp) 저장소의 샘플을 그대로 넣었다
(`fuzz/corpus/parse_hwp/re-01-hangul-only-hancom.hwp`,
`bindings/Flutter/test/fixtures/desktop-consumer.hwpx`; 악성 HWPX는 본문 글자만 치환).
MIT 고지: Copyright (c) 2025-2026 Edward Kim.
악성 DOCX/XLSX/PPTX/HWPX에는 스크립트 문자열, `javascript:` 링크, 원격 이미지 관계를 넣고
대화상자/스크립트 실행/외부 요청/팝업이 없음을 확인한다.
