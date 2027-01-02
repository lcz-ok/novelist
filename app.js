/* ============ 小说器 Novelist ============ */
/* 格式说明：
 *  .xs  = 明文小说文件（JSON），本应用专用
 *  .vxs = 加密小说文件（JSON，内含加密正文），导入时需密码
 * 书店数据源：GitHub 上的 store/catalog.json，书籍文件 store/books/<id>.xs
 */

/* 管理员凭证：不明文存储，使用 Base64 混淆（防肉眼直读） */
const ADMIN_USER = btoa('TGN6ZHl4MjAyNkAxNjMuY29t');          // 混淆后的账号
const ADMIN_PASS = btoa('YWJnMTM1Nzk=');                       // 混淆后的密码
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
  isAdmin: sessionStorage.getItem('xs_admin') === '1',
  currentBook: null,
  coverDataUrl: null,
  videos: [],                             // 当前草稿累积的短剧片段 [{caption,dataUrl}]
};
/* 启动时从 IndexedDB 异步加载书架 */
(async () => {
  state.shelf = await idbGet('xs_shelf', []);
  renderShelf();
})();
/* 书店仓库 = 管理员手动配置 或 从 Pages 地址自动推断 */
function activeRepo() { return state.cfg.repo || detectRepoFromUrl(); }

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
      ${(book.videos && book.videos.length) || book.videosCipher ? '<span class="badge" style="background:#fde68a;color:#92400e">🎬短剧</span>' : ''}
    </div>`;
  el.querySelector('.book-title').textContent = book.title;
  el.querySelector('.book-author').textContent = book.author || '佚名';
  el.onclick = () => onClick(book);
  return el;
}

/* ---------- 阅读器：全屏正文 + 章节选择 + 左右滑动翻页 ---------- */
const reader = { pages: [], cur: 0 };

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

async function openBook(book) {
  // 加密书：打开查看时才输入密码解密（正文 + 视频一起解）
  if (book.enc && book.bodyCipher) {
    const pw = prompt(`《${book.title}》是加密小说，请输入查看密码：`);
    if (pw === null) return;
    try {
      book.body = await decryptText(book.bodyCipher, pw);
      if (book.videosCipher) {
        try { book.videos = JSON.parse(await decryptText(book.videosCipher, pw)); } catch { book.videos = []; }
      }
    } catch {
      return alert('密码错误，无法打开这本加密小说');
    }
  }
  state.currentBook = book;
  document.getElementById('readerBookName').textContent = book.title;
  // 章节下拉
  const chapters = splitChapters(book.body || '');
  const sel = document.getElementById('readerChapterSelect');
  sel.innerHTML = '';
  chapters.forEach((ch, i) => {
    const firstLine = ch.trim().split('\n')[0].slice(0, 20) || `第${i + 1}章`;
    const opt = document.createElement('option');
    opt.value = i; opt.textContent = firstLine;
    sel.appendChild(opt);
  });
  sel.onchange = () => loadChapter(chapters[sel.value]);
  loadChapter(chapters[0]);
  renderReaderVideos(book.videos || []);
  document.getElementById('readerModal').hidden = false;
}

/* 阅读器里渲染短剧播放列表（点开小说就能看） */
function renderReaderVideos(videos) {
  const wrap = document.getElementById('readerVideosWrap');
  const box = document.getElementById('readerVideos');
  box.innerHTML = '';
  if (!videos.length) { wrap.hidden = true; return; }
  wrap.hidden = false;
  const total = videos.length * 5; // 每段约5秒
  const info = document.getElementById('readerVideosInfo');
  info.textContent = `🎬 短剧 · 共 ${videos.length} 段 · 约 ${Math.floor(total/60)}分${total%60}秒`;
  videos.forEach((v, i) => {
    const item = document.createElement('div');
    item.className = 'video-item';
    item.innerHTML = `<div class="cap">${i+1}. ${v.caption || ''}</div>`;
    const el = document.createElement('video');
    el.src = v.dataUrl; el.controls = true; el.preload = 'metadata';
    item.appendChild(el);
    box.appendChild(item);
  });
}

function loadChapter(text) {
  // 简单按高度分页
  const container = document.getElementById('readerPages');
  container.innerHTML = '';
  reader.pages = [text]; // 单页滚动（一页内上下滑），左右滑动用于章节切换
  reader.cur = 0;
  const page = document.createElement('div');
  page.className = 'reader-page';
  page.textContent = text;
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
  if (dx < -60 && sel.value < sel.options.length - 1) sel.value = +sel.value + 1, loadChapter(sel.options[sel.value]._text || currentChapterText(+sel.value));
  if (dx > 60 && sel.value > 0) sel.value = +sel.value - 1, loadChapter(currentChapterText(+sel.value));
  touchX = null;
});
function currentChapterText(i) {
  return splitChapters(state.currentBook.body || '')[i] || '';
}

document.getElementById('readerClose').onclick = () => document.getElementById('readerModal').hidden = true;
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

/* ---------- .xs/.vxs（整本书，含封面）与 .zj/.vzj（单章，纯文字）构建 ---------- */
function buildXs(book) {
  return JSON.stringify({
    fmt: 'xs', ver: 2, title: book.title, author: book.author || AUTHOR_NAME,
    cover: book.cover || null, body: book.body || '', enc: false,
    videos: book.videos || [], exportedAt: new Date().toISOString(),
  }, null, 2);
}
async function buildVxs(book, password) {
  const body = await encryptText(book.body || '', password);
  // 视频也一起加密（base64 字符串加密）
  const videos = await encryptText(JSON.stringify(book.videos || []), password);
  return JSON.stringify({
    fmt: 'vxs', ver: 2, title: book.title, author: book.author || AUTHOR_NAME,
    cover: book.cover || null, enc: true, bodyCipher: body, videosCipher: videos, exportedAt: new Date().toISOString(),
  }, null, 2);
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

/* ---------- 导入（.xs / .vxs）：加密书不解密，存下密文，查看时再输密码 ---------- */
document.getElementById('importBtn').onclick = () => document.getElementById('filePicker').click();
document.getElementById('filePicker').onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const text = await file.text();
  let data;
  try { data = JSON.parse(text); } catch { return alert('无法识别的文件，仅支持本应用的 .xs / .vxs 文件'); }
  if (data.fmt === 'xs') {
    importToShelf({ ...data, body: data.body || '', videos: data.videos || [] });
  } else if (data.fmt === 'vxs') {
    // 加密书：直接存密文，不解密；打开阅读器时再要密码（视频也加密）
    importToShelf({ title: data.title, author: data.author, cover: data.cover, bodyCipher: data.bodyCipher, videosCipher: data.videosCipher || null, enc: true });
  } else {
    alert('无法识别的文件格式');
  }
};

function importToShelf(data) {
  const id = 'b_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  state.shelf.push({
    id, title: data.title || '未命名', author: data.author || AUTHOR_NAME,
    cover: data.cover || null, body: data.body || '', bodyCipher: data.bodyCipher || null,
    videos: data.videos || [], videosCipher: data.videosCipher || null,
    enc: !!data.enc, addedAt: Date.now(),
  });
  saveShelf(); renderShelf();
  switchView('shelf');
  const v = data.videos && data.videos.length ? `，含 ${data.videos.length} 个短剧片段` : '';
  alert(`已导入《${data.title}》到书架${data.enc ? '（加密书，打开时需输入密码）' : ''}${v}`);
}

function downloadFile(name, content) {
  const blob = new Blob([content], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}

/* ---------- 书店（GitHub） ---------- */
async function fetchCatalog() {
  const repo = activeRepo();
  if (!repo) throw new Error('未能识别书店仓库');
  const url = `https://raw.githubusercontent.com/${repo}/${STORE_BRANCH}/store/catalog.json`;
  const res = await fetch(url);
  if (!res.ok) throw new Error('目录不存在或为空（HTTP ' + res.status + '）');
  return res.json();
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
      // 加密书：存密文，打开查看时再输密码（视频也加密）
      importToShelf({ ...b, bodyCipher: data.bodyCipher, videosCipher: data.videosCipher || null, enc: true });
    } else alert('书籍数据损坏');
  } catch (err) { alert('下载失败：' + err.message); }
}

