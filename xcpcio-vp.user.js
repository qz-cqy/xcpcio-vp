// ==UserScript==
// @name         XCPCIO 本地 VP 榜单
// @namespace    https://board.xcpcio.com/
// @version      1.3.0
// @description  在 XCPCIO 榜单中添加只保存在本机的 VP 队伍与逐次提交记录
// @match        https://board.xcpcio.com/*
// @run-at       document-idle
// @grant        none
// @license      MIT
// ==/UserScript==

(() => {
  'use strict';

  const PREFIX = 'xcpcio-vp:v1:';
  const RESULTS = ['AC', 'WA', 'TLE', 'RE', 'MLE', 'OLE', 'PE', 'CE', 'Pending', 'Other'];
  const DEFAULT_PENALTY = new Set(['WA', 'TLE', 'RE', 'MLE', 'OLE', 'Other']);
  const uid = () => (globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`);
  const path = () => location.pathname.replace(/\/+$/, '') || '/';
  const key = () => PREFIX + path();
  const $ = (selector, root = document) => root.querySelector(selector);
  const all = (selector, root = document) => [...root.querySelectorAll(selector)];
  const elem = (tag, className = '', value = '') => {
    const e = document.createElement(tag);
    if (className) e.className = className;
    e.textContent = String(value);
    return e;
  };

  function seconds(input) {
    const s = String(input).trim();
    if (/^\d+$/.test(s)) return Number(s) * 60;
    if (!/^\d+:\d{1,2}(?::\d{1,2})?$/.test(s)) return NaN;
    const a = s.split(':').map(Number);
    if (a.slice(1).some(x => x > 59)) return NaN;
    return a.length === 2 ? a[0] * 60 + a[1] : a[0] * 3600 + a[1] * 60 + a[2];
  }
  function clock(s) {
    return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }
  function normalize(raw) {
    if (!Array.isArray(raw)) return [];
    return raw.slice(0, 100).filter(t => t && typeof t === 'object').map(t => ({
      id: String(t.id || uid()), name: String(t.name || '').slice(0, 100),
      school: String(t.school || '').slice(0, 100),
      submissions: (Array.isArray(t.submissions) ? t.submissions : []).slice(0, 5000)
        .filter(s => s && typeof s === 'object' && Number.isSafeInteger(s.time) && s.time >= 0)
        .map(s => ({ id: String(s.id || uid()), problem: String(s.problem || '').slice(0, 30),
          time: s.time, result: RESULTS.includes(s.result) ? s.result : 'Other',
          penalty: Boolean(s.penalty) }))
    })).filter(t => t.name && t.school);
  }
  function load() {
    try { return normalize(JSON.parse(localStorage.getItem(key()) || '[]')); }
    catch { return []; }
  }
  let teams = load();
  let selected = teams[0]?.id || '';
  let editing = '';
  let opened = false;
  let lastPath = path();
  let scheduled = false;
  let observer;

  function save() {
    try { localStorage.setItem(key(), JSON.stringify(teams)); return true; }
    catch (err) { alert(`保存失败：${err.message}`); return false; }
  }
  function problems(table) {
    return all('thead th.problem-column', table).map(th => th.firstElementChild?.firstElementChild?.textContent?.trim() || '')
      .filter(Boolean);
  }
  function contestLength() {
    const text = document.body.innerText.slice(0, 1300);
    const dates = [...text.matchAll(/\d{4}-\d\d-\d\d\s+\d\d:\d\d:\d\d/g)].slice(0, 2);
    if (dates.length < 2) return Infinity;
    const a = Date.parse(dates[0][0].replace(' ', 'T'));
    const b = Date.parse(dates[1][0].replace(' ', 'T'));
    return Number.isFinite(a) && Number.isFinite(b) && b > a ? (b - a) / 1000 : Infinity;
  }
  function visibleTime() {
    // 榜单的时间回放显示“当前时间”；无法识别时显示全部 VP 提交。
    const text = document.body.innerText.slice(0, 900);
    const m = text.match(/当前时间\s*[:：]\s*(\d+:\d\d(?::\d\d)?)/);
    return m ? seconds(m[1]) : Infinity;
  }
  function score(team, limit) {
    const grouped = new Map();
    for (const s of team.submissions) {
      if (s.time > limit) continue;
      if (!grouped.has(s.problem)) grouped.set(s.problem, []);
      grouped.get(s.problem).push(s);
    }
    const cells = new Map();
    let solved = 0, penalty = 0, wrongOnSolved = 0;
    for (const [problem, list] of grouped) {
      list.sort((a, b) => a.time - b.time || a.id.localeCompare(b.id));
      let wrong = 0, attempts = 0, accepted = null, lastWrongTime = null;
      for (const s of list) {
        if (accepted !== null) break;
        attempts++;
        if (s.result === 'AC') accepted = s.time;
        else if (s.penalty) { wrong++; lastWrongTime = s.time; }
      }
      if (accepted !== null) {
        solved++;
        penalty += Math.floor(accepted / 60) + wrong * 20;
        wrongOnSolved += wrong;
      }
      cells.set(problem, { accepted, attempts, wrong, lastWrongTime, list });
    }
    const dirt = solved ? `${Math.round(100 * wrongOnSolved / (solved + wrongOnSolved))}%` : '0%';
    return { solved, penalty, dirt, cells };
  }
  function better(a, b) {
    return a.solved > b.solved || (a.solved === b.solved && a.penalty < b.penalty);
  }
  function existingRows(table) {
    return all('tbody > tr', table).filter(tr => !tr.dataset.localVp &&
      tr.cells.length >= 5 && /^\d+$/.test(tr.cells[3]?.textContent.trim() || '') &&
      /^\d+$/.test(tr.cells[4]?.textContent.trim() || ''));
  }
  function schoolOf(row) {
    const cell = row.cells[1];
    return cell?.querySelector('[line-clamp-2]')?.textContent.trim() ||
      cell?.innerText.trim().split('\n').at(-1)?.trim() || '';
  }
  function problemHardness(table, headers, teamCount) {
    const problemHeaders = headers.filter(th => th.classList.contains('problem-column'));
    const footer = all('tbody > tr', table).find(tr =>
      [...tr.cells].some(td => td.textContent.trim() === 'SE') &&
      tr.cells.length >= problemHeaders.length + 2);
    const footerStart = footer ? [...footer.cells].findIndex(td => td.textContent.trim() === 'SE') + 1 : 0;
    const values = new Map();
    problemHeaders.forEach((th, i) => {
      const problem = th.firstElementChild?.firstElementChild?.textContent?.trim();
      const accepted = Number(th.firstElementChild?.children[1]?.textContent?.trim());
      const displayed = footer ? Number(footer.cells[footerStart + i]?.textContent.trim()) : NaN;
      const exact = teamCount > 0 && Number.isFinite(accepted) ? 1 - accepted / teamCount : NaN;
      // 页面筛选可能只显示部分队伍；这时采用榜单页脚给出的单题难度。
      const hardness = Number.isFinite(exact) && (!Number.isFinite(displayed) ||
        Math.abs(exact - displayed) < 0.011) ? exact : displayed;
      if (problem && Number.isFinite(hardness)) values.set(problem, hardness);
    });
    return values;
  }
  function teamSE(result, hardness) {
    if (!result.solved) return '0.00';
    let sum = 0;
    for (const [problem, cell] of result.cells) {
      if (cell.accepted === null) continue;
      const value = hardness.get(problem);
      if (!Number.isFinite(value)) return '—';
      sum += value;
    }
    return (sum / result.solved).toFixed(2);
  }
  function originalFirstAC(rows, headers) {
    const first = new Map();
    headers.forEach((th, i) => {
      if (!th.classList.contains('problem-column')) return;
      const problem = th.firstElementChild?.firstElementChild?.textContent?.trim();
      if (!problem) return;
      let minute = Infinity;
      for (const row of rows) {
        const value = row.cells[i]?.textContent.replace(/\s+/g, '') || '';
        const match = /^\+\d+\/(\d+)$/.exec(value);
        if (match) minute = Math.min(minute, Number(match[1]));
      }
      first.set(problem, minute);
    });
    return first;
  }
  function vpFirstAC(entries, officialFirst) {
    const earliest = new Map();
    for (const { result } of entries) {
      for (const [problem, cell] of result.cells) {
        if (cell.accepted !== null) {
          earliest.set(problem, Math.min(earliest.get(problem) ?? Infinity, cell.accepted));
        }
      }
    }
    const marks = new Map();
    for (const { team, result } of entries) {
      const problems = new Set();
      for (const [problem, cell] of result.cells) {
        if (cell.accepted === null || cell.accepted !== earliest.get(problem)) continue;
        // 原榜单只显示分钟。必须比最早 AC 所在分钟更早，才能确定 VP 抢先。
        if (cell.accepted < (officialFirst.get(problem) ?? Infinity) * 60) problems.add(problem);
      }
      marks.set(team.id, problems);
    }
    return marks;
  }
  function createRow(team, result, headers, place, schoolPlace, sample, se, firstAC) {
    const tr = elem('tr', 'xcpcio-vp-row h-10');
    tr.dataset.localVp = team.id;
    tr.title = '本地 VP 模拟成绩；不属于网站官方数据';
    for (const [i, th] of headers.entries()) {
      const td = elem('td', 'stnd');
      const reference = sample?.cells[i];
      if (reference) {
        const font = getComputedStyle(reference);
        td.style.fontFamily = font.fontFamily;
        td.style.fontSize = font.fontSize;
        td.style.fontWeight = font.fontWeight;
        td.style.lineHeight = font.lineHeight;
      }
      if (i === 0) { td.classList.add('xcpcio-vp-place'); td.textContent = `${place}*`; }
      else if (i === 1) {
        td.classList.add('xcpcio-vp-school');
        if (schoolPlace !== null) td.append(elem('span', 'xcpcio-vp-school-place', `${schoolPlace}*`));
        td.append(elem('span', 'xcpcio-vp-school-name', team.school));
      }
      else if (i === 2) {
        td.append(elem('span', '', team.name), elem('span', 'xcpcio-vp-badge', '本地 VP'));
      }
      else if (i === 3) td.textContent = String(result.solved);
      else if (i === 4) td.textContent = String(result.penalty);
      else if (th.classList.contains('problem-column')) {
        const p = th.firstElementChild?.firstElementChild?.textContent?.trim();
        const c = result.cells.get(p);
        if (c?.accepted !== null && c?.accepted !== undefined) {
          td.classList.add('correct');
          if (firstAC.has(p)) td.classList.add('xcpcio-vp-first-solve');
          const lines = elem('div', 'xcpcio-vp-problem');
          lines.append(elem('div', '', '+'), elem('div', '', `${c.wrong + 1}/${Math.floor(c.accepted / 60)}`));
          td.append(lines);
        } else if (c?.wrong) {
          td.classList.add('incorrect');
          const lines = elem('div', 'xcpcio-vp-problem');
          lines.append(elem('div', '', '-'),
            elem('div', '', `${c.wrong}/${Math.floor(c.lastWrongTime / 60)}`));
          td.append(lines);
        } else td.classList.add('unattempted');
        if (c) td.title = `${firstAC.has(p) ? '一血\n' : ''}${c.list.map(s => `${clock(s.time)} ${s.result}${s.penalty && s.result !== 'AC' ? '（计罚）' : ''}`).join('\n')}`;
      } else if (th.classList.contains('dirt-column')) td.textContent = result.dirt;
      else if (th.classList.contains('se-column')) td.textContent = se;
      else td.textContent = '—';
      tr.append(td);
    }
    return tr;
  }
  function renderBoard() {
    const table = $('table.standings');
    if (!table) return;
    const tbody = $('tbody', table);
    const headers = all('thead th', table);
    if (!tbody || headers.length < 6) return;
    const ps = problems(table);
    const rows = existingRows(table);
    const limit = Math.min(contestLength(), visibleTime());
    const original = rows.map(row => ({ row, school: schoolOf(row),
      solved: Number(row.cells[3].textContent.trim()), penalty: Number(row.cells[4].textContent.trim()) }));
    const hardness = problemHardness(table, headers, rows.length);
    // 先建立完整顺序，再比较 DOM；时间回放或网站重绘后也能恢复。
    const entries = teams.map(team => ({ team, result: score(team, limit) }))
      .filter(x => x.team.submissions.every(s => ps.includes(s.problem)) || x.team.submissions.length === 0)
      .sort((a, b) => Number(better(a.result, b.result)) - Number(better(b.result, a.result)));
    const officialFirst = originalFirstAC(rows, headers);
    const firstAC = vpFirstAC(entries, officialFirst);
    const placed = entries.map(entry => {
      const at = original.findIndex(r => !better(r, entry.result));
      return { entry, slot: at < 0 ? original.length : at };
    }).sort((a, b) => a.slot - b.slot);
    const desired = new Map(), seenSchools = new Set();
    let originalCursor = 0;
    for (const [vpBefore, item] of placed.entries()) {
      while (originalCursor < item.slot) {
        const school = original[originalCursor++].school;
        if (school) seenSchools.add(school);
      }
      const schoolPlace = seenSchools.has(item.entry.team.school) ? null : seenSchools.size + 1;
      desired.set(item.entry.team.id, { ...item, place: item.slot + vpBefore + 1, schoolPlace,
        next: rows[item.slot] || null });
      seenSchools.add(item.entry.team.school);
    }
    const old = all('tr[data-local-vp]', tbody);
    const fingerprint = JSON.stringify({ path: path(), limit, headers: ps,
      rows: original.map(r => [r.solved, r.penalty, r.school, r.row.cells[2]?.textContent]),
      hardness: [...hardness], officialFirst: [...officialFirst],
      vp: entries.map(x => [x.team.id, x.team.name, x.team.school, x.result.solved,
        x.result.penalty, [...x.result.cells].map(([p, c]) => [p, c.accepted, c.wrong, c.lastWrongTime])]) });
    const expected = [];
    originalCursor = 0;
    for (const item of placed) {
      while (originalCursor < item.slot) expected.push(rows[originalCursor++]);
      expected.push(item.entry.team.id);
    }
    while (originalCursor < rows.length) expected.push(rows[originalCursor++]);
    const originalSet = new Set(rows);
    const actual = all('tbody > tr', table).filter(tr => tr.dataset.localVp || originalSet.has(tr))
      .map(tr => tr.dataset.localVp || tr);
    if (tbody.dataset.vpFingerprint === fingerprint && old.length === entries.length &&
        actual.length === expected.length && actual.every((item, i) => item === expected[i])) return;
    old.forEach(r => r.remove());
    const tail = rows.at(-1)?.nextSibling || tbody.firstChild;
    for (const { entry, next, place, schoolPlace } of desired.values()) {
      tbody.insertBefore(createRow(entry.team, entry.result, headers, place, schoolPlace,
        next || rows.at(-1), teamSE(entry.result, hardness), firstAC.get(entry.team.id)), next || tail);
    }
    tbody.dataset.vpFingerprint = fingerprint;
  }

  const host = elem('div');
  host.id = 'xcpcio-vp-ui';
  document.documentElement.append(host);
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `
    <style>
      :host{font:14px/1.5 system-ui,sans-serif;color:#17212e}
      *{box-sizing:border-box}button,input,select{font:inherit}
      #toggle{position:fixed;right:18px;bottom:72px;z-index:2147483646;border:0;border-radius:22px;
        padding:10px 16px;background:#1565c0;color:white;box-shadow:0 3px 14px #0005;cursor:pointer}
      #panel{position:fixed;right:16px;bottom:124px;z-index:2147483647;width:min(520px,calc(100vw - 32px));
        max-height:min(78vh,780px);overflow:auto;background:#fff;color:#17212e;border:1px solid #ccd6e0;
        border-radius:12px;box-shadow:0 10px 35px #0006;padding:16px}
      [hidden]{display:none!important}h2{font-size:18px;margin:0}h3{font-size:15px;margin:14px 0 8px}
      .head,.line,.actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.head{justify-content:space-between}
      .grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:9px}
      label{display:flex;flex-direction:column;gap:3px;font-size:12px;font-weight:600}
      input,select{min-width:0;width:100%;padding:6px;border:1px solid #b8c3d0;border-radius:5px;background:white;color:#17212e}
      button{padding:6px 9px;border:1px solid #b8c3d0;border-radius:6px;background:#f5f8fa;color:#17212e;cursor:pointer}
      button.primary{background:#1565c0;color:white;border-color:#1565c0}
      button.danger{color:#a11}button:disabled{opacity:.5;cursor:default}
      .help{font-size:12px;color:#536271;margin:8px 0}#message{color:#a11;min-height:18px;font-size:12px}
      #submissions{list-style:none;padding:0;margin:6px 0;max-height:230px;overflow:auto}
      #submissions li{display:flex;align-items:center;gap:6px;border-bottom:1px solid #e5e9ee;padding:4px 0}
      #submissions li span{flex:1}#penalty-label{flex-direction:row;align-items:center;font-size:13px}
      #penalty-label input{width:auto}#team-select{flex:1;min-width:130px}
    </style>
    <button id="toggle" type="button">VP 记录</button>
    <section id="panel" hidden aria-label="本地 VP 记录">
      <div class="head"><h2>本地 VP 记录</h2><button id="close" type="button">关闭</button></div>
      <p class="help">每场比赛独立保存在当前浏览器。榜单中显示本地参考排名，不会上传数据。</p>
      <div class="line"><select id="team-select" aria-label="选择 VP 队伍"></select>
        <button id="new-team" type="button">新建队伍</button><button id="delete-team" class="danger" type="button">删除队伍</button></div>
      <div class="grid"><label>队名<input id="name" maxlength="100" placeholder="例如：我的 VP 队"></label>
        <label>学校<input id="school" maxlength="100" placeholder="例如：武汉大学"></label></div>
      <div class="actions" style="margin-top:8px"><button id="save-team" type="button">保存队伍信息</button></div>
      <h3>提交记录</h3>
      <div class="grid"><label>题目<select id="problem"></select></label>
        <label>比赛时间<input id="time" placeholder="HH:MM:SS 或整数分钟"></label>
        <label>评测结果<select id="result"></select></label>
        <label id="penalty-label"><input id="penalty" type="checkbox">该次未通过提交计罚</label></div>
      <p class="help">同题首次 AC 后的提交不影响成绩；AC 之前计罚的提交每次加 20 分钟。CE、PE、Pending 默认不计罚。</p>
      <div class="actions"><button id="save-submission" class="primary" type="button">添加提交</button>
        <button id="cancel-edit" type="button" hidden>取消编辑</button></div>
      <div id="message" role="status"></div><ul id="submissions"></ul>
      <div class="actions"><button id="export" type="button">导出本场 JSON</button>
        <button id="import" type="button">导入本场 JSON</button><input id="file" type="file" accept=".json,application/json" hidden></div>
    </section>`;
  const ui = id => shadow.getElementById(id);
  const message = s => { ui('message').textContent = s; };
  const team = () => teams.find(t => t.id === selected);
  const refreshOptions = () => {
    const old = ui('problem').value;
    const available = problems($('table.standings') || document);
    if (all('option', ui('problem')).map(o => o.value).join('\0') === available.join('\0')) return;
    ui('problem').replaceChildren(...available
      .map(p => { const o = elem('option', '', p); o.value = p; return o; }));
    if (available.includes(old)) ui('problem').value = old;
  };
  function refreshPanel() {
    const select = ui('team-select');
    select.replaceChildren(...teams.map(t => {
      const option = elem('option', '', `${t.name}（${t.school}）`); option.value = t.id; return option;
    }));
    if (!team()) selected = teams[0]?.id || '';
    select.value = selected;
    const t = team();
    ui('name').value = t?.name || '';
    ui('school').value = t?.school || '';
    ui('delete-team').disabled = !t;
    ui('save-team').disabled = !t;
    ui('save-submission').disabled = !t;
    refreshOptions();
    const list = ui('submissions');
    list.replaceChildren();
    if (!t) { list.append(elem('li', '', '请先新建队伍。')); return; }
    for (const s of [...t.submissions].sort((a, b) => a.time - b.time || a.id.localeCompare(b.id))) {
      const li = elem('li');
      li.append(elem('span', '', `${clock(s.time)} · ${s.problem} · ${s.result}${s.penalty && s.result !== 'AC' ? ' · 计罚' : ''}`));
      const edit = elem('button', '', '编辑'); edit.type = 'button'; edit.dataset.edit = s.id;
      const del = elem('button', 'danger', '删除'); del.type = 'button'; del.dataset.delete = s.id;
      li.append(edit, del); list.append(li);
    }
  }
  function resetSubmission() {
    editing = ''; ui('time').value = ''; ui('result').value = 'AC'; ui('penalty').checked = false;
    ui('save-submission').textContent = '添加提交'; ui('cancel-edit').hidden = true;
  }
  for (const value of RESULTS) {
    const option = elem('option', '', value); option.value = value; ui('result').append(option);
  }
  ui('toggle').onclick = () => { opened = !opened; ui('panel').hidden = !opened; if (opened) refreshPanel(); };
  ui('close').onclick = () => { opened = false; ui('panel').hidden = true; };
  ui('team-select').onchange = e => { selected = e.target.value; resetSubmission(); refreshPanel(); };
  ui('new-team').onclick = () => {
    const name = prompt('VP 队名：'); if (name === null) return;
    const school = prompt('学校：'); if (school === null) return;
    if (!name.trim() || !school.trim()) return message('队名和学校不能为空。');
    if (teams.length >= 100) return message('本场最多保存 100 支队伍。');
    const t = { id: uid(), name: name.trim().slice(0, 100), school: school.trim().slice(0, 100), submissions: [] };
    teams.push(t); if (!save()) { teams.pop(); return; }
    selected = t.id; resetSubmission(); refreshPanel(); renderBoard(); message('队伍已创建。');
  };
  ui('save-team').onclick = () => {
    const t = team(); if (!t) return;
    const name = ui('name').value.trim(), school = ui('school').value.trim();
    if (!name || !school) return message('队名和学校不能为空。');
    const before = [t.name, t.school]; t.name = name; t.school = school;
    if (!save()) { [t.name, t.school] = before; return; }
    refreshPanel(); renderBoard(); message('队伍信息已保存。');
  };
  ui('delete-team').onclick = () => {
    const t = team(); if (!t || !confirm(`删除本场的 VP 队伍“${t.name}”及其全部提交？`)) return;
    const before = teams; teams = teams.filter(x => x.id !== t.id);
    if (!save()) { teams = before; return; }
    selected = teams[0]?.id || ''; resetSubmission(); refreshPanel(); renderBoard(); message('队伍已删除。');
  };
  ui('result').onchange = () => { ui('penalty').checked = DEFAULT_PENALTY.has(ui('result').value); };
  ui('save-submission').onclick = () => {
    const t = team(); if (!t) return;
    const problem = ui('problem').value, time = seconds(ui('time').value);
    if (!problem) return message('请等待榜单加载题目。');
    if (!Number.isSafeInteger(time) || time < 0 || time > contestLength())
      return message('时间格式无效，或超出比赛时长；可输入 01:23:45 或整数分钟。');
    const record = { id: editing || uid(), problem, time, result: ui('result').value,
      penalty: ui('result').value === 'AC' ? false : ui('penalty').checked };
    if (editing) {
      const i = t.submissions.findIndex(s => s.id === editing);
      if (i < 0) return message('原提交已不存在。');
      const before = t.submissions[i]; t.submissions[i] = record;
      if (!save()) { t.submissions[i] = before; return; }
    } else {
      if (t.submissions.length >= 5000) return message('每队最多保存 5000 次提交。');
      t.submissions.push(record); if (!save()) { t.submissions.pop(); return; }
    }
    resetSubmission(); refreshPanel(); renderBoard(); message('提交记录已保存。');
  };
  ui('cancel-edit').onclick = resetSubmission;
  ui('submissions').onclick = e => {
    const edit = e.target.closest('[data-edit]'), del = e.target.closest('[data-delete]');
    const t = team(); if (!t) return;
    if (edit) {
      const s = t.submissions.find(x => x.id === edit.dataset.edit); if (!s) return;
      editing = s.id; ui('problem').value = s.problem; ui('time').value = clock(s.time);
      ui('result').value = s.result; ui('penalty').checked = s.penalty;
      ui('save-submission').textContent = '保存修改'; ui('cancel-edit').hidden = false;
    }
    if (del && confirm('删除这次 VP 提交？')) {
      const before = t.submissions; t.submissions = before.filter(x => x.id !== del.dataset.delete);
      if (!save()) { t.submissions = before; return; }
      if (editing === del.dataset.delete) resetSubmission();
      refreshPanel(); renderBoard(); message('提交记录已删除。');
    }
  };
  ui('export').onclick = () => {
    const blob = new Blob([JSON.stringify({ version: 1, contest: path(), teams }, null, 2)],
      { type: 'application/json' });
    const url = URL.createObjectURL(blob), a = document.createElement('a');
    a.href = url; a.download = `xcpcio-vp-${path().split('/').filter(Boolean).join('-') || 'contest'}.json`;
    a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  ui('import').onclick = () => ui('file').click();
  ui('file').onchange = async e => {
    const file = e.target.files?.[0]; e.target.value = ''; if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      if (data.version !== 1 || data.contest !== path() || !Array.isArray(data.teams))
        return message('文件不是本场比赛的 VP 导出文件。');
      const imported = normalize(data.teams);
      if (imported.length !== data.teams.length) return message('文件中有无效队伍，已取消导入。');
      if (!confirm(`用文件里的 ${imported.length} 支队伍替换本场现有的 ${teams.length} 支队伍？`)) return;
      const before = teams; teams = imported;
      if (!save()) { teams = before; return; }
      selected = teams[0]?.id || ''; resetSubmission(); refreshPanel(); renderBoard(); message('导入成功。');
    } catch { message('JSON 文件读取失败。'); }
  };

  const style = elem('style');
  style.textContent = `
    table.standings tr.xcpcio-vp-row td{background:#e7f2ff!important;color:#13355d!important;
      border-top:2px solid #3283d0!important;border-bottom:2px solid #3283d0!important;text-align:center}
    table.standings tr.xcpcio-vp-row td.correct{background:#c8ecd9!important}
    table.standings tr.xcpcio-vp-row td.xcpcio-vp-first-solve{background:#177a46!important;color:white!important}
    table.standings tr.xcpcio-vp-row td.incorrect{background:#ffdddd!important}
    table.standings .xcpcio-vp-problem{display:flex;flex-direction:column;align-items:center;
      justify-content:center;white-space:nowrap;line-height:1.15}
    table.standings tr.xcpcio-vp-row td.xcpcio-vp-school{position:relative}
    table.standings .xcpcio-vp-school-name{display:block;text-align:center}
    table.standings .xcpcio-vp-school-place{position:absolute;left:8px;top:50%;transform:translateY(-50%)}
    table.standings .xcpcio-vp-badge{display:inline-block;margin-left:.4em;padding:0 .3em;
      border-radius:3px;background:#1565c0;color:white;font-family:inherit;font-size:.8em;font-weight:inherit}`;
  document.head.append(style);
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => { scheduled = false; renderBoard(); if (opened) refreshOptions(); });
  };
  observer = new MutationObserver(schedule);
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  setInterval(() => {
    if (path() !== lastPath) {
      lastPath = path(); teams = load(); selected = teams[0]?.id || ''; resetSubmission();
      if (opened) refreshPanel();
    }
    schedule();
  }, 1000);
  schedule();
})();