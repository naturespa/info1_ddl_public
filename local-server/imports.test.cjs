const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { inflateRawSync } = require('node:zlib');
const { createServer } = require('./server.cjs');
const reports = require('./reports.cjs');
function record(code = '1101', name = '試験 太郎', score = 100) {
  const value = { version: 6, studentCode: code, exportedAt: '2026-11-24T00:00:00.000Z', lastLesson: '', exams: [], examDetails: [] };
  if (name !== undefined) value.studentName = name;
  for (const key of ['drafts', 'submissions', 'experiments', 'understanding', 'wordDrafts', 'wordSubmissions', 'missionNotes', 'boughtHints', 'practiced', 'coins', 'attitude', 'summary', 'retakes', 'gLocks']) value[key] = {};
  value.summary = { totalScore: score, totalMax: 200, areas: [{ area: 'デジタル', totalScore: 50, perspective: { knowledge: 50, thinking: 50, attitude: 100 } }, { area: 'データ活用', totalScore: score - 50, perspective: { knowledge: 80, thinking: 50, attitude: 70 } }] };
  return value;
}
async function context(callback, rosterText = '4桁番号,生徒名\n1101,試験 太郎\n1102,試験 次郎\n1201,試験 花子\n') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ddl-import-')), dataDir = path.join(dir, 'data'), rosterFile = path.join(dir, 'meibo.csv');
  await fs.writeFile(rosterFile, rosterText);
  const server = createServer({ dataDir, rosterFile: rosterFile.replace(/csv$/, 'scv') });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const root = `http://127.0.0.1:${server.address().port}`;
  const html = await (await fetch(root + '/admin')).text(), token = /const ADMIN_TOKEN='([^']+)'/.exec(html)[1];
  const list = async () => (await (await fetch(root + '/api/admin/submissions')).json());
  const post = async value => { const res = await fetch(root + '/api/submissions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) }); assert.equal(res.status, 201); return res.json(); };
  const imp = (value, preview = false, headers = {}) => fetch(root + '/api/admin/import' + (preview ? '/preview' : ''), { method: 'POST', headers: { Origin: root, 'Content-Type': 'application/json', 'X-DDL-Admin': token, 'X-DDL-File-Name': encodeURIComponent('../../生徒のJSON.json'), ...headers }, body: Buffer.isBuffer(value) || typeof value === 'string' ? value : JSON.stringify(value) });
  const change = (action, value) => fetch(root + '/api/admin/records/' + action, { method: 'POST', headers: { Origin: root, 'Content-Type': 'application/json', 'X-DDL-Admin': token }, body: JSON.stringify(value) });
  try { await callback({ root, dir, dataDir, rosterFile, list, post, imp, change }); }
  finally { await new Promise(resolve => server.close(resolve)); await fs.rm(dir, { recursive: true, force: true }); }
}
async function snapshot(dir) {
  let names; try { names = await fs.readdir(dir); } catch (e) { if (e.code === 'ENOENT') return new Map(); throw e; }
  const files = new Map(); for (const name of names) { const file = path.join(dir, name); if ((await fs.stat(file)).isFile()) files.set(name, await fs.readFile(file)); }
  return files;
}
function sheet(bytes) {
  let pos = 0;
  while (bytes.readUInt32LE(pos) === 0x04034b50) {
    const n = bytes.readUInt16LE(pos + 26), extra = bytes.readUInt16LE(pos + 28), size = bytes.readUInt32LE(pos + 18), start = pos + 30 + n + extra;
    const name = bytes.subarray(pos + 30, pos + 30 + n).toString();
    if (name === 'xl/worksheets/sheet1.xml') return inflateRawSync(bytes.subarray(start, start + size)).toString();
    pos = start + size;
  }
}
test('roster lists every student before any submissions, including classes with no records', async () => context(async ({ list, root, dataDir }) => {
  const result = await list(); assert.equal(result.records.length, 0); assert.equal(result.rosterStudents.length, 3);
  assert.deepEqual(result.rosterSummary, { total: 3, submitted: 0, missing: 3, needsReview: 0, outsideRoster: 0 });
  assert.ok(result.rosterStudents.every(s => s.submissionStatus === 'missing'));
  assert.equal((await snapshot(dataDir)).size, 0);
  const res = await fetch(root + '/api/admin/roster.xlsx?class=12&status=missing'); assert.equal(res.status, 200);
  const xml = sheet(Buffer.from(await res.arrayBuffer())); assert.match(xml, /1201/); assert.match(xml, /試験 花子/); assert.doesNotMatch(xml, /1101/); assert.match(xml, /未提出/);
}));
test('preview never writes; multiple different imports append exact bytes and feed grades/survey/roster', async () => context(async ({ imp, list, dataDir, root }) => {
  const a = record('1101'), b = record('1201', '試験 花子', 160);
  b.examDetails = [{ area: 'データ活用', kind: '本試験', setId: 'data-1', finishedAt: b.exportedAt, score: 55, max: 100, byViewpoint: [{ key: '知識・技能', points: 20, maxPoints: 30 }, { key: '思考・判断・表現', points: 35, maxPoints: 70 }], survey: { version: 2, answeredAt: b.exportedAt, topicNote: '取り込んだ回答' } }];
  const bytes = Buffer.from('\ufeff' + JSON.stringify(b, null, 4));
  const before = await snapshot(dataDir);
  assert.equal((await imp(a, true)).status, 200); assert.equal((await imp(bytes, true)).status, 200);
  assert.deepEqual(await snapshot(dataDir), before);
  const results = [];
  for (const value of [a, bytes]) { const res = await imp(value); assert.equal(res.status, 200); results.push(await res.json()); }
  assert.ok(results.every(r => r.status === 'imported'));
  const result = await list(); assert.equal(result.records.length, 2); assert.equal(result.skipped, 0); assert.equal(result.rosterSummary.submitted, 2); assert.equal(result.rosterSummary.missing, 1);
  assert.deepEqual(await fs.readFile(path.join(dataDir, results[1].file)), bytes);
  const imported = result.records.find(r => r.studentCode === '1201'); assert.equal(imported.imported, true); assert.equal(imported.originalFileName, '生徒のJSON.json');
  assert.equal(reports.selectedExam(imported, 'データ活用').knowledge, 20); assert.equal(reports.selectedSurvey(imported).survey.topicNote, '取り込んだ回答');
  assert.equal((await fs.readdir(dataDir)).includes('admin-state.json'), false);
  assert.equal((await fetch(root + '/api/admin/grades.xlsx')).status, 200);
  assert.equal((await fetch(root + '/api/admin/surveys.xlsx')).status, 200);
}));
test('identical JSON, including whitespace/key order changes and concurrent import, is skipped', async () => context(async ({ post, imp, list, dataDir }) => {
  const a = record(); await post(a);
  const before = await snapshot(dataDir), reordered = Object.fromEntries(Object.entries(a).reverse());
  const res = await imp(JSON.stringify(reordered, null, 4)); assert.equal((await res.json()).status, 'duplicate');
  assert.deepEqual(await snapshot(dataDir), before);
  const newValue = record('1102', '試験 次郎');
  const responses = await Promise.all([imp(newValue), imp(newValue)]);
  const statuses = await Promise.all(responses.map(async r => (await r.json()).status)); assert.deepEqual(statuses.sort(), ['duplicate', 'imported']);
  assert.equal((await list()).records.length, 2);
}));
test('old JSON adds history without displacing the existing latest result or changing any old file/state', async () => context(async ({ post, imp, list, change, dataDir, root }) => {
  const current = record('1101', '試験 太郎', 180); current.exportedAt = new Date().toISOString(); await post(current);
  const first = (await list()).records[0];
  const edit = await change('edit', { file: first.file, revision: 0, studentCode: '1101', studentName: '試験 太郎', scope: 'file' }); assert.equal(edit.status, 200);
  const baseline = await snapshot(dataDir), csvBefore = await (await fetch(root + '/api/admin/summary.csv')).text();
  const old = record('1101', '試験 太郎', 60), preview = await (await imp(old, true)).json(); assert.equal(preview.olderThanLatest, true);
  const result = await (await imp(old)).json(); assert.equal(result.status, 'imported');
  const after = await list(), selected = reports.filterRecords(after.records, new URLSearchParams());
  assert.equal(after.records.length, 2); assert.equal(selected[0].file, first.file); assert.equal(selected[0].totalScore, 180);
  for (const [name, bytes] of baseline) assert.deepEqual(await fs.readFile(path.join(dataDir, name)), bytes);
  const csvAfter = await (await fetch(root + '/api/admin/summary.csv')).text();
  for (const row of csvBefore.split('\r\n').filter(Boolean)) assert.ok(csvAfter.includes(row));
  assert.equal(after.rosterStudents.find(s => s.studentCode === '1101').latestFile, first.file);
}));
test('invalid JSON, wrong version, bad code, oversize, wrong origin/token never modify existing records', async () => context(async ({ post, imp, dataDir }) => {
  await post(record()); const before = await snapshot(dataDir);
  for (const value of ['{', JSON.stringify({ ...record(), version: 5 }), JSON.stringify({ ...record(), studentCode: '../x' }), JSON.stringify({ ...record(), exams: [null] }), JSON.stringify({ ...record(), summary: { areas: [null] } }), Buffer.from([0xff, 0xfe, 0x00])]) assert.equal((await imp(value)).status, 400);
  assert.equal((await imp(record('1102'), false, { 'X-DDL-Admin': 'wrong' })).status, 403);
  assert.equal((await imp(record('1102'), false, { Origin: 'https://naturespa.github.io' })).status, 403);
  assert.equal((await imp('x'.repeat(2 * 1024 * 1024 + 1))).status, 413);
  assert.equal((await imp(record(), false, { 'Content-Encoding': 'gzip' })).status, 415);
  assert.deepEqual(await snapshot(dataDir), before);
}));
test('roster flags mismatched names, outside-roster submissions and corrected identities without auto-editing', async () => context(async ({ post, list, change }) => {
  await post(record('1101', '別人 太郎')); await post(record('9999', '名簿外 次郎'));
  let result = await list(); assert.equal(result.rosterSummary.needsReview, 1); assert.equal(result.rosterSummary.outsideRoster, 1);
  const s = result.rosterStudents.find(s => s.studentCode === '1101'); assert.equal(s.submissionStatus, 'submitted'); assert.equal(s.needsReview, true); assert.equal(result.rosterSummary.missing, 2);
  const r = result.records.find(r => r.studentCode === '9999');
  assert.equal((await change('edit', { file: r.file, revision: 0, studentCode: '1201', studentName: '試験 花子', scope: 'file' })).status, 200);
  result = await list(); assert.equal(result.rosterSummary.outsideRoster, 0); assert.equal(result.rosterStudents.find(s => s.studentCode === '1201').submissionStatus, 'submitted');
}));
test('archived duplicates are not restored or reimported, and roster treats trash as missing', async () => context(async ({ post, list, change, imp, dataDir }) => {
  const a = record(); await post(a); const r = (await list()).records[0];
  assert.equal((await change('archive', { files: [r.file] })).status, 200);
  const before = await snapshot(dataDir), result = await (await imp(a)).json(); assert.equal(result.status, 'duplicate'); assert.equal(result.archivedDuplicate, true);
  assert.deepEqual(await snapshot(dataDir), before);
  const after = await list(); assert.equal(after.records.length, 0); assert.equal(after.archivedRecords.length, 1); assert.equal(after.rosterStudents[0].submissionStatus, 'missing'); assert.equal(after.rosterStudents[0].archivedCount, 1);
}));
test('duplicate roster numbers keep every roster row visible and missing roster fails explicitly', async () => context(async ({ post, list, root, rosterFile }) => {
  await post(record()); let result = await list(); assert.equal(result.rosterStudents.length, 3); assert.equal(result.rosterSummary.submitted, 2); assert.equal(result.rosterSummary.needsReview, 2);
  await fs.rm(rosterFile); result = await list(); assert.equal(result.roster.status, 'missing'); assert.equal(result.rosterStudents.length, 0);
  assert.equal((await fetch(root + '/api/admin/roster.xlsx')).status, 409);
}, '出席番号,名前\n1101,試験 太郎\n1101,別人 太郎\n1201,試験 花子\n'.replace('出席番号', '受験番号')));