/* ---------- 管理员 ---------- */
const DEFAULT_AI_BASE = 'https://open.bigmodel.cn/api/paas/v4';
const DEFAULT_AI_MODEL = 'glm-4.5-flash';
const DEFAULT_IMG_MODEL = 'cogview-3-flash';
const DEFAULT_AI_KEY = 'f0b8597f61f242d0a9815c58b4a65b3b'; // 智谱默认令牌，开箱即用
// 统一取值：用户保存过就用用户的，否则用默认
function aiKey()  { return state.cfg.aiKey  || DEFAULT_AI_KEY; }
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
  document.getElementById('cfgAiKey').value = state.cfg.aiKey || DEFAULT_AI_KEY;
  document.getElementById('cfgAiModel').value = state.cfg.aiModel || DEFAULT_AI_MODEL;
  document.getElementById('cfgImgModel').value = state.cfg.imgModel || DEFAULT_IMG_MODEL;
}

document.getElementById('adminLoginBtn').onclick = () => {
  const u = document.getElementById('adminUser').value.trim();
  const p = document.getElementById('adminPass').value;
  const err = document.getElementById('adminLoginErr');
  if (checkAdmin(u, p)) {
    state.isAdmin = true;
    sessionStorage.setItem('xs_admin', '1');
    renderAdmin();
  } else {
    err.hidden = false;
    err.textContent = '账号或密码错误';
  }
};
document.getElementById('adminLogoutBtn').onclick = () => {
  state.isAdmin = false;
  sessionStorage.removeItem('xs_admin');
  renderAdmin();
};

