// Serverless function on Vercel: POST /api/analyze
// Body: { image: "data:image/jpeg;base64,...", hash?: "sha256 hex" }
// Steps: upload to ImgBB temporarily -> in parallel: (Google Lens -> Pinterest) + Sightengine genai
import sharp from 'sharp';
import { prepare, compare, release } from '../lib/match.js';

const DAILY_LIMIT = Number(process.env.DAILY_LIMIT_PER_IP || 15);
// Pinterest queries tried per image when nothing else matched (1 SerpApi search each)
const PINTEREST_MAX_QUERIES = Number(process.env.PINTEREST_MAX_QUERIES || 3);
// When nothing matched, search Lens once more with the image flipped left-right:
// reposters often mirror a photo so that reverse image search misses it (1 SerpApi search).
const MIRROR_SEARCH = process.env.MIRROR_SEARCH !== '0';
const MAX_B64_LENGTH = 4_000_000; // ~3MB of image data, below Vercel's 4.5MB body limit

// In-memory only: resets when the instance restarts. Good enough to limit abuse on the free plan.
const hits = new Map();
const cache = new Map();

// Sites where original photos/artwork are usually published
const ORIGIN_DOMAINS = [
  'flickr.com', 'unsplash.com', 'pexels.com', 'pixabay.com', '500px.com', 'deviantart.com',
  'artstation.com', 'behance.net', 'dribbble.com', 'gettyimages', 'shutterstock.com',
  'istockphoto.com', 'adobe.com', 'alamy.com', 'wikimedia.org', 'wikipedia.org',
  'reuters.com', 'apnews.com', 'afp.com', 'nationalgeographic.com', 'nasa.gov',
  'instagram.com', 'x.com', 'twitter.com', 'vnexpress.net', 'tuoitre.vn', 'thanhnien.vn',
];
// Sites that usually re-share images from elsewhere
const AGGREGATOR_DOMAINS = [
  'pinterest.', 'facebook.com', 'tumblr.com', 'reddit.com', 'imgur.com', 'tiktok.com',
  'alibaba.com', 'aliexpress.', 'amazon.', 'shopee.', 'lazada.', 'etsy.com', 'ebay.',
  'wallpaper', 'freepik.com', 'vecteezy.com', 'lovepik.com', 'pngtree.com',
];

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Chỉ hỗ trợ POST' });
  }

  const { SERPAPI_KEY, SIGHTENGINE_USER, SIGHTENGINE_SECRET, IMGBB_KEY } = process.env;
  if (!IMGBB_KEY) {
    return res.status(500).json({ error: 'Server chưa cấu hình IMGBB_KEY' });
  }

  const { image, hash } = req.body || {};
  if (typeof image !== 'string' || !/^data:image\/(jpeg|png|webp);base64,/.test(image)) {
    return res.status(400).json({ error: 'Ảnh không hợp lệ' });
  }
  const b64 = image.slice(image.indexOf(',') + 1);
  if (b64.length > MAX_B64_LENGTH) {
    return res.status(413).json({ error: 'Ảnh quá lớn' });
  }

  const cacheKey = typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash) ? hash : null;
  if (cacheKey && cache.has(cacheKey)) {
    return res.status(200).json({ ...cache.get(cacheKey), cached: true });
  }

  // Simple per-IP daily limit
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  const day = new Date().toISOString().slice(0, 10);
  const key = `${day}:${ip}`;
  const count = hits.get(key) || 0;
  if (count >= DAILY_LIMIT) {
    return res.status(429).json({ error: `Bạn đã dùng hết ${DAILY_LIMIT} lượt hôm nay. Hãy thử lại vào ngày mai.` });
  }
  hits.set(key, count + 1);
  if (hits.size > 5000) hits.clear();

  // 1) Upload to ImgBB to get a public URL (auto-deleted after 1 hour)
  let imageUrl;
  try {
    imageUrl = await uploadToImgBB(b64, IMGBB_KEY);
  } catch (err) {
    return res.status(502).json({ error: 'Không upload được ảnh tạm: ' + err.message });
  }

  // 2) Run reverse search and AI check in parallel
  const [searchResult, aiResult] = await Promise.allSettled([
    SERPAPI_KEY ? reverseSearch(imageUrl, SERPAPI_KEY, Buffer.from(b64, 'base64'), IMGBB_KEY) : Promise.reject(new Error('Chưa cấu hình SERPAPI_KEY')),
    SIGHTENGINE_USER && SIGHTENGINE_SECRET
      ? checkAI(imageUrl, SIGHTENGINE_USER, SIGHTENGINE_SECRET)
      : Promise.reject(new Error('Chưa cấu hình Sightengine')),
  ]);

  const result = {
    imageUrl,
    search: searchResult.status === 'fulfilled'
      ? { ok: true, ...searchResult.value }
      : { ok: false, error: searchResult.reason?.message || 'Lỗi tìm kiếm' },
    ai: aiResult.status === 'fulfilled'
      ? { ok: true, ...aiResult.value }
      : { ok: false, error: aiResult.reason?.message || 'Lỗi kiểm tra AI' },
    manualLinks: manualSearchLinks(imageUrl),
  };

  if (cacheKey && result.search.ok && result.ai.ok) {
    cache.set(cacheKey, result);
    if (cache.size > 300) cache.delete(cache.keys().next().value);
  }

  return res.status(200).json(result);
}

