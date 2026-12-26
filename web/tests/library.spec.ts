import { randomUUID } from 'node:crypto';
import { expect, test, type Page, type Route } from '@playwright/test';

// 문서함 파일: /files API는 계약에 맞춘 라우트 목으로 검증한다.
const BASE = 'http://127.0.0.1:39743';
const API = `${BASE}/api/v1`;
const HEADERS = { 'X-SynaLogue': '1' };
const PASSWORD = 'test-pass-long-password';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');

type LibraryFile = {
  id: string;
  folder: string;
  name: string;
  size: number;
  content_type: string;
  created_at: string;
  updated_at: string;
  trashed: boolean;
};

type Quota = {
  quota_bytes: number;
  used_bytes: number;
  remaining_bytes: number;
  max_file_bytes: number;
};

type UploadLog = {
  method: string;
  path: string;
  folder?: string;
  filename?: string;
  size?: number;
  folderBeforeFile?: boolean;
};

type MockOptions = {
  quotaBytes?: number;
  initialUsed?: number;
  maxFileBytes?: number;
  initialFiles?: LibraryFile[];
  contents?: Record<string, Buffer>;
  uploadGate?: { name: string; promise: Promise<void> };
};

function tag(): string {
  return `lib${randomUUID().replace(/-/g, '').slice(0, 9)}`;
}

