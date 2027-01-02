/* ============ 小说器 Novelist ============ */
/* 格式说明：
 *  .xs  = 明文小说文件（JSON），本应用专用
 *  .vxs = 加密小说文件（JSON，内含加密正文），导入时需密码
 *  .sp  = 视频合集（JSON，与小说同名，按章节自动平分成上下两集），可导入/导出
 *  .vsp = 加密视频合集，导入时需密码
 * 单章视频不单独导入/导出，只随 .sp / .vsp 合集走
 * 书店数据源：GitHub 上的 store/catalog.json，书籍文件 store/books/<id>.xs
 */

/* 管理员凭证：不明文存储，使用 Base64 混淆（防肉眼直读） */
const ADMIN_USER = 'TGN6ZHl4MjAyNkAxNjMuY29t';                 // 混淆后的账号
const ADMIN_PASS = 'YWJnMTM1Nzk=';                            // 混淆后的密码
const AUTHOR_NAME = '刘宸至'; // 所有小说的统一作者
function checkAdmin(user, pass) {
  try {
    return atob(ADMIN_USER) === user && atob(ADMIN_PASS) === pass;
  } catch { return false; }
}
const STORE_BRANCH = 'main';

/* ---------- 工具：本地存储（优先 IndexedDB，容量大，可装视频；回退 localStorage） ---------- */
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { localStorage.setItem(k, JSON.stringify(v)); },
};

/* IndexedDB：用于存放带视频的大体积书架 */
let _dbp = null;
function idb() {
  if (_dbp) return _dbp;
  _dbp = new Promise((res, rej) => {
    const r = indexedDB.open('novelist-db', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return _dbp;
}
async function idbGet(k, d) {
  try {
    const db = await idb();
    return await new Promise((res) => {
      const tx = db.transaction('kv').objectStore('kv').get(k);
      tx.onsuccess = () => res(tx.result ?? d);
      tx.onerror = () => res(d);
    });
  } catch { return store.get(k, d); }
}
async function idbSet(k, v) {
  try {
    const db = await idb();
    await new Promise((res) => {
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').put(v, k);
      tx.oncomplete = res;
    });
  } catch { store.set(k, v); }
}

/* 自动从 GitHub Pages 地址推断所属仓库（读者无需配置即可看到书店）。
 * 形如 https://<owner>.github.io/<repo>/  ->  owner/repo */
function detectRepoFromUrl() {
  try {
    const u = new URL(location.href);
    const m = u.hostname.match(/^([a-z0-9-]+)\.github\.io$/i);
    if (m && u.pathname.length > 1) {
      const repo = u.pathname.split('/')[1];
      if (repo) return `${m[1]}/${repo}`;
    }
  } catch {}
  return null;
}

const state = {
  shelf: [],                              // [{id,title,author,cover,body,bodyCipher,enc,videos,addedAt}]
  cfg: store.get('xs_cfg', {}),           // {repo,token,aiBase,aiKey,aiModel}
  isAdmin: localStorage.getItem('xs_admin') === '1',
  currentBook: null,
  coverDataUrl: null,
  videos: [],                             // 当前草稿累积的章节视频 [{chapter,shot,sec,caption,dataUrl}]
  plan: {},                               // 每章视频计划 {章节号: 段数}
};
/* 书架：启动时从 IndexedDB 异步加载（放在文件末尾初始化） */
/* 书店仓库 = 管理员手动配置 或 从 Pages 地址自动推断 或 内置默认仓库 */
const DEFAULT_STORE_REPO = 'lcz-ok/novelist';
function activeRepo() { return state.cfg.repo || detectRepoFromUrl() || DEFAULT_STORE_REPO; }

/* ---------- 内置书店上传令牌（XOR+Base64 混淆存储） ---------- */
/* 注意：纯前端公开仓库应用无法做到真正保密；若泄露请在 GitHub 上重新生成 */
const GH_TOKEN_ENC = 'CQYCDRkLLARMByteQyYlPEQ0KjhDEEVBHRtEMzs8MhwiNjYaHDUBWx9XOCMZKQ0RRBV8Nj1aKAQqFwIILV0AH1oBN18FAwEhGT88MxYieyI7KzdRXVcEA14OSwdZ';
function decodeStoreToken() {
  const k = 'novelist-store';
  const bin = atob(GH_TOKEN_ENC);
  let out = '';
  for (let i = 0; i < bin.length; i++) out += String.fromCharCode(bin.charCodeAt(i) ^ k.charCodeAt(i % k.length));
  return out;
}
function ghToken() {
  const own = (state.cfg.token || '').trim();
  return own || decodeStoreToken();
}

function saveShelf() { idbSet('xs_shelf', state.shelf); }
function saveCfg() { store.set('xs_cfg', state.cfg); }

/* ---------- 视图切换 ---------- */
document.querySelectorAll('.tab').forEach(btn => {
  btn.onclick = () => switchView(btn.dataset.view);
});
document.querySelectorAll('[data-goto]').forEach(el => {
  el.onclick = (e) => { e.preventDefault(); switchView(el.dataset.goto); };
});
function switchView(name) {
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  document.getElementById('view-' + name).classList.add('active');
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.view === name));
  if (name === 'shelf') renderShelf();
  if (name === 'store') refreshStore();
  if (name === 'admin') renderAdmin();
}

function refreshUserChip() {
  const chip = document.getElementById('userChip');
  if (state.isAdmin) { chip.hidden = false; chip.textContent = '👤 管理员'; }
  else chip.hidden = true;
}

/* ---------- 书架 ---------- */
function renderShelf() {
  const grid = document.getElementById('shelfGrid');
  const empty = document.getElementById('shelfEmpty');
  grid.innerHTML = '';
  empty.hidden = state.shelf.length > 0;
  state.shelf.forEach(book => grid.appendChild(bookCard(book, openBook)));
}

function bookCard(book, onClick) {
  const el = document.createElement('div');
  el.className = 'book';
  const cover = book.cover
    ? `<img src="${book.cover}" alt="">`
    : `<span>${book.enc ? '🔒' : '📕'}</span>`;
  el.innerHTML = `
    <div class="book-cover">${cover}</div>
    <div class="book-meta">
      <div class="book-title"></div>
      <div class="book-author"></div>
      ${book.enc ? '<span class="badge enc">加密</span>' : ''}
      ${book.videos && book.videos.length ? `<span class="badge" style="background:#fde68a;color:#92400e">🎬 合集 ${fmtDuration(book.videos.reduce((a, v) => a + (v.sec || clipSec()), 0))}</span>` : ''}
    </div>`;
  el.querySelector('.book-title').textContent = book.title;
  el.querySelector('.book-author').textContent = book.author || '佚名';
  el.onclick = () => onClick(book);
  return el;
}

/* ---------- 阅读器：全屏正文 + 章节选择 + 左右滑动翻页 ---------- */
const reader = { chapters: [], cur: 0 };

function splitChapters(body) {
  // 按「第X章」「第X回」分章；没有则整本书为一章
  const parts = body.split(/(?=^\s*(第[\d一二三四五六七八九十百零]+[章节回卷])\s*)/m);
  const chapters = [];
  let buf = '';
  for (const p of parts) {
    if (/^\s*第[\d一二三四五六七八九十百零]+[章节回卷]/.test(p) && buf.trim()) {
      chapters.push(buf); buf = p;
    } else buf += p;
  }
  if (buf.trim()) chapters.push(buf);
  return chapters.length ? chapters : [body || '（空）'];
}

/* 「第X章」→ 数字章节号（用于把视频挂到对应章节末尾） */
function chapterNoOf(text, fallbackIdx) {
  const m = (text || '').match(/^\s*第([0-9０-９一二三四五六七八九十百零两]+)[章节回卷]/);
  if (!m) return fallbackIdx + 1;
  return cnToNum(m[1]) || fallbackIdx + 1;
}
function cnToNum(s) {
  if (/^[0-9０-９]+$/.test(s)) return parseInt(s.replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 65248)), 10);
  const map = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  let total = 0, num = 0;
  for (const ch of s) {
    if (ch === '百') { total += (num || 1) * 100; num = 0; }
    else if (ch === '十') { total += (num || 1) * 10; num = 0; }
    else if (map[ch] !== undefined) num = map[ch];
  }
  return total + num;
}

