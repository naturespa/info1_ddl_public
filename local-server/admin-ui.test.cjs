const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vm = require('node:vm');
const reports = require('./reports.cjs');

// 実際の画面スクリプトを小さなDOM上で実行。APIの検証とは別に、切替・絞込・表示を確認。
test('admin UI switches views, filters exports, distinguishes zero and missing, opens edit/survey dialogs, lists missing students and imports mixed files', async () => {
  class Element {
    constructor(tag = 'div') { this.tagName = tag; this.children = []; this.events = {}; this.dataset = {}; this.value = ''; this.attrs = {}; this._text = ''; this.classList = { toggle() {} }; }
    set textContent(v) { this._text = String(v ?? ''); this.children = []; }
    get textContent() { return this._text + this.children.map(c => c.textContent || '').join(''); }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this._text = ''; this.children = [...children]; }
    addEventListener(name, cb) { this.events[name] = cb; }
    setAttribute(name, v) { this.attrs[name] = v; }
    add(child) { this.children.push(child); }
    showModal() { this.open = true; }
    close() { this.open = false; }
    click() { return this.events.click?.({ target: this }); }
  }
  const ids = new Map(), get = id => { if (!ids.has(id)) ids.set(id, new Element()); return ids.get(id); };
  const tabs = ['submissions', 'grades', 'surveys', 'trash', 'roster'].map(tab => { const e = new Element('button'); e.dataset.tab = tab; return e; });
  const modes = ['latest', 'all'].map(mode => { const e = new Element('button'); e.dataset.mode = mode; return e; });
  const savedSurvey = { version: 2, answeredAt: '2026-11-24T00:00:00Z', digital: { understand: 4 }, data: { understand: 5 }, before: [0], now: [5], topicNote: '試験用の疑問' };
  const raw = { summary: { areas: [{ area: 'デジタル', perspective: { knowledge: 0, thinking: 50, attitude: 100 } }] }, examDetails: [{ area: 'データ活用', kind: '本試験', setId: 'data-1', finishedAt: '2026-11-24T00:00:00Z', byViewpoint: [{ key: '知識・技能', points: 20, maxPoints: 30 }, { key: '思考・判断・表現', points: 35, maxPoints: 70 }], survey: savedSurvey }] };
  const records = [{ file: 'fixture1.json', studentCode: '1101', studentName: '試験 太郎', receivedAt: '2026-11-24T00:00:00Z', receiptId: 'fixture1', exams: [], examCount: 1, rosterStatus: 'matched', report: reports.enrich(raw) }, { file: 'fixture2.json', studentCode: '1202', studentName: '試験 花子', receivedAt: '2026-11-23T00:00:00Z', receiptId: 'fixture2', exams: [], examCount: 0, report: reports.enrich({}) }];
  const imported=new Set();
  const students=()=>['1101','1202','1301','1401'].map((code,index)=>{const r=records.find(r=>r.studentCode===code);return {studentCode:code,rosterName:['試験 太郎','試験 花子','未提出 次郎','追加 三郎'][index],submittedName:r?.studentName||'',submissionStatus:r?'submitted':'missing',submissionCount:r?1:0,receivedAt:r?.receivedAt,latestFile:r?.file,needsReview:false};});
  get('exam-kind').value = '本試験'; get('survey-group').value = 'overview';
  const context = vm.createContext({
    document: { getElementById: get, createElement: tag => new Element(tag), querySelectorAll: sel => sel === '[data-tab]' ? tabs : sel === '[data-mode]' ? modes : [] },
    Option: function(label, value) { const e = new Element('option'); e.textContent = label; e.value = value; return e; },
    location: { protocol: 'http:' }, URLSearchParams, navigator: {}, setTimeout,
    fetch: async (url,init) => {
      if(url.startsWith('/api/admin/import')){const value=JSON.parse(Buffer.from(init.body).toString());const key=JSON.stringify(value);if(url.endsWith('/preview'))return {ok:true,json:async()=>({ok:true,studentCode:value.studentCode,studentName:value.studentName,exportedAt:'2026-12-02T00:00:00Z',duplicate:false,warnings:[]})};if(imported.has(key))return {ok:true,json:async()=>({ok:true,status:'duplicate'})};imported.add(key);records.push({file:'imported.json',studentCode:value.studentCode,studentName:value.studentName,receivedAt:'2026-12-02T00:00:00Z',receiptId:'imported',exams:[],examCount:0,report:reports.enrich({})});return {ok:true,json:async()=>({ok:true,status:'imported'})};}
      const rosterStudents=students();return {ok:true,json:async()=>url==='/api/admin/network'?{addresses:[]}:{ok:true,records,archivedRecords:[],roster:{status:'ready',count:4},rosterStudents,rosterSummary:{total:4,submitted:rosterStudents.filter(s=>s.submissionStatus==='submitted').length,missing:rosterStudents.filter(s=>s.submissionStatus==='missing').length}}};
    }
  });
  const html = await fs.readFile(path.join(__dirname, 'admin.html'), 'utf8');
  const script = html.match(/<script nonce="__DDL_NONCE__">([\s\S]*?)<\/script>/)[1];
  vm.runInContext(script, context); await new Promise(resolve => setImmediate(resolve));
  assert.equal(get('rows').children.length, 2);
  await tabs[1].click(); assert.equal(get('grade-view').hidden, false); assert.equal(get('submission-view').hidden, true);
  const first = get('grade-rows').children[0]; assert.match(first.textContent, /0 \/ 100/); assert.match(first.textContent, /20 \/ 30/); assert.match(first.textContent, /35 \/ 70/); assert.match(first.textContent, /対象外/); assert.match(first.textContent, /内訳なし/);
  get('class-filter').value = '11'; get('class-filter').events.change();
  assert.equal(get('grade-rows').children.length, 1);
  get('grade-export').click(); assert.match(context.location.href, /grades.xlsx\?/); assert.match(context.location.href, /class=11/);
  await tabs[2].click(); assert.match(get('survey-rows').textContent, /試験用の疑問/); assert.match(get('report-summary').textContent, /未回答 0件/);
  get('survey-group').value = 'self'; get('survey-group').events.change(); assert.match(get('survey-rows').textContent, /判断できない/);
  const last = get('survey-rows').children[0].children.at(-1); last.children[0].click(); assert.equal(get('survey-dialog').open, true); assert.match(get('survey-details').textContent, /試験用の疑問/);
  await tabs[0].click(); const actions = get('rows').children[0].children.at(-1); actions.children[1].click(); assert.equal(get('edit-dialog').open, true); assert.equal(get('edit-code').value, '1101');
  actions.children[2].click(); assert.equal(get('action-dialog').open, true); assert.match(get('action-warning').textContent, /元JSONは残り/);
  get('class-filter').value='';get('class-filter').events.change();await tabs[4].click();assert.equal(get('roster-view').hidden,false);assert.equal(get('roster-rows').children.length,4);assert.match(get('roster-rows').textContent,/未提出 次郎/);
  assert.ok(get('class-filter').children.some(o=>o.value==='13'));get('submission-status').value='missing';get('submission-status').events.change();assert.equal(get('roster-rows').children.length,2);
  get('roster-export').click();assert.match(context.location.href,/roster.xlsx/);assert.match(context.location.href,/status=missing/);
  const bytes=Buffer.from(JSON.stringify({studentCode:'1401',studentName:'追加 三郎'}));
  const file=name=>({name,size:bytes.length,arrayBuffer:async()=>bytes});
  context.testFiles=[file('追加.json'),file('同一.json'),{name:'壊れた.json',size:1,arrayBuffer:async()=>Buffer.from('{')}];
  get('open-import').click();assert.equal(get('import-dialog').open,true);
  await vm.runInContext('prepareImport(testFiles)',context);assert.match(get('import-progress').textContent,/取込可能 2件/);assert.match(get('import-progress').textContent,/エラー 1件/);assert.equal(records.length,2);
  await get('run-import').click();assert.match(get('import-progress').textContent,/追加 1件/);assert.match(get('import-progress').textContent,/スキップ 1件/);assert.equal(records.length,3);assert.equal(get('roster-rows').children.length,1);assert.match(get('roster-rows').textContent,/未提出 次郎/);

});