async function signup(page: Page) {
  const username = tag();
  const res = await page.request.post(`${API}/signup`, {
    headers: HEADERS,
    data: {
      username,
      display_name: '문서함 테스터',
      email: `${username}@example.test`,
      password: PASSWORD,
      invite: 'dev-only',
    },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
}

function textPart(raw: string, value: string): string {
  return Buffer.from(value, 'latin1').toString('utf8');
}

async function installFilesMock(page: Page, options: MockOptions = {}) {
  const files: LibraryFile[] = options.initialFiles ? [...options.initialFiles] : [];
  const contents = new Map<string, Buffer>(Object.entries(options.contents ?? {}));
  const logs: UploadLog[] = [];
  const quotaLimit = options.quotaBytes ?? 1024 * 1024;
  let usedBytes = options.initialUsed ?? files.reduce((sum, f) => sum + f.size, 0);
  const maxFileBytes = options.maxFileBytes ?? 100 * 1024 * 1024;
  let seq = files.length;

  const quota = (): Quota => ({
    quota_bytes: quotaLimit,
    used_bytes: usedBytes,
    remaining_bytes: Math.max(0, quotaLimit - usedBytes),
    max_file_bytes: maxFileBytes,
  });
  const json = async (route: Route, status: number, payload: unknown) => {
    await route.fulfill({
      status,
      contentType: 'application/json',
      body: JSON.stringify(payload),
    });
  };
  const duplicate = (folder: string, name: string, except?: string) =>
    files.some(
      (f) =>
        !f.trashed &&
        f.id !== except &&
        f.folder.toLowerCase() === folder.toLowerCase() &&
        f.name.toLowerCase() === name.toLowerCase(),
    );

  await page.route('**/api/v1/files**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace('/api/v1', '');
    const method = req.method();

    if (path === '/files' && method === 'GET') {
      const trashed = url.searchParams.get('trashed') === 'true';
      return json(route, 200, {
        files: files.filter((f) => f.trashed === trashed),
        quota: quota(),
      });
    }

    if (path === '/files' && method === 'POST') {
      const raw = req.postDataBuffer()?.toString('latin1') ?? '';
      const folderMatch = raw.match(/name="folder"\r\n\r\n([\s\S]*?)\r\n/);
      const folder = folderMatch ? textPart(raw, folderMatch[1]) : '';
      const nameMatch = raw.match(/name="file"; filename="([^"]*)"/);
      const filename = nameMatch ? textPart(raw, nameMatch[1]) : '';
      const filePos = raw.indexOf('name="file"');
      const headerEnd = raw.indexOf('\r\n\r\n', filePos);
      const tail = raw.slice(headerEnd + 4);
      const boundary = tail.lastIndexOf('\r\n--');
      const size = boundary >= 0 ? boundary : tail.length;
      logs.push({
        method,
        path,
        folder,
        filename,
        size,
        folderBeforeFile: raw.indexOf('name="folder"') < raw.indexOf('name="file"'),
      });
      if (options.uploadGate?.name === filename) await options.uploadGate.promise;
      if (duplicate(folder, filename)) {
        return json(route, 409, { error: '같은 폴더에 같은 이름의 파일이 이미 있습니다.' });
      }
      if (usedBytes + size > quotaLimit) {
        return json(route, 409, { error: '저장 용량 한도를 초과했습니다.' });
      }
      seq += 1;
      const now = '2026-12-26T00:00:00Z';
      const created: LibraryFile = {
        id: `mock-file-${seq}`,
        folder,
        name: filename,
        size,
        content_type: filename.toLowerCase().endsWith('.pdf')
          ? 'application/pdf'
          : 'image/png',
        created_at: now,
        updated_at: now,
        trashed: false,
      };
      files.push(created);
      usedBytes += size;
      contents.set(created.id, Buffer.alloc(0));
      return json(route, 200, created);
    }

    const contentMatch = path.match(/^\/files\/([^/]+)\/content$/);
    if (contentMatch && method === 'GET') {
      const file = files.find((f) => f.id === contentMatch[1]);
      if (!file) return json(route, 404, { error: '파일을 찾을 수 없습니다.' });
      logs.push({ method, path });
      await route.fulfill({
        status: 200,
        contentType: file.content_type,
        body: contents.get(file.id) ?? Buffer.alloc(0),
      });
      return;
    }

    const actionMatch = path.match(/^\/files\/([^/]+)\/(trash|restore)$/);
    if (actionMatch && method === 'POST') {
      const file = files.find((f) => f.id === actionMatch[1]);
      if (!file) return json(route, 404, { error: '파일을 찾을 수 없습니다.' });
      if (actionMatch[2] === 'restore' && duplicate(file.folder, file.name, file.id)) {
        return json(route, 409, { error: '같은 폴더에 같은 이름의 파일이 이미 있습니다.' });
      }
      file.trashed = actionMatch[2] === 'trash';
      file.updated_at = '2026-12-26T00:01:00Z';
      logs.push({ method, path });
      return json(route, 200, file);
    }

    const idMatch = path.match(/^\/files\/([^/]+)$/);
    if (idMatch && method === 'PATCH') {
      const file = files.find((f) => f.id === idMatch[1]);
      if (!file) return json(route, 404, { error: '파일을 찾을 수 없습니다.' });
      if (file.trashed) {
        return json(route, 409, { error: '휴지통에 있는 파일은 변경할 수 없습니다.' });
      }
      const body = req.postDataJSON() as { folder?: string; name?: string };
      const folder = body.folder ?? file.folder;
      const name = body.name ?? file.name;
      const oldExt = file.name.includes('.') ? file.name.split('.').pop()!.toLowerCase() : '';
      const newExt = name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
      if (oldExt !== newExt) return json(route, 400, { error: '확장자는 바꿀 수 없습니다.' });
      if (duplicate(folder, name, file.id)) {
        return json(route, 409, { error: '같은 폴더에 같은 이름의 파일이 이미 있습니다.' });
      }
      file.folder = folder;
      file.name = name;
      file.updated_at = '2026-12-26T00:02:00Z';
      logs.push({ method, path });
      return json(route, 200, file);
    }

    if (idMatch && method === 'DELETE') {
      const idx = files.findIndex((f) => f.id === idMatch[1]);
      if (idx < 0) return json(route, 404, { error: '파일을 찾을 수 없습니다.' });
      if (!files[idx].trashed) {
        return json(route, 409, { error: '먼저 휴지통으로 이동한 뒤 영구 삭제할 수 있습니다.' });
      }
      const [removed] = files.splice(idx, 1);
      usedBytes = Math.max(0, usedBytes - removed.size);
      logs.push({ method, path });
      return json(route, 200, { deleted: true, id: removed.id, quota: quota() });
    }

    return json(route, 404, { error: '파일을 찾을 수 없습니다.' });
  });

  return {
    files,
    logs,
    quota,
    setUsed: (value: number) => {
      usedBytes = value;
    },
  };
}