document.getElementById('saveCfgBtn').onclick = () => {
  state.cfg = {
    repo: state.cfg.repo || '',      // 仓库信息以后由代码内置，不在界面显示
    token: state.cfg.token || '',
    aiBase: document.getElementById('cfgAiBase').value.trim() || DEFAULT_AI_BASE,
    aiKey: document.getElementById('cfgAiKey').value.trim(),
    aiModel: document.getElementById('cfgAiModel').value.trim() || DEFAULT_AI_MODEL,
    imgModel: document.getElementById('cfgImgModel').value.trim() || DEFAULT_IMG_MODEL,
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
    const res = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + aiKey() },
      body: JSON.stringify({ model, messages }),
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    return data.choices?.[0]?.message?.content?.trim() || '';
  }

  const allParts = [];
  let prevChapter = '';
  try {
    for (let i = 0; i < writeCount; i++) {
      const chNo = startNo + i;
      status.textContent = `AI 正在写第 ${chNo} / ${startNo + writeCount - 1} 章（目标 ${len} 字）…`;
      // 让界面刷新一下再发请求
      await new Promise(r => setTimeout(r, 50));
      const text = await writeOne(chNo, prevChapter);
      allParts.push(`第${chNo}章\n\n${text}`);
      prevChapter = text;
      document.getElementById('genBody').value = allParts.join('\n\n');
      document.getElementById('editorWrap').hidden = false;
      document.getElementById('videoWrap').hidden = false;
    }
    const full = allParts.join('\n\n');
    const actual = full.replace(/\s/g, '').length;
    document.getElementById('finalTitle').value =
      lenType === 'short' ? title : (writeCount > 1 ? `${title}·${part}·第${startNo}-${startNo + writeCount - 1}章` : `${title}·${part}·第${startNo}章`);
    status.textContent = `✓ 完成 ${writeCount} 章，共约 ${actual} 字。可在下方编辑、生成封面并重命名。`;
  } catch (err) {
    status.textContent = '生成失败：' + err.message + '（请检查智谱 API Key 是否正确）';
  }
};