async function uploadToImgBB(b64, apiKey) {
  const body = new URLSearchParams({ image: b64 });
  const r = await fetch(`https://api.imgbb.com/1/upload?key=${encodeURIComponent(apiKey)}&expiration=3600`, {
    method: 'POST',
    body,
    signal: AbortSignal.timeout(20000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j?.data?.url) {
    throw new Error(j?.error?.message || `HTTP ${r.status}`);
  }
  return j.data.url;
}

async function serpLens(imageUrl, apiKey, type) {
  const params = new URLSearchParams({ engine: 'google_lens', url: imageUrl, api_key: apiKey, hl: 'vi' });
  if (type) params.set('type', type);
  const r = await fetch('https://serpapi.com/search.json?' + params, { signal: AbortSignal.timeout(25000) });
  const j = await r.json().catch(() => ({}));
  if (j.error) {
    // SerpApi returns an "error" when Lens simply finds nothing
    if (/hasn't returned any results|no results/i.test(j.error)) return {};
    if (/run out of searches|plan|limit/i.test(j.error)) throw new Error('Đã hết lượt tìm kiếm miễn phí của SerpApi tháng này');
    throw new Error(j.error);
  }
  if (!r.ok) throw new Error(`SerpApi HTTP ${r.status}`);
  return j;
}

async function reverseSearch(imageUrl, apiKey, sourceBuffer, imgbbKey) {
  // Exact matches first: the best signal for finding the original
  const exactJson = await serpLens(imageUrl, apiKey, 'exact_matches');
  let exact = (exactJson.exact_matches || []).map((m) => normalizeMatch(m, true));

  let pinterestInfo = null;
  let visualJson = null;
  let sourcePrep = null;
  // mirror: also recognise candidates that are the left-right flipped version of the upload
  const getPrep = async () => (sourcePrep ??= await prepare(sourceBuffer, { mirror: true }));
  let mirrorInfo = null;
  // Free AI query suggestion, started early; only used if the Pinterest step runs.
  let geminiPromise = null;
  const getGeminiQueries = () => (geminiPromise ??= process.env.GEMINI_API_KEY
    ? suggestQueriesWithGemini(sourceBuffer).catch(() => null)
    : Promise.resolve(null));

  try {
    if (exact.length === 0) {
      getGeminiQueries();
      // Lens often lists copies of the same picture (re-compressed, re-cropped, screenshots)
      // as "visual" matches. Fetch them (1 more search) and keep only those that feature
      // matching proves to be the same photo; merely similar-looking images are dropped.
      visualJson = await serpLens(imageUrl, apiKey);
      const visual = (visualJson.visual_matches || []).slice(0, 20).map((m) => normalizeMatch(m, false)).filter((m) => m.link);
      exact = await keepSamePhoto(await getPrep(), visual);
    }

    // Still nothing: the upload may be a mirrored repost. Search with the flipped image;
    // its visual matches are verified like above (the original then matches as "mirrored").
    if (exact.length === 0 && MIRROR_SEARCH) {
      mirrorInfo = { ok: true };
      try {
        const flipped = await sharp(sourceBuffer).flop().jpeg({ quality: 90 }).toBuffer();
        const flippedUrl = await uploadToImgBB(flipped.toString('base64'), imgbbKey);
        const mirrorJson = await serpLens(flippedUrl, apiKey);
        const candidates = [...(mirrorJson.exact_matches || []), ...(mirrorJson.visual_matches || []).slice(0, 20)]
          .map((m) => normalizeMatch(m, false)).filter((m) => m.link);
        exact = await keepSamePhoto(await getPrep(), candidates);
        mirrorInfo.found = exact.length;
        // Better Pinterest fallback query if Lens on the original orientation had nothing useful
        if (exact.length === 0 && !queryFromLens(visualJson)) visualJson = mirrorJson;
      } catch (err) {
        mirrorInfo = { ok: false, error: err.message };
        if (/hết lượt/.test(err.message)) throw err;
      }
    }

    // Pinterest step: when nothing was found, or when Lens only found Pinterest topic/board pages
    // (they prove the photo is on Pinterest but not which pin / who posted it).
    // Pinterest has no image search API, so search by text and verify each pin by image.
    const pinterestPages = exact.filter((m) => m.pinterestKind === 'page');
    if (exact.length === 0 || pinterestPages.length) {
      const fromPages = pinterestPages.map((m) => pinterestPageQuery(m));
      const fromAi = (await getGeminiQueries()) || [];
      const fallback = exact.length === 0 && !fromAi.length ? [queryFromLens(visualJson)] : [];
      const queries = [...new Set([...fromPages, ...fromAi, ...fallback].filter(Boolean).map((q) => q.toLowerCase()))]
        .slice(0, PINTEREST_MAX_QUERIES);
      pinterestInfo = { queries: [], ok: true };
      for (const query of queries) {
        // Each query costs 1 search: stop at the first verified pin
        pinterestInfo.queries.push(query);
        let pins;
        try {
          pins = await keepSamePhoto(await getPrep(), await serpPinterest(query, apiKey));
        } catch (err) {
          pinterestInfo = { ...pinterestInfo, ok: false, error: err.message };
          break;
        }
        if (pins.length) {
          exact = [...pins, ...exact];
          break;
        }
      }
    }
  } finally {
    release(sourcePrep);
  }

  exact = rankMatches(exact.filter((m) => m.link));
  // A verified pin tells who posted the photo and when: show it first
  exact.sort((a, b) => (b.platform === 'pinterest') - (a.platform === 'pinterest'));
  return {
    exact: exact.slice(0, 20),
    bestSource: exact[0] || null,
    pinterest: pinterestInfo,
    mirror: mirrorInfo,
  };
}

/** "Menara Klcc - Pinterest" or /ideas/menara-klcc/123/ -> "menara klcc" */
function pinterestPageQuery(m) {
  const fromTitle = String(m.title || '').replace(/\s*[-|–]\s*Pinterest.*$/i, '').trim();
  if (fromTitle && !/^pinterest$/i.test(fromTitle)) return fromTitle;
  const slug = (m.link || '').match(/\/(?:ideas|search\/pins)\/([^/?]+)/)?.[1];
  return slug ? decodeURIComponent(slug).replace(/[-+]/g, ' ') : null;
}

/** Account name from a social media URL, e.g. tiktok.com/@user/video/1 -> "@user". */
function accountFromUrl(link) {
  let u;
  try { u = new URL(link); } catch { return null; }
  const host = u.hostname.replace(/^www\.|^m\./, '');
  const parts = u.pathname.split('/').filter(Boolean);
  const at = parts.find((p) => p.startsWith('@'));
  if (/(tiktok\.com|youtube\.com|threads\.(net|com))$/.test(host) && at) return at;
  const first = parts[0] || '';
  const reserved = /^(p|reel|reels|explore|stories|tv|pin|ideas|search|i|hashtag|watch|status|share|photo|video|groups|pages|events|intent|home)$/i;
  if (/(instagram\.com|pinterest\.[a-z.]+|x\.com|twitter\.com)$/.test(host) && first && !reserved.test(first)) return '@' + first;
  return null;
}

/** Download each candidate's thumbnail and keep those that are the same photo as the source. */
async function keepSamePhoto(sourcePrep, candidates) {
  const buffers = await Promise.all(candidates.map((m) => fetchImage(m.matchThumbnail || m.thumbnail).catch(() => null)));
  const kept = [];
  // Sequential: OpenCV runs single-threaded and this keeps memory low
  for (let i = 0; i < candidates.length; i++) {
    if (!buffers[i]) continue;
    let prep;
    try {
      prep = await prepare(buffers[i]);
      const r = await compare(sourcePrep, prep);
      if (r.same) {
        candidates[i].nearDuplicate = true;
        candidates[i].matchScore = r.inliers;
        // The found copy is the flipped version of the upload: the upload was mirrored
        if (r.mirrored) candidates[i].mirrored = true;
        kept.push(candidates[i]);
      }
    } catch { /* unreadable image: skip */ } finally {
      release(prep);
    }
  }
  return kept;
}

async function serpPinterest(query, apiKey) {
  const params = new URLSearchParams({ engine: 'pinterest', q: query, api_key: apiKey });
  const r = await fetch('https://serpapi.com/search.json?' + params, { signal: AbortSignal.timeout(25000) });
  const j = await r.json().catch(() => ({}));
  if (j.error) {
    if (/hasn't returned any results|no results/i.test(j.error)) return [];
    if (/run out of searches|plan|limit/i.test(j.error)) throw new Error('Đã hết lượt tìm kiếm miễn phí của SerpApi tháng này');
    throw new Error(j.error);
  }
  return (j.pins || []).map((p) => {
    const profile = safeUrl(p.pinner?.link);
    return {
      title: p.title || p.description || p.alt_text || 'Pin trên Pinterest',
      // Pins from this API usually have no public pin URL: link to the pinner's profile instead
      link: safeUrl(p.pin_link) || profile || safeUrl(p.board?.link),
      source: 'Pinterest',
      domain: 'pinterest.com',
      thumbnail: safeUrl(p.thumbnail),
      matchThumbnail: safeUrl(p.thumbnail)?.replace('/236x/', '/474x/'),
      image: safeUrl(p.original),
      width: p.original_width || null,
      height: p.original_height || null,
      date: p.iso_date || null,
      exact: false,
      platform: 'pinterest',
      pinterestKind: 'pin',
      account: p.pinner?.username ? '@' + p.pinner.username : null,
      pinner: p.pinner ? { name: p.pinner.name || '', username: p.pinner.username || '', link: profile } : null,
      board: p.board ? { name: p.board.name || '', link: safeUrl(p.board.link) } : null,
    };
  });
}

/** Ask Gemini (free tier) for a Pinterest-style text query describing the photo. */
// flash-lite: ~1s and reliable in testing; the bigger flash model was often overloaded (503/timeouts)
// Different photos are found by different kinds of queries (tested: a car-sunroof shot needed the
// framing query, a street scene needed the place-name query, a lifestyle shot of a person in a
// helicopter needed the "aesthetic" query), so ask for one of each kind.
const GEMINI_PROMPT = `You help find where this exact photo was posted on Pinterest. Write 4 different short English Pinterest search queries (2-6 words each), in this order:
1) the main subject + the most distinctive way the shot was taken, especially foreground framing (car sunroof, airplane window, through trees, mirror, hand holding something). Example: "eiffel tower through car sunroof"
2) a Pinterest "aesthetic" query: the activity or scene + "aesthetic", + "boy" or "girl" if one person is the subject. Example: "helicopter aesthetic boy", "paris cafe aesthetic", "beach sunset aesthetic girl"
3) the specific place, landmark or area name + time of day + type of scene. Example: "KLCC night street", "shibuya crossing rain"
4) the simplest popular query for the main subject. Example: "petronas towers night"
Ignore any app UI, text overlays, stickers or phone status bar. Reply with JSON only: {"queries": ["...", "...", "...", "..."]}`;

async function suggestQueriesWithGemini(imageBuffer) {
  const model = process.env.GEMINI_MODEL || 'gemini-flash-lite-latest';
  const small = await sharp(imageBuffer).resize(768, 768, { fit: 'inside' }).jpeg({ quality: 80 }).toBuffer();
  const body = JSON.stringify({
    contents: [{
      parts: [
        { inline_data: { mime_type: 'image/jpeg', data: small.toString('base64') } },
        { text: GEMINI_PROMPT },
      ],
    }],
    generationConfig: { temperature: 0.2, maxOutputTokens: 1024, responseMimeType: 'application/json' },
  });
  // One retry: the free tier sometimes answers 429/503 under load
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
        body,
        signal: AbortSignal.timeout(10000),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        if ((r.status === 429 || r.status >= 500) && attempt === 0) continue;
        console.warn('Gemini error', r.status, j?.error?.message);
        return null;
      }
      const text = (j?.candidates?.[0]?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || '').join('');
      const m = text.match(/\{[\s\S]*\}/);
      const parsed = m ? JSON.parse(m[0]) : {};
      const list = Array.isArray(parsed.queries) ? parsed.queries : [parsed.query];
      const queries = list.filter((q) => typeof q === 'string' && q.trim()).map((q) => q.trim().slice(0, 80));
      return queries.length ? queries : null;
    } catch (err) {
      if (attempt === 1) { console.warn('Gemini failed:', err.message); return null; }
    }
  }
  return null;
}

/** Fallback query without AI: the phrase that recurs most in Lens' visual match titles. */
function queryFromLens(lensJson) {
  const related = lensJson?.related_content?.find((r) => r.query)?.query;
  if (related) return related;
  const STOP = new Set(['the', 'a', 'an', 'of', 'in', 'at', 'on', 'and', 'to', 'for', 'with', 'from', 'by', 'is', 'are', 'your', 'you', 'this', 'that', 'how', 'what', 'which', 'best', 'top', 'photo', 'photos', 'image', 'images', 'pictures', 'stock', 'free', 'download', 'hd']);
  const counts = new Map();
  for (const m of (lensJson?.visual_matches || []).slice(0, 30)) {
    const words = String(m.title || '').toLowerCase().normalize('NFKC').match(/[\p{L}\p{N}]+/gu) || [];
    const seen = new Set();
    for (let n = 2; n <= 3; n++) {
      for (let i = 0; i + n <= words.length; i++) {
        const gram = words.slice(i, i + n);
        if (STOP.has(gram[0]) || STOP.has(gram[n - 1])) continue;
        const k = gram.join(' ');
        if (seen.has(k)) continue;
        seen.add(k);
        counts.set(k, (counts.get(k) || 0) + (n === 3 ? 1.2 : 1));
      }
    }
  }
  let best = null, bestScore = 1;
  for (const [k, v] of counts) if (v > bestScore) { best = k; bestScore = v; }
  return best;
}

async function fetchImage(url) {
  if (!url || !url.startsWith('https://')) return null;
  const r = await fetch(url, { signal: AbortSignal.timeout(6000) });
  if (!r.ok) return null;
  const len = Number(r.headers.get('content-length') || 0);
  if (len > 3_000_000) return null;
  const buf = Buffer.from(await r.arrayBuffer());
  return buf.length > 3_000_000 ? null : buf;
}

function normalizeMatch(m, isExact) {
  let width = Number(m.actual_image_width || m.image_width || 0) || null;
  let height = Number(m.actual_image_height || m.image_height || 0) || null;
  let date = m.date || null;
  // Lens sometimes puts the image size ("720x1.266", Vietnamese thousands separator) in `date`
  const size = typeof date === 'string' && date.match(/^\s*([\d.,]+)\s*[x×]\s*([\d.,]+)\s*$/);
  if (size) {
    width = width || Number(size[1].replace(/[.,]/g, '')) || null;
    height = height || Number(size[2].replace(/[.,]/g, '')) || null;
    date = null;
  }
  let domain = '';
  try { domain = new URL(m.link).hostname.replace(/^www\./, ''); } catch { /* ignore */ }
  const isPinterest = /(^|\.)pinterest\./.test(domain);
  return {
    title: m.title || '',
    link: safeUrl(m.link),
    source: m.source || domain,
    domain,
    thumbnail: safeUrl(m.thumbnail),
    image: safeUrl(m.image),
    width,
    height,
    date,
    exact: isExact,
    account: accountFromUrl(m.link),
    // 'pin' = a specific pin page; 'page' = topic/board/search page that merely contains it
    pinterestKind: isPinterest ? (/\/pin\/\d+/.test(m.link || '') ? 'pin' : 'page') : null,
  };
}

function rankMatches(matches) {
  const maxPixels = Math.max(1, ...matches.map((m) => (m.width || 0) * (m.height || 0)));
  for (const m of matches) {
    let score = 0;
    const px = (m.width || 0) * (m.height || 0);
    score += 40 * (px / maxPixels); // higher resolution = more likely to be the original
    if (ORIGIN_DOMAINS.some((d) => m.domain.includes(d))) score += 30;
    if (AGGREGATOR_DOMAINS.some((d) => m.domain.includes(d))) score -= 25;
    const t = parseDate(m.date);
    if (t) m.timestamp = t;
    m.score = score;
  }
  // Older publication date = more likely the original
  const dated = matches.filter((m) => m.timestamp).sort((a, b) => a.timestamp - b.timestamp);
  if (dated.length > 1) {
    dated.forEach((m, i) => { m.score += 20 * (1 - i / (dated.length - 1)); });
  }
  return matches.sort((a, b) => b.score - a.score);
}

// Handles "1 thg 12, 2026" (hl=vi), "Dec 1, 2026", ISO dates and "3 ngày trước" / "3 days ago"
function parseDate(s) {
  if (!s || typeof s !== 'string') return null;
  const vi = s.match(/(\d{1,2})\s*thg\s*(\d{1,2}),?\s*(\d{4})/i);
  if (vi) return Date.UTC(+vi[3], +vi[2] - 1, +vi[1]);
  const rel = s.match(/(\d+)\s*(phút|giờ|ngày|tuần|tháng|năm|minute|hour|day|week|month|year)/i);
  if (rel && /trước|ago/i.test(s)) {
    const unit = rel[2].toLowerCase();
    const day = 86400000;
    const ms = { phút: 60000, minute: 60000, giờ: 3600000, hour: 3600000, ngày: day, day, tuần: 7 * day, week: 7 * day, tháng: 30 * day, month: 30 * day, năm: 365 * day, year: 365 * day }[unit];
    return Date.now() - Number(rel[1]) * ms;
  }
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t;
}

async function checkAI(imageUrl, user, secret) {
  const params = new URLSearchParams({ url: imageUrl, models: 'genai', api_user: user, api_secret: secret });
  const r = await fetch('https://api.sightengine.com/1.0/check.json?' + params, { signal: AbortSignal.timeout(25000) });
  const j = await r.json().catch(() => ({}));
  if (j.status !== 'success') {
    const msg = j?.error?.message || `HTTP ${r.status}`;
    if (/limit|quota|exceed/i.test(msg)) throw new Error('Đã hết lượt kiểm tra AI miễn phí của Sightengine');
    throw new Error(msg);
  }
  const score = Number(j?.type?.ai_generated);
  if (Number.isNaN(score)) throw new Error('Phản hồi Sightengine không hợp lệ');
  return { score };
}

function manualSearchLinks(imageUrl) {
  const u = encodeURIComponent(imageUrl);
  return [
    { name: 'Google Lens', url: `https://lens.google.com/uploadbyurl?url=${u}` },
    { name: 'Bing', url: `https://www.bing.com/images/search?view=detailv2&iss=sbi&q=imgurl:${u}` },
    { name: 'Yandex', url: `https://yandex.com/images/search?rpt=imageview&url=${u}` },
    { name: 'TinEye', url: `https://tineye.com/search?url=${u}` },
  ];
}

function safeUrl(u) {
  return typeof u === 'string' && /^https?:\/\//i.test(u) ? u : null;
}