function makeFile(id: string, folder: string, name: string, size: number): LibraryFile {
  return {
    id,
    folder,
    name,
    size,
    content_type: name.endsWith('.pdf') ? 'application/pdf' : 'image/png',
    created_at: '2026-12-26T00:00:00Z',
    updated_at: '2026-12-26T00:00:00Z',
    trashed: false,
  };
}

test('파일 업로드 버튼으로 여러 파일을 폴더에 올리고 진행률·용량·트리 표시를 확인한다', async ({
  page,
}) => {
  await signup(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const mock = await installFilesMock(page, {
    quotaBytes: 2000,
    maxFileBytes: 1500,
    uploadGate: { name: '느린.pdf', promise: gate },
  });

  await page.goto(`${BASE}/#정리`);
  await expect(page.getByRole('heading', { name: '정리', level: 1 })).toBeVisible();

  await page.getByRole('button', { name: '새 폴더', exact: true }).click();
  await page.getByPlaceholder('새 폴더 이름').fill('업로드폴더');
  await page.getByRole('button', { name: '확인', exact: true }).click();
  const folder = page.locator('[data-cat-folder-path="업로드폴더"]');
  await expect(folder).toBeVisible();

  await page.getByRole('button', { name: '업로드폴더 폴더 메뉴', exact: true }).click();
  const chooserPromise = page.waitForEvent('filechooser');
  await page.getByRole('menuitem', { name: '이 폴더에 파일 업로드' }).click();
  const chooser = await chooserPromise;
  await chooser.setFiles([
    { name: '느린.pdf', mimeType: 'application/pdf', buffer: PDF },
    { name: '사진.png', mimeType: 'image/png', buffer: PNG },
  ]);

  const panel = page.getByRole('region', { name: '파일 업로드' });
  await expect(panel).toBeVisible();
  await expect(
    panel.getByRole('progressbar', { name: '느린.pdf 업로드 진행률' }),
  ).toBeVisible();
  release();

  await expect(panel.getByText('업로드 완료')).toHaveCount(2);
  const uploads = mock.logs.filter((l) => l.method === 'POST' && l.path === '/files');
  expect(uploads).toHaveLength(2);
  for (const upload of uploads) {
    expect(upload.folder).toBe('업로드폴더');
    expect(upload.folderBeforeFile).toBe(true);
  }
  expect(uploads.map((u) => u.filename)).toEqual(['느린.pdf', '사진.png']);

  const rows = page.locator('[data-cat-file-id]');
  await expect(rows).toHaveCount(2);
  await expect(page.getByRole('treeitem', { name: /느린\.pdf/ })).toBeVisible();
  await expect(page.getByRole('treeitem', { name: /사진\.png/ })).toBeVisible();
  await expect(page.locator('.cat-header-stats')).toContainText('파일 2개');

  const quota = page.getByRole('progressbar', { name: '파일 저장 용량 사용률' });
  await expect(quota).toHaveAttribute(
    'aria-valuenow',
    String(PDF.length + PNG.length),
  );
  await expect(page.getByLabel('파일 저장 용량', { exact: true })).toContainText('파일당 최대');
});

test('허용되지 않는 형식·큰 파일·용량 부족·중복은 파일별 한국어 오류를 보여준다', async ({
  page,
}) => {
  await signup(page);
  const existing = makeFile('dup-1', '', '중복.pdf', 5);
  const mock = await installFilesMock(page, {
    quotaBytes: 2000,
    initialUsed: 1900,
    maxFileBytes: 1000,
    initialFiles: [existing],
  });

  await page.goto(`${BASE}/#정리`);
  await expect(page.locator('[data-cat-file-id="dup-1"]')).toBeVisible();
  // GET 이후 서버 쪽 용량이 가득 찬 상황을 만들어 409 quota 오류도 확인한다.
  mock.setUsed(2000);

  const chooserPromise = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: '파일 업로드', exact: true }).click();
  const chooser = await chooserPromise;
  await chooser.setFiles([
    { name: '악성.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg/>') },
    { name: '큰.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(1500, 1) },
    { name: '남은용량.png', mimeType: 'image/png', buffer: Buffer.alloc(500, 1) },
    { name: '중복.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4') },
    { name: '서버용량.png', mimeType: 'image/png', buffer: Buffer.alloc(50, 1) },
  ]);

  const panel = page.getByRole('region', { name: '파일 업로드' });
  await expect(panel).toBeVisible();
  await expect(panel.getByText('악성.svg')).toBeVisible();
  await expect(panel.getByText('허용되지 않는 파일 형식입니다.').first()).toBeVisible();
  await expect(panel.getByText(/파일 크기는 최대 .*까지 업로드할 수 있습니다\./)).toBeVisible();
  await expect(panel.getByText(/남은 저장 용량\(100 B\)이 부족하여 업로드할 수 없습니다\./)).toBeVisible();
  await expect(panel.getByText('같은 폴더에 같은 이름의 파일이 이미 있습니다.')).toBeVisible();
  await expect(panel.getByText('남은 저장 용량이 부족하여 업로드할 수 없습니다.')).toBeVisible();
  await expect(panel.getByText(/실패 5개/)).toBeVisible();

  const uploads = mock.logs.filter((l) => l.method === 'POST' && l.path === '/files');
  expect(uploads.map((u) => u.filename)).toEqual(['중복.pdf', '서버용량.png']);
  await expect(page.getByRole('alert')).toHaveCount(5);
});

