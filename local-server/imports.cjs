// 手動取り込みは新規ファイルの追加だけ。既存JSONと管理者の修正情報は書き換えない。
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const queues = new Map();
function decodeJson(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\ufeff/, '');
  return JSON.parse(text);
}
function fingerprint(value) {
  function stable(v, depth = 0) {
    if (depth > 100) throw new Error('JSONの入れ子が深すぎます。');
    if (Array.isArray(v)) return '[' + v.map(x => stable(x, depth + 1)).join(',') + ']';
    if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stable(v[k], depth + 1)).join(',') + '}';
    return JSON.stringify(v);
  }
  return createHash('sha256').update(stable(value)).digest('hex');
}
async function readReceipt(dataDir, id) {
  try {
    const receipt = JSON.parse(await fs.readFile(path.join(dataDir, '.import-receipts', id + '.json'), 'utf8'));
    if (receipt.version !== 1 || receipt.receiptId !== id || !Number.isFinite(Date.parse(receipt.orderAt))) throw new Error('Invalid import receipt');
    return receipt;
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function queue(dataDir, callback) {
  const previous = queues.get(dataDir) || Promise.resolve();
  const task = previous.catch(() => {}).then(callback);
  queues.set(dataDir, task);
  task.finally(() => { if (queues.get(dataDir) === task) queues.delete(dataDir); }).catch(() => {});
  return task;
}
async function inspect({ bytes, dataDir, validRecord, filePattern, readManaged }) {
  let record, hash;
  try {
    record = decodeJson(bytes);
    if (!validRecord(record)) throw new Error('Invalid record');
    if (record.exams.some(e => !e || typeof e !== 'object' || Array.isArray(e))) throw new Error('Invalid exams');
    if (Array.isArray(record.summary.areas) && record.summary.areas.some(a => !a || typeof a !== 'object' || Array.isArray(a))) throw new Error('Invalid areas');
    hash = fingerprint(record);
  } catch { const error = new Error('DDLのJSON保存で出力したバージョン6のUTF-8ファイルを選んでください。形式が正しくないため取り込んでいません。'); error.status = 400; throw error; }
  // 管理情報が読めない場合も取り込みを止め、既存の修正・ごみ箱を維持する。
  const managed = await readManaged();
  const all = [...managed.records, ...managed.archivedRecords];
  const duplicate = [];
  for (const r of all) {
    if (!filePattern.test(r.file)) continue;
    try { if (fingerprint(decodeJson(await fs.readFile(path.join(dataDir, r.file)))) === hash) duplicate.push(r); }
    catch (error) { if (error.code && error.code !== 'ENOENT') throw error; }
  }
  const latest = managed.records.find(r => r.studentCode === record.studentCode);
  const sourceTime = Date.parse(record.exportedAt);
  const warnings = [];
  if (!record.studentName) warnings.push('提出に名前がありません。取り込み後に名簿照合で確認してください。');
  if (sourceTime > Date.now() + 86400000) warnings.push('JSONの作成日時が未来になっています。生徒端末の時計を確認してください。');
  const olderThanLatest = !!latest && sourceTime <= Date.parse(latest.orderAt || latest.receivedAt);
  if (olderThanLatest && !duplicate.length) warnings.push('既存の最新提出と同じ日時か、それより古いJSONです。履歴に追加し、「最新だけ」は既存の結果を優先します。');
  return { record, hash, preview: { studentCode: record.studentCode, studentName: record.studentName || '', exportedAt: record.exportedAt,
    totalScore: record.summary?.totalScore ?? null, totalMax: record.summary?.totalMax ?? null,
    duplicate: duplicate.length > 0, archivedDuplicate: duplicate.length > 0 && duplicate.every(r => r.archivedAt), olderThanLatest,
    existingFile: duplicate[0]?.file ?? null, warnings } };
}
function importRecord(options) {
  return queue(options.dataDir, async () => {
    // 実行時にも再検証・重複確認する（同時操作や再クリックでも二重登録しない）。
    const { record, hash, preview } = await inspect(options);
    if (preview.duplicate) return { ok: true, status: 'duplicate', ...preview };
    const receiptId = randomUUID(), receivedAt = new Date().toISOString();
    // 同時刻の既存受信を優先できるよう、取り込みの並び順はJSON作成日時を用いる。
    const orderAt = new Date(Math.min(Date.parse(record.exportedAt), Date.now())).toISOString();
    const filename = `${record.studentCode}_${receivedAt.replace(/[:.]/g, '-')}_${receiptId}.json`;
    const receiptDir = path.join(options.dataDir, '.import-receipts'), receiptPath = path.join(receiptDir, receiptId + '.json');
    const target = path.join(options.dataDir, filename);
    const originalName = typeof options.originalName === 'string' ? options.originalName.split(/[\\/]/).pop().replace(/[\u0000-\u001f]/g, '').slice(0, 200) : '';
    await fs.mkdir(receiptDir, { recursive: true });
    await fs.writeFile(receiptPath, JSON.stringify({ version: 1, receiptId, file: filename, receivedAt, orderAt, originalName, hash }, null, 2), { flag: 'wx', mode: 0o600, flush: true });
    let handle;
    try {
      handle = await fs.open(target, 'wx', 0o600);
      await handle.writeFile(options.bytes);
      await handle.sync();
      await handle.close(); handle = null;
    } catch (error) {
      if (handle) { await handle.close().catch(() => {}); await fs.rm(target, { force: true }).catch(() => {}); }
      await fs.rm(receiptPath, { force: true }).catch(() => {});
      throw error;
    }
    return { ok: true, status: 'imported', ...preview, file: filename, receiptId, receivedAt };
  });
}
module.exports = { decodeJson, readReceipt, inspect, importRecord };