async function openBook(book) {
  // 加密书：打开查看时才输入密码解密
  if (book.enc && book.bodyCipher) {
    const pw = prompt(`《${book.title}》是加密小说，请输入查看密码：`);
    if (pw === null) return;
    try {
      book.body = await decryptText(book.bodyCipher, pw);
    } catch {
      return alert('密码错误，无法打开这本加密小说');
    }
  }
  state.currentBook = book;
  document.getElementById('readerBookName').textContent = book.title;
  // 章节下拉
  const chapters = splitChapters(book.body || '');
  reader.chapters = chapters;
  const sel = document.getElementById('readerChapterSelect');
  sel.innerHTML = '';
  chapters.forEach((ch, i) => {
    const firstLine = ch.trim().split('\n')[0].slice(0, 20) || `第${i + 1}章`;
    const opt = document.createElement('option');
    opt.value = i; opt.textContent = firstLine;
    sel.appendChild(opt);
  });
  sel.onchange = () => loadChapter(+sel.value);
  const hasVideos = !!(book.videos && book.videos.length);
  document.getElementById('readerCollection').hidden = !hasVideos;
  document.getElementById('readerVideosWrap').hidden = true;
  loadChapter(0);
  // 只有视频合集、没有正文的书：直接打开合集
  if (!book.body && hasVideos) openCollection();
  document.getElementById('readerModal').hidden = false;
}

/* 本书全部片段，按章节、镜头排序 */
function bookVideos() {
  const b = state.currentBook;
  return ((b && b.videos) || [])
    .filter(v => v && v.dataUrl)
    .slice()
    .sort((a, c) => (a.chapter || 0) - (c.chapter || 0) || (a.shot || 0) - (c.shot || 0));
}
function videosForChapter(no) {
  return bookVideos().filter(v => (v.chapter || 0) === no);
}

/* 本章末尾的配套视频（单章视频不提供任何导出入口） */
function chapterVideoBlock(vids) {
  const wrap = document.createElement('div');
  wrap.className = 'chapter-videos';
  const total = vids.reduce((a, v) => a + (v.sec || clipSec()), 0);
  const head = document.createElement('div');
  head.className = 'chapter-videos-head';
  head.textContent = `🎬 本章视频 · ${vids.length} 段 · 约 ${fmtDuration(total)}`;
  wrap.appendChild(head);

  const player = document.createElement('video');
  player.controls = true;
  player.preload = 'metadata';
  const cap = document.createElement('div');
  cap.className = 'cap';
  let idx = 0;
  const play = (i) => {
    idx = Math.max(0, Math.min(vids.length - 1, i));
    player.src = vids[idx].dataUrl;
    cap.textContent = `第 ${idx + 1}/${vids.length} 段：${vids[idx].caption || ''}`;
  };
  play(0);
  player.onended = () => { if (idx < vids.length - 1) { play(idx + 1); player.play().catch(() => {}); } };
  wrap.appendChild(player);
  wrap.appendChild(cap);

  if (vids.length > 1) {
    const row = document.createElement('div');
    row.className = 'btn-row';
    const prev = document.createElement('button');
    const next = document.createElement('button');
    prev.className = next.className = 'btn ghost small';
    prev.textContent = '上一段'; next.textContent = '下一段';
    prev.onclick = () => play(idx - 1);
    next.onclick = () => play(idx + 1);
    row.append(prev, next);
    wrap.appendChild(row);
  }
  return wrap;
}

function loadChapter(i) {
  const text = reader.chapters[i] || '';
  const container = document.getElementById('readerPages');
  container.innerHTML = '';
  reader.cur = i;
  const page = document.createElement('div');
  page.className = 'reader-page';
  page.textContent = text;
  const vids = videosForChapter(chapterNoOf(text, i));
  if (vids.length) page.appendChild(chapterVideoBlock(vids));
  container.appendChild(page);
  document.getElementById('readerPageInfo').textContent = '';
}

/* 左右滑动 = 上一章 / 下一章 */
let touchX = null;
document.getElementById('readerPages').addEventListener('touchstart', e => { touchX = e.touches[0].clientX; }, { passive: true });
document.getElementById('readerPages').addEventListener('touchend', e => {
  if (touchX === null) return;
  const dx = e.changedTouches[0].clientX - touchX;
  const sel = document.getElementById('readerChapterSelect');
  if (dx < -60 && +sel.value < sel.options.length - 1) { sel.value = +sel.value + 1; loadChapter(+sel.value); }
  if (dx > 60 && +sel.value > 0) { sel.value = +sel.value - 1; loadChapter(+sel.value); }
  touchX = null;
});

/* 整本合集：单播放器串起全部章节视频，凑成 1~2 小时的合集 */
function openCollection() {
  const wrap = document.getElementById('readerVideosWrap');
  renderCollection();
  wrap.hidden = false;
}
function renderCollection() {
  const list = bookVideos();
  const wrap = document.getElementById('readerVideosWrap');
  const box = document.getElementById('readerVideos');
  box.innerHTML = '';
  if (!list.length) { wrap.hidden = true; return; }
  const b = state.currentBook;
  const parts = splitCollectionParts(b);
  const total = list.reduce((a, v) => a + (v.sec || clipSec()), 0);
  document.getElementById('readerVideosInfo').textContent =
    `🎬 整本合集 · 共 ${list.length} 段 · 总时长约 ${fmtDuration(total)}` +
    (parts.length > 1 ? '（分上下两集导出）' : '');
  let idx = 0;
  const item = document.createElement('div');
  item.className = 'video-item';
  const cap = document.createElement('div');
  cap.className = 'cap';
  const player = document.createElement('video');
  player.controls = true;
  const row = document.createElement('div');
  row.className = 'btn-row';
  const prev = document.createElement('button');
  const next = document.createElement('button');
  prev.className = next.className = 'btn ghost small';
  prev.textContent = '上一段'; next.textContent = '下一段';
  const play = (i) => {
    idx = Math.max(0, Math.min(list.length - 1, i));
    const v = list[idx];
    player.src = v.dataUrl;
    cap.textContent = `合集 ${idx + 1}/${list.length}${v.chapter ? ` · 第 ${v.chapter} 章` : ''}：${v.caption || ''}`;
    box.scrollTop = 0;
  };
  play(0);
  prev.onclick = () => play(idx - 1);
  next.onclick = () => play(idx + 1);
  player.onended = () => { if (idx < list.length - 1) { play(idx + 1); player.play().catch(() => {}); } };
  row.append(prev, next);
  item.append(cap, player, row);

  /* 只有整本合集能导出（单章视频不导出），按章节平分成上下两集 */
  parts.forEach(p => {
    if (!p.clips.length) return;
    const sec = p.clips.reduce((a, v) => a + (v.sec || clipSec()), 0);
    const chs = [...new Set(p.clips.map(v => v.chapter || 0))].sort((a, b) => a - b);
    const name = p.label ? `${p.label}集` : '合集';
    const blk = document.createElement('div');
    blk.className = 'collection-part';
    const line = document.createElement('div');
    line.className = 'cap';
    line.textContent = `${name} · 第 ${chs[0]}-${chs[chs.length - 1]} 章 · ${p.clips.length} 段 · 约 ${fmtDuration(sec)}`;
    const btns = document.createElement('div');
    btns.className = 'btn-row';
    const plain = document.createElement('button');
    plain.className = 'btn ghost small';
    plain.textContent = `⬇ ${name} .sp`;
    plain.onclick = () => downloadFile(collectionFileName(b.title, p.label, 'sp'), buildSp(b, p));
    const enc = document.createElement('button');
    enc.className = 'btn ghost small';
    enc.textContent = `🔒 ${name} .vsp`;
    enc.onclick = async () => {
      const pw = prompt(`加密导出《${b.title}》${name}，请输入密码：`);
      if (!pw) return;
      downloadFile(collectionFileName(b.title, p.label, 'vsp'), await buildVsp(b, p, pw));
    };
    btns.append(plain, enc);
    blk.append(line, btns);
    item.appendChild(blk);
  });

  box.appendChild(item);
}

document.getElementById('readerClose').onclick = () => document.getElementById('readerModal').hidden = true;
document.getElementById('readerCollection').onclick = () => {
  const wrap = document.getElementById('readerVideosWrap');
  if (wrap.hidden) openCollection(); else wrap.hidden = true;
};
document.getElementById('readerDelete').onclick = () => {
  const b = state.currentBook;
  state.shelf = state.shelf.filter(x => x.id !== b.id);
  saveShelf(); renderShelf();
  document.getElementById('readerModal').hidden = true;
};
document.getElementById('readerExport').onclick = () => {
  const b = state.currentBook;
  downloadFile(b.title + '.xs', buildXs(b));
};