test('.md/.txt는 /files로 보내지 않고 선택한 폴더에 일반 노트로 가져온다', async ({ page }) => {
  await signup(page);
  const mock = await installFilesMock(page);
  await page.goto(`${BASE}/#정리`);

  await page.getByRole('button', { name: '새 폴더', exact: true }).click();
  await page.getByPlaceholder('새 폴더 이름').fill('가져오기폴더');
  await page.getByRole('button', { name: '확인', exact: true }).click();

  await page.getByRole('button', { name: '가져오기폴더 폴더 메뉴', exact: true }).click();
  const chooserPromise = page.waitForEvent('filechooser');
  await page.getByRole('menuitem', { name: '이 폴더에 파일 업로드' }).click();
  const chooser = await chooserPromise;
  await chooser.setFiles([
    {
      name: '메모.md',
      mimeType: 'text/markdown',
      buffer: Buffer.from('# 메모 제목\r\n\r\n본문입니다.\r\n'),
    },
    { name: '기록.txt', mimeType: 'text/plain', buffer: Buffer.from('평문 기록') },
  ]);

  const panel = page.getByRole('region', { name: '파일 업로드' });
  await expect(panel.getByText('노트로 가져왔습니다.')).toHaveCount(2);
  expect(mock.logs.filter((l) => l.method === 'POST' && l.path === '/files')).toHaveLength(0);
  await expect(page.locator('[data-cat-file-id]')).toHaveCount(0);

  await expect
    .poll(async () => {
      const res = await page.request.get(`${API}/catalog/items`, { headers: HEADERS });
      const body = (await res.json()) as {
        items: Array<{ title: string; vault_path?: string | null }>;
      };
      return body.items
        .filter((item) => (item.vault_path ?? '').startsWith('가져오기폴더/'))
        .map((item) => item.vault_path)
        .sort();
    })
    .toEqual(['가져오기폴더/기록.md', '가져오기폴더/메모.md']);

  await expect(page.getByRole('treeitem', { name: /가져오기폴더/ })).toBeVisible();
  await expect(page.getByRole('treeitem', { name: /메모/ })).toBeVisible();
  await expect(page.getByRole('treeitem', { name: /기록/ })).toBeVisible();
});