/* AI 生成封面（cogview-3-flash）——先根据小说正文内容生成提示词 */
document.getElementById('genCoverBtn').onclick = async () => {
  const title = document.getElementById('finalTitle').value.trim() || document.getElementById('genTitle').value.trim();
  const type = document.getElementById('genType').value;
  const body = document.getElementById('genBody').value;
  const status = document.getElementById('coverGenStatus');
  status.textContent = 'AI 正在阅读正文并构思封面…';
  try {
    /* 第一步：让文本模型根据正文提炼封面画面 */
    let scene = '';
    if (body.trim()) {
      const sumRes = await fetch(aiBase() + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + aiKey() },
        body: JSON.stringify({
          model: aiModel(),
          messages: [
            { role: 'system', content: '你是小说封面美术指导。根据给出的小说正文，用一句不超过40字的中文描述最能代表本书意境的封面画面（人物、场景、色调），只输出这句话，不要书名，不要解释。' },
            { role: 'user', content: `书名：《${title}》\n类型：${type}\n正文开头：\n${body.slice(0, 800)}` },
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
    state.coverDataUrl = await new Promise(r => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(blob); });
    document.getElementById('coverImg').src = state.coverDataUrl;
    document.getElementById('coverPreview').hidden = false;
    status.textContent = `✓ 封面已生成（依据正文：${scene.slice(0, 30)}…）`;
  } catch (err) {
    status.textContent = '封面生成失败：' + err.message;
  }
};

/* ---------- 短剧视频：CogVideoX-Flash（智谱免费视频模型） ---------- */
const DEFAULT_VIDEO_MODEL = 'cogvideox-flash';

document.getElementById('genVideoBtn').onclick = async () => {
  const status = document.getElementById('videoStatus');
  const list = document.getElementById('videoList');
  const body = document.getElementById('genBody').value.trim();
  const title = document.getElementById('finalTitle').value.trim() || document.getElementById('genTitle').value.trim();
  const type = document.getElementById('genType').value;
  if (!body) return alert('还没有正文，先生成小说内容再做短剧。');
  status.textContent = 'AI 正在把正文拆成一个个镜头…';
  try {
    /* 第一步：让文本模型把正文拆成 N 个分镜（一次拆多些，凑够时长） */
    const shotCount = parseInt(document.getElementById('genShotCount').value) || 8;
    const splitRes = await fetch(aiBase() + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + aiKey() },
      body: JSON.stringify({
        model: aiModel(),
        messages: [
          { role: 'system', content: `你是短剧导演。把给出的${type}小说正文改写成 ${shotCount} 个电影分镜，按剧情顺序排列。每个分镜用一句不超过 80 字的中文画面描述（含人物动作、场景、光线），适合 AI 生成视频。只输出 JSON 数组，形如 ["分镜1","分镜2"]，不要解释。` },
          { role: 'user', content: `书名：《${title}》\n正文：\n${body.slice(0, 3000)}` },
        ],
      }),
    });
    if (!splitRes.ok) throw new Error('分镜请求失败 HTTP ' + splitRes.status);
    const splitData = await splitRes.json();
    const raw = splitData.choices?.[0]?.message?.content?.trim() || '[]';
    const m = raw.match(/\[[\s\S]*\]/);
    let shots = [];
    try { shots = JSON.parse(m ? m[0] : raw); } catch { shots = raw.split('\n').filter(Boolean).slice(0, shotCount); }
    shots = shots.filter(s => typeof s === 'string' && s.trim()).slice(0, shotCount);
    if (!shots.length) throw new Error('AI 没有给出有效分镜');

    const base = state.videos.length;
    status.textContent = `共 ${shots.length} 个镜头，逐一生成并嵌入本书（每个约需 1~2 分钟）…`;

    /* 第二步：逐个生成视频，转 base64 内嵌进 state.videos */
    for (let i = 0; i < shots.length; i++) {
      const shot = shots[i];
      const prompt = `${type}短剧镜头，电影质感，唯美氛围：${shot}`;
      const item = document.createElement('div');
      item.className = 'video-item';
      item.innerHTML = `<div class="cap">镜头 ${base + i + 1}：${shot}</div><div class="cap" style="color:#b45309">⏳ 生成中…</div>`;
      list.appendChild(item);
      try {
        const task = await createVideoTask(prompt);
        const videoUrl = await pollVideoTask(task);
        /* 下载并转 base64，永久内嵌进小说文件 */
        const blob = await (await fetch(videoUrl)).blob();
        const dataUrl = await new Promise(r => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(blob); });
        state.videos.push({ caption: shot, dataUrl });
        const v = document.createElement('video');
        v.src = dataUrl; v.controls = true;
        item.prepend(v);
        item.querySelector('.cap:last-child').textContent = '✅ 已嵌入本书，导出/导入都会带上';
      } catch (e) {
        item.querySelector('.cap:last-child').textContent = '❌ 该镜头失败：' + e.message;
      }
      status.textContent = `进度 ${i + 1}/${shots.length} · 本书已累积 ${state.videos.length} 段`;
    }
    const total = state.videos.length * 5;
    status.textContent = `✓ 完成！本书现含 ${state.videos.length} 段短剧，约 ${Math.floor(total/60)}分${total%60}秒。再点一次可基于新章节继续累积，直至 10~20 分钟。导出 .xs 即把视频一起打包。`;
  } catch (err) {
    status.textContent = '短剧生成失败：' + err.message;
  }
};

