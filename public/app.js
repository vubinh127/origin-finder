import { VERSION, NOTE } from './version.js';

const MAX_DIMENSION = 1600;
const MAX_B64_LENGTH = 3_800_000;
const MAX_FILES_PER_BATCH = 5;
const CONCURRENCY = 2;
// Each new version drops results saved by older ones (they may have missed what it now finds)
const CACHE_KEY = `iof-cache-v${VERSION}`;
const CACHE_TTL = 55 * 60 * 1000; // the temporary ImgBB image only lives for 1 hour

const $ = (sel) => document.querySelector(sel);
const errorEl = $('#error');
const dropzone = $('#dropzone');
const queueSection = $('#queue-section');
const queueEl = $('#queue');
const queueTitle = $('#queue-title');

$('#version').textContent = `v${VERSION}${NOTE ? ' · ' + NOTE : ''}`;
// Remove result caches left by older versions
try {
  for (let i = localStorage.length - 1; i >= 0; i--) {
    const k = localStorage.key(i);
    if (k?.startsWith('iof-cache-') && k !== CACHE_KEY) localStorage.removeItem(k);
  }
} catch { /* storage unavailable (private mode) */ }

/** @type {Array<{id:number,file:File,hash?:string,status:string,node:HTMLElement,objectUrl:string}>} */
const items = [];
const pending = [];
let running = 0;
let nextId = 1;

// ---------- Input: pick / camera / drag-drop / paste ----------
$('#file-input').addEventListener('change', (e) => { addFiles(e.target.files); e.target.value = ''; });
$('#camera-input').addEventListener('change', (e) => { addFiles(e.target.files); e.target.value = ''; });
dropzone.addEventListener('click', () => $('#file-input').click());
dropzone.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('#file-input').click(); }
});
['dragenter', 'dragover'].forEach((ev) => dropzone.addEventListener(ev, (e) => {
  e.preventDefault(); dropzone.classList.add('drag');
}));
['dragleave', 'drop'].forEach((ev) => dropzone.addEventListener(ev, (e) => {
  e.preventDefault(); dropzone.classList.remove('drag');
}));
dropzone.addEventListener('drop', (e) => addFiles(e.dataTransfer.files));
document.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.items || [])]
    .filter((i) => i.type.startsWith('image/'))
    .map((i) => i.getAsFile())
    .filter(Boolean);
  if (files.length) addFiles(files);
});
$('#clear-btn').addEventListener('click', clearAll);

// ---------- Queue ----------
function addFiles(fileList) {
  errorEl.classList.add('hidden');
  const all = [...(fileList || [])];
  const images = all.filter((f) => f.type.startsWith('image/'));
  const notes = [];
  if (images.length < all.length) notes.push(`${all.length - images.length} file không phải ảnh đã bị bỏ qua.`);

  const tooBig = images.filter((f) => f.size > 25 * 1024 * 1024);
  if (tooBig.length) notes.push(`${tooBig.length} ảnh lớn hơn 25MB đã bị bỏ qua.`);
  let accepted = images.filter((f) => f.size <= 25 * 1024 * 1024);

  if (accepted.length > MAX_FILES_PER_BATCH) {
    notes.push(`Chỉ kiểm tra ${MAX_FILES_PER_BATCH} ảnh đầu tiên mỗi lần để tiết kiệm lượt miễn phí.`);
    accepted = accepted.slice(0, MAX_FILES_PER_BATCH);
  }
  if (notes.length) showError(notes.join(' '));
  if (!accepted.length) return;

  const single = accepted.length === 1 && items.length === 0;
  for (const file of accepted) {
    const item = { id: nextId++, file, status: 'queued', objectUrl: URL.createObjectURL(file) };
    item.node = createItemNode(item);
    items.unshift(item);
    queueEl.prepend(item.node);
    pending.push({ item, autoOpen: single });
  }
  updateQueueHeader();
  queueSection.classList.remove('hidden');
  queueSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
  pump();
}