test('파일 트리에서 보기·다운로드·이름 변경·이동·휴지통·복원·영구 삭제를 수행한다', async ({
  page,
}) => {
  await signup(page);
  const picture = makeFile('file-png', '자료', '그림.png', PNG.length);
  picture.content_type = 'image/png';
  const mock = await installFilesMock(page, {
    initialFiles: [picture],
    contents: { 'file-png': PNG },
  });
  await page.addInitScript(() => {
    const revoked: string[] = [];
    const original = URL.revokeObjectURL.bind(URL);
    Object.assign(window, { __revoked: revoked });
    URL.revokeObjectURL = (url) => {
      revoked.push(url);
      original(url);
    };
  });
  await page.goto(`${BASE}/#정리`);

  // 파일만 있는 폴더도 트리에 표시된다.
  const folder = page.locator('[data-cat-folder-path="자료"]');
  await expect(folder).toBeVisible();
  await folder.click();
  const row = page.locator('[data-cat-file-id="file-png"]');
  await expect(row).toBeVisible();

  // 보기: 뷰어 대화상자는 파일 이름을 갖고, 닫으면 dispose되어 객체 URL이 해제된다.
  await row.dblclick();
  const viewer = page.getByRole('dialog', { name: '그림.png' });
  await expect(viewer).toBeVisible();
  const img = viewer.getByRole('img', { name: '그림.png' });
  await expect(img).toBeVisible();
  const blobUrl = await img.getAttribute('src');
  expect(blobUrl).toMatch(/^blob:/);
  await expect(viewer.getByRole('button', { name: '다운로드' })).toBeVisible();
  await expect(viewer.getByRole('button', { name: /편집|저장/ })).toHaveCount(0);
  await viewer.getByRole('button', { name: '닫기' }).click();
  await expect(viewer).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __revoked: string[] }).__revoked))
    .toContain(blobUrl);

  // 다운로드
  await row.getByRole('button', { name: '그림.png 작업 메뉴' }).click();
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('menuitem', { name: '다운로드' }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe('그림.png');
  expect(mock.logs.some((l) => l.path === '/files/file-png/content')).toBe(true);

  // 이름 변경: 확장자는 바꿀 수 없다.
  await row.getByRole('button', { name: '그림.png 작업 메뉴' }).click();
  await page.getByRole('menuitem', { name: '이름 변경' }).click();
  await expect(page.getByRole('dialog', { name: '파일 이름 변경' })).toBeVisible();
  await page.getByRole('dialog', { name: '파일 이름 변경' }).getByRole('textbox').fill('그림.pdf');
  await page.getByRole('button', { name: '확인', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: '파일 확장자는 바꿀 수 없습니다.' })).toBeVisible();
  expect(mock.logs.filter((l) => l.method === 'PATCH')).toHaveLength(0);

  await row.getByRole('button', { name: '그림.png 작업 메뉴' }).click();
  await page.getByRole('menuitem', { name: '이름 변경' }).click();
  const rename = page.getByRole('dialog', { name: '파일 이름 변경' });
  await rename.getByRole('textbox').fill('새그림.png');
  await page.getByRole('button', { name: '확인', exact: true }).click();
  await expect(page.locator('[data-cat-file-id="file-png"]')).toContainText('새그림.png');

  // 폴더 이동
  await page.locator('[data-cat-file-id="file-png"]').getByRole('button', { name: '새그림.png 작업 메뉴' }).click();
  await page.getByRole('menuitem', { name: '폴더 이동' }).click();
  const move = page.getByRole('dialog', { name: '파일 폴더 이동' });
  await move.getByRole('textbox').fill('이동폴더');
  await page.getByRole('button', { name: '확인', exact: true }).click();
  await expect(page.locator('[data-cat-folder-path="이동폴더"]')).toBeVisible();
  await expect(page.locator('[data-cat-file-id="file-png"]')).toContainText('새그림.png');

  // 휴지통 -> 휴지통 포함 -> 복원
  await page.locator('[data-cat-file-id="file-png"]').getByRole('button', { name: '새그림.png 작업 메뉴' }).click();
  await page.getByRole('menuitem', { name: '휴지통으로 이동' }).click();
  await expect(page.locator('[data-cat-file-id="file-png"]')).toHaveCount(0);
  await page.getByRole('checkbox', { name: /휴지통 포함/ }).check();
  const trashedRow = page.locator('[data-cat-file-id="file-png"]');
  await expect(trashedRow).toContainText('(휴지통)');

  await trashedRow.getByRole('button', { name: /작업 메뉴/ }).click();
  await page.getByRole('menuitem', { name: '휴지통에서 복원' }).click();
  await expect(page.locator('[data-cat-file-id="file-png"]')).not.toContainText('(휴지통)');

  // 다시 휴지통 -> 영구 삭제 확인(취소 후 확인)
  await page.locator('[data-cat-file-id="file-png"]').getByRole('button', { name: /작업 메뉴/ }).click();
  await page.getByRole('menuitem', { name: '휴지통으로 이동' }).click();
  await page.locator('[data-cat-file-id="file-png"]').getByRole('button', { name: /작업 메뉴/ }).click();
  await page.getByRole('menuitem', { name: '영구 삭제' }).click();
  const confirm = page.getByRole('alertdialog');
  await expect(confirm.getByRole('heading', { name: '파일 영구 삭제' })).toBeVisible();
  expect(mock.logs.filter((l) => l.method === 'DELETE')).toHaveLength(0);
  await confirm.getByRole('button', { name: '취소' }).click();
  await expect(page.locator('[data-cat-file-id="file-png"]')).toHaveCount(1);

  await page.locator('[data-cat-file-id="file-png"]').getByRole('button', { name: /작업 메뉴/ }).click();
  await page.getByRole('menuitem', { name: '영구 삭제' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '영구 삭제' }).click();
  await expect(page.locator('[data-cat-file-id="file-png"]')).toHaveCount(0);
  expect(mock.logs.filter((l) => l.method === 'DELETE')).toHaveLength(1);
});

