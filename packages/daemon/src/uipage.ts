/** The web UI page (one file, no build step). Served by ui.ts to logged-in browsers only. */
export const UI_HTML = String.raw`<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>CCHub</title>
<style>
:root{--bg:#f6f7f9;--card:#fff;--fg:#1d2433;--mut:#667085;--line:#e3e6eb;--acc:#2f6fed;--ok:#18864b;--warn:#b54708;--bad:#c4321f;--code:#f0f2f5}
@media (prefers-color-scheme:dark){:root{--bg:#12151b;--card:#1b1f27;--fg:#e6e8ee;--mut:#9aa3b2;--line:#2c323d;--acc:#6b9bff;--ok:#4cc38a;--warn:#f0a145;--bad:#ff6b5b;--code:#232833}}
*{box-sizing:border-box}
body{margin:0;font:15px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--fg)}
header{position:sticky;top:0;z-index:5;background:var(--bg);border-bottom:1px solid var(--line);padding:10px 16px;display:flex;gap:8px;align-items:center}
header h1{font-size:17px;margin:0;flex:1}
nav{display:flex;gap:4px;padding:8px 16px 0}
nav button{flex:1}
main{padding:12px 16px 40px;max-width:900px;margin:0 auto}
button{font:inherit;border:1px solid var(--line);background:var(--card);color:var(--fg);border-radius:8px;padding:7px 11px;cursor:pointer}
button.pri{background:var(--acc);border-color:var(--acc);color:#fff}
button.danger{color:var(--bad)}
button.on{background:var(--fg);color:var(--bg);border-color:var(--fg)}
button:disabled{opacity:.5}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 14px;margin:10px 0}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.grow{flex:1;min-width:0}
.mut{color:var(--mut);font-size:13px}
.dot{width:9px;height:9px;border-radius:50%;display:inline-block;background:var(--mut)}
.dot.ok{background:var(--ok)}.dot.bad{background:var(--bad)}
.tag{font-size:12px;border:1px solid var(--line);border-radius:999px;padding:1px 8px;color:var(--mut)}
.tag.warn{color:var(--warn);border-color:var(--warn)}.tag.bad{color:var(--bad);border-color:var(--bad)}.tag.ok{color:var(--ok);border-color:var(--ok)}
.bar{height:6px;background:var(--line);border-radius:3px;overflow:hidden;margin-top:3px}
.bar i{display:block;height:100%;background:var(--acc)}
.bar i.warn{background:var(--warn)}.bar i.bad{background:var(--bad)}
.res{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px 14px;margin-top:8px;font-size:13px}
pre{background:var(--code);border-radius:8px;padding:10px;overflow:auto;font:12px/1.35 ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap;word-break:break-all;margin:8px 0}
pre.screen{white-space:pre;word-break:normal;max-height:60vh}
input,select,textarea{font:inherit;border:1px solid var(--line);background:var(--card);color:var(--fg);border-radius:8px;padding:7px 10px;width:100%}
.actions{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}
.sess{border-top:1px solid var(--line);padding:9px 0}
.sess:first-child{border-top:0}
#toast{position:fixed;left:16px;right:16px;bottom:16px;background:var(--fg);color:var(--bg);padding:10px 14px;border-radius:10px;display:none;z-index:9}
.modal{position:fixed;inset:0;background:#0008;display:none;align-items:flex-end;justify-content:center;z-index:8}
.modal .box{background:var(--card);width:100%;max-width:900px;max-height:92vh;overflow:auto;border-radius:14px 14px 0 0;padding:14px 16px}
@media (min-width:700px){.modal{align-items:center}.modal .box{border-radius:14px}}
</style>
</head>
<body>
<header><h1>CCHub <span class="mut" id="hubname"></span></h1><button id="refresh" title="Tải lại">↻</button><button id="logout">Đăng xuất</button></header>
<nav><button data-tab="machines" class="on">Máy</button><button data-tab="sessions">Session</button></nav>
<main id="main"></main>
<div class="modal" id="modal"><div class="box" id="box"></div></div>
<div id="toast"></div>
<script>
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let tab = 'machines', state = null, res = {}, timer;
const STATUS = { working: ['đang chạy', 'ok'], idle: ['rảnh', ''], waiting: ['chờ anh', 'warn'], starting: ['khởi động', ''], exited: ['đã thoát', 'bad'] };

async function call(method, url, body) {
  const r = await fetch(url, { method, headers: { 'content-type': 'application/json', 'x-cchub-ui': '1' }, body: body ? JSON.stringify(body) : undefined });
  if (r.status === 401) { location.reload(); throw new Error('chưa đăng nhập'); }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || r.statusText);
  return d;
}
function toast(t) { const el = $('#toast'); el.textContent = t; el.style.display = 'block'; clearTimeout(el._t); el._t = setTimeout(() => el.style.display = 'none', 3500); }
function modal(html) { $('#box').innerHTML = html; $('#modal').style.display = 'flex'; }
function closeModal() { $('#modal').style.display = 'none'; $('#box').innerHTML = ''; }
$('#modal').onclick = (e) => { if (e.target.id === 'modal') closeModal(); };
const ago = (iso) => { if (!iso) return ''; const s = (Date.now() - Date.parse(iso)) / 1000; return s < 90 ? 'vừa xong' : s < 5400 ? Math.round(s / 60) + ' phút trước' : s < 129600 ? Math.round(s / 3600) + ' giờ trước' : Math.round(s / 86400) + ' ngày trước'; };
const gb = (b) => (b / 2 ** 30).toFixed(b < 10 * 2 ** 30 ? 1 : 0) + ' GB';
const bar = (pct) => '<div class="bar"><i class="' + (pct >= 95 ? 'bad' : pct >= 85 ? 'warn' : '') + '" style="width:' + Math.min(100, pct).toFixed(0) + '%"></i></div>';

async function load() {
  try { state = await call('GET', '/api/state'); $('#hubname').textContent = '· hub ' + state.hub; render(); }
  catch (e) { toast('Lỗi: ' + e.message); }
}
async function loadRes() {
  try { for (const r of await call('GET', '/api/resources')) res[r.machine] = r; if (tab === 'machines') render(); } catch { /* shown per machine */ }
}

function resHtml(r) {
  if (!r) return '<div class="mut">đang đọc tài nguyên…</div>';
  if (r.error) return '<div class="mut">tài nguyên: ' + esc(r.error) + '</div>';
  const mem = 100 * (1 - r.memAvailable / r.memTotal);
  let h = '<div class="res"><div>CPU ' + r.cpuPercent.toFixed(0) + '% · ' + r.cpus + ' lõi' + bar(r.cpuPercent) + '</div>'
    + '<div>RAM ' + gb(r.memTotal - r.memAvailable) + ' / ' + gb(r.memTotal) + bar(mem) + '</div>';
  for (const d of r.disks || []) {
    const pct = 100 * d.used / d.total;
    h += '<div>Đĩa ' + esc(d.mount) + ' ' + pct.toFixed(0) + '%' + (pct >= 95 ? ' <b style="color:var(--bad)">sắp đầy</b>' : '') + ' <span class="mut">còn ' + gb(d.total - d.used) + '</span>' + bar(pct) + '</div>';
  }
  return h + '</div>';
}

function machinesHtml() {
  let h = '<div class="row"><div class="grow mut">' + state.machines.length + ' máy</div><button id="upall">⟳ Cập nhật tất cả</button><button class="pri" id="add">+ Thêm máy</button></div>';
  for (const m of state.machines) {
    const busy = m.sessions.filter((s) => s.status === 'working' || s.status === 'waiting').length;
    h += '<div class="card"><div class="row"><span class="dot ' + (m.online ? 'ok' : 'bad') + '"></span><b class="grow">' + esc(m.machine) + (m.local ? ' <span class="tag">hub</span>' : '') + '</b>'
      + '<span class="tag ' + (m.online ? 'ok' : 'bad') + '">' + (m.online ? 'online' : 'offline') + '</span></div>'
      + '<div class="mut">' + m.sessions.length + ' session' + (busy ? ' · ' + busy + ' đang chạy/chờ' : '')
      + (m.address ? ' · ' + esc(m.address) : '') + (!m.online && m.lastSeen ? ' · thấy lần cuối ' + ago(m.lastSeen) : '') + (m.addedAt ? ' · thêm ' + ago(m.addedAt) : '') + '</div>'
      + (m.online ? resHtml(res[m.machine]) : '')
      + '<div class="actions">'
      + (m.online ? '<button data-act="newsess" data-m="' + esc(m.machine) + '">+ Session</button>' : '')
      + (!m.local && m.online ? '<button data-act="up" data-m="' + esc(m.machine) + '">⟳ Cập nhật</button>' : '')
      + (!m.local ? '<button data-act="rotate" data-m="' + esc(m.machine) + '">🔑 Token mới</button><button class="danger" data-act="revoke" data-m="' + esc(m.machine) + '">Thu hồi</button>' : '')
      + '</div></div>';
  }
  return h;
}

function sessionsHtml() {
  let h = '';
  for (const m of state.machines) {
    if (!m.sessions.length) continue;
    h += '<div class="card"><div class="row"><span class="dot ' + (m.online ? 'ok' : 'bad') + '"></span><b class="grow">' + esc(m.machine) + '</b><span class="mut">' + m.sessions.length + '</span></div>';
    for (const s of m.sessions) {
      const [label, cls] = STATUS[s.status] || [s.status, ''];
      h += '<div class="sess"><div class="row"><b class="grow">' + esc(s.project) + ' <span class="mut">' + esc(s.id) + '</span></b><span class="tag ' + cls + '">' + label + '</span></div>'
        + '<div class="mut">' + esc(s.title) + (s.permissionMode ? ' · ' + esc(s.permissionMode) : '') + ' · ' + ago(s.updatedAt) + '</div>'
        + (s.waitingFor ? '<div style="color:var(--warn);font-size:13px">⏳ ' + esc(s.waitingFor) + '</div>' : '')
        + '<div class="actions">'
        + (m.online ? '<button data-act="screen" data-m="' + esc(m.machine) + '" data-id="' + esc(s.id) + '">🖥 Màn hình</button>' : '')
        + (m.online && s.status === 'exited' ? '<button data-act="resume" data-m="' + esc(m.machine) + '" data-id="' + esc(s.id) + '">▶ Resume</button>' : '')
        + (m.online && s.status === 'working' ? '<button data-act="interrupt" data-m="' + esc(m.machine) + '" data-id="' + esc(s.id) + '">⏹ Esc</button>' : '')
        + (m.online ? '<button class="danger" data-act="kill" data-m="' + esc(m.machine) + '" data-id="' + esc(s.id) + '">Tắt</button>' : '')
        + '</div></div>';
    }
    h += '</div>';
  }
  return h || '<div class="card mut">Chưa có session nào.</div>';
}

function render() {
  if (!state) return;
  $('#main').innerHTML = tab === 'machines' ? machinesHtml() : sessionsHtml();
}

function joinHtml(r, title) {
  return '<h3>' + esc(title) + '</h3><p>Chạy lệnh này trên máy <b>' + esc(r.machine) + '</b> (đã cài cchub). Lệnh chứa token: <b>chỉ hiện một lần</b>, đừng gửi lên nhóm chat.</p>'
    + '<pre id="cmd">' + esc(r.command) + '</pre><div class="actions"><button class="pri" id="copy">Sao chép</button><button id="close">Đóng</button></div>'
    + '<p class="mut">Chưa cài cchub: Linux/WSL xem README mục "Nhiều máy: hub + node"; Windows không WSL xem mục "Windows chạy thẳng". Cài xong thì chạy lệnh trên.</p>';
}
function bindJoin() {
  $('#copy').onclick = async () => { try { await navigator.clipboard.writeText($('#cmd').textContent); toast('Đã sao chép'); } catch { const r = document.createRange(); r.selectNodeContents($('#cmd')); getSelection().removeAllRanges(); getSelection().addRange(r); toast('Bấm giữ để sao chép'); } };
  $('#close').onclick = () => { closeModal(); load(); };
}

async function screen(m, id) {
  modal('<div class="row"><b class="grow">' + esc(m) + ' · ' + esc(id) + '</b><button id="rs">↻</button><button id="close">Đóng</button></div><pre class="screen" id="scr">…</pre>'
    + '<div class="actions" id="keys">' + [['Up', '↑'], ['Down', '↓'], ['Enter', '↵ Enter'], ['Escape', '⎋ Esc'], ['Space', '␣'], ['1', '1'], ['2', '2'], ['3', '3']].map(([k, l]) => '<button data-k="' + k + '">' + l + '</button>').join('') + '</div>'
    + '<div class="row" style="margin-top:8px"><input id="msg" class="grow" placeholder="Nhắn cho Claude…"><button class="pri" id="send">Gửi</button></div>');
  const show = async () => { try { const d = await call('GET', '/api/sessions/' + encodeURIComponent(m) + '/' + encodeURIComponent(id) + '/screen'); const el = $('#scr'); if (el) { el.textContent = d.text; el.scrollTop = el.scrollHeight; } } catch (e) { toast(e.message); } };
  $('#rs').onclick = show; $('#close').onclick = closeModal;
  $('#keys').onclick = async (e) => { const k = e.target.closest('button')?.dataset.k; if (!k) return; try { await call('POST', '/api/sessions/' + encodeURIComponent(m) + '/' + encodeURIComponent(id) + '/keys', { keys: [k] }); setTimeout(show, 700); } catch (err) { toast(err.message); } };
  $('#send').onclick = async () => {
    const text = $('#msg').value.trim(); if (!text) return;
    try { await call('POST', '/api/sessions/' + encodeURIComponent(m) + '/' + encodeURIComponent(id) + '/send', { text }); $('#msg').value = ''; toast('Đã gửi'); setTimeout(show, 1500); } catch (e) { toast(e.message); }
  };
  show();
}

async function newSession(m) {
  let projects = [];
  try { projects = await call('GET', '/api/projects/' + encodeURIComponent(m)); } catch (e) { return toast(e.message); }
  if (!projects.length) return toast('Máy ' + m + ' chưa có project nào (cchub project add)');
  modal('<h3>Session mới trên ' + esc(m) + '</h3><p><select id="proj">' + projects.map((p) => '<option>' + esc(p.name) + '</option>').join('') + '</select></p>'
    + '<p><select id="mode"><option value="">chế độ mặc định</option><option>acceptEdits</option><option>plan</option><option>auto</option><option value="bypassPermissions">bypass</option></select></p>'
    + '<p><input id="title" placeholder="Tiêu đề (không bắt buộc)"></p><div class="actions"><button class="pri" id="go">Tạo</button><button id="close">Huỷ</button></div>');
  $('#close').onclick = closeModal;
  $('#go').onclick = async () => {
    try { const s = await call('POST', '/api/sessions/' + encodeURIComponent(m), { project: $('#proj').value, mode: $('#mode').value, title: $('#title').value }); closeModal(); toast('Đã tạo ' + s.id + ' — topic Telegram mở trong giây lát'); load(); } catch (e) { toast(e.message); }
  };
}

function upgradeText(list) {
  return list.map((r) => (r.error ? '❌ ' : '✅ ') + r.machine + ': ' + (r.error || (r.commits && r.commits.length ? (r.from || '') + ' → ' + (r.to || '') + ' (' + r.commits.length + ' commit)' : 'đã mới nhất'))).join('\n');
}
async function upgrade(machine, btn) {
  if (btn) btn.disabled = true;
  toast('Đang cập nhật… có thể mất vài phút');
  try { const r = await call('POST', '/api/upgrade', { machine }); modal('<h3>Cập nhật cchub</h3><pre>' + esc(upgradeText(r)) + '</pre><button id="close">Đóng</button>'); $('#close').onclick = closeModal; }
  catch (e) { toast(e.message); } finally { if (btn) btn.disabled = false; }
}

$('#main').onclick = async (e) => {
  const b = e.target.closest('button'); if (!b) return;
  const m = b.dataset.m, id = b.dataset.id;
  try {
    if (b.id === 'add') {
      modal('<h3>Thêm máy</h3><p><input id="name" placeholder="tên máy, vd win-office" autocapitalize="off"></p><p class="mut">Chữ thường, số và dấu "-".</p><div class="actions"><button class="pri" id="mk">Tạo token</button><button id="close">Huỷ</button></div>');
      $('#close').onclick = closeModal;
      $('#mk').onclick = async () => { try { const r = await call('POST', '/api/machines', { name: $('#name').value.trim() }); modal(joinHtml(r, 'Đã thêm ' + r.machine)); bindJoin(); } catch (e) { toast(e.message); } };
    } else if (b.id === 'upall') upgrade(undefined, b);
    else if (b.dataset.act === 'up') upgrade(m, b);
    else if (b.dataset.act === 'rotate') {
      if (!confirm('Tạo token mới cho ' + m + '? Token cũ hết hiệu lực và máy bị ngắt cho đến khi chạy lại lệnh join.')) return;
      const r = await call('POST', '/api/machines/' + encodeURIComponent(m) + '/rotate'); modal(joinHtml(r, 'Token mới cho ' + m)); bindJoin();
    } else if (b.dataset.act === 'revoke') {
      if (!confirm('Thu hồi máy ' + m + '? Máy bị ngắt và không kết nối lại được (session trên máy đó vẫn chạy).')) return;
      await call('DELETE', '/api/machines/' + encodeURIComponent(m)); toast('Đã thu hồi ' + m); load();
    } else if (b.dataset.act === 'newsess') newSession(m);
    else if (b.dataset.act === 'screen') screen(m, id);
    else if (b.dataset.act === 'kill') {
      if (!confirm('Tắt session ' + id + ' trên ' + m + '?')) return;
      await call('POST', '/api/sessions/' + encodeURIComponent(m) + '/' + encodeURIComponent(id) + '/kill'); toast('Đã tắt ' + id); load();
    } else if (b.dataset.act === 'resume' || b.dataset.act === 'interrupt') {
      await call('POST', '/api/sessions/' + encodeURIComponent(m) + '/' + encodeURIComponent(id) + '/' + b.dataset.act); toast('Đã gửi'); load();
    }
  } catch (err) { toast('Lỗi: ' + err.message); }
};
document.querySelectorAll('nav button').forEach((b) => b.onclick = () => { tab = b.dataset.tab; document.querySelectorAll('nav button').forEach((x) => x.classList.toggle('on', x === b)); render(); });
$('#refresh').onclick = () => { load(); loadRes(); };
$('#logout').onclick = async () => { await call('POST', '/api/logout').catch(() => {}); location.reload(); };
load(); loadRes();
timer = setInterval(() => { if (!document.hidden && $('#modal').style.display !== 'flex') load(); }, 5000);
setInterval(() => { if (!document.hidden && tab === 'machines') loadRes(); }, 30000);
</script>
</body>
</html>`;