/* ---------- 图片去水印：把图片内缩一圈（4%）重绘，遮住右下角水印 ---------- */
async function cropWatermark(blob) {
  return new Promise((resolve) => {
    const img = new Image();
    const url = URL.createObjectURL(blob);
    img.onload = () => {
      const c = document.createElement('canvas');
      const W = img.naturalWidth, H = img.naturalHeight;
      c.width = W; c.height = H;
      const ctx = c.getContext('2d');
      // 内缩 4%：从 W*0.04 画到 W*0.96，把图放大填满整幅画布，边缘的水印被裁掉
      const sx = W * 0.04, sy = H * 0.04;
      const sw = W * 0.92, sh = H * 0.92;
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, W, H);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL('image/png'));
    };
    img.onerror = () => {
      // 出错就退回原始 dataURL
      URL.revokeObjectURL(url);
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.readAsDataURL(blob);
    };
    img.src = url;
  });
}

/* ---------- .xs/.vxs（整本书，含封面）与 .zj/.vzj（单章，纯文字）构建 ---------- */
/* 视频不进 .xs：单章视频不能单独导入/导出，只有整本合集才走 .sp / .vsp */
function buildXs(book) {
  return JSON.stringify({
    fmt: 'xs', ver: 3, title: book.title, author: book.author || AUTHOR_NAME,
    cover: book.cover || null, body: book.body || '', enc: false,
    exportedAt: new Date().toISOString(),
  }, null, 2);
}
async function buildVxs(book, password) {
  const body = await encryptText(book.body || '', password);
  return JSON.stringify({
    fmt: 'vxs', ver: 3, title: book.title, author: book.author || AUTHOR_NAME,
    cover: book.cover || null, enc: true, bodyCipher: body, exportedAt: new Date().toISOString(),
  }, null, 2);
}

/* ---------- .sp / .vsp（视频合集：与小说同名，按章节自动平分成上下两集） ---------- */
function sortedVideos(book) {
  return (book.videos || [])
    .filter(v => v && v.dataUrl)
    .slice()
    .sort((a, c) => (a.chapter || 0) - (c.chapter || 0) || (a.shot || 0) - (c.shot || 0));
}
/* 按章节平分：11 章 → 上集（前 5 章）+ 下集（后 6 章）；只有 1 章时不分 */
function splitCollectionParts(book) {
  const clips = sortedVideos(book);
  const chapters = [...new Set(clips.map(v => v.chapter || 0))].filter(Boolean).sort((a, b) => a - b);
  if (chapters.length < 2) return [{ label: '', clips }];
  const half = Math.floor(chapters.length / 2);
  const upper = new Set(chapters.slice(0, half));
  return [
    { label: '上', clips: clips.filter(v => upper.has(v.chapter || 0)) },
    { label: '下', clips: clips.filter(v => !upper.has(v.chapter || 0)) },
  ];
}
function collectionFileName(title, label, ext) {
  return `${title}${label ? '-' + label : ''}.${ext}`;
}
function spPayload(book, part) {
  const clips = part.clips.map(v => ({
    chapter: v.chapter || 0, shot: v.shot || 0, sec: v.sec || clipSec(),
    caption: v.caption || '', dataUrl: v.dataUrl,
  }));
  const totalSec = clips.reduce((a, c) => a + c.sec, 0);
  const chs = [...new Set(clips.map(c => c.chapter))].sort((a, b) => a - b);
  return {
    fmt: 'sp', ver: 2, title: book.title, author: book.author || AUTHOR_NAME,
    cover: book.cover || null, part: part.label,
    chapters: chs.length ? [chs[0], chs[chs.length - 1]] : [],
    totalSec, clips, exportedAt: new Date().toISOString(),
  };
}
function buildSp(book, part) {
  return JSON.stringify(spPayload(book, part));
}
async function buildVsp(book, part, password) {
  const payload = spPayload(book, part);
  const cipher = await encryptText(JSON.stringify(payload.clips), password);
  return JSON.stringify({
    fmt: 'vsp', ver: 2, title: payload.title, author: payload.author,
    cover: payload.cover, part: payload.part, chapters: payload.chapters,
    enc: true, totalSec: payload.totalSec,
    clipsCipher: cipher, exportedAt: payload.exportedAt,
  });
}
/* 单章文件：只有一章正文，无封面、无作者等元数据 */
function buildZj(chapterText) {
  return JSON.stringify({ fmt: 'zj', ver: 1, body: chapterText || '', exportedAt: new Date().toISOString() }, null, 2);
}
async function buildVzj(chapterText, password) {
  const cipher = await encryptText(chapterText || '', password);
  return JSON.stringify({ fmt: 'vzj', ver: 1, enc: true, bodyCipher: cipher, exportedAt: new Date().toISOString() }, null, 2);
}

/* 从当前草稿正文里取「最后一章」作为单章导出内容 */
function lastChapterText() {
  const body = document.getElementById('genBody').value || '';
  const chs = body.split(/(?=^\s*第[\d一二三四五六七八九十百零]+[章节回卷]\s*$)/m);
  return chs.length > 1 ? chs[chs.length - 1].trim() : body.trim();
}

/* WebCrypto 加解密（PBKDF2 + AES-GCM） */
async function deriveKey(password, salt) {
  const enc = new TextEncoder();
  const mb = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
    mb, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
const bufToB64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const b64ToBuf = (s) => Uint8Array.from(atob(s), c => c.charCodeAt(0));

async function encryptText(plain, password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plain));
  return { salt: bufToB64(salt), iv: bufToB64(iv), data: bufToB64(ct) };
}
async function decryptText(cipher, password) {
  const key = await deriveKey(password, b64ToBuf(cipher.salt));
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64ToBuf(cipher.iv) }, key, b64ToBuf(cipher.data));
  return new TextDecoder().decode(pt);
}

/* ---------- 导入（.xs / .vxs / .sp / .vsp / .txt）：加密文件不解密，用时再输密码 ---------- */
document.getElementById('importBtn').onclick = () => document.getElementById('filePicker').click();
document.getElementById('filePicker').onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;

  /* .txt 直接转成 .xs 入库（按「第X章」或空行自动分章） */
  if (/\.txt$/i.test(file.name)) {
    const raw = await file.text();
    const name = file.name.replace(/\.txt$/i, '').trim();
    // 用正则切分章节：匹配「第X章」「第X回」「Chapter N」
    const normalized = raw.replace(/\r\n/g, '\n');
    const parts = normalized.split(/\n(?=\s*第\s*[0-9零一二三四五六七八九十百千万]+\s*[章回节卷])/);
    const body = parts.map(p => p.trim()).filter(Boolean).join('\n\n');
    return importToShelf({
      title: name || '导入的小说',
      author: AUTHOR_NAME,
      cover: null,
      body,
      videos: [],
    });
  }

  const text = await file.text();
  let data;
  try { data = JSON.parse(text); } catch { return alert('无法识别的文件，仅支持本应用的 .xs / .vxs / .sp / .vsp 文件，或普通 .TXT 小说文本'); }
  if (data.fmt === 'xs') {
    importToShelf({ ...data, body: data.body || '', videos: data.videos || [] });
  } else if (data.fmt === 'vxs') {
    // 加密书：直接存密文，不解密；打开阅读器时再要密码
    importToShelf({ title: data.title, author: data.author, cover: data.cover, bodyCipher: data.bodyCipher, enc: true });
  } else if (data.fmt === 'sp') {
    importCollection(data);
  } else if (data.fmt === 'vsp') {
    const pw = prompt(`《${data.title}》的加密视频合集，请输入密码：`);
    if (pw === null) return;
    try {
      const clips = JSON.parse(await decryptText(data.clipsCipher, pw));
      importCollection({ ...data, clips });
    } catch {
      alert('密码错误，无法导入该视频合集');
    }
  } else {
    alert('无法识别的文件格式');
  }
};

/* 视频合集导入：同名小说在书架上就挂到它身上，否则单独作为「只有合集」的书 */
function importCollection(data) {
  const title = (data.title || '未命名').trim();
  const clips = (data.clips || [])
    .filter(c => c && c.dataUrl)
    .map(c => ({ chapter: c.chapter || 0, shot: c.shot || 0, sec: c.sec || clipSec(), caption: c.caption || '', dataUrl: c.dataUrl }));
  if (!clips.length) return alert('这个视频合集里没有可用的片段');
  const total = clips.reduce((a, c) => a + c.sec, 0);
  const exist = state.shelf.find(b => (b.title || '').trim() === title);
  if (exist) {
    const chapters = new Set(clips.map(c => c.chapter));
    exist.videos = (exist.videos || []).filter(v => !chapters.has(v.chapter)).concat(clips);
    saveShelf(); renderShelf();
    alert(`已把 ${clips.length} 段视频（约 ${fmtDuration(total)}）合并到书架里的《${title}》`);
  } else {
    state.shelf.push({
      id: 'b_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      title, author: data.author || AUTHOR_NAME, cover: data.cover || null,
      body: '', bodyCipher: null, videos: clips, enc: false, addedAt: Date.now(),
    });
    saveShelf(); renderShelf();
    alert(`已导入《${title}》视频合集（${clips.length} 段 · 约 ${fmtDuration(total)}）。书架上还没有同名小说，导入小说后打开时会自动按章配对。`);
  }
  switchView('shelf');
}