/* 提交视频生成任务（异步） */
async function createVideoTask(prompt) {
  const res = await fetch(aiBase() + '/videos/generations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + aiKey() },
    body: JSON.stringify({
      model: DEFAULT_VIDEO_MODEL,
      prompt: prompt.slice(0, 512),
      quality: 'speed',
      with_audio: false,
      size: '1280x720',
      duration: 5,
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error('提交失败：' + (data.error?.message || res.status));
  if (data.task_status === 'SUCCESS') return data.id;
  return data.id;
}

/* 轮询任务直到成功，返回视频 url */
async function pollVideoTask(id, maxMs = 4 * 60 * 1000) {
  const t0 = Date.now();
  let last = '';
  while (Date.now() - t0 < maxMs) {
    await new Promise(r => setTimeout(r, 8000));
    const res = await fetch(aiBase() + '/videos/generations/' + id, {
      headers: { 'Authorization': 'Bearer ' + aiKey() },
    });
    const data = await res.json();
    const st = data.task_status || last; last = st;
    if (st === 'SUCCESS') return data.video_url;
    if (st === 'FAIL') throw new Error(data.error?.message || '生成失败');
  }
  throw new Error('超时（视频仍在生成，请稍后重试）');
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

/* 导出：整本书 .xs/.vxs + 单章 .zj/.vzj */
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
document.getElementById('downloadZjBtn').onclick = () => {
  const title = document.getElementById('finalTitle').value.trim() || 'chapter';
  downloadFile(title + '-单章.zj', buildZj(lastChapterText()));
};
document.getElementById('downloadVzjBtn').onclick = async () => {
  const title = document.getElementById('finalTitle').value.trim() || 'chapter';
  const pw = document.getElementById('encPw').value;
  if (!pw) return alert('请先设置加密密码');
  downloadFile(title + '-单章.vzj', await buildVzj(lastChapterText(), pw));
};

/* ---------- 上传到 GitHub 书店 ---------- */
document.getElementById('uploadBtn').onclick = async () => {
  const status = document.getElementById('uploadStatus');
  const b = currentDraftBook();
  const repo = state.cfg.repo, token = state.cfg.token;
  if (!repo || !token) return alert('请先保存 GitHub 仓库与 Token 配置');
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
  const repo = state.cfg.repo, token = state.cfg.token;
  if (!repo || !token) { alert('请先在①配置AI里填写 GitHub 仓库与 Token'); return; }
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