test('파일을 폴더 행에 드래그앤드롭하면 해당 폴더로 업로드한다', async ({ page }) => {
  await signup(page);
  const mock = await installFilesMock(page);
  await page.goto(`${BASE}/#정리`);
  await page.getByRole('button', { name: '새 폴더', exact: true }).click();
  await page.getByPlaceholder('새 폴더 이름').fill('드롭폴더');
  await page.getByRole('button', { name: '확인', exact: true }).click();

  const dt = await page.evaluateHandle(
    ({ bytes, name }) => {
      const file = new File([new Uint8Array(bytes)], name, { type: 'application/pdf' });
      const transfer = new DataTransfer();
      transfer.items.add(file);
      return transfer;
    },
    { bytes: Array.from(PDF), name: '드롭.pdf' },
  );
  const folder = page.locator('[data-cat-folder-path="드롭폴더"]');
  await folder.dispatchEvent('dragover', { dataTransfer: dt });
  await folder.dispatchEvent('drop', { dataTransfer: dt });
  const panel = page.getByRole('region', { name: '파일 업로드' });
  await expect(panel.getByText('업로드 완료')).toBeVisible();
  const uploads = mock.logs.filter((l) => l.method === 'POST' && l.path === '/files');
  expect(uploads).toHaveLength(1);
  expect(uploads[0].folder).toBe('드롭폴더');
  await expect(page.locator('[data-cat-folder-path="드롭폴더"]')).toBeVisible();
  await expect(page.getByRole('treeitem', { name: /드롭\.pdf/ })).toBeVisible();
});

test('390px 화면에서 파일 행과 보기 대화상자가 넘치지 않고 터치 영역을 지킨다', async ({
  page,
}) => {
  await signup(page);
  const picture = makeFile('mobile-png', '', '모바일 그림.png', PNG.length);
  await installFilesMock(page, {
    initialFiles: [picture],
    contents: { 'mobile-png': PNG },
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${BASE}/#정리`);
  const row = page.locator('[data-cat-file-id="mobile-png"]');
  await expect(row).toBeVisible();
  const quick = row.locator('.cat-row-quick-btn');
  const quickBox = await quick.boundingBox();
  expect(quickBox?.width ?? 0).toBeGreaterThanOrEqual(43.99);
  expect(quickBox?.height ?? 0).toBeGreaterThanOrEqual(43.99);

  await row.getByRole('button', { name: '모바일 그림.png 작업 메뉴' }).click();
  await page.getByRole('menuitem', { name: '보기' }).click();
  const viewer = page.getByRole('dialog', { name: '모바일 그림.png' });
  await expect(viewer).toBeVisible();
  const box = (await viewer.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
  await viewportFits(viewer);
  await viewer.getByRole('button', { name: '닫기' }).click();
  await expect(viewer).toHaveCount(0);
});

async function viewportFits(viewer: ReturnType<Page['getByRole']>) {
  const close = viewer.getByRole('button', { name: '닫기' });
  const closeBox = await close.boundingBox();
  expect(closeBox?.height ?? 0).toBeGreaterThanOrEqual(43.99);
  expect(closeBox?.width ?? 0).toBeGreaterThanOrEqual(43.99);
}