function importToShelf(data) {
  const id = 'b_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  state.shelf.push({
    id, title: data.title || '未命名', author: data.author || AUTHOR_NAME,
    cover: data.cover || null, body: data.body || '', bodyCipher: data.bodyCipher || null,
    videos: data.videos || [],
    enc: !!data.enc, addedAt: Date.now(),
  });
  saveShelf(); renderShelf();
  switchView('shelf');
  alert(`已导入《${data.title}》到书架${data.enc ? '（加密书，打开时需输入密码）' : ''}`);
}

function downloadFile(name, content) {
  /* Android WebView 对 blob: 下载支持不稳定，改用"弹窗显示内容 + 长按复制"兜底 */
  try {
    const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 5000);
  } catch { /* 某些 WebView 直接抛错，走弹窗兜底 */ }
  /* 弹窗兜底：让用户看到文件名并可以长按复制内容 */
  const modal = document.createElement('div');
  modal.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:9999;display:flex;align-items:center;justify-content:center;padding:20px';
  modal.innerHTML = `
    <div style="background:#fff;border-radius:12px;max-width:500px;width:100%;max-height:80vh;display:flex;flex-direction:column">
      <div style="padding:16px;border-bottom:1px solid #eee;font-weight:bold">📄 ${name}</div>
      <div style="padding:12px;flex:1;overflow:auto;font-size:12px;color:#666">
        <p style="margin:0 0 8px">如果没有自动下载，请长按下方文本全选复制，保存为同名文件：</p>
        <textarea readonly style="width:100%;height:200px;font-size:11px;border:1px solid #ddd;border-radius:6px;padding:8px"></textarea>
      </div>
      <div style="padding:12px;border-top:1px solid #eee;text-align:right">
        <button class="btn primary" style="padding:8px 20px">关闭</button>
      </div>
    </div>`;
  modal.querySelector('textarea').value = content;
  modal.querySelector('button').onclick = () => modal.remove();
  modal.onclick = (e) => { if (e.target === modal) modal.remove(); };
  document.body.appendChild(modal);
}

/* ---------- 书店（GitHub） ---------- */
async function fetchCatalog() {
  const repo = activeRepo();
  if (!repo) throw new Error('未能识别书店仓库');
  /* 加时间戳绕过 raw.githubusercontent 的 CDN 缓存（刚上传的书能立即看到） */
  const url = `https://raw.githubusercontent.com/${repo}/${STORE_BRANCH}/store/catalog.json?t=${Date.now()}`;
  /* 网络抖动时重试 2 次 */
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) throw new Error('目录不存在或为空（HTTP ' + res.status + '）');
      return await res.json();
    } catch (e) { lastErr = e; await new Promise(r => setTimeout(r, 2000)); }
  }
  throw lastErr || new Error('网络请求失败');
}

async function refreshStore() {
  const grid = document.getElementById('storeGrid');
  const empty = document.getElementById('storeEmpty');
  grid.innerHTML = '';
  if (!activeRepo()) {
    empty.hidden = false;
    document.getElementById('storeEmptyText').textContent = '书店仓库未识别（需部署到 GitHub Pages，或由管理员在「管理员」页设置仓库）。';
    return;
  }
  let catalog;
  try { catalog = await fetchCatalog(); }
  catch (err) {
    empty.hidden = false;
    document.getElementById('storeEmptyText').textContent = '书店目录加载失败：' + err.message;
    return;
  }
  empty.hidden = catalog.books.length > 0;
  document.getElementById('storeEmptyText').textContent = '书店里还没有书。';
  const kw = document.getElementById('storeSearch').value.trim().toLowerCase();
  catalog.books
    .filter(b => !kw || b.title.toLowerCase().includes(kw) || (b.author || '').toLowerCase().includes(kw))
    .forEach(b => grid.appendChild(storeCard(b)));
}
document.getElementById('refreshStoreBtn').onclick = refreshStore;
document.getElementById('storeSearch').oninput = refreshStore;

function storeCard(b) {
  const el = document.createElement('div');
  el.className = 'book';
  el.innerHTML = `
    <div class="book-cover">${b.cover ? `<img src="${b.cover}" alt="">` : `<span>${b.enc ? '🔒' : '📘'}</span>`}</div>
    <div class="book-meta">
      <div class="book-title"></div>
      <div class="book-author"></div>
      ${b.enc ? '<span class="badge enc">加密</span>' : ''}
      <button class="btn primary small" style="margin-top:8px;width:100%">下载并导入</button>
    </div>`;
  el.querySelector('.book-title').textContent = b.title;
  el.querySelector('.book-author').textContent = b.author || '佚名';
  el.querySelector('button').onclick = () => downloadBook(b);
  return el;
}

async function downloadBook(b) {
  const repo = activeRepo();
  const path = `store/books/${b.file}`;
  const url = `https://raw.githubusercontent.com/${repo}/${STORE_BRANCH}/${path}`;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (data.fmt === 'xs') {
      importToShelf({ ...b, body: data.body, videos: data.videos || [] });
    } else if (data.fmt === 'vxs') {
      // 加密书：存密文，打开查看时再输密码
      importToShelf({ ...b, bodyCipher: data.bodyCipher, enc: true });
    } else alert('书籍数据损坏');
  } catch (err) { alert('下载失败：' + err.message); }
}

/* ---------- 管理员 ---------- */
const DEFAULT_AI_BASE = 'https://api.agnes-ai.cn/v1';
const DEFAULT_AI_MODEL = 'agnes-3.0-flash';
const DEFAULT_IMG_MODEL = 'agnes-image-2.5-flash';
const DEFAULT_AI_KEY = '';   // 默认密钥已混淆内置，见下方 AGNES_KEY_ENC

/* ---------- Agnes AI 内置密钥（XOR+Base64 混淆存储） ---------- */
/* 注意：纯前端公开仓库应用无法做到真正保密；若泄露请在 Agnes 控制台重新生成 */
const AGNES_KEY_ENC = 'EgxDBhxPAwcOAwspMxtYPikrIiU9EgdpIjFIAlImHAprJBEjURIoNxgYPhUpGQQ3UBx8';
function decodeAgnesKey() {
  const k = 'agnes-key';
  const bin = atob(AGNES_KEY_ENC);
  let out = '';
  for (let i = 0; i < bin.length; i++) out += String.fromCharCode(bin.charCodeAt(i) ^ k.charCodeAt(i % k.length));
  return out;
}

// 统一取值：用户保存过就用用户的，否则用内置的 Agnes 密钥
function aiKey()  { return (state.cfg.aiKey || '').trim() || decodeAgnesKey(); }
function aiBase()  { return (state.cfg.aiBase || DEFAULT_AI_BASE).replace(/\/$/, ''); }
function aiModel()  { return state.cfg.aiModel || DEFAULT_AI_MODEL; }
function imgModel() { return state.cfg.imgModel || DEFAULT_IMG_MODEL; }

function renderAdmin() {
  document.getElementById('adminLogin').hidden = state.isAdmin;
  document.getElementById('adminPanel').hidden = !state.isAdmin;
  if (state.isAdmin) fillCfgForm();
  refreshUserChip();
}

function fillCfgForm() {
  document.getElementById('cfgAiBase').value = state.cfg.aiBase || DEFAULT_AI_BASE;
  document.getElementById('cfgAiKey').value = state.cfg.aiKey || '';
  document.getElementById('cfgAiModel').value = state.cfg.aiModel || DEFAULT_AI_MODEL;
  document.getElementById('cfgImgModel').value = state.cfg.imgModel || DEFAULT_IMG_MODEL;
  document.getElementById('cfgVideoModel').value = state.cfg.videoModel || DEFAULT_VIDEO_MODEL;
  document.getElementById('cfgVideoSec').value = String(clipSec());
  document.getElementById('keyTestResult').textContent = '';
  updateVideoPlanLabel();
}

/* 密钥明文显示/隐藏切换 */
document.getElementById('toggleKeyEye').onclick = () => {
  const input = document.getElementById('cfgAiKey');
  const eye = document.getElementById('toggleKeyEye');
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  eye.textContent = show ? '🙈' : '👁';
  eye.title = show ? '隐藏密钥' : '显示密钥';
};

