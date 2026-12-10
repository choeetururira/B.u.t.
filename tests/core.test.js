/* 서버 핵심 로직 테스트: 로그인 · 제출 · 중복 관리 · 권한 · 교사 편집 · 데이터셋 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeService, sampleSubmission, upload } = require('./helpers.js');

function login(env, id) {
  const st = env.students.find((s) => s.studentId === id);
  return env.ok('studentLogin', { studentId: id, pin: st.pin }).token;
}

test('학생 로그인: 올바른 PIN만 통과, 5회 실패 시 잠금', () => {
  const env = makeService();
  const st = env.students[0];
  assert.equal(env.call('studentLogin', { studentId: st.studentId, pin: '0000' === st.pin ? '1111' : '0000' }).error.code, 'AUTH');
  const r = env.ok('studentLogin', { studentId: st.studentId, pin: st.pin });
  assert.ok(r.token.startsWith('s.'));
  assert.equal(r.student.displayName, 'STUDENT 01');
  assert.equal(r.status.length, 4);
  assert.equal(r.student.name, undefined, '실명은 학생에게 내려가지 않음');
  for (let i = 0; i < 5; i++) env.call('studentLogin', { studentId: '02', pin: '99999' });
  const locked = env.call('studentLogin', { studentId: '02', pin: env.students[1].pin });
  assert.equal(locked.error.code, 'LOCKED');
  assert.equal(env.call('studentLogin', { studentId: '../x', pin: '1234' }).error.code, 'VALIDATION');
});

test('토큰 위조·만료 거부, 학생 토큰으로 관리자 API 호출 불가', () => {
  const env = makeService();
  const tok = login(env, '01');
  const forged = tok.replace('.01.', '.02.');
  assert.equal(env.call('myStatus', { token: forged }).error.code, 'AUTH');
  assert.equal(env.call('adminOverview', { token: tok }).error.code, 'AUTH');
  env.clock.advance(8 * 24 * 3600 * 1000);
  assert.equal(env.call('myStatus', { token: tok }).error.code, 'AUTH');
});

test('제출: 검증 오류는 항목별로 반환', () => {
  const env = makeService();
  const tok = login(env, '01');
  const r = env.call('submit', { token: tok, day: 1, ...sampleSubmission({ reflection: '짧음', essay: '짧음', oneLine: '가'.repeat(31) }), photos: [] });
  assert.equal(r.error.code, 'VALIDATION');
  assert.deepEqual(Object.keys(r.error.extra.fields).sort(), ['essay', 'oneLine', 'photos', 'reflection']);
});

test('제출 → 같은 요청 재전송은 duplicate, 다른 내용은 exists → 확인 후 2회차', () => {
  const env = makeService();
  const tok = login(env, '01');
  const p1 = upload(env.ok, tok, 1);
  const sub = sampleSubmission();
  const a = env.ok('submit', { token: tok, day: 1, ...sub, photos: [{ photoId: p1, caption: '타워', mission: '1' }] });
  assert.equal(a.status, 'created');
  assert.equal(a.receipt.revision, 1);
  // 버튼 연타/네트워크 재시도
  const b = env.ok('submit', { token: tok, day: 1, ...sub, photos: [{ photoId: p1 }] });
  assert.equal(b.status, 'duplicate');
  assert.equal(b.receipt.submissionId, a.receipt.submissionId);
  // 새 내용 → 확인 요청
  const sub2 = sampleSubmission({ oneLine: '두 번째 한 줄' });
  const c = env.ok('submit', { token: tok, day: 1, ...sub2, photos: [{ photoId: p1 }] });
  assert.equal(c.status, 'exists');
  assert.equal(c.existing.revision, 1);
  const d = env.ok('submit', { token: tok, day: 1, ...sub2, confirmOverwrite: true, photos: [{ photoId: p1, caption: '타워 야경', mission: '2' }] });
  assert.equal(d.status, 'updated');
  assert.equal(d.receipt.revision, 2);
  const all = env.storage.table('Submissions').all();
  assert.equal(all.filter((s) => s.status === 'current').length, 1, '현재 제출물은 날짜당 1건');
  assert.equal(all.filter((s) => s.status === 'superseded').length, 1, '이전 회차는 보관');
  const mine = env.ok('mySubmission', { token: tok, day: 1 }).submission;
  assert.equal(mine.oneLine, '두 번째 한 줄');
  assert.equal(mine.photos[0].caption, '타워 야경', '최신 제출의 사진 설명이 반영됨');
  assert.equal(mine.photos[0].mission, '2');
});

test('사진 업로드 재시도는 같은 photoId, 다른 학생 사진은 사용 불가', () => {
  const env = makeService();
  const t1 = login(env, '01');
  const t2 = login(env, '02');
  const body = { token: t1, day: 1, clientUploadId: 'same-id', original: { base64: require('./helpers.js').TINY_JPEG, mime: 'image/jpeg' }, display: { base64: require('./helpers.js').TINY_JPEG, width: 1, height: 1 } };
  const x = env.ok('uploadPhoto', body);
  const y = env.ok('uploadPhoto', body);
  assert.equal(x.photoId, y.photoId);
  assert.equal(y.reused, true);
  const r = env.call('submit', { token: t2, day: 1, ...sampleSubmission(), photos: [{ photoId: x.photoId }] });
  assert.equal(r.error.code, 'VALIDATION');
  assert.equal(env.call('myPhoto', { token: t2, photoId: x.photoId }).error.code, 'FORBIDDEN');
  assert.ok(env.ok('myPhoto', { token: t1, photoId: x.photoId }).dataUrl.startsWith('data:image/jpeg;base64,'));
  // 다른 날짜 사진도 거부
  const r2 = env.call('submit', { token: t1, day: 2, ...sampleSubmission(), photos: [{ photoId: x.photoId }] });
  assert.equal(r2.error.code, 'VALIDATION');
  // 이미지가 아닌 파일 거부
  assert.equal(env.call('uploadPhoto', { ...body, clientUploadId: 'z', original: { base64: 'AAAA', mime: 'application/pdf' } }).error.code, 'VALIDATION');
});

test('마감·날짜별 개방', () => {
  const env = makeService({ start: '2026-12-07T01:00:00Z' });
  const admin = env.ok('adminLogin', { password: 'admin-pass-1234' }).token;
  const tok = login(env, '01');
  env.ok('adminSettings', { token: admin, set: { openMode: 'byDate', locks: { 1: true } } });
  const st = env.ok('myStatus', { token: tok }).status;
  assert.deepEqual(st.map((s) => s.state), ['locked', 'notyet', 'notyet', 'notyet']);
  assert.equal(env.call('uploadPhoto', { token: tok, day: 1, clientUploadId: 'q' }).error.code, 'CLOSED');
  env.clock.advance(2 * 24 * 3600 * 1000);
  assert.equal(env.ok('myStatus', { token: tok }).status[2].state, 'open');
});

test('관리자: 편집본은 원문을 보존하고 결과물에는 편집본 사용, 보류·비동의 처리', () => {
  const env = makeService();
  const admin = env.ok('adminLogin', { password: 'admin-pass-1234' }).token;
  assert.equal(env.call('adminLogin', { password: 'wrong' }).error.code, 'AUTH');
  const t1 = login(env, '01'), t2 = login(env, '02'), t3 = login(env, '03');
  for (const [t, d] of [[t1, 1], [t2, 1], [t3, 1]]) {
    const p = upload(env.ok, t, d);
    env.ok('submit', { token: t, day: d, ...sampleSubmission(), photos: [{ photoId: p }] });
  }
  const ov = env.ok('adminOverview', { token: admin });
  assert.equal(ov.perDay[0].submitted, 3);
  assert.equal(ov.totalStudents, 20);
  const subs = env.ok('adminSubmissions', { token: admin, day: 1 }).submissions;
  assert.equal(subs.length, 3);
  const s1 = subs.find((s) => s.studentId === '01');
  env.ok('adminUpdateSubmission', { token: admin, submissionId: s1.submissionId, patch: { editedOneLine: '선생님이 다듬은 한 줄', reviewStatus: 'approved', topics: ['friend'], submissionId: 'hack', studentId: '99' } });
  const after = env.storage.table('Submissions').all().find((s) => s.submissionId === s1.submissionId);
  assert.equal(after.oneLine, '낯선 도시에서 발견한 익숙함', '학생 원문 보존');
  assert.equal(after.editedOneLine, '선생님이 다듬은 한 줄');
  assert.equal(after.studentId, '01', '허용되지 않은 필드는 무시');
  const s2 = subs.find((s) => s.studentId === '02');
  env.ok('adminUpdateSubmission', { token: admin, submissionId: s2.submissionId, patch: { reviewStatus: 'hold' } });
  env.ok('adminUpsertStudent', { token: admin, student: { studentId: '03', exhibitConsent: false, name: '홍길동', displayName: '도쿄 탐험가' } });

  const ds = env.ok('adminDataset', { token: admin });
  assert.equal(ds.entries.length, 2, '보류(hold)는 결과물에서 제외');
  const e1 = ds.entries.find((e) => e.studentId === '01');
  assert.equal(e1.oneLine, '선생님이 다듬은 한 줄');
  assert.deepEqual(e1.topics, ['friend']);
  const e3 = ds.entries.find((e) => e.studentId === '03');
  assert.equal(e3.photos.length, 0, '전시 비동의 학생 사진은 결과물에서 제외');
  assert.equal(e3.displayName, '도쿄 탐험가');
  assert.ok(!JSON.stringify(ds).includes('홍길동'), '실명은 결과물 데이터에 포함되지 않음');
  assert.equal(env.ok('adminDataset', { token: admin, approvedOnly: true }).entries.length, 1);
});

test('가상 데이터 삭제(purge): 제출물·사진 파일 삭제, 확인 문구 필수', () => {
  const env = makeService();
  const admin = env.ok('adminLogin', { password: 'admin-pass-1234' }).token;
  const t = login(env, '01');
  const p = upload(env.ok, t, 1);
  env.ok('submit', { token: t, day: 1, ...sampleSubmission(), photos: [{ photoId: p }] });
  assert.equal(env.call('adminPurge', { token: admin }).error.code, 'VALIDATION');
  const ph = env.storage.table('Photos').all()[0];
  const r = env.ok('adminPurge', { token: admin, confirm: 'DELETE' });
  assert.equal(r.deletedPhotos, 1);
  assert.equal(env.storage.table('Submissions').all().length, 0);
  assert.throws(() => env.storage.files.read(ph.originalFileId));
  assert.equal(env.storage.table('Students').all().filter((s) => s.studentId !== '8888').length, 20, '학생 명단은 유지');
});

test('알 수 없는 action과 내부 오류는 안전한 메시지로 반환', () => {
  const env = makeService();
  assert.equal(env.call('setAdminPassword', {}).error.code, 'NOTFOUND');
  assert.equal(env.call('__proto__', {}).error.code, 'NOTFOUND');
  const orig = env.storage.table;
  env.storage.table = () => { throw new Error('disk exploded'); };
  const r = env.call('studentLogin', { studentId: '01', pin: '1234' });
  env.storage.table = orig;
  assert.equal(r.error.code, 'SERVER');
  assert.ok(!r.error.message.includes('disk'));
});

test('문구 편집: 관리자가 고친 미션이 학생 화면·결과물 데이터에 반영, 입력값 정리', () => {
  const P = require('../src/shared/program.js');
  const env = makeService();
  const admin = env.ok('adminLogin', { password: 'admin-pass-1234' }).token;
  const r = env.ok('adminSettings', {
    token: admin,
    set: { program: { schoolName: '송호고등학교', hack: 'x', days: { 2: { missions: ['지하철 안내판 사진 찍기', '  줄 서기\n문화 관찰하기  '], places: ['신주쿠역', '', '마이하마역'], question: '<b>새 질문</b>' }, 9: { theme: '없는 날' } } } }
  });
  assert.deepEqual(r.program.days[2].missions, ['지하철 안내판 사진 찍기', '줄 서기 문화 관찰하기']);
  assert.deepEqual(r.program.days[2].places, ['신주쿠역', '마이하마역']);
  assert.equal(r.program.hack, undefined, '허용되지 않은 항목은 저장 안 함');
  assert.equal(r.program.days[9], undefined);
  // 학생은 로그인·상태 조회 때 최신 문구를 받음
  const tok = login(env, '01');
  const st = env.ok('myStatus', { token: tok });
  assert.equal(st.program.days[2].missions[0], '지하철 안내판 사진 찍기');
  // 결과물 데이터에도 포함 → 적용하면 DAY 2만 바뀌고 나머지는 기본값
  const ds = env.ok('adminDataset', { token: admin });
  P.applyOverrides(ds.program);
  assert.equal(P.getDay(2).missions[1], '줄 서기 문화 관찰하기');
  assert.equal(P.getDay(2).theme, '즐거움 속에서 발견하는 일본');
  assert.equal(P.program.schoolName, '송호고등학교');
  // 되돌리기: 빈 값 저장 → 기본값
  const back = env.ok('adminSettings', { token: admin, set: { program: {} } });
  P.applyOverrides(back.program);
  assert.equal(P.getDay(2).missions[0], '일본 대중교통의 안내 및 배려 문화 발견하기');
  // 학생 토큰으로는 수정 불가
  assert.equal(env.call('adminSettings', { token: tok, set: { program: {} } }).error.code, 'AUTH');
});

test('학번 등록 → 첫 로그인 PIN 직접 설정 → 초기화 → 삭제', () => {
  const env = makeService({ students: 0 });
  const admin = env.ok('adminLogin', { password: 'admin-pass-1234' }).token;
  const b = env.ok('adminBulkStudents', { token: admin, text: '20301, 김벗\n20302\t이도쿄\t도쿄 탐험가\n20303\n잘못된 학번!!\n' });
  assert.equal(b.added, 3);
  assert.deepEqual(b.invalid, ['잘못된 학번!!']);
  assert.equal(env.ok('adminBulkStudents', { token: admin, text: '20301, 김벗2' }).updated, 1);
  // 등록 안 된 학번
  assert.equal(env.call('studentLogin', { studentId: '29999', pin: '' }).error.code, 'AUTH');
  // 첫 로그인: PIN 없이 → needPin
  const first = env.ok('studentLogin', { studentId: '20301', pin: '' });
  assert.equal(first.needPin, true);
  assert.equal(first.token, undefined, 'PIN을 정하기 전에는 토큰 없음');
  // 불일치 · 형식
  assert.match(env.call('studentSetPin', { studentId: '20301', pin: '5831', pinConfirm: '5832' }).error.message, /다릅니다/);
  assert.equal(env.call('studentSetPin', { studentId: '20301', pin: '58', pinConfirm: '58' }).error.code, 'VALIDATION');
  const set = env.ok('studentSetPin', { studentId: '20301', pin: '5831', pinConfirm: '5831' });
  assert.ok(set.token);
  // 이미 정한 PIN을 남이 덮어쓸 수 없음
  assert.equal(env.call('studentSetPin', { studentId: '20301', pin: '9152', pinConfirm: '9152' }).error.code, 'AUTH');
  // 기억하기 쉬운 숫자(1111 등)도 학생이 원하면 사용 가능
  assert.ok(env.ok('studentSetPin', { studentId: '20302', pin: '1111', pinConfirm: '1111' }).token);
  assert.equal(env.call('studentLogin', { studentId: '20301', pin: '' }).error.code, 'VALIDATION');
  assert.ok(env.ok('studentLogin', { studentId: '20301', pin: '5831' }).token);
  // 교사 초기화 → 다시 needPin
  env.ok('adminUpsertStudent', { token: admin, student: { studentId: '20301', pin: '' } });
  assert.equal(env.ok('studentLogin', { studentId: '20301', pin: '5831' }).needPin, true);
  // 삭제: 제출 기록 없으면 가능
  env.ok('adminDeleteStudent', { token: admin, studentId: '20303' });
  assert.equal(env.storage.table('Students').all().filter((s) => s.studentId !== '8888').length, 2);
});

test('모두의 기록: 공유 범위·보류·사진 비동의·학번 비노출', () => {
  const env = makeService();
  const admin = env.ok('adminLogin', { password: 'admin-pass-1234' }).token;
  const t1 = login(env, '01'), t2 = login(env, '02'), t3 = login(env, '03');
  const ids = {};
  for (const [id, t] of [['01', t1], ['02', t2], ['03', t3]]) {
    const ph = env.ok('uploadPhoto', { token: t, day: 1, clientUploadId: 'u' + id, original: { base64: require('./helpers.js').TINY_JPEG, mime: 'image/jpeg' }, display: { base64: require('./helpers.js').TINY_JPEG, width: 1, height: 1 }, thumb: { base64: require('./helpers.js').TINY_JPEG } }).photoId;
    ids[id] = ph;
    env.ok('submit', { token: t, day: 1, ...sampleSubmission({ oneLine: id + '번의 한 줄' }), photos: [{ photoId: ph }] });
  }
  const subs = env.ok('adminSubmissions', { token: admin }).submissions;
  env.ok('adminUpdateSubmission', { token: admin, submissionId: subs.find((s) => s.studentId === '02').submissionId, patch: { reviewStatus: 'hold' } });
  env.ok('adminUpdateSubmission', { token: admin, submissionId: subs.find((s) => s.studentId === '01').submissionId, patch: { reviewStatus: 'approved', editedOneLine: '다듬은 한 줄' } });
  env.ok('adminUpsertStudent', { token: admin, student: { studentId: '03', exhibitConsent: false } });

  const g = env.ok('galleryList', { token: t3 });
  assert.equal(g.enabled, true);
  assert.equal(g.entries.length, 2, '보류(02) 제외');
  assert.ok(!JSON.stringify(g).includes('"studentId"'), '학번은 내려가지 않음');
  const mine = g.entries.find((e) => e.mine);
  assert.equal(mine.photos.length, 0, '사진 비동의 학생은 글만');
  assert.equal(g.entries.find((e) => !e.mine).oneLine, '다듬은 한 줄', '교사 수정본이 보임');
  // 사진: 공유 대상만
  assert.ok(env.ok('galleryPhotos', { token: t3, photoIds: [ids['01']] }).photos[ids['01']]);
  assert.deepEqual(env.ok('galleryPhotos', { token: t3, photoIds: [ids['02'], ids['03']] }).photos, {});
  // 승인만 공개
  env.ok('adminSettings', { token: admin, set: { shareMode: 'approved' } });
  assert.equal(env.ok('galleryList', { token: t3 }).entries.length, 1);
  // 닫기
  env.ok('adminSettings', { token: admin, set: { shareMode: 'off' } });
  assert.equal(env.ok('galleryList', { token: t3 }).enabled, false);
  assert.equal(env.ok('myStatus', { token: t3 }).share, false);
  assert.equal(env.call('galleryList', { token: 'x' }).error.code, 'AUTH');
});

test('사진은 하루 1장: 2장 제출은 서버에서 거부', () => {
  const env = makeService();
  const tok = login(env, '01');
  const a = upload(env.ok, tok, 1), b = upload(env.ok, tok, 1);
  const r = env.call('submit', { token: tok, day: 1, ...sampleSubmission(), photos: [{ photoId: a }, { photoId: b }] });
  assert.equal(r.error.code, 'VALIDATION');
  assert.match(r.error.extra.fields.photos, /최대 1장/);
  assert.equal(env.ok('submit', { token: tok, day: 1, ...sampleSubmission(), photos: [{ photoId: a }] }).status, 'created');
});

test('관리자 비밀번호를 8888로 바꾸기 (현재 비밀번호 확인)', () => {
  const env = makeService();
  const admin = env.ok('adminLogin', { password: 'admin-pass-1234' }).token;
  assert.equal(env.call('adminChangePassword', { token: admin, current: 'wrong', next: '8888', confirm: '8888' }).error.code, 'AUTH_CURRENT');
  assert.equal(env.call('adminChangePassword', { token: admin, current: 'admin-pass-1234', next: '8888', confirm: '8889' }).error.code, 'VALIDATION');
  assert.equal(env.call('adminChangePassword', { token: admin, current: 'admin-pass-1234', next: '88', confirm: '88' }).error.code, 'VALIDATION');
  env.ok('adminChangePassword', { token: admin, current: 'admin-pass-1234', next: '8888', confirm: '8888' });
  assert.ok(env.ok('adminLogin', { password: '8888' }).token);
  assert.ok(env.ok('adminLogin', { password: ' 8888 ' }).token, '앞뒤 공백 무시');
  assert.equal(env.call('adminLogin', { password: 'admin-pass-1234' }).error.code, 'AUTH');
  // 학생 토큰으로는 불가
  const st = env.students[0];
  const tok = env.ok('studentLogin', { studentId: st.studentId, pin: st.pin }).token;
  assert.equal(env.call('adminChangePassword', { token: tok, current: '8888', next: '1111', confirm: '1111' }).error.code, 'AUTH');
});

test('PIN을 잊어 5번 틀려 잠긴 학생도 교사가 초기화하면 바로 새 PIN 설정', () => {
  const env = makeService();
  const admin = env.ok('adminLogin', { password: 'admin-pass-1234' }).token;
  for (let i = 0; i < 5; i++) env.call('studentLogin', { studentId: '04', pin: '9999' === env.students[3].pin ? '9998' : '9999' });
  assert.equal(env.call('studentLogin', { studentId: '04', pin: '0000' }).error.code, 'LOCKED');
  env.ok('adminUpsertStudent', { token: admin, student: { studentId: '04', pin: '' } });
  assert.equal(env.ok('studentLogin', { studentId: '04', pin: '' }).needPin, true);
  assert.ok(env.ok('studentSetPin', { studentId: '04', pin: '2468', pinConfirm: '2468' }).token);
});

test('교사 테스트 계정 8888: 자동 생성, 결과물·모두의 기록·집계 제외', () => {
  const env = makeService();
  const admin = env.ok('adminLogin', { password: 'admin-pass-1234' }).token;
  const t = env.storage.table('Students').all().find((s) => s.studentId === '8888');
  assert.ok(t && t.active && !t.pin, '관리자 로그인 때 자동 생성, PIN은 교사가 첫 로그인 때 설정');
  const tok = env.ok('studentSetPin', { studentId: '8888', pin: '8888', pinConfirm: '8888' }).token;
  const ph = upload(env.ok, tok, 1);
  env.ok('submit', { token: tok, day: 1, ...sampleSubmission({ oneLine: '교사 테스트 한 줄' }), photos: [{ photoId: ph }] });
  const st1 = login(env, '01');
  env.ok('submit', { token: st1, day: 1, ...sampleSubmission(), photos: [{ photoId: upload(env.ok, st1, 1) }] });
  const ov = env.ok('adminOverview', { token: admin });
  assert.equal(ov.perDay[0].submitted, 1, '집계에서 제외');
  assert.equal(ov.totalStudents, 20);
  assert.ok(ov.cells['8888'][1], '현황표에는 보임');
  const ds = env.ok('adminDataset', { token: admin });
  assert.ok(!ds.entries.some((e) => e.oneLine === '교사 테스트 한 줄'), '결과물 제외');
  assert.ok(!ds.students.some((s) => s.studentId === '8888'));
  assert.equal(env.ok('galleryList', { token: st1 }).entries.length, 1, '학생에게는 안 보임');
  assert.equal(env.ok('galleryList', { token: tok }).entries.length, 2, '교사 테스트 본인에게는 보임');
  // 다시 로그인해도 중복 생성 안 됨
  env.ok('adminLogin', { password: 'admin-pass-1234' });
  assert.equal(env.storage.table('Students').all().filter((s) => s.studentId === '8888').length, 1);
});

test('로그인 잠금: 등록 안 된 학번은 잠그지 않음, 교사 잠금 해제(PIN 유지), 10분', () => {
  const P = require('../src/shared/program.js');
  assert.equal(P.program.rules.loginLockMinutes, 10);
  const env = makeService();
  const admin = env.ok('adminLogin', { password: 'admin-pass-1234' }).token;
  // 등록 전 학번으로 여러 번 시도해도 잠기지 않음 → 등록 후 바로 로그인 가능
  for (let i = 0; i < 8; i++) assert.equal(env.call('studentLogin', { studentId: '30101', pin: '' }).error.code, 'AUTH');
  env.ok('adminBulkStudents', { token: admin, text: '30101' });
  assert.equal(env.ok('studentLogin', { studentId: '30101', pin: '' }).needPin, true);
  // PIN 5번 틀림 → 잠김 → 교사 화면에 표시 → 잠금 해제 → 원래 PIN으로 로그인
  const st = env.students[4];
  const wrong = st.pin === '0000' ? '1111' : '0000';
  for (let i = 0; i < 5; i++) env.call('studentLogin', { studentId: st.studentId, pin: wrong });
  assert.equal(env.call('studentLogin', { studentId: st.studentId, pin: st.pin }).error.code, 'LOCKED');
  assert.match(env.call('studentLogin', { studentId: st.studentId, pin: st.pin }).error.message, /10분/);
  assert.equal(env.ok('adminStudents', { token: admin }).students.find((s) => s.studentId === st.studentId).locked, true);
  env.ok('adminUnlockStudent', { token: admin, studentId: st.studentId });
  assert.equal(env.ok('adminStudents', { token: admin }).students.find((s) => s.studentId === st.studentId).locked, false);
  assert.ok(env.ok('studentLogin', { studentId: st.studentId, pin: st.pin }).token, 'PIN은 그대로');
  const tok = env.ok('studentLogin', { studentId: st.studentId, pin: st.pin }).token;
  assert.equal(env.call('adminUnlockStudent', { token: tok, studentId: st.studentId }).error.code, 'AUTH');
});

test('팜플렛 함께한 벗들: 명단을 켜면 학번·이름, 끄면 표시 이름 (테스트 계정 제외)', () => {
  const Layout = require('../src/shared/layout.js');
  const env = makeService({ students: 0 });
  const admin = env.ok('adminLogin', { password: 'admin-pass-1234' }).token;
  env.ok('adminBulkStudents', { token: admin, text: '10325, 김벗, 학생1\n10301, 이도쿄, 학생2\n10340' });
  const texts = (ds) => Layout.pamphlet(ds, 'A5').pages[14].els.filter((e) => e.t === 'text').map((e) => e.text).join('|');
  const on = env.ok('adminDataset', { token: admin, withRoster: true });
  assert.deepEqual(on.roster.map((r) => r.studentId), ['10301', '10325', '10340'], '학번 순, 8888 제외');
  const t1 = texts(on);
  assert.ok(t1.includes('10301 이도쿄') && t1.includes('10325 김벗') && t1.includes('10340'));
  assert.ok(!t1.includes('학생1'));
  const off = env.ok('adminDataset', { token: admin });
  assert.equal(off.roster, undefined, '켜지 않으면 실명 명단은 내려가지 않음');
  assert.ok(texts(off).includes('학생1') && !texts(off).includes('김벗'));
});

test('팜플렛 표지: DAY별 대표(메인) 사진과 다른 사진, 교사가 고른 표지 사진 우선', () => {
  const Layout = require('../src/shared/layout.js');
  const env = makeService();
  const admin = env.ok('adminLogin', { password: 'admin-pass-1234' }).token;
  const ids = {};
  for (const id of ['01', '02', '03']) {
    const t = login(env, id);
    for (const d of [1, 2, 3, 4]) {
      const ph = upload(env.ok, t, d);
      ids[id + d] = ph;
      env.ok('submit', { token: t, day: d, ...sampleSubmission(), photos: [{ photoId: ph }] });
    }
  }
  env.ok('adminSettings', { token: admin, set: { heroes: { 1: ids['011'], 2: ids['012'], 3: ids['013'], 4: ids['014'] } } });
  const imgs = (ds) => {
    const doc = Layout.pamphlet(ds, 'A5');
    const cover = doc.pages[0].els.filter((e) => e.t === 'img' && e.src.indexOf('asset:') !== 0).map((e) => e.src);
    const openers = [3, 5, 7, 9].map((i) => doc.pages[i].els.find((e) => e.t === 'img' && e.src.indexOf('asset:') !== 0).src);
    return { cover, openers };
  };
  let r = imgs(env.ok('adminDataset', { token: admin }));
  assert.equal(r.cover.length, 4);
  assert.deepEqual(r.openers, [ids['011'], ids['012'], ids['013'], ids['014']], 'DAY 여는 면은 메인 사진');
  r.cover.forEach((id, i) => assert.notEqual(id, r.openers[i], 'DAY ' + (i + 1) + ' 표지 사진은 메인과 다름'));
  // 교사가 표지 사진 지정
  env.ok('adminSettings', { token: admin, set: { covers: { 1: ids['031'] } } });
  r = imgs(env.ok('adminDataset', { token: admin }));
  assert.equal(r.cover[0], ids['031']);
});