function pump() {
  while (running < CONCURRENCY && pending.length) {
    const { item, autoOpen } = pending.shift();
    if (!items.includes(item)) continue; // removed while waiting
    running++;
    processItem(item, autoOpen).finally(() => {
      running--;
      updateQueueHeader();
      pump();
    });
  }
}

function clearAll() {
  pending.length = 0;
  for (const item of items) URL.revokeObjectURL(item.objectUrl);
  items.length = 0;
  queueEl.replaceChildren();
  queueSection.classList.add('hidden');
  errorEl.classList.add('hidden');
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function removeItem(item) {
  const i = items.indexOf(item);
  if (i >= 0) items.splice(i, 1);
  item.node.remove();
  URL.revokeObjectURL(item.objectUrl);
  if (!items.length) queueSection.classList.add('hidden');
  updateQueueHeader();
}

function updateQueueHeader() {
  const done = items.filter((i) => i.status === 'done' || i.status === 'error').length;
  queueTitle.textContent = items.length > 1 ? `Kết quả (${done}/${items.length})` : 'Kết quả';
}

// ---------- One image ----------
async function processItem(item, autoOpen) {
  try {
    setItemStatus(item, 'working', 'Đang đọc metadata…');
    const buffer = await item.file.arrayBuffer();
    const meta = scanMetadata(buffer);
    item.hash = await sha256(buffer);

    // Same image already analysed in this list?
    const twin = items.find((o) => o !== item && o.hash && o.hash === item.hash && o.data);
    let data = twin?.data || readCache(item.hash);

    if (!data) {
      setItemStatus(item, 'working', 'Đang nén và tải ảnh lên…');
      const dataUrl = await compressImage(item.file);
      setItemStatus(item, 'working', 'Đang tìm ảnh gốc & kiểm tra AI…');
      const resp = await fetch('/api/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image: dataUrl, hash: item.hash }),
      });
      data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data.error || `Lỗi máy chủ (${resp.status})`);
      if (data.search?.ok && data.ai?.ok) writeCache(item.hash, data);
    }

    item.data = data;
    const verdict = computeVerdict(data, meta);
    item.body.replaceChildren(...renderResults(data, meta, verdict));
    setItemStatus(item, 'done', verdict.short, verdict.color);
    if (autoOpen) toggleItem(item, true);
  } catch (err) {
    item.body.replaceChildren(el('div', { class: 'alert' }, err.message || 'Đã có lỗi xảy ra.'));
    setItemStatus(item, 'error', 'Lỗi: ' + (err.message || 'không xác định'), 'red');
  }
}

function createItemNode(item) {
  const statusEl = el('div', { class: 'item-status queued' }, 'Đang chờ…');
  const chev = el('span', { class: 'chev', 'aria-hidden': 'true' }, '›');
  const head = el('button', { class: 'item-head', type: 'button', 'aria-expanded': 'false', disabled: '' },
    el('img', { class: 'item-thumb', src: item.objectUrl, alt: '' }),
    el('div', { class: 'item-info' },
      el('div', { class: 'item-name' }, item.file.name || 'Ảnh dán'),
      statusEl,
    ),
    chev,
  );
  const body = el('div', { class: 'item-body hidden' });
  const removeBtn = el('button', { class: 'item-remove', type: 'button', 'aria-label': 'Xóa ảnh này', onclick: () => removeItem(item) }, '✕');
  head.addEventListener('click', () => toggleItem(item));

  Object.assign(item, { head, body, statusEl });
  return el('article', { class: 'item card' }, removeBtn, head, body);
}

function setItemStatus(item, status, text, color) {
  item.status = status;
  item.statusEl.className = `item-status ${status}${color ? ' ' + color : ''}`;
  item.statusEl.textContent = text;
  if (status === 'done' || status === 'error') item.head.removeAttribute('disabled');
}