/* 测试当前填入的密钥是否可用 */
document.getElementById('testKeyBtn').onclick = async () => {
  const out = document.getElementById('keyTestResult');
  const key = document.getElementById('cfgAiKey').value.trim();
  const base = (document.getElementById('cfgAiBase').value.trim() || DEFAULT_AI_BASE).replace(/\/$/, '');
  const model = document.getElementById('cfgAiModel').value.trim() || DEFAULT_AI_MODEL;
  if (!key) { out.textContent = '⚠ 还没填密钥，请先粘贴你的 Agnes API Key。'; return; }
  out.textContent = '测试中…';
  try {
    const res = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping，回一个字：好' }] }),
    });
    if (res.ok) {
      out.textContent = '✅ 密钥可用！现在可以去写小说了。';
    } else {
      const data = await res.json().catch(() => ({}));
      const msg = data.error?.message || ('HTTP ' + res.status);
      out.textContent = res.status === 401
        ? `❌ 密钥无效或已过期（${msg}）。请到 platform.agnes-ai.cn 重新创建一个。`
        : `❌ 请求失败：${msg}`;
    }
  } catch (err) {
    out.textContent = '❌ 网络不通：' + err.message + '（检查手机是否联网，或换网络）';
  }
};

document.getElementById('adminLoginBtn').onclick = () => {
  const u = document.getElementById('adminUser').value.trim();
  const p = document.getElementById('adminPass').value;
  const err = document.getElementById('adminLoginErr');
  if (checkAdmin(u, p)) {
    state.isAdmin = true;
    /* 登录状态保存到 localStorage，关闭 App 后仍有效 */
    localStorage.setItem('xs_admin', '1');
    /* 可选：记住账号密码 1 个月（用户勾选"记住我"时） */
    const remember = document.getElementById('adminRemember');
    if (remember && remember.checked) {
      const exp = Date.now() + 30 * 24 * 3600 * 1000;   // 30 天
      localStorage.setItem('xs_admin_u', u);
      localStorage.setItem('xs_admin_p', p);
      localStorage.setItem('xs_admin_exp', String(exp));
    } else {
      localStorage.removeItem('xs_admin_u');
      localStorage.removeItem('xs_admin_p');
      localStorage.removeItem('xs_admin_exp');
    }
    renderAdmin();
  } else {
    err.hidden = false;
    err.textContent = '账号或密码错误';
  }
};
document.getElementById('adminLogoutBtn').onclick = () => {
  state.isAdmin = false;
  localStorage.removeItem('xs_admin');
  /* 退出登录时不删保存的账号密码，用户下次可以一键登录回来 */
  renderAdmin();
};

/* 启动时：如果之前勾选过"记住我"且未过期，自动回填账号密码 */
(function restoreAdminCredentials() {
  const exp = parseInt(localStorage.getItem('xs_admin_exp') || '0', 10);
  if (exp > Date.now()) {
    document.getElementById('adminUser').value = localStorage.getItem('xs_admin_u') || '';
    document.getElementById('adminPass').value = localStorage.getItem('xs_admin_p') || '';
    const remember = document.getElementById('adminRemember');
    if (remember) remember.checked = true;
  }
})();

document.getElementById('saveCfgBtn').onclick = () => {
  state.cfg = {
    repo: state.cfg.repo || '',      // 仓库信息以后由代码内置，不在界面显示
    token: state.cfg.token || '',
    aiBase: document.getElementById('cfgAiBase').value.trim() || DEFAULT_AI_BASE,
    aiKey: document.getElementById('cfgAiKey').value.trim(),
    aiModel: document.getElementById('cfgAiModel').value.trim() || DEFAULT_AI_MODEL,
    imgModel: document.getElementById('cfgImgModel').value.trim() || DEFAULT_IMG_MODEL,
    videoModel: document.getElementById('cfgVideoModel').value.trim() || DEFAULT_VIDEO_MODEL,
    videoSec: parseInt(document.getElementById('cfgVideoSec').value, 10) === 5 ? 5 : CLIP_SEC_MAX,
  };
  saveCfg();
  fillCfgForm();
  const ok = document.getElementById('cfgSaved');
  ok.hidden = false;
  setTimeout(() => ok.hidden = true, 1500);
};

/* 封面上传 */
document.getElementById('coverInput').onchange = (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    state.coverDataUrl = reader.result;
    const prev = document.getElementById('coverPreview');
    document.getElementById('coverImg').src = reader.result;
    prev.hidden = false;
  };
  reader.readAsDataURL(file);
};

/* 篇幅类型切换：短篇时隐藏「分部」选择 */
document.getElementById('genLengthType').onchange = (e) => {
  document.getElementById('partWrap').hidden = (e.target.value === 'short');
};

/* 前文参考导入（.xs/.vxs/.txt），供 AI 保持风格 / 续写 */
state.prevText = '';
document.getElementById('prevInput').onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const info = document.getElementById('prevInfo');
  try {
    let text = await file.text();
    if (/\.(xs|vxs)$/.test(file.name)) {
      const data = JSON.parse(text);
      if (data.fmt === 'xs') text = data.body || '';
      else if (data.fmt === 'vxs') {
        const pw = prompt('该前文是加密整本书(.vxs)，请输入密码：');
        text = pw ? await decryptText(data.bodyCipher, pw) : '';
      }
    } else if (/\.(zj|vzj)$/.test(file.name)) {
      const data = JSON.parse(text);
      if (data.fmt === 'zj') text = data.body || '';
      else if (data.fmt === 'vzj') {
        const pw = prompt('该前文是加密单章(.vzj)，请输入密码：');
        text = pw ? await decryptText(data.bodyCipher, pw) : '';
      }
    }
    state.prevText = text;
    info.hidden = false;
    info.textContent = `✓ 已载入前文 ${text.length} 字，AI 将参考其风格并续写`;
  } catch { info.hidden = false; info.textContent = '✗ 前文读取失败'; }
};

