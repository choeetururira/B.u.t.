/*
 * 브라우저 종단 테스트 (Playwright, iPhone 13 화면)
 * 학생: 로그인 → 검증 오류 → 사진 여러 장 골라도 1장만(휴대폰 원본 크기) → 제출 버튼 연타 → 영수증 → 사진 바꿔 수정 제출(2회차) → 임시저장 복원
 * 관리자: 로그인 → 현황 → 편집 저장 → 결과물 미리보기 · PPTX/HTML 내려받기
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { chromium, devices } = require('playwright');
const { createServer } = require('../src/local/server.js');
const { tmpDir } = require('./helpers.js');

const PHOTO_DIR = path.join(__dirname, '../data/virtual-photos');
if (!fs.existsSync(path.join(PHOTO_DIR, 'manifest.json'))) execFileSync('python3', [path.join(__dirname, '../scripts/make-virtual-photos.py'), PHOTO_DIR]);

let srv, base, browser;
const errors = [];

test.before(async () => {
  srv = createServer({ dataDir: tmpDir('but-e2e-'), adminPassword: 'e2e-admin-pass' });
  await new Promise((r) => srv.server.listen(0, r));
  base = 'http://localhost:' + srv.server.address().port + '/';
  browser = await chromium.launch();
});
test.after(async () => {
  await browser.close();
  srv.server.close();
});

function pinOf(id) { return srv.storage.table('Students').all().find((s) => s.studentId === id).pin; }
function watch(page) {
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon/.test(m.text())) errors.push(m.text()); });
}

test('학생: 로그인 → 제출 → 중복 방지 → 수정 제출 → 임시저장', { timeout: 120000 }, async () => {
  const ctx = await browser.newContext({ ...devices['iPhone 13'] });
  const page = await ctx.newPage();
  watch(page);
  await page.goto(base);

  // 잘못된 PIN
  await page.fill('#sid', '05');
  await page.fill('#pin', '0000' === pinOf('05') ? '1111' : '0000');
  await page.check('#agree');
  await page.click('#loginBtn');
  await page.waitForFunction(() => /맞지 않습니다/.test(document.getElementById('loginErr').textContent));

  await page.fill('#pin', pinOf('05'));
  await page.click('#loginBtn');
  await page.waitForSelector('.tab[aria-selected="true"]');
  assert.match(await page.textContent('.me strong'), /STUDENT 05/);
  // 실행 날짜와 관계없이 DAY 01에 제출 (12/7~10에는 그날의 DAY가 자동 선택됨)
  await page.click('.tab[data-day="1"]');

  // 빈 제출 → 항목별 오류
  await page.click('#submitBtn');
  assert.match(await page.textContent('[data-err="photos"]'), /사진/);
  assert.match(await page.textContent('[data-err="essay"]'), /100자/);

  // 하루 1장: 사진 선택창이 한 장만 고르게 열림 (4032px 휴대폰 원본 크기)
  assert.equal(await page.$eval('#file', (i) => i.multiple), false);
  await page.setInputFiles('#file', path.join(PHOTO_DIR, 'day1_99_big.jpg'));
  await page.waitForFunction(() => document.querySelectorAll('.ph img').length === 1);
  assert.equal(await page.$('#addPh'), null, '1장을 고르면 추가 버튼이 사라짐');
  assert.ok(await page.$('#replacePh'));
  await page.fill('[data-cap="0"]', '시부야 교차로');
  await page.selectOption('[data-mis="0"]', '1');
  await page.fill('#reflection', '일본은 조용한 나라라고만 생각했는데 시부야는 생각보다 훨씬 활기차고 다양한 사람들로 가득했다.');
  await page.fill('#essay', '도쿄타워 전망대에서 끝없이 이어지는 건물들을 보며 이 도시에 사는 사람들의 하루를 상상해 보았다. 시부야 교차로에서는 신호가 바뀌자마자 수백 명이 동시에 건너는 모습을 직접 보았는데 질서 있고 빨랐다.');
  await page.fill('#oneLine', '낯선 도시에서 발견한 익숙함');
  assert.equal(await page.textContent('#pv-one'), '낯선 도시에서 발견한 익숙함');

  // 제출 버튼 연타
  await page.evaluate(() => { const b = document.getElementById('submitBtn'); b.click(); b.click(); b.click(); });
  await page.waitForSelector('#doneCard', { timeout: 60000 });
  assert.match(await page.textContent('#doneCard'), /1회차/);
  let subs = srv.storage.table('Submissions').all().filter((s) => s.studentId === '05');
  assert.equal(subs.length, 1, '연타해도 제출은 1건');
  const photos = srv.storage.table('Photos').all().filter((p) => p.studentId === '05');
  assert.equal(photos.length, 1);
  const big = photos.find((p) => p.originalName === 'day1_99_big.jpg');
  assert.equal(big.bytes, fs.statSync(path.join(PHOTO_DIR, 'day1_99_big.jpg')).size, '원본 바이트 그대로 저장');
  assert.ok(Math.max(big.width, big.height) <= 2000, '출력용 사본은 2000px 이하');
  assert.equal(photos.find((p) => p.caption === '시부야 교차로').mission, '1');
  await page.screenshot({ path: path.join(__dirname, '../output/e2e-student-done.png'), fullPage: true }).catch(() => {});

  // 수정 제출: 이전 사진 유지, 1장 삭제, 한 줄 변경 → 확인 대화상자 → 2회차
  await page.click('#editAgain');
  await page.waitForFunction(() => document.querySelectorAll('.ph img').length === 1);
  assert.equal(await page.inputValue('#oneLine'), '낯선 도시에서 발견한 익숙함');
  // 다른 사진으로 바꾸기
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('#replacePh')]);
  await chooser.setFiles(path.join(PHOTO_DIR, 'day1_03.jpg'));
  await page.waitForFunction(() => document.querySelectorAll('.ph img').length === 1 && !document.querySelector('.ph .st'));
  await page.fill('#oneLine', '다르지만 닮은 거리');
  await page.click('#submitBtn');
  await page.waitForSelector('.dialog [data-a="1"]');
  await page.click('.dialog [data-a="1"]');
  await page.waitForSelector('#doneCard');
  assert.match(await page.textContent('#doneCard'), /2회차/);
  subs = srv.storage.table('Submissions').all().filter((s) => s.studentId === '05');
  assert.equal(subs.filter((s) => s.status === 'current').length, 1);
  const cur5 = subs.find((s) => s.status === 'current');
  assert.equal(cur5.photoIds.length, 1);
  assert.equal(srv.storage.table('Photos').all().find((p) => p.photoId === cur5.photoIds[0]).originalName, 'day1_03.jpg', '바꾼 사진으로 제출됨');
  assert.equal(subs.find((s) => s.status === 'current').oneLine, '다르지만 닮은 거리');

  // DAY 2 임시저장 → 새로고침 후 복원
  await page.click('.tab[data-day="2"]');
  await page.fill('#reflection', '임시저장 확인용 문장입니다.');
  await page.waitForTimeout(800);
  await page.reload();
  await page.click('.tab[data-day="2"]');
  assert.equal(await page.inputValue('#reflection'), '임시저장 확인용 문장입니다.');
  await ctx.close();
  assert.deepEqual(errors, []);
});

test('관리자: 현황 → 편집 → 결과물 미리보기 · 내려받기', { timeout: 120000 }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
  const page = await ctx.newPage();
  watch(page);
  await page.goto(base + 'admin');
  await page.fill('#pw', 'wrong-password');
  await page.click('#lb');
  await page.waitForFunction(() => /맞지 않습니다/.test(document.getElementById('le').textContent));
  await page.fill('#pw', 'e2e-admin-pass');
  await page.click('#lb');
  await page.waitForSelector('.stat');
  assert.match(await page.textContent('.stat'), /1\s*\/ 20/);

  await page.click('[data-go="1|05"]');
  await page.waitForSelector('.sub');
  await page.waitForFunction(() => [...document.querySelectorAll('.sub img')].every((i) => i.src.startsWith('data:')));
  await page.fill('.sub [data-k="oneLine"]', '선생님이 다듬은 한 줄');
  await page.click('.sub [data-st="approved"]');
  await page.click('.sub [data-save]');
  await page.waitForFunction(() => /저장됨/.test(document.querySelector('[data-msg]').textContent));
  const cur = srv.storage.table('Submissions').all().find((s) => s.studentId === '05' && s.status === 'current');
  assert.equal(cur.editedOneLine, '선생님이 다듬은 한 줄');
  assert.equal(cur.oneLine, '다르지만 닮은 거리');
  assert.equal(cur.reviewStatus, 'approved');
  await page.click('.sub [data-hero]');
  await page.waitForFunction(() => document.querySelector('.sub [data-hero]').classList.contains('on'));

  await page.click('[data-tab="outputs"]');
  await page.waitForSelector('[data-out="day1"]');
  await page.click('[data-out="day1"] [data-act="preview"]');
  await page.waitForSelector('#pv .pg');
  assert.match(await page.textContent('#pv'), /선생님이 다듬은 한 줄/);
  await page.screenshot({ path: path.join(__dirname, '../output/e2e-admin-preview.png') }).catch(() => {});

  // 헤드리스 Chromium은 한글 파일명을 'download'로 바꾸므로, 의도한 파일명은 a.download 값을 기록해 확인
  await page.evaluate(() => {
    window.__names = [];
    const orig = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () { if (this.download) window.__names.push(this.download); return orig.call(this); };
  });
  const [pptx] = await Promise.all([page.waitForEvent('download'), page.click('[data-out="day1"] [data-act="pptx"]')]);
  assert.equal(fs.readFileSync(await pptx.path()).slice(0, 2).toString(), 'PK', 'PPTX(zip) 파일');
  const [html] = await Promise.all([page.waitForEvent('download'), page.click('[data-out="growth"] [data-act="html"]')]);
  assert.match(fs.readFileSync(await html.path(), 'utf8'), /STUDENT 05/);
  const names = await page.evaluate(() => window.__names);
  assert.deepEqual(names.slice(0, 2), ['DAY01_A1_포스터.pptx', '개인성장기록지_A4.html']);
  const [csv] = await Promise.all([page.waitForEvent('download'), page.click('#csv')]);
  const csvText = fs.readFileSync(await csv.path(), 'utf8');
  assert.match(csvText, /선생님이 다듬은 한 줄/);
  await ctx.close();
  assert.deepEqual(errors, []);
});

test('휴대폰 관리자 화면에서 미션 문구 수정 → 학생 화면·포스터에 바로 반영', { timeout: 120000 }, async () => {
  const shots = path.join(__dirname, '../output');
  // 1) 선생님 휴대폰
  const tctx = await browser.newContext({ ...devices['iPhone 13'] });
  const t = await tctx.newPage();
  watch(t);
  await t.goto(base + 'admin');
  await t.fill('#pw', 'e2e-admin-pass');
  await t.click('#lb');
  await t.waitForSelector('.stat');
  await t.click('[data-tab="texts"]');
  await t.waitForSelector('#d_m1');
  await t.fill('#d_m1', '도쿄타워에서 서울과 다른 스카이라인 찾기');
  await t.fill('#d_places', '도쿄타워, 시부야 스크램블, 하라주쿠');
  await t.click('#tSave');
  await t.waitForFunction(() => /저장됨/.test(document.getElementById('tMsg').textContent));
  await t.screenshot({ path: path.join(shots, 'e2e-admin-texts-mobile.png'), fullPage: true }).catch(() => {});

  // 2) 학생 휴대폰: 로그인하면 바뀐 미션이 보임
  const sctx = await browser.newContext({ ...devices['iPhone 13'] });
  const s = await sctx.newPage();
  watch(s);
  await s.goto(base);
  await s.fill('#sid', '07');
  await s.fill('#pin', pinOf('07'));
  await s.check('#agree');
  await s.click('#loginBtn');
  await s.waitForSelector('.mission');
  await s.click('.tab[data-day="1"]');
  assert.match(await s.textContent('.mission'), /서울과 다른 스카이라인/);
  assert.match(await s.textContent('.mission'), /시부야 스크램블/);

  // 3) 이미 열려 있던 학생 화면도 앱으로 돌아오면 최신 문구로 바뀜
  await t.fill('#d_m2', '하라주쿠에서 또래 패션 기록하기');
  await t.click('#tSave');
  await t.waitForFunction(() => /하라주쿠에서 또래/.test(document.getElementById('d_m2').value) && /저장됨/.test(document.getElementById('tMsg').textContent));
  await s.evaluate(() => { Date.now = ((n) => () => n() + 60000)(Date.now); document.dispatchEvent(new Event('visibilitychange')); });
  await s.waitForFunction(() => /또래 패션/.test(document.querySelector('.mission').textContent), null, { timeout: 10000 });

  // 4) 관리자 결과물 미리보기(포스터)에도 반영
  await t.click('[data-tab="outputs"]');
  await t.waitForSelector('[data-out="day1"]');
  await t.click('[data-out="day1"] [data-act="preview"]');
  await t.waitForSelector('#pv .pg');
  assert.match(await t.textContent('#pv'), /서울과 다른 스카이라인/);

  // 5) 처음 문구로 되돌리기
  await t.click('[data-tab="texts"]');
  await t.waitForSelector('#tReset');
  t.once('dialog', (d) => d.accept());
  await t.click('#tReset');
  await t.waitForFunction(() => /한국의 도시와 다른 풍경/.test(document.getElementById('d_m1').value));
  await tctx.close();
  await sctx.close();
  assert.deepEqual(errors, []);
});

test('학번 등록 → 학생 첫 로그인 PIN 설정 → 모두의 기록 보기', { timeout: 120000 }, async () => {
  srv.svc.api('adminBulkStudents', { token: srv.svc.api('adminLogin', { password: 'e2e-admin-pass' }).data.token, text: '20305, 박송호' });
  const ctx = await browser.newContext({ ...devices['iPhone 13'] });
  const page = await ctx.newPage();
  watch(page);
  await page.goto(base);
  await page.fill('#sid', '20305');
  await page.check('#agree');
  await page.click('#loginBtn'); // PIN 비워 둠
  await page.waitForSelector('#pin1');
  assert.match(await page.textContent('.login'), /잘 기억할 수 있는/);
  assert.doesNotMatch(await page.textContent('.login'), /쉬운/);
  await page.fill('#pin1', '5831');
  await page.fill('#pin2', '5832');
  await page.click('#pinBtn');
  await page.waitForFunction(() => /서로 달라요/.test(document.getElementById('pinErr').textContent));
  await page.fill('#pin1', '5831');
  await page.fill('#pin2', '5831');
  await page.click('#pinBtn');
  await page.waitForSelector('.modes');
  assert.match(await page.textContent('.me'), /학번 20305/);
  assert.equal(srv.storage.table('Students').all().find((s) => s.studentId === '20305').pin, '5831');

  // 모두의 기록: 앞 테스트에서 05번이 제출한 기록이 보임
  await page.click('[data-mode="gallery"]');
  await page.waitForSelector('.gcard');
  const cards = await page.$$eval('.gcard', (els) => els.length);
  assert.ok(cards >= 1);
  await page.waitForFunction(() => [...document.querySelectorAll('.gcard img')].every((i) => i.src.startsWith('data:')));
  await page.click('.gcard');
  await page.waitForSelector('.dialog.entry');
  await page.waitForFunction(() => document.querySelector('.dialog.entry img[data-big]') && document.querySelector('.dialog.entry img[data-big]').src.startsWith('data:'));
  assert.match(await page.textContent('.dialog.entry'), /소감문/);
  await page.screenshot({ path: path.join(__dirname, '../output/e2e-gallery-detail.png') }).catch(() => {});
  await page.click('[data-close]');
  await page.screenshot({ path: path.join(__dirname, '../output/e2e-gallery.png'), fullPage: true }).catch(() => {});

  // 로그아웃 → 다시 로그인(정한 PIN)
  page.once('dialog', (d) => d.accept());
  await page.click('#logout');
  await page.fill('#sid', '20305');
  await page.fill('#pin', '5831');
  await page.check('#agree');
  await page.click('#loginBtn');
  await page.waitForSelector('.modes');
  await ctx.close();
  assert.deepEqual(errors, []);
});