function toggleItem(item, force) {
  const open = force ?? item.body.classList.contains('hidden');
  item.body.classList.toggle('hidden', !open);
  item.head.setAttribute('aria-expanded', String(open));
  item.node.classList.toggle('open', open);
}

function showError(msg) {
  errorEl.textContent = msg;
  errorEl.classList.remove('hidden');
}

// ---------- Image helpers ----------
async function compressImage(file) {
  const img = await loadImage(file);
  const scale = Math.min(1, MAX_DIMENSION / Math.max(img.width, img.height));
  const w = Math.round(img.width * scale);
  const h = Math.round(img.height * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff'; // PNG transparency -> white
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);
  if (img.close) img.close();

  let quality = 0.9;
  let dataUrl = canvas.toDataURL('image/jpeg', quality);
  while (dataUrl.length > MAX_B64_LENGTH && quality > 0.5) {
    quality -= 0.1;
    dataUrl = canvas.toDataURL('image/jpeg', quality);
  }
  return dataUrl;
}

async function loadImage(file) {
  if ('createImageBitmap' in window) {
    try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch { /* fallback */ }
  }
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Trình duyệt không đọc được ảnh này (ảnh HEIC? hãy chuyển sang JPG).')); };
    img.src = url;
  });
}

async function sha256(buffer) {
  if (!crypto?.subtle) return null;
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ---------- Metadata scan: C2PA / IPTC / AI tool signatures ----------
function scanMetadata(buffer) {
  const bytes = new Uint8Array(buffer);
  // Scan the beginning (where EXIF/XMP/C2PA usually live) and the end of the file
  const head = bytes.subarray(0, Math.min(bytes.length, 3 * 1024 * 1024));
  const tail = bytes.length > head.length ? bytes.subarray(bytes.length - 512 * 1024) : new Uint8Array(0);
  const dec = new TextDecoder('latin1');
  const text = dec.decode(head) + dec.decode(tail);

  const signals = [];
  let aiFlag = false;

  const hasC2PA = /c2pa/.test(text) && /jumb|jumd|caBX/.test(text);
  if (/trainedAlgorithmicMedia/.test(text) && !/compositeWithTrainedAlgorithmicMedia/.test(text)) {
    aiFlag = true;
    signals.push('Metadata IPTC ghi rõ ảnh được tạo bởi AI (trainedAlgorithmicMedia)');
  } else if (/compositeWithTrainedAlgorithmicMedia|compositeSynthetic/.test(text)) {
    aiFlag = true;
    signals.push('Metadata cho biết ảnh có phần được chỉnh sửa/ghép bằng AI');
  }

  const tools = [
    [/Midjourney/i, 'Midjourney'],
    [/DALL.{0,3}E|OpenAI|ChatGPT/, 'OpenAI (ChatGPT / DALL·E)'],
    [/Adobe Firefly|Firefly/, 'Adobe Firefly'],
    [/Stable Diffusion|stable-diffusion|sd-metadata|Steps: \d+, Sampler:/, 'Stable Diffusion'],
    [/ComfyUI|"class_type"/, 'ComfyUI'],
    [/NovelAI/, 'NovelAI'],
    [/Leonardo\.?Ai/i, 'Leonardo.Ai'],
    [/Google (Imagen|Gemini)|SynthID/, 'Google Imagen / Gemini'],
    [/Ideogram/, 'Ideogram'],
    [/Flux(\.1|-dev|-schnell)|Black Forest Labs/, 'FLUX'],
  ];
  for (const [re, name] of tools) {
    if (re.test(text)) {
      aiFlag = true;
      signals.push(`Tìm thấy dấu vết của công cụ AI trong metadata: ${name}`);
    }
  }

  if (hasC2PA) signals.push('Ảnh có Content Credentials (C2PA): chứng nhận nguồn gốc nội dung');

  return { aiFlag, hasC2PA, signals };
}

// ---------- Local cache ----------
function readCache(hash) {
  if (!hash) return null;
  try {
    const all = JSON.parse(localStorage.getItem(CACHE_KEY) || '{}');
    const hit = all[hash];
    if (hit && Date.now() - hit.t < CACHE_TTL) return hit.data;
  } catch { /* ignore */ }
  return null;
}
function writeCache(hash, data) {
  if (!hash) return;
  try {
    const all = JSON.parse(localStorage.getItem(CACHE_KEY) || '{}');
    for (const k of Object.keys(all)) if (Date.now() - all[k].t > CACHE_TTL) delete all[k];
    all[hash] = { t: Date.now(), data };
    localStorage.setItem(CACHE_KEY, JSON.stringify(all));
  } catch { /* quota full: ignore */ }
}

// ---------- Rendering ----------
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

function aiLevel(score, metaFlag) {
  if (metaFlag || score >= 0.7) return { color: 'red', label: 'Khả năng cao là AI' };
  if (score >= 0.3) return { color: 'amber', label: 'Không chắc chắn' };
  return { color: 'green', label: 'Gk3 có vẻ là ảnh thật' };
}

function computeVerdict(data, meta) {
  const { search, ai } = data;
  const exact = search?.ok ? search.exact || [] : [];
  const best = search?.ok ? search.bestSource : null;
  const score = ai?.ok ? ai.score : null;
  const aiHigh = meta.aiFlag || (score != null && score >= 0.7);

  const flipNote = exact.some((m) => m.mirrored)
    ? ' Ảnh bạn tải lên đã bị lật ngược trái/phải so với ảnh gốc (có thể đã bị chỉnh sửa thêm), nên các công cụ tìm ảnh thông thường dễ bỏ sót.'
    : '';
  if (best?.platform === 'pinterest') {
    const who = best.pinner ? `${best.pinner.name || best.pinner.username} (@${best.pinner.username})` : 'một người dùng';
    return { color: 'green', short: `Cười nổ lz ảnh có trên Pinterest · @${best.pinner?.username || '?'}`, title: 'Ảnh này đã được đăng trên Pinterest', text: `Đăng bởi ${who}${best.date ? ` ngày ${formatDate(best.date)}` : ''}. Ảnh trên Pinterest có thể bị cắt khác khung nhưng là cùng một bức ảnh.${flipNote}` };
  }
  if (best) {
    const groups = platformGroups(exact);
    const names = groups.map((g) => g.name);
    return {
      color: 'green',
      short: `Đã được đăng: ${names.slice(0, 3).join(', ')}${names.length > 3 ? '…' : ''}`,
      title: 'Ảnh này đã được người khác đăng',
      text: `Ảnh xuất hiện trên ${exact.length} trang: ${groups.map(describeGroup).join('; ')}.${flipNote}`,
    };
  }
  if (!search?.ok) {
    return { color: 'amber', short: 'Chưa tìm tự động được', title: 'Chưa tìm tự động được', text: (search?.error || 'Lỗi tìm kiếm') + '. Bạn có thể tìm thủ công bằng các nút bên dưới.' };
  }
  if (aiHigh) {
    return { color: 'red', short: 'Nhiều khả năng do AI tạo', title: 'Không tìm thấy ảnh gốc: nhiều khả năng do AI tạo', text: 'Không có bản trùng khớp trên Internet và ảnh có dấu hiệu được tạo bởi AI.' };
  }
  if (score != null && score < 0.3) {
    return { color: 'green', short: 'Không có trên mạng · có vẻ ảnh thật', title: 'Không tìm thấy ảnh gốc trên Internet', text: 'Ảnh có vẻ là ảnh thật, có thể là ảnh cá nhân chưa từng được đăng công khai.' };
  }
  return { color: 'amber', short: 'Không tìm thấy · chưa rõ AI', title: 'Không tìm thấy ảnh gốc trên Internet', text: 'Chưa thể khẳng định ảnh thật hay do AI tạo. Xem chi tiết bên dưới.' };
}

/** Group matches by platform, e.g. [{ name: 'TikTok', count: 2, accounts: ['@a', '@b'] }] */
function platformGroups(matches) {
  const map = new Map();
  for (const m of matches) {
    const name = m.source || m.domain || 'Khác';
    const g = map.get(name) || { name, count: 0, accounts: [] };
    g.count++;
    if (m.account && !g.accounts.includes(m.account)) g.accounts.push(m.account);
    map.set(name, g);
  }
  return [...map.values()].sort((a, b) => b.count - a.count);
}

function describeGroup(g) {
  if (g.accounts.length) return `${g.name} (${g.accounts.slice(0, 3).join(', ')}${g.accounts.length > 3 ? '…' : ''})`;
  return g.count > 1 ? `${g.name} (${g.count} trang)` : g.name;
}

function renderResults(data, meta, v) {
  const { search, ai } = data;
  const exact = search?.ok ? search.exact || [] : [];
  const best = search?.ok ? search.bestSource : null;
  const score = ai?.ok ? ai.score : null;

  const cards = [];

  // Verdict
  cards.push(el('div', { class: `card verdict ${v.color}` }, el('h2', {}, v.title), el('p', {}, v.text)));

  // Best source
  if (best) {
    cards.push(el('div', { class: 'card' },
      el('h3', { class: 'section-title' }, best.platform === 'pinterest' ? '📍 Pin trên Pinterest' : '📍 Nơi đăng khả dĩ nhất',
        el('span', { class: 'badge' }, best.pinterestKind === 'page' ? 'Trang chủ đề Pinterest' : best.mirrored ? 'Trùng khớp khi lật ảnh' : best.nearDuplicate ? 'Gần như trùng khớp' : 'Trùng khớp')),
      el('p', { class: 'best-note' }, best.mirrored
        ? '✅ Đây là ảnh giống nhất với ảnh bạn tải lên mà công cụ tìm được (ảnh của bạn là bản lật ngược của ảnh này).'
        : '✅ Đây là ảnh giống nhất với ảnh bạn tải lên mà công cụ tìm được.'),
      el('div', { class: 'source-best' },
        best.thumbnail && el('img', { class: 'thumb', src: best.thumbnail, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' }),
        el('div', { class: 'source-info' },
          el('div', { class: 'source-domain' }, [best.source || best.domain, best.account].filter(Boolean).join(' · ')),
          el('div', { class: 'source-title' }, best.title || best.link),
          best.pinner && el('div', { class: 'source-meta' }, `Người đăng: ${best.pinner.name || best.pinner.username} (@${best.pinner.username})`),
          best.board?.name && el('div', { class: 'source-meta' }, `Board: ${best.board.name}`),
          el('div', { class: 'source-meta' }, metaLine(best)),
        ),
      ),
      el('div', { class: 'source-url' }, best.link),
      el('div', { class: 'actions' },
        el('a', { class: 'btn btn-primary btn-sm', href: best.link, target: '_blank', rel: 'noopener noreferrer' }, best.platform === 'pinterest' ? '↗ Trang người đăng' : '↗ Mở trang'),
        el('button', { class: 'btn btn-secondary btn-sm', onclick: () => copy(best.link) }, '⧉ Copy URL'),
      ),
      best.image && el('div', { class: 'actions', style: 'grid-template-columns:1fr' },
        el('button', { class: 'btn btn-secondary btn-sm', onclick: () => copy(best.image) }, '⧉ Copy URL ảnh gốc'),
      ),
    ));
  }

  // AI card
  const aiCard = el('div', { class: 'card' }, el('h3', { class: 'section-title' }, '🤖 Khả năng ảnh do AI tạo'));
  if (score != null || meta.aiFlag) {
    const lvl = aiLevel(score ?? 0, meta.aiFlag);
    const pct = score != null ? Math.round(score * 100) : null;
    const barColor = { red: 'var(--red)', amber: 'var(--amber)', green: 'var(--green)' }[lvl.color];
    aiCard.append(
      el('div', { class: 'meter-row' },
        el('span', { class: 'meter-value' }, pct != null ? `${pct}%` : '—'),
        el('span', { class: `pill ${lvl.color}` }, lvl.label),
      ),
      pct != null && el('div', { class: 'meter', role: 'progressbar', 'aria-valuenow': pct, 'aria-valuemin': 0, 'aria-valuemax': 100 },
        el('span', { style: `width:${pct}%;background:${barColor}` })),
    );
  }
  if (!ai?.ok) aiCard.append(el('p', { class: 'warn-inline' }, ai?.error || 'Không kiểm tra được bằng AI detector'));
  if (meta.signals.length) aiCard.append(el('ul', { class: 'signals' }, meta.signals.map((s) => el('li', {}, s))));
  aiCard.append(el('p', { class: 'note' }, 'Điểm do Sightengine ước tính, có thể sai với ảnh đã nén hoặc chỉnh sửa nhiều. Metadata có thể bị xóa khi ảnh được đăng lại trên mạng xã hội.'));
  cards.push(aiCard);

  // Other exact matches
  const others = exact.filter((m) => m !== best && m.link !== best?.link);
  if (others.length) {
    cards.push(el('div', { class: 'card' },
      el('h3', { class: 'section-title' }, '🌐 Các trang khác có ảnh này', el('span', { class: 'badge' }, others.length)),
      matchList(others),
    ));
  }

  // Manual search links
  if (data.manualLinks?.length) {
    cards.push(el('div', { class: 'card' },
      el('h3', { class: 'section-title' }, '🧭 Tìm thêm trên công cụ khác'),
      el('div', { class: 'link-grid' },
        data.manualLinks.map((l) => el('a', { class: 'btn btn-secondary btn-sm', href: l.url, target: '_blank', rel: 'noopener noreferrer' }, l.name))),
      el('p', { class: 'note' }, 'Các liên kết hoạt động trong 1 giờ (thời gian ảnh tạm còn tồn tại).'),
    ));
  }

  return cards;
}

function matchList(items) {
  return el('ul', { class: 'match-list' }, items.map((m) => el('li', {},
    el('a', { href: m.link, target: '_blank', rel: 'noopener noreferrer' },
      m.thumbnail ? el('img', { class: 'thumb', src: m.thumbnail, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' }) : el('div', { class: 'thumb' }),
      el('div', { class: 'source-info' },
        el('div', { class: 'source-domain' }, [m.source || m.domain, m.account].filter(Boolean).join(' · ')),
        el('div', { class: 'source-title' }, m.title || m.link),
        metaLine(m) && el('div', { class: 'source-meta' }, metaLine(m)),
      ),
      el('span', { class: 'chev', 'aria-hidden': 'true' }, '›'),
    ),
  )));
}

function metaLine(m) {
  const parts = [];
  if (m.mirrored) parts.push('Ảnh của bạn là bản lật ngược của ảnh này');
  if (m.width && m.height) parts.push(`${m.width}×${m.height}px`);
  if (m.date) parts.push(`Ngày đăng: ${formatDate(m.date)}`);
  return parts.join(' · ');
}

function formatDate(d) {
  // ISO dates (Pinterest) -> dd/mm/yyyy; other formats are shown as given
  return /^\d{4}-\d{2}-\d{2}T/.test(d) ? new Date(d).toLocaleDateString('vi-VN') : d;
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('Đã copy');
  } catch {
    prompt('Copy URL:', text);
  }
}

function toast(msg) {
  const t = el('div', { class: 'toast', role: 'status' }, msg);
  document.body.append(t);
  setTimeout(() => t.remove(), 1600);
}