/* AI 生成小说：支持一次连写多章，逐章生成并自动衔接 */
document.getElementById('genBtn').onclick = async () => {
  const title = document.getElementById('genTitle').value.trim();
  const prompt = document.getElementById('genPrompt').value.trim();
  const type = document.getElementById('genType').value;
  const lenType = document.getElementById('genLengthType').value;
  const part = document.getElementById('genPart').value;
  const len = parseInt(document.getElementById('genLength').value) || 1500;
  const chapters = parseInt(document.getElementById('genChapters').value) || 10;
  const startNo = parseInt(document.getElementById('genChapterNo').value) || 1;
  const writeCount = Math.min(parseInt(document.getElementById('genWriteCount').value) || 1, chapters - startNo + 1, 50);
  const status = document.getElementById('genStatus');
  if (!title) return alert('请填写书名');
  if (!aiKey()) {
    status.textContent = '⚠ 还没配置 Agnes API Key：请到「配置」页填入你的密钥，点「🔍 测试这个密钥」确认可用后再开始写。';
    return;
  }

  const base = aiBase();
  const model = aiModel();
  const lenLabel = lenType === 'short' ? '短篇完结' : `长篇连载（${part}）`;

  async function writeOne(chNo, prevChapter) {
    const systemContent =
      `你是一位擅长写「${type}」的中文小说作家。请写${lenLabel}的第${chNo}章，` +
      `正文长度严格控制在 ${len} 字（误差 ≤50 字），只输出纯正文，不要写章节标题、说明或后记。`;
    const userContent =
      `书名：《${title}》\n类型：${type}\n` +
      (lenType === 'long' ? `全书规划共 ${chapters} 章，本次写第 ${chNo} / ${chapters} 章。\n` : '本书为单篇完结。\n') +
      `本章目标字数：${len} 字（误差 ≤50）。\n` +
      (prompt ? `设定/灵感：${prompt}\n` : '');
    const messages = [
      { role: 'system', content: systemContent },
      { role: 'user', content: userContent },
    ];
    if (state.prevText) messages.unshift({ role: 'system', content: '本书前文（请模仿其文风与人称）：\n' + state.prevText.slice(-2000) });
    if (prevChapter) messages.unshift({ role: 'system', content: '上一章正文末尾（请自然续写衔接，不要重复）：\n' + prevChapter.slice(-1200) });
    /* 用流式（stream: true）让内容一边生成一边显示到编辑器里，实现"边写边看" */
    const res = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + aiKey() },
      body: JSON.stringify({ model, messages, stream: true }),
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);

    /* 解析 SSE：data: {...}\n\n 流 */
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buf = '';
    let out = '';
    const editor = document.getElementById('genBody');
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') continue;
        try {
          const j = JSON.parse(payload);
          const delta = j.choices?.[0]?.delta?.content || '';
          if (delta) {
            out += delta;
            // 实时刷新编辑器里本章的内容（在编辑器最后拼接）
            const cur = editor.value || '';
            editor.value = cur + delta;
            editor.scrollTop = editor.scrollHeight;
          }
        } catch { /* 半行，等下一次 */ }
      }
    }
    return out.trim();
  }

  const allParts = [];
  let prevChapter = '';
  let lastQueued = 0;
  try {
    const editor = document.getElementById('genBody');
    for (let i = 0; i < writeCount; i++) {
      const chNo = startNo + i;
      status.textContent = `AI 正在写第 ${chNo} / ${startNo + writeCount - 1} 章（目标 ${len} 字）…`;
      document.getElementById('editorWrap').hidden = false;
      document.getElementById('videoWrap').hidden = false;
      // 先把本章标题写入编辑器，流式内容直接追加在后面（边写边看）
      editor.value += (editor.value ? '\n\n' : '') + `第${chNo}章\n\n`;
      // 让界面刷新一下再发请求
      await new Promise(r => setTimeout(r, 50));
      const text = await writeOne(chNo, prevChapter);
      allParts.push(`第${chNo}章\n\n${text}`);
      prevChapter = text;
      // 本章写完后对齐一次（去掉流式拼接时的多余空白），保持编辑器整洁
      editor.value = allParts.join('\n\n');
      // 本章写完 → 立刻把这章的视频排进队列，不等全书都写完
      enqueueChapterVideo({ title, type, chapterNo: chNo, text, lenType });
      lastQueued = chNo;
      status.textContent = `✓ 第 ${chNo} 章已写完，本章视频已开始排队生成（每章约 ${fmtDuration(chapterVideoSec(text, lenType))}）。`;
    }
    const full = allParts.join('\n\n');
    const actual = full.replace(/\s/g, '').length;
    document.getElementById('finalTitle').value =
      lenType === 'short' ? title : (writeCount > 1 ? `${title}·${part}·第${startNo}-${startNo + writeCount - 1}章` : `${title}·${part}·第${startNo}章`);
    status.textContent =
      `✓ 完成 ${writeCount} 章，共约 ${actual} 字。第 ${lastQueued} 章的视频已在后台按章排队生成，` +
      `可在下方编辑、生成封面并重命名（视频慢，让它慢慢跑）。`;
  } catch (err) {
    status.textContent = err.message === 'Failed to fetch'
      ? '生成失败：网络连不上 Agnes 服务器（请确认手机联网、或关掉代理/VPN 再试）。'
      : '生成失败：' + err.message + '（请到配置页点「🔍 测试这个密钥」排查）';
  }
};

/* AI 生成封面（agnes-image-2.5-flash）——必须等正文生成完，才能依据内容构思画面 */
document.getElementById('genCoverBtn').onclick = async () => {
  const body = document.getElementById('genBody').value.trim();
  if (!body) {
    document.getElementById('coverGenStatus').textContent =
      '⚠ 还没有正文，请先点「让 AI 开始写」生成小说内容，再根据内容生成封面。';
    return;
  }
  const title = document.getElementById('finalTitle').value.trim() || document.getElementById('genTitle').value.trim();
  const type = document.getElementById('genType').value;
  const status = document.getElementById('coverGenStatus');
  status.textContent = 'AI 正在阅读正文并构思封面…';
  try {
    /* 第一步：让文本模型根据正文提炼封面画面 */
    let scene = '';
    if (body) {
      const sumRes = await fetch(aiBase() + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + aiKey() },
        body: JSON.stringify({
          model: aiModel(),
          messages: [
            { role: 'system', content: '你是小说封面美术指导。根据给出的小说正文，用一句不超过40字的中文描述最能代表本书意境的封面画面（人物、场景、色调），只输出这句话，不要书名，不要解释。' },
            { role: 'user', content: `书名：《${title}》\n类型：${type}\n正文：\n${body.slice(0, 1500)}` },
          ],
        }),
      });
      if (sumRes.ok) {
        const sumData = await sumRes.json();
        scene = sumData.choices?.[0]?.message?.content?.trim() || '';
      }
    }
    const prompt = `一张${type}小说封面，竖版构图，唯美有氛围感，画面：${scene || `书名《${title}》的意境`}，高级插画质感，不要出现任何文字。`;
    status.textContent = 'AI 正在绘制封面…';
    const res = await fetch(aiBase() + '/images/generations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + aiKey() },
      body: JSON.stringify({ model: imgModel(), prompt, size: '768x1024' }),
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const url = data.data?.[0]?.url;
    if (!url) throw new Error('未返回图片');
    /* 转成 dataURL 以便打包进 .xs 文件 */
    const blob = await (await fetch(url)).blob();
    /* 自动裁剪一圈去水印：AI 生图右下角常带半透明水印，把图内缩 4% 重绘一遍 */
    const processedDataUrl = await cropWatermark(blob);
    state.coverDataUrl = processedDataUrl;
    document.getElementById('coverImg').src = state.coverDataUrl;
    document.getElementById('coverPreview').hidden = false;
    status.textContent = `✓ 封面已生成（依据正文：${scene.slice(0, 30)}…）`;
  } catch (err) {
    status.textContent = '封面生成失败：' + err.message;
  }
};

/* ---------- 视频：Agnes Video 2.5 Flash（完全免费，不耗积分） ---------- */
const DEFAULT_VIDEO_MODEL = 'agnes-video-2.5-flash';
const CLIP_SEC_MAX = 12;            // Agnes 单次生成时长上限：12 秒

function clipSec() { return state.cfg.videoSec === 5 ? 5 : CLIP_SEC_MAX; }
function videoModel() { return state.cfg.videoModel || DEFAULT_VIDEO_MODEL; }

/* 单章视频目标时长：看本章字数，也看短篇 / 长篇，控制在 5~20 分钟 */
function chapterVideoSec(chapterText, lenType) {
  const chars = (chapterText || '').replace(/\s/g, '').length;
  const charsPerMin = lenType === 'short' ? 300 : 260;   // 短篇节奏更快
  const mins = Math.min(20, Math.max(5, chars / charsPerMin));
  return Math.round(mins * 60);
}
function fmtDuration(sec) {
  const m = Math.max(1, Math.round(sec / 60));
  return m < 60 ? `${m} 分钟` : `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}
/* 面板上的预估：按当前「每章字数 / 篇幅」算本章视频会有多长 */
function updateVideoPlanLabel() {
  const lenEl = document.getElementById('genLength');
  const typeEl = document.getElementById('genLengthType');
  const planEl = document.getElementById('videoPlan');
  if (!lenEl || !typeEl || !planEl) return;
  const len = parseInt(lenEl.value) || 1500;
  const lenType = typeEl.value;
  const sec = chapterVideoSec('字'.repeat(len), lenType);
  planEl.textContent =
    `按「每章 ${len} 字 · ${lenType === 'short' ? '短篇' : '长篇'}」估算：每章视频约 ${fmtDuration(sec)}` +
    `（${Math.ceil(sec / clipSec())} 段 × ${clipSec()} 秒）。写完一章立刻开生成这一章。`;
}
document.getElementById('genLength').oninput = updateVideoPlanLabel;
document.getElementById('genLengthType').addEventListener('change', updateVideoPlanLabel);

/* 视频面板：按章分组 */
function videoGroupEl(chNo) {
  const list = document.getElementById('videoList');
  let el = list.querySelector(`[data-ch="${chNo}"]`);
  if (!el) {
    el = document.createElement('div');
    el.className = 'video-group';
    el.dataset.ch = chNo;
    el.innerHTML = `<div class="video-group-head"></div><div class="video-group-body"></div>`;
    list.appendChild(el);
  }
  return el;
}
function refreshGroupHead(chNo) {
  const el = videoGroupEl(chNo);
  const vids = state.videos.filter(v => v.chapter === chNo && v.dataUrl);
  const total = vids.reduce((a, v) => a + (v.sec || clipSec()), 0);
  const planned = state.plan[chNo] || vids.length;
  el.querySelector('.video-group-head').textContent =
    `第 ${chNo} 章 · ${vids.length}/${planned} 段 · 已 ${fmtDuration(total)}`;
}
function setVideoStatus(t) { document.getElementById('videoStatus').textContent = t; }

/* ---------- 视频队列：每写完一章就排队，一章接一章生 ---------- */
const videoQueue = [];
let videoQueueBusy = false;

function enqueueChapterVideo(job) {
  videoQueue.push(job);
  document.getElementById('videoWrap').hidden = false;
  pumpVideoQueue();
}
async function pumpVideoQueue() {
  if (videoQueueBusy) return;
  videoQueueBusy = true;
  while (videoQueue.length) {
    const job = videoQueue.shift();
    try {
      await runChapterVideoJob(job);
    } catch (err) {
      setVideoStatus(`第 ${job.chapterNo} 章视频中断：${err.message}`);
    }
  }
  videoQueueBusy = false;
  const total = state.videos.reduce((a, v) => a + (v.sec || clipSec()), 0);
  setVideoStatus(
    `✅ 视频队列已清空：本书累计 ${state.videos.length} 段，合集总长约 ${fmtDuration(total)}。` +
    `可在阅读器里播放整本合集，导出时会按章节自动平分成上下两集（书名-上.sp / 书名-下.sp）。`);
}

async function runChapterVideoJob({ title, type, chapterNo, text, lenType }) {
  const per = clipSec();
  const targetSec = chapterVideoSec(text, lenType);
  const count = Math.max(1, Math.ceil(targetSec / per));
  state.plan[chapterNo] = count;
  refreshGroupHead(chapterNo);
  setVideoStatus(`第 ${chapterNo} 章视频：计划 ${fmtDuration(targetSec)}（${count} 段 × ${per} 秒），正在拆分镜…`);

  const shots = await buildStoryboard({ title, type, chapterNo, text, count });
  const body = videoGroupEl(chapterNo).querySelector('.video-group-body');

  for (let i = 0; i < shots.length; i++) {
    const shotNo = i + 1;
    if (state.videos.some(v => v.chapter === chapterNo && v.shot === shotNo && v.dataUrl)) continue;
    setVideoStatus(`第 ${chapterNo} 章视频：生成第 ${shotNo}/${shots.length} 段（每段 ${per} 秒，单段约需 1~2 分钟）…`);

    const item = document.createElement('div');
    item.className = 'video-item';
    const cap = document.createElement('div');
    cap.className = 'cap';
    cap.textContent = `第 ${shotNo} 段：${shots[i]} · ⏳ 生成中`;
    item.appendChild(cap);
    body.appendChild(item);

    try {
      /* 提交任务遇到 429/队列满 时自动退避重试，最多 5 次 */
      let taskId = null, lastErr = null;
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          taskId = await createVideoTask(`${type}短剧镜头，电影质感，唯美氛围：${shots[i]}`);
          break;
        } catch (e) {
          lastErr = e;
          const msg = e.message || '';
          // 只有速率限制/队列满才重试，其他错误直接抛
          if (!/速率限制|队列已满|429|rate/i.test(msg)) throw e;
          const wait = 15000 * (attempt + 1);   // 15s, 30s, 45s, 60s
          cap.textContent = `第 ${shotNo} 段：${shots[i]} · ⏳ 被限流，${Math.round(wait/1000)}秒后自动重试（第 ${attempt+1} 次）`;
          await new Promise(r => setTimeout(r, wait));
        }
      }
      if (!taskId) throw lastErr || new Error('提交失败');
      const url = await pollVideoTask(taskId);
      const dataUrl = await blobToDataUrl(await (await fetch(url)).blob());
      state.videos.push({ chapter: chapterNo, shot: shotNo, sec: per, caption: shots[i], dataUrl });
      const v = document.createElement('video');
      v.src = dataUrl; v.controls = true; v.preload = 'metadata';
      item.prepend(v);
      cap.textContent = `第 ${shotNo} 段：${shots[i]} · ✅ 已入库`;
    } catch (e) {
      cap.textContent = `第 ${shotNo} 段：${shots[i]} · ❌ ${e.message}`;
    }
    refreshGroupHead(chapterNo);
  }
  refreshGroupHead(chapterNo);
}

/* 分镜：按章节文字顺序分批要，保证画面跟着剧情走 */
async function buildStoryboard({ title, type, chapterNo, text, count }) {
  const BATCH = 10;
  const shots = [];
  const len = text.length || 1;
  for (let i = 0; i < count; i += BATCH) {
    const k = Math.min(BATCH, count - i);
    const from = Math.floor(len * i / count);
    const to = Math.floor(len * (i + k) / count);
    const excerpt = (text.slice(from, to) || text).slice(0, 1600);
    const before = shots.length;
    try {
      const res = await fetch(aiBase() + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + aiKey() },
        body: JSON.stringify({
          model: aiModel(),
          messages: [
            { role: 'system', content: `你是${type}短剧导演。把给出的这一段小说改成 ${k} 个连续的电影分镜，画面要具体（人物动作、场景、光线、镜头感），每个分镜一句中文、不超过 60 字，按剧情顺序。只输出 JSON 数组，形如 ["分镜1","分镜2"]，不要解释。` },
            { role: 'user', content: `书名：《${title}》\n第 ${chapterNo} 章的其中一段（全章共 ${count} 个分镜，这里要第 ${i + 1}~${i + k} 个）：\n${excerpt}` },
          ],
        }),
      });
      if (res.ok) {
        const data = await res.json();
        const raw = data.choices?.[0]?.message?.content?.trim() || '';
        const m = raw.match(/\[[\s\S]*\]/);
        let arr = [];
        try { arr = JSON.parse(m ? m[0] : raw); } catch { arr = raw.split('\n'); }
        arr.filter(s => typeof s === 'string' && s.trim())
          .map(s => s.replace(/^["'\s\d.、\-]+|["'\s]+$/g, '').trim())
          .filter(Boolean).slice(0, k)
          .forEach(s => shots.push(s));
      }
    } catch { /* 分镜失败就用正文原句兜底 */ }
    if (shots.length < before + k) {
      fallbackShots(excerpt, before + k - shots.length).forEach(s => shots.push(s));
    }
  }
  return shots.slice(0, count);
}

/* 分镜兜底：直接按正文原句切 */
function fallbackShots(excerpt, k) {
  const sentences = (excerpt || '').split(/(?<=[。！？…\n])/).map(s => s.trim()).filter(Boolean);
  const out = [];
  for (let i = 0; i < k; i++) {
    const s = sentences.length ? sentences[Math.floor(i * sentences.length / k)] : '';
    out.push((s || excerpt || '小说情节镜头').slice(0, 60));
  }
  return out;
}

/* 一键补生成：编辑区里还没生成视频的章节，逐章排队 */
document.getElementById('genVideoBtn').onclick = () => {
  const body = document.getElementById('genBody').value.trim();
  if (!body) return alert('还没有正文，先生成小说内容再做视频。');
  const type = document.getElementById('genType').value;
  const lenType = document.getElementById('genLengthType').value;
  const title = document.getElementById('finalTitle').value.trim() || document.getElementById('genTitle').value.trim();
  const chapters = splitChapters(body);
  let queued = 0;
  chapters.forEach((ch, i) => {
    const no = chapterNoOf(ch, i);
    if (state.videos.some(v => v.chapter === no)) return;
    enqueueChapterVideo({ title, type, chapterNo: no, text: ch, lenType });
    queued++;
  });
  if (!queued) setVideoStatus('编辑区里的章节都已经生成过视频了。');
  else setVideoStatus(`已把 ${queued} 章加入视频队列，会一章接一章生成（单章视频不能单独导入/导出，整本合集才走 .sp）。`);
};

/* 提交视频生成任务（异步），单段时长取配置的最大值 */
async function createVideoTask(prompt) {
  const res = await fetch(aiBase() + '/videos', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + aiKey() },
    body: JSON.stringify({
      model: videoModel(),
      prompt: prompt.slice(0, 512),
      mode: 'text',
      seconds: String(clipSec()),
      size: '720P',
      aspect_ratio: '16:9',
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error('提交失败：' + (data.message || data.error?.message || res.status));
  return data.video_id;   // Agnes 返回 video_id 用于后续查询
}

/* 轮询任务直到成功，返回视频 url（超时放宽到 20 分钟，网络抖动自动重试） */
async function pollVideoTask(videoId, maxMs = 20 * 60 * 1000) {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    await new Promise(r => setTimeout(r, 8000));
    try {
      const qUrl = aiBase().replace(/\/v1$/, '') + '/agnesapi?video_id=' + encodeURIComponent(videoId)
                 + '&model_name=' + encodeURIComponent(videoModel());
      const res = await fetch(qUrl, { headers: { 'Authorization': 'Bearer ' + aiKey() } });
      if (!res.ok) continue;
      const data = await res.json();
      const st = data.status || '';
      if (st === 'completed' && data.url) return data.url;
      if (st === 'failed') throw new Error('生成失败：' + (data.error || '未知原因'));
    } catch { /* 网络抖动，继续轮询 */ }
  }
  throw new Error('超时（视频仍在生成，请稍后重试）');
}

function blobToDataUrl(blob) {
  return new Promise(r => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(blob); });
}

/* 加密开关 */
document.getElementById('encToggle').onchange = (e) => {
  document.getElementById('encPwWrap').hidden = !e.target.checked;
};

function currentDraftBook() {
  return {
    title: document.getElementById('finalTitle').value.trim() || '未命名',
    author: document.getElementById('finalAuthor').value.trim() || AUTHOR_NAME,
    cover: state.coverDataUrl,
    body: document.getElementById('genBody').value,
    videos: state.videos || [],
  };
}

/* 导出：只保留整本书 .xs/.vxs（不含视频）+ 整本视频合集 .sp/.vsp */
document.getElementById('downloadXsBtn').onclick = () => {
  const b = currentDraftBook();
  downloadFile(b.title + '.xs', buildXs(b));
};
document.getElementById('downloadVxsBtn').onclick = async () => {
  const b = currentDraftBook();
  const pw = document.getElementById('encPw').value;
  if (!pw) return alert('请先设置加密密码');
  downloadFile(b.title + '.vxs', await buildVxs(b, pw));
};
/* 视频合集与小说同名导出（自动平分上下两集）；单章视频不提供导出 */
async function exportDraftPart(index, encrypted) {
  const b = currentDraftBook();
  const parts = splitCollectionParts(b);
  const p = parts[index];
  if (!p || !p.clips.length) return alert('这一集还没有视频：本书章节太少，或这一半的章节还没生成完');
  if (!encrypted) {
    downloadFile(collectionFileName(b.title, p.label, 'sp'), buildSp(b, p));
    return;
  }
  const pw = document.getElementById('encPw').value;
  if (!pw) return alert('请先设置加密密码');
  downloadFile(collectionFileName(b.title, p.label, 'vsp'), await buildVsp(b, p, pw));
}
document.getElementById('downloadSpBtn').onclick = () => exportDraftPart(0, false);
document.getElementById('downloadSpBtn2').onclick = () => exportDraftPart(1, false);
document.getElementById('downloadVspBtn').onclick = () => exportDraftPart(0, true);
document.getElementById('downloadVspBtn2').onclick = () => exportDraftPart(1, true);

/* ---------- 上传到 GitHub 书店 ---------- */
document.getElementById('uploadBtn').onclick = async () => {
  const status = document.getElementById('uploadStatus');
  const b = currentDraftBook();
  const repo = activeRepo(), token = ghToken();   // 仓库与令牌已内置，无需用户配置
  if (!repo || !token) return alert('无法确定书店仓库，请检查配置');
  const enc = document.getElementById('encToggle').checked;
  const pw = document.getElementById('encPw').value;
  if (enc && !pw) return alert('加密上传需设置密码');

  status.textContent = '正在上传…';
  try {
    const id = Date.now().toString(36);
    const fileName = id + (enc ? '.vxs' : '.xs');
    const content = enc ? await buildVxs(b, pw) : buildXs(b);
    const b64 = btoa(unescape(encodeURIComponent(content)));

    // 1) 上传书籍文件
    await ghPut(repo, token, `store/books/${fileName}`, b64);

    // 2) 读取并更新 catalog.json
    let catalog = { books: [] };
    try { catalog = await ghGet(repo, token, 'store/catalog.json'); } catch { /* 目录不存在则新建 */ }
    catalog.books.push({
      id, title: b.title, author: b.author, cover: b.cover || null,
      enc, file: fileName, uploadedAt: new Date().toISOString(),
    });
    const catB64 = btoa(unescape(encodeURIComponent(JSON.stringify(catalog, null, 2))));
    await ghPut(repo, token, 'store/catalog.json', catB64);

    status.textContent = `✅ 已上传《${b.title}》到书店！读者可在书店页下载导入。`;
  } catch (err) {
    status.textContent = '上传失败：' + err.message;
  }
};

async function ghGet(repo, token, path) {
  const res = await fetch(`https://api.github.com/repos/${repo}/contents/${path}`, {
    headers: { 'Authorization': 'Bearer ' + token, 'Accept': 'application/vnd.github+json' },
  });
  if (!res.ok) throw new Error('读取目录失败 HTTP ' + res.status);
  const data = await res.json();
  return JSON.parse(decodeURIComponent(escape(atob(data.content.replace(/\n/g, '')))));
}

async function ghPut(repo, token, path, b64content) {
  let sha = null;
  const ex = await fetch(`https://api.github.com/repos/${repo}/contents/${path}`, {
    headers: { 'Authorization': 'Bearer ' + token, 'Accept': 'application/vnd.github+json' },
  });
  if (ex.ok) sha = (await ex.json()).sha;

  const body = { message: 'upload ' + path, content: b64content, branch: STORE_BRANCH };
  if (sha) body.sha = sha;
  const res = await fetch(`https://api.github.com/repos/${repo}/contents/${path}`, {
    method: 'PUT',
    headers: { 'Authorization': 'Bearer ' + token, 'Accept': 'application/vnd.github+json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error('写入 GitHub 失败 HTTP ' + res.status);
}

/* ---------- ③ 管理图书 ---------- */
document.getElementById('refreshManageBtn').onclick = loadManageList;

async function loadManageList() {
  const list = document.getElementById('manageList');
  const empty = document.getElementById('manageEmpty');
  const status = document.getElementById('manageStatus');
  list.innerHTML = '';
  if (!activeRepo()) {
    empty.hidden = false;
    return;
  }
  let catalog;
  try { catalog = await fetchCatalog(); }
  catch (err) {
    empty.hidden = false;
    empty.textContent = '读取书店目录失败：' + err.message;
    return;
  }
  empty.hidden = catalog.books.length > 0;
  catalog.books.forEach(b => {
    const row = document.createElement('div');
    row.className = 'manage-row';
    row.innerHTML = `
      <span class="manage-title"></span>
      <span class="manage-meta"></span>
      <button class="btn danger small">下架</button>`;
    row.querySelector('.manage-title').textContent = b.title;
    row.querySelector('.manage-meta').textContent = (b.enc ? '🔒加密 · ' : '') + (b.author || '佚名');
    row.querySelector('button').onclick = () => removeBook(b, row, status);
    list.appendChild(row);
  });
}

async function removeBook(b, rowEl, statusEl) {
  if (!confirm(`确定将《${b.title}》从书店下架吗？`)) return;
  const repo = activeRepo(), token = ghToken();   // 仓库与令牌已内置
  if (!repo || !token) { alert('无法确定书店仓库，请检查配置'); return; }
  statusEl.textContent = '正在下架…';
  try {
    // 删除书籍文件
    await ghDelete(repo, token, `store/books/${b.file}`);
    // 更新目录
    let catalog = await ghGet(repo, token, 'store/catalog.json');
    catalog.books = catalog.books.filter(x => x.id !== b.id);
    const catB64 = btoa(unescape(encodeURIComponent(JSON.stringify(catalog, null, 2))));
    await ghPut(repo, token, 'store/catalog.json', catB64);
    rowEl.remove();
    statusEl.textContent = `✅ 已下架《${b.title}》`;
  } catch (err) {
    statusEl.textContent = '下架失败：' + err.message;
  }
}

async function ghDelete(repo, token, path) {
  const ex = await fetch(`https://api.github.com/repos/${repo}/contents/${path}`, {
    headers: { 'Authorization': 'Bearer ' + token, 'Accept': 'application/vnd.github+json' },
  });
  if (!ex.ok) return; // 文件不存在则跳过
  const sha = (await ex.json()).sha;
  const res = await fetch(`https://api.github.com/repos/${repo}/contents/${path}`, {
    method: 'DELETE',
    headers: { 'Authorization': 'Bearer ' + token, 'Accept': 'application/vnd.github+json' },
    body: JSON.stringify({ message: 'delete ' + path, sha, branch: STORE_BRANCH }),
  });
  if (!res.ok && res.status !== 404) throw new Error('删除文件失败 HTTP ' + res.status);
}

/* ---------- 初始化 ---------- */
document.getElementById('readerModal').hidden = true; // 确保弹窗默认关闭
refreshUserChip();
renderShelf();
updateVideoPlanLabel();
/* 从 IndexedDB 异步加载书架 */
(async () => {
  state.shelf = await idbGet('xs_shelf', []);
  renderShelf();
})();
