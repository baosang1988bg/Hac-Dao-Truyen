/**
 * Cloudflare Worker — HacDaoTruyen API
 *
 * Bindings cần có trong wrangler.jsonc:
 *   - ASSETS  : static frontend files
 *   - DB      : Cloudflare D1 (metadata novels + chapters)
 *   - CHAPTERS: Cloudflare R2 (chapter markdown content)
 *   - BACKEND_URL (secret, optional): Python backend cho translate jobs
 */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // ── CORS preflight ──────────────────────────────────────────────────
    if (request.method === 'OPTIONS') {
      return corsResponse(new Response(null, { status: 204 }), request, env);
    }

    // ── API routes ──────────────────────────────────────────────────────
    if (url.pathname.startsWith('/api/')) {
      try {
        const res = await handleApi(request, url, env, ctx);
        return corsResponse(res, request, env);
      } catch (err) {
        // A06: không trả err.message thô cho client (có thể lộ đường dẫn nội bộ,
        // stack trace, tên biến/schema). Log đầy đủ ở server (Cloudflare tail
        // logs) kèm mã đối chiếu ngắn để tra cứu, client chỉ nhận lỗi chung.
        const errorCode = crypto.randomUUID().slice(0, 8);
        console.error(`[${errorCode}] ${url.pathname}`, err && err.stack ? err.stack : err);
        return corsResponse(jsonResponse({ error: 'Internal server error', code: errorCode }, 500), request, env);
      }
    }

    // ── SEO: robots.txt + sitemap.xml do Worker sinh động ───────────────
    if (url.pathname === '/robots.txt' && (request.method === 'GET' || request.method === 'HEAD')) {
      return robotsTxt(url, env);
    }
    if (url.pathname === '/sitemap.xml' && (request.method === 'GET' || request.method === 'HEAD')) {
      return sitemapResponse(request, url, env, ctx);
    }
    const sitemapShardMatch = url.pathname.match(/^\/sitemaps\/(static|(?:novels|authors)-(\d+))\.xml$/);
    if (sitemapShardMatch && (request.method === 'GET' || request.method === 'HEAD')) {
      return sitemapShardResponse(request, url, env, ctx, sitemapShardMatch[1], sitemapShardMatch[2]);
    }

    // ── Static assets + SPA fallback ────────────────────────────────────
    const assetRes = await env.ASSETS.fetch(request);
    if (assetRes.status === 404) {
      // File build có hash (/assets/*) mà không tồn tại thì PHẢI 404 thật:
      // trả index.html (text/html) cho URL .js/.css khiến trình duyệt báo lỗi
      // MIME khó hiểu, và tệ hơn là bị cache nhầm như asset bất biến.
      if (url.pathname.startsWith('/assets/')) {
        return new Response('Not found', {
          status: 404,
          headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
        });
      }
      let indexRes = await env.ASSETS.fetch(new Request(new URL('/index.html', request.url).toString(), { method: 'GET' }));
      // html_handling mặc định của Cloudflare ("auto-trailing-slash") có thể
      // trả 307 /index.html → / thay vì nội dung — khi đó (hoặc mọi lỗi khác)
      // xin lại thẳng "/" để SPA fallback luôn ra HTML thật, không ra redirect.
      if ((indexRes.status >= 300 && indexRes.status < 400) || !indexRes.ok) {
        try { await indexRes.body?.cancel(); } catch { /* bỏ qua */ }
        indexRes = await env.ASSETS.fetch(new Request(new URL('/', request.url).toString(), { method: 'GET' }));
      }
      // Chỉ rewrite SEO khi chắc chắn đang cầm trang HTML 200.
      const isHtml200 = indexRes.status === 200 && (indexRes.headers.get('Content-Type') || '').includes('text/html');
      const seoRes = isHtml200 ? await injectPageSeo(indexRes, url, env, ctx) : indexRes;
      return withStaticCacheHeaders(seoRes, url.pathname, true);
    }
    if ((url.pathname === '/' || url.pathname === '/index.html')
        && assetRes.status === 200
        && (assetRes.headers.get('Content-Type') || '').includes('text/html')) {
      const homeSeoRes = await injectHomeSeo(assetRes, url, env, ctx);
      return withStaticCacheHeaders(homeSeoRes, url.pathname, false);
    }
    return withStaticCacheHeaders(assetRes, url.pathname, false);
  },
};

// ── Cache-Control cho asset tĩnh ──────────────────────────────────────────────
// - /assets/* (Vite build, tên file có hash nội dung) → bất biến 1 năm.
// - index.html / SPA fallback / mọi text/html → no-cache (luôn revalidate, để
//   bản deploy mới trỏ đúng bundle hash mới).
// - sw.js → no-cache (trình duyệt phải thấy service worker mới ngay).
// - manifest + icon → 1 ngày.
// - File khác: giữ nguyên header ASSETS trả về.
function withStaticCacheHeaders(response, pathname, isSpaFallback) {
  let cacheControl = null;
  const contentType = response.headers.get('Content-Type') || '';
  if (pathname.startsWith('/assets/') && response.status === 200) {
    cacheControl = 'public, max-age=31536000, immutable';
  } else if (pathname === '/sw.js' || pathname === '/version.json') {
    cacheControl = 'no-cache';
  } else if (isSpaFallback || contentType.includes('text/html')) {
    cacheControl = 'no-cache';
  } else if (response.status === 200 && (/\.webmanifest$/.test(pathname) || /\.(?:svg|png|ico|webp)$/.test(pathname))) {
    cacheControl = 'public, max-age=86400';
  }
  if (!cacheControl) return response;
  const res = new Response(response.body, response);
  res.headers.set('Cache-Control', cacheControl);
  return res;
}

// Timeout chuẩn cho mọi upstream fetch của Worker (chống treo khi nguồn ngoài chậm).
const UPSTREAM_COVER_TIMEOUT_MS = 8_000;
const UPSTREAM_DRIVE_RANGE_TIMEOUT_MS = 12_000;
const UPSTREAM_DRIVE_EPUB_TIMEOUT_MS = 25_000;
const UPSTREAM_DRIVE_CHAPTERS_TIMEOUT_MS = 15_000;
const UPSTREAM_BACKEND_TIMEOUT_MS = 20_000;

function isUpstreamTimeoutError(err) {
  return Boolean(err && (err.name === 'TimeoutError' || err.name === 'AbortError'));
}

// ── SEO ───────────────────────────────────────────────────────────────────────
// Origin chuẩn cho canonical/sitemap: ưu tiên biến SITE_ORIGIN (vd
// https://hacdaotruyen.com) nếu có, không thì lấy origin của request.
function siteOrigin(url, env) {
  const configured = env && typeof env.SITE_ORIGIN === 'string' ? env.SITE_ORIGIN.trim().replace(/\/+$/, '') : '';
  return /^https?:\/\//.test(configured) ? configured : url.origin;
}

function robotsTxt(url, env) {
  const origin = siteOrigin(url, env);
  const aiBots = ['GPTBot', 'ClaudeBot', 'CCBot', 'Bytespider', 'Amazonbot'];
  const body = [
    'User-agent: *',
    'Allow: /',
    'Allow: /api/proxy-cover',
    'Allow: /api/covers/',
    'Disallow: /admin',
    'Disallow: /login',
    'Disallow: /account',
    'Disallow: /library',
    'Disallow: /lich-su',
    'Disallow: /api/',
    '',
    ...aiBots.flatMap(bot => [`User-agent: ${bot}`, 'Disallow: /', '']),
    `Sitemap: ${origin}/sitemap.xml`,
    '',
  ].join('\n');
  return new Response(body, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=86400' },
  });
}

function escapeXml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
  }[ch]));
}

// D1 lưu updated_at dạng "YYYY-MM-DD HH:MM:SS" (UTC) hoặc ISO — đổi về
// "YYYY-MM-DD" cho <lastmod>; giá trị hỏng thì bỏ trống.
function toLastmod(value) {
  if (!value) return '';
  const iso = /Z$|[+-]\d{2}:\d{2}$/.test(value) ? value : String(value).replace(' ', 'T') + 'Z';
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : '';
}

const SITEMAP_MAX_NOVELS = 5000;
const SITEMAP_TTL = 86400;
const SITEMAP_MIN_AUTHOR_NOVELS = 2;

// Danh sách tên tác giả nhiễu cần bỏ khỏi sitemap tác giả (đồng bộ với
// tools/build_catalog_snapshot.py JUNK_AUTHORS).
const SITEMAP_JUNK_AUTHORS = new Set([
  '', 'không rõ', 'khong ro', 'đang cập nhật', 'dang cap nhat', 'unknown',
  'n/a', 'na', '-', '—', 'none', 'null', 'sưu tầm', 'suu tam',
  'nhiều tác giả', 'nhieu tac gia', 'khuyết danh', 'khuyet danh',
  'vô danh', 'vo danh', 'chưa rõ', 'chua ro', 'admin',
  'truyện dịch', 'truyen dich', 'truyện convert', 'truyen convert',
]);

// 16 thể loại cốt lõi có trang đích SEO riêng (/the-loai/:slug, 0 lượt đọc D1).
// Đồng bộ nhãn tiếng Việt với frontend/src/utils/genreLabels.js (SEO_GENRE_SLUGS).
const SEO_GENRES = {
  'tien-hiep': 'Tiên Hiệp',
  'huyen-huyen': 'Huyền Huyễn',
  'do-thi': 'Đô Thị',
  'kiem-hiep': 'Kiếm Hiệp',
  'vo-hiep': 'Võ Hiệp',
  'ngon-tinh': 'Ngôn Tình',
  'khoa-huyen': 'Khoa Huyễn',
  'vong-du': 'Võng Du',
  'lich-su': 'Lịch Sử',
  'quan-su': 'Quân Sự',
  'huyen-nghi': 'Huyền Nghi',
  'linh-di': 'Linh Dị',
  'ky-huyen': 'Kỳ Huyễn',
  'tu-tien': 'Tu Tiên',
  'trinh-tham': 'Trinh Thám',
  'van-hoc': 'Văn Học',
};

function extractSitemapAuthors(data, minNovels = SITEMAP_MIN_AUTHOR_NOVELS) {
  const fields = Array.isArray(data?.fields) ? data.fields : [];
  const rows = Array.isArray(data?.rows) ? data.rows : [];
  const authorCol = fields.indexOf('author');
  const updatedCol = fields.indexOf('updated_at');
  if (authorCol < 0) return [];
  const map = new Map();
  for (const row of rows) {
    const raw = String(row?.[authorCol] || '').replace(/\s+/g, ' ').trim();
    if (raw.length < 2 || raw.length > 120) continue;
    const key = raw.toLowerCase();
    if (SITEMAP_JUNK_AUTHORS.has(key)) continue;
    const epoch = updatedCol >= 0 ? Number(row?.[updatedCol]) : 0;
    const cleanEpoch = Number.isFinite(epoch) && epoch > 0 ? epoch : 0;
    const prev = map.get(key);
    if (prev) {
      prev.count += 1;
      if (cleanEpoch > prev.maxEpoch) prev.maxEpoch = cleanEpoch;
    } else {
      map.set(key, { name: raw, count: 1, maxEpoch: cleanEpoch });
    }
  }
  return [...map.values()]
    .filter(a => a.count >= minNovels)
    .sort((a, b) => (b.count - a.count) || (b.maxEpoch - a.maxEpoch) || a.name.localeCompare(b.name, 'vi'));
}

// Rate limit lớp 'public' giống hệt handleApi (PUBLIC_RATE_LIMITER, fallback
// Map in-memory 120/phút/IP; binding lỗi → vẫn dùng Map, không chặn cứng).
async function allowPublicRequest(request, env) {
  const key = `public:${clientIp(request)}`;
  try {
    const binding = env.PUBLIC_RATE_LIMITER;
    return binding ? (await binding.limit({ key })).success : checkRateLimit(key, 60_000, 120);
  } catch {
    return checkRateLimit(key, 60_000, 120);
  }
}

// Chống kéo hàng loạt EPUB nguyên cuốn (mặc định 5/phút qua binding hoặc 10/giờ fallback).
async function allowEpubRequest(request, env) {
  const key = `epub:${clientIp(request)}`;
  try {
    const binding = env.EPUB_RATE_LIMITER;
    return binding ? (await binding.limit({ key })).success : checkRateLimit(key, 3600_000, 10);
  } catch {
    return checkRateLimit(key, 3600_000, 10);
  }
}

// Chống script cào hàng trăm chương/phút (ngưỡng 120/phút/IP — thoải mái cho người đọc thật + tải offline 10 chương).
async function allowChapterReadRequest(request, env) {
  const key = `chapter:${clientIp(request)}`;
  try {
    const binding = env.CHAPTER_RATE_LIMITER;
    return binding ? (await binding.limit({ key })).success : checkRateLimit(key, 60_000, 120);
  } catch {
    return checkRateLimit(key, 60_000, 120);
  }
}

// /sitemap.xml đọc tới 5000 dòng D1 → KHÔNG đi qua cachedJsonResponse (helper
// đó bypass cache khi HEAD/Authorization, ai cũng ép được đọc D1 mỗi lượt).
// Ở đây: cache key cố định (URL không query, GET), bỏ qua Authorization (nội
// dung sitemap như nhau với mọi người), HEAD trả header từ cache không body,
// và chỉ khi MISS mới phải qua rate limit + truy vấn D1.
async function sitemapResponse(request, url, env, ctx) {
  const isHead = request.method === 'HEAD';
  const finish = (res, status) => {
    const out = new Response(isHead ? null : res.body, res);
    out.headers.set('X-Worker-Cache', status);
    return out;
  };
  const cache = globalThis.caches?.default;
  const cacheKey = new Request(`${url.origin}/sitemap.xml`, { method: 'GET' });
  if (cache) {
    try {
      const cached = await cache.match(cacheKey);
      if (cached) return finish(cached, 'HIT');
    } catch { /* cache lỗi → sinh mới */ }
  }
  if (!(await allowPublicRequest(request, env))) {
    return new Response('Too many requests', {
      status: 429,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '60', 'Cache-Control': 'no-store' },
    });
  }
  const fresh = await sitemapXml(url, env, ctx);
  fresh.headers.set('Cache-Control', `public, max-age=${SITEMAP_TTL}, s-maxage=${SITEMAP_TTL}`);
  if (cache && fresh.ok) {
    const put = cache.put(cacheKey, fresh.clone()).catch(err => {
      console.warn('Sitemap cache put failed:', err && err.message ? err.message : err);
    });
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(put); else await put;
  }
  return finish(fresh, cache ? 'MISS' : 'UNAVAILABLE');
}

async function sitemapXml(url, env, ctx = null) {
  const origin = siteOrigin(url, env);
  // Ưu tiên R2 Catalog Snapshot (0 lượt đọc D1, phủ đủ 28.500+ truyện qua Sitemap Index).
  const manifest = await loadCatalogManifest(env, ctx).catch(() => null);
  const totalNovels = Number(manifest?.stats?.total_novels) || Number(manifest?.total_novels) || 0;
  if (manifest && manifest.version && totalNovels > 0) {
    const shards = Math.max(1, Math.ceil(totalNovels / SITEMAP_MAX_NOVELS));
    const totalAuthors = Number(manifest?.total_authors) || 0;
    const authorShards = totalAuthors > 0 ? Math.max(1, Math.ceil(totalAuthors / SITEMAP_MAX_NOVELS)) : 0;
    const lastmod = toLastmod(manifest.generated_at || '');
    const locs = [
      `${origin}/sitemaps/static.xml`,
      ...Array.from({ length: shards }, (_, i) => `${origin}/sitemaps/novels-${i}.xml`),
      ...Array.from({ length: authorShards }, (_, i) => `${origin}/sitemaps/authors-${i}.xml`),
    ];
    const body = '<?xml version="1.0" encoding="UTF-8"?>\n'
      + '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
      + locs.map(loc => `  <sitemap><loc>${escapeXml(loc)}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ''}</sitemap>`).join('\n')
      + '\n</sitemapindex>\n';
    return new Response(body, {
      headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=86400' },
    });
  }
  // Fallback D1 khi chưa có catalog snapshot trên R2 (giữ nguyên hành vi cũ).
  // idx_novels_published_updated (migration 012) → đọc theo thứ tự, dừng ở LIMIT.
  const { results } = await env.DB.prepare(`
    SELECT slug, updated_at FROM novels
    WHERE published = 1
    ORDER BY updated_at DESC
    LIMIT ?
  `).bind(SITEMAP_MAX_NOVELS).all();
  const entries = [
    { loc: `${origin}/`, changefreq: 'daily' },
    { loc: `${origin}/cap-nhat`, changefreq: 'daily' },
    { loc: `${origin}/epub`, changefreq: 'weekly' },
    { loc: `${origin}/cho-dich`, changefreq: 'daily' },
    { loc: `${origin}/chinh-sach-bao-mat`, changefreq: 'yearly' },
    { loc: `${origin}/ban-quyen`, changefreq: 'yearly' },
    { loc: `${origin}/phan-hoi`, changefreq: 'yearly' },
    ...Object.keys(SEO_GENRES).map(slug => ({ loc: `${origin}/the-loai/${slug}`, changefreq: 'weekly' })),
  ];
  for (const row of results || []) {
    if (!row.slug || !SLUG_RE.test(row.slug)) continue;
    entries.push({ loc: `${origin}/novel/${row.slug}`, lastmod: toLastmod(row.updated_at) });
  }
  const body = '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
    + entries.map(e => '  <url><loc>' + escapeXml(e.loc) + '</loc>'
      + (e.lastmod ? `<lastmod>${e.lastmod}</lastmod>` : '')
      + (e.changefreq ? `<changefreq>${e.changefreq}</changefreq>` : '')
      + '</url>').join('\n')
    + '\n</urlset>\n';
  return new Response(body, {
    headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=86400' },
  });
}

function buildUrlsetXml(entries) {
  const body = '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
    + entries.map(e => '  <url><loc>' + escapeXml(e.loc) + '</loc>'
      + (e.lastmod ? `<lastmod>${e.lastmod}</lastmod>` : '')
      + (e.changefreq ? `<changefreq>${e.changefreq}</changefreq>` : '')
      + '</url>').join('\n')
    + '\n</urlset>\n';
  return new Response(body, {
    headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': `public, max-age=${SITEMAP_TTL}, s-maxage=${SITEMAP_TTL}` },
  });
}

async function sitemapShardResponse(request, url, env, ctx, shardName, pageStr) {
  const isHead = request.method === 'HEAD';
  const finish = (res, status) => {
    const out = new Response(isHead ? null : res.body, res);
    out.headers.set('X-Worker-Cache', status);
    return out;
  };
  const cache = globalThis.caches?.default;
  const cacheKey = new Request(`${url.origin}/sitemaps/${shardName}.xml`, { method: 'GET' });
  if (cache) {
    try {
      const cached = await cache.match(cacheKey);
      if (cached) return finish(cached, 'HIT');
    } catch { /* bỏ qua */ }
  }
  if (!(await allowPublicRequest(request, env))) {
    return new Response('Too many requests', {
      status: 429,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '60', 'Cache-Control': 'no-store' },
    });
  }
  const origin = siteOrigin(url, env);
  let fresh;
  if (shardName === 'static') {
    fresh = buildUrlsetXml([
      { loc: `${origin}/`, changefreq: 'daily' },
      { loc: `${origin}/cap-nhat`, changefreq: 'daily' },
      { loc: `${origin}/epub`, changefreq: 'weekly' },
      { loc: `${origin}/cho-dich`, changefreq: 'daily' },
      { loc: `${origin}/chinh-sach-bao-mat`, changefreq: 'yearly' },
    { loc: `${origin}/ban-quyen`, changefreq: 'yearly' },
    { loc: `${origin}/phan-hoi`, changefreq: 'yearly' },
      ...Object.keys(SEO_GENRES).map(slug => ({ loc: `${origin}/the-loai/${slug}`, changefreq: 'weekly' })),
    ]);
  } else {
    const pageIdx = parseInt(pageStr, 10);
    const manifest = await loadCatalogManifest(env, ctx).catch(() => null);
    if (!manifest || !manifest.version || !Number.isInteger(pageIdx) || pageIdx < 0 || pageIdx > 50) {
      return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
    }
    const start = pageIdx * SITEMAP_MAX_NOVELS;
    if (shardName.startsWith('authors-')) {
      // Ưu tiên đọc catalog/authors-<version>.json gọn (<1ms CPU) thay vì parse index 4.7 MB.
      const authorsIdx = await loadCatalogAuthors(env, ctx, manifest);
      let authors;
      if (authorsIdx && authorsIdx.authors && typeof authorsIdx.authors === 'object') {
        authors = Object.values(authorsIdx.authors)
          .filter(a => a && Number(a.c) >= SITEMAP_MIN_AUTHOR_NOVELS && a.n)
          .sort((a, b) => (Number(b.c) - Number(a.c)) || String(a.n).localeCompare(String(b.n), 'vi'))
          .map(a => ({ name: String(a.n), count: Number(a.c), maxEpoch: Number(a.e) || 0 }));
      } else {
        const obj = await env.CHAPTERS?.get(`catalog/index-${manifest.version}.json`);
        if (!obj) return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
        let data;
        try { data = await obj.json(); } catch { return new Response('Not found', { status: 404 }); }
        authors = extractSitemapAuthors(data);
      }
      if (start >= authors.length) {
        return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
      }
      const slice = authors.slice(start, start + SITEMAP_MAX_NOVELS);
      const entries = slice.map(a => ({
        loc: `${origin}/tac-gia/${encodeURIComponent(a.name)}`,
        lastmod: a.maxEpoch > 0 ? new Date(a.maxEpoch * 1000).toISOString().slice(0, 10) : '',
      }));
      fresh = buildUrlsetXml(entries);
    } else {
      const obj = await env.CHAPTERS?.get(`catalog/index-${manifest.version}.json`);
      if (!obj) return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
      let data;
      try { data = await obj.json(); } catch { return new Response('Not found', { status: 404 }); }
      const fields = Array.isArray(data?.fields) ? data.fields : [];
      const rows = Array.isArray(data?.rows) ? data.rows : [];
      const slugCol = fields.indexOf('slug');
      const updatedCol = fields.indexOf('updated_at');
      if (slugCol < 0 || start >= rows.length) {
        return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
      }
      const slice = rows.slice(start, start + SITEMAP_MAX_NOVELS);
      const entries = [];
      for (const row of slice) {
        const slug = String(row?.[slugCol] || '');
        if (!slug || !SLUG_RE.test(slug)) continue;
        const epoch = updatedCol >= 0 ? Number(row?.[updatedCol]) : 0;
        const lastmod = Number.isFinite(epoch) && epoch > 0 ? new Date(epoch * 1000).toISOString().slice(0, 10) : '';
        entries.push({ loc: `${origin}/novel/${slug}`, lastmod });
      }
      fresh = buildUrlsetXml(entries);
    }
  }
  if (cache && fresh.ok) {
    const put = cache.put(cacheKey, fresh.clone()).catch(() => {});
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(put); else await put;
  }
  return finish(fresh, cache ? 'MISS' : 'UNAVAILABLE');
}

function escapeHtmlAttr(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

// Ảnh bìa cho og:image: phải là URL tuyệt đối; host chặn hotlink
// (audiotruyenfull) đi qua /api/proxy-cover giống NovelCover.jsx ở frontend.
function publicCoverUrl(coverUrl, origin) {
  if (!coverUrl) return '';
  if (coverUrl.startsWith('/api/covers/')) return `${origin}${coverUrl}`;
  if (!/^https?:\/\//i.test(coverUrl)) return '';
  if (coverUrl.includes('audiotruyenfull.org')) {
    return `${origin}/api/proxy-cover?url=${encodeURIComponent(coverUrl)}`;
  }
  return coverUrl;
}

// Tên hiển thị khi title trống hoặc chỉ là slug: "ten-truyen" → "Ten Truyen".
function displayNovelTitle(novel) {
  const title = String(novel?.title || '').trim();
  if (title && title !== novel.slug) return title;
  return String(novel?.slug || '').split('-').filter(Boolean)
    .map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

// Chèn <title>/meta description/Open Graph/canonical vào index.html cho
// request HTML tới /novel/:slug (KHÔNG áp dụng cho /read/, /epub-reader) để
// crawler + link preview mạng xã hội thấy đúng tên truyện mà không cần chạy
// JS. Mọi lỗi (D1, thiếu HTMLRewriter...) → trả index.html gốc nguyên vẹn.
// JSON-LD nhúng trong <script>: escape "<" để chuỗi "</script>" trong tên/giới
// thiệu truyện không thể đóng thẻ sớm (XSS qua dữ liệu D1).
function jsonLdScript(data) {
  const json = JSON.stringify(data).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return `<script type="application/ld+json">${json}</script>`;
}

// Nhãn chương từ tham số URL /read/:chapter — "12" → "Chương 12"; tên file
// "0012_Chuong-12_VI" → giữ phần chữ, bỏ đuôi _VI/.md. Chỉ dùng cho <title>.
function chapterLabelFromParam(raw) {
  let value = raw;
  try { value = decodeURIComponent(raw); } catch { /* giữ nguyên */ }
  if (/^\d{1,7}$/.test(value)) return `Chương ${Number(value)}`;
  const cleaned = value.replace(/_VI(?:\.md)?$/i, '').replace(/\.md$/i, '').replace(/^\d+_/, '').replace(/[-_]+/g, ' ').trim();
  return cleaned.slice(0, 120) || 'Chương';
}

function buildNovelSsrHtml({ novel, slug, name, description, canonical, novelUrl, chapterParam, chapterLabel, image }) {
  const genres = novel.genre ? splitGenres(novel.genre).slice(0, 6) : [];
  const author = novel.author ? String(novel.author).replace(/\s+/g, ' ').trim().slice(0, 120) : '';
  const orig = novel.original_title ? String(novel.original_title).slice(0, 200) : '';
  const totalChapters = Number(novel.total_chapters) || 0;
  const chapterNum = chapterParam ? Number(chapterParam) : 0;
  const ratingText = novel.rating_count > 0
    ? `${Math.round((novel.rating_sum / novel.rating_count) * 10) / 10}/5 (${novel.rating_count} đánh giá)`
    : '';
  const authorHtml = author
    ? (SITEMAP_JUNK_AUTHORS.has(author.toLowerCase())
      ? `Tác giả: ${escapeHtmlAttr(author)}`
      : `<a href="/tac-gia/${escapeHtmlAttr(encodeURIComponent(author))}">Tác giả: ${escapeHtmlAttr(author)}</a>`)
    : '';
  const metaLine = [
    authorHtml,
    genres.length ? `Thể loại: ${genres.map(escapeHtmlAttr).join(', ')}` : '',
    totalChapters > 0 ? `Số chương: ${totalChapters}` : '',
    ratingText ? `Đánh giá: ${escapeHtmlAttr(ratingText)}` : '',
  ].filter(Boolean).join(' · ');
  let navHtml;
  if (chapterParam) {
    const chLinks = [];
    if (chapterNum > 1) {
      chLinks.push(`<a href="${escapeHtmlAttr(`${novelUrl}/read/${chapterNum - 1}`)}">Chương trước (Chương ${chapterNum - 1})</a>`);
    }
    chLinks.push(`<a href="${escapeHtmlAttr(novelUrl)}">Về mục lục ${escapeHtmlAttr(name)}</a>`);
    if (!totalChapters || chapterNum < totalChapters) {
      chLinks.push(`<a href="${escapeHtmlAttr(`${novelUrl}/read/${chapterNum + 1}`)}">Chương sau (Chương ${chapterNum + 1})</a>`);
    }
    navHtml = `<nav aria-label="Điều hướng chương"><p>${chLinks.join(' · ')}</p></nav>`;
  } else {
    navHtml = `<p><a href="${escapeHtmlAttr(`${novelUrl}/read/1`)}">Đọc từ chương 1</a></p>`;
  }
  const parts = [
    '<article class="hd-ssr">',
    `<nav aria-label="Breadcrumb"><a href="/">Trang chủ</a> › <a href="${escapeHtmlAttr(novelUrl)}">${escapeHtmlAttr(name)}</a>${chapterParam ? ` › <span>${escapeHtmlAttr(chapterLabel)}</span>` : ''}</nav>`,
    image ? `<img src="${escapeHtmlAttr(image)}" alt="${escapeHtmlAttr(name)}" />` : '',
    `<h1>${escapeHtmlAttr(chapterParam ? `${chapterLabel} — ${name}` : name)}</h1>`,
    orig ? `<p>${escapeHtmlAttr(orig)}</p>` : '',
    metaLine ? `<p>${metaLine}</p>` : '',
    `<p>${escapeHtmlAttr(description)}</p>`,
    navHtml,
    '</article>',
  ];
  return parts.filter(Boolean).join('');
}

function rewriteSeoHtml(indexRes, {
  origin, pageTitle, description, canonical, ogType = 'website', image = '', robots = '', ldBlocks = [], ssrHtml = '',
}) {
  const ogImage = image || `${origin}/og-banner.jpg`;
  const metas = [
    robots ? `<meta name="robots" content="${escapeHtmlAttr(robots)}" />` : '',
    `<meta name="description" content="${escapeHtmlAttr(description)}" />`,
    canonical ? `<link rel="canonical" href="${escapeHtmlAttr(canonical)}" />` : '',
    `<meta property="og:type" content="${escapeHtmlAttr(ogType)}" />`,
    '<meta property="og:site_name" content="Hắc Đạo Truyện" />',
    '<meta property="og:locale" content="vi_VN" />',
    `<meta property="og:title" content="${escapeHtmlAttr(pageTitle)}" />`,
    `<meta property="og:description" content="${escapeHtmlAttr(description)}" />`,
    canonical ? `<meta property="og:url" content="${escapeHtmlAttr(canonical)}" />` : '',
    `<meta property="og:image" content="${escapeHtmlAttr(ogImage)}" />`,
    '<meta name="twitter:card" content="summary_large_image" />',
    `<meta name="twitter:title" content="${escapeHtmlAttr(pageTitle)}" />`,
    `<meta name="twitter:description" content="${escapeHtmlAttr(description)}" />`,
    `<meta name="twitter:image" content="${escapeHtmlAttr(ogImage)}" />`,
    ...ldBlocks,
  ].filter(Boolean).join('\n    ');
  const drop = { element(el) { el.remove(); } };
  let rw = new HTMLRewriter()
    // setInnerContent mặc định escape text (html: false) — an toàn với tên truyện/tác giả bất kỳ.
    .on('title', { element(el) { el.setInnerContent(pageTitle); } })
    // index.html có sẵn thẻ SEO mặc định cấp site → gỡ rồi chèn bản theo
    // trang, tránh trùng 2 description/og:title/twitter/canonical/robots.
    .on('meta[name="description"]', drop)
    .on('meta[name="robots"]', drop)
    .on('meta[property^="og:"]', drop)
    .on('meta[name^="twitter:"]', drop)
    .on('link[rel="canonical"]', drop)
    .on('head', { element(el) { el.append(metas, { html: true }); } });
  if (ssrHtml) {
    rw = rw.on('#root', { element(el) { el.prepend(ssrHtml, { html: true }); } });
  }
  return rw.transform(indexRes);
}

// Trang tĩnh/danh mục công khai được chèn SEO (0 lượt đọc D1) để crawler
// thấy đúng title/description/canonical/JSON-LD thay vì bản sao trang chủ.
const STATIC_SEO_PAGES = {
  '/cap-nhat': {
    heading: 'Mới cập nhật',
    breadcrumb: 'Mới cập nhật',
    pageTitle: 'Mới cập nhật – Hắc Đạo Truyện',
    description: 'Danh sách truyện dịch tiếng Việt mới cập nhật chương mới nhất trên Hắc Đạo Truyện.',
    schemaType: 'CollectionPage',
    links: [{ href: '/epub', label: 'Khám phá kho truyện EPUB' }, { href: '/cho-dich', label: 'Truyện chờ dịch' }],
  },
  '/epub': {
    heading: 'Kho truyện & Lọc truyện EPUB',
    breadcrumb: 'Kho truyện EPUB',
    pageTitle: 'Kho truyện & Lọc truyện EPUB – Hắc Đạo Truyện',
    description: 'Khám phá, lọc kho truyện chữ Trung Quốc dịch tiếng Việt theo thể loại, số chương, trạng thái và tải EPUB đọc offline miễn phí.',
    schemaType: 'CollectionPage',
    links: [{ href: '/cap-nhat', label: 'Truyện mới cập nhật' }, { href: '/cho-dich', label: 'Truyện chờ dịch' }],
  },
  '/cho-dich': {
    heading: 'Truyện chờ dịch',
    breadcrumb: 'Truyện chờ dịch',
    pageTitle: 'Truyện chờ dịch – Hắc Đạo Truyện',
    description: 'Bình chọn và đề cử các bộ tiểu thuyết Trung Quốc hay chờ dịch tiếng Việt trên Hắc Đạo Truyện.',
    schemaType: 'CollectionPage',
    links: [{ href: '/cap-nhat', label: 'Truyện mới cập nhật' }, { href: '/epub', label: 'Kho truyện EPUB' }],
  },
  '/chinh-sach-bao-mat': {
    heading: 'Chính sách bảo mật',
    breadcrumb: 'Chính sách bảo mật',
    pageTitle: 'Chính sách bảo mật – Hắc Đạo Truyện',
    description: 'Chính sách bảo mật, quyền riêng tư và cách xử lý dữ liệu người dùng tại Hắc Đạo Truyện.',
    schemaType: 'WebPage',
    links: [{ href: '/', label: 'Về trang chủ Hắc Đạo Truyện' }, { href: '/ban-quyen', label: 'Bản quyền & Yêu cầu gỡ bỏ' }],
  },
  '/ban-quyen': {
    heading: 'Bản quyền & Yêu cầu gỡ bỏ (DMCA)',
    breadcrumb: 'Bản quyền',
    pageTitle: 'Bản quyền & Yêu cầu gỡ bỏ (DMCA) – Hắc Đạo Truyện',
    description: 'Chính sách tôn trọng bản quyền tác giả và quy trình tiếp nhận yêu cầu gỡ bỏ nội dung (DMCA) trong 24–48 giờ tại Hắc Đạo Truyện.',
    schemaType: 'WebPage',
    links: [{ href: '/', label: 'Về trang chủ Hắc Đạo Truyện' }, { href: '/chinh-sach-bao-mat', label: 'Chính sách bảo mật' }, { href: '/phan-hoi', label: 'Gửi phản hồi' }],
  },
  '/phan-hoi': {
    heading: 'Phản hồi & Góp ý',
    breadcrumb: 'Phản hồi',
    pageTitle: 'Phản hồi & Góp ý – Hắc Đạo Truyện',
    description: 'Gửi phản hồi, báo lỗi chương truyện hoặc đóng góp ý kiến cải thiện Hắc Đạo Truyện trực tiếp cho ban quản trị.',
    schemaType: 'WebPage',
    links: [{ href: '/', label: 'Về trang chủ Hắc Đạo Truyện' }, { href: '/ban-quyen', label: 'Bản quyền & Gỡ bỏ' }],
  },
};

// Route cá nhân/quản trị/công cụ nội bộ: chèn noindex, nofollow (0 D1 reads)
// để tránh tình trạng Google báo "Indexed, though blocked by robots.txt".
// Lưu ý: KHÔNG ghi /basaadmin vào robots.txt để tránh lộ đường dẫn quản trị.
const NOINDEX_ROUTE_RE = /^\/(?:basaadmin(?:\/|$)|admin(?:\/|$)|login(?:\/|$)|account(?:\/|$)|library(?:\/|$)|lich-su(?:\/|$)|logs(?:\/|$)|novel\/[^/]+\/epub-reader(?:\/|$))/;

function buildStaticPageSsrHtml({ heading, breadcrumb, description, canonical, links = [], items = [] }) {
  const listHtml = items.length
    ? `<ul>${items.map(it => {
      const meta = it.meta ? ` <small>(${escapeHtmlAttr(it.meta)})</small>` : '';
      return `<li><a href="${escapeHtmlAttr(it.href)}">${escapeHtmlAttr(it.label)}</a>${meta}</li>`;
    }).join('')}</ul>`
    : '';
  const linkHtml = links.length
    ? `<p>${links.map(l => `<a href="${escapeHtmlAttr(l.href)}">${escapeHtmlAttr(l.label)}</a>`).join(' · ')}</p>`
    : '';
  return [
    '<article class="hd-ssr">',
    `<nav aria-label="Breadcrumb"><a href="/">Trang chủ</a> › <a href="${escapeHtmlAttr(canonical)}">${escapeHtmlAttr(breadcrumb)}</a></nav>`,
    `<h1>${escapeHtmlAttr(heading)}</h1>`,
    `<p>${escapeHtmlAttr(description)}</p>`,
    listHtml,
    linkHtml,
    '</article>',
  ].filter(Boolean).join('');
}

function injectNoindexSeo(indexRes) {
  const drop = { element(el) { el.remove(); } };
  return new HTMLRewriter()
    .on('meta[name="robots"]', drop)
    .on('head', { element(el) { el.append('<meta name="robots" content="noindex, nofollow" />', { html: true }); } })
    .transform(indexRes);
}

// Chống Soft-404: đường dẫn không khớp route nào của SPA vẫn trả HTML để
// NotFoundPage render cho người dùng, nhưng kèm HTTP 404 + noindex, nofollow
// + title 404 và gỡ canonical để Google không index nhầm thành trang chủ.
function injectNotFoundSeo(indexRes) {
  const drop = { element(el) { el.remove(); } };
  const pageTitle = 'Không tìm thấy trang (404) – Hắc Đạo Truyện';
  const description = 'Trang bạn tìm không tồn tại hoặc đã bị di chuyển trên Hắc Đạo Truyện.';
  const metas = [
    '<meta name="robots" content="noindex, nofollow" />',
    `<meta name="description" content="${escapeHtmlAttr(description)}" />`,
  ].join('\n    ');
  const rewritten = new HTMLRewriter()
    .on('title', { element(el) { el.setInnerContent(pageTitle); } })
    .on('meta[name="description"]', drop)
    .on('meta[name="robots"]', drop)
    .on('meta[property^="og:"]', drop)
    .on('meta[name^="twitter:"]', drop)
    .on('script[type="application/ld+json"]', drop)
    .on('link[rel="canonical"]', drop)
    .on('head', { element(el) { el.append(metas, { html: true }); } })
    .transform(indexRes);
  return new Response(rewritten.body, { status: 404, headers: rewritten.headers });
}

async function injectGenreSeo(indexRes, rawSlug, origin, env, ctx) {
  const slug = String(rawSlug || '').trim().toLowerCase();
  const label = Object.prototype.hasOwnProperty.call(SEO_GENRES, slug) ? SEO_GENRES[slug] : '';
  if (!label) return injectNotFoundSeo(indexRes);
  const canonical = `${origin}/the-loai/${slug}`;
  const heading = `Truyện ${label}`;
  const pageTitle = `Truyện ${label} Hay Nhất – Hắc Đạo Truyện`;
  const manifest = env?.CHAPTERS ? await loadCatalogManifest(env, ctx).catch(() => null) : null;
  const genreSeo = manifest?.genre_seo && typeof manifest.genre_seo === 'object' ? manifest.genre_seo[slug] : null;
  const count = Number(genreSeo?.c) || 0;
  const topRows = Array.isArray(genreSeo?.t) ? genreSeo.t : [];
  const description = count > 0
    ? `Tuyển tập ${count.toLocaleString('en-US')} truyện ${label} dịch tiếng Việt hay nhất, cập nhật liên tục và hỗ trợ tải EPUB đọc offline miễn phí trên Hắc Đạo Truyện.`
    : `Tuyển tập truyện ${label} Trung Quốc dịch tiếng Việt hay nhất, cập nhật liên tục và hỗ trợ tải EPUB đọc offline miễn phí trên Hắc Đạo Truyện.`;
  const itemListElements = topRows.slice(0, 12).map((row, idx) => ({
    '@type': 'ListItem',
    position: idx + 1,
    name: String(row[1] || row[0]),
    url: `${origin}/novel/${row[0]}`,
  }));
  const pageSchema = {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    name: heading,
    url: canonical,
    inLanguage: 'vi',
    description,
    isPartOf: { '@type': 'WebSite', name: 'Hắc Đạo Truyện', url: `${origin}/` },
    ...(count > 0 ? { numberOfItems: count } : {}),
    ...(itemListElements.length ? {
      mainEntity: {
        '@type': 'ItemList',
        numberOfItems: count || itemListElements.length,
        itemListElement: itemListElements,
      },
    } : {}),
  };
  const breadcrumb = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Trang chủ', item: `${origin}/` },
      { '@type': 'ListItem', position: 2, name: 'Kho truyện EPUB', item: `${origin}/epub` },
      { '@type': 'ListItem', position: 3, name: heading, item: canonical },
    ],
  };
  const otherGenres = Object.entries(SEO_GENRES)
    .filter(([k]) => k !== slug)
    .map(([k, v]) => ({ href: `/the-loai/${k}`, label: `Truyện ${v}` }));
  const ssrItems = topRows.slice(0, 12).map(row => {
    const ch = Number(row[3]) || 0;
    const parts = [row[2] ? String(row[2]) : '', ch > 0 ? `${ch} chương` : 'EPUB'].filter(Boolean);
    return { href: `/novel/${row[0]}`, label: String(row[1] || row[0]), meta: parts.join(' · ') };
  });
  const ssrHtml = buildStaticPageSsrHtml({
    heading: count > 0 ? `${heading} (${count} truyện)` : heading,
    breadcrumb: heading,
    description,
    canonical,
    items: ssrItems,
    links: [{ href: '/epub', label: 'Tất cả kho truyện' }, ...otherGenres],
  });
  return rewriteSeoHtml(indexRes, {
    origin,
    pageTitle,
    description,
    canonical,
    ogType: 'website',
    ldBlocks: [jsonLdScript(pageSchema), jsonLdScript(breadcrumb)],
    ssrHtml,
  });
}

function injectStaticPageSeo(indexRes, pathname, origin) {
  const cleanPath = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  const cfg = STATIC_SEO_PAGES[cleanPath];
  if (!cfg) return null;
  const canonical = `${origin}${cleanPath}`;
  const pageSchema = {
    '@context': 'https://schema.org',
    '@type': cfg.schemaType,
    name: cfg.heading,
    url: canonical,
    inLanguage: 'vi',
    description: cfg.description,
    isPartOf: { '@type': 'WebSite', name: 'Hắc Đạo Truyện', url: `${origin}/` },
  };
  const breadcrumb = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Trang chủ', item: `${origin}/` },
      { '@type': 'ListItem', position: 2, name: cfg.breadcrumb, item: canonical },
    ],
  };
  const ssrHtml = buildStaticPageSsrHtml({
    heading: cfg.heading,
    breadcrumb: cfg.breadcrumb,
    description: cfg.description,
    canonical,
    links: cfg.links,
  });
  return rewriteSeoHtml(indexRes, {
    origin,
    pageTitle: cfg.pageTitle,
    description: cfg.description,
    canonical,
    ogType: 'website',
    ldBlocks: [jsonLdScript(pageSchema), jsonLdScript(breadcrumb)],
    ssrHtml,
  });
}

async function injectAuthorSeo(indexRes, rawAuthor, origin, env, ctx) {
  let authorName = rawAuthor;
  try { authorName = decodeURIComponent(rawAuthor); } catch { /* giữ nguyên */ }
  authorName = String(authorName || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!authorName) return injectNotFoundSeo(indexRes);
  // Tác giả nhiễu ("Không rõ", "Unknown", "Sưu tầm"…) không bao giờ có trong
  // sitemap → không để Google index hàng loạt trang mỏng trùng nội dung.
  const authorKey = authorName.toLowerCase();
  if (SITEMAP_JUNK_AUTHORS.has(authorKey)) return injectNotFoundSeo(indexRes);

  const manifest = env?.CHAPTERS ? await loadCatalogManifest(env, ctx).catch(() => null) : null;
  const authorsIdx = manifest ? await loadCatalogAuthors(env, ctx, manifest) : null;
  let authorCount = 0;
  let authorTop = [];
  if (authorsIdx && authorsIdx.authors && typeof authorsIdx.authors === 'object') {
    const entry = authorsIdx.authors[authorKey];
    if (!entry) return injectNotFoundSeo(indexRes);
    if (entry.n) authorName = String(entry.n);
    authorCount = Number(entry.c) || 0;
    authorTop = Array.isArray(entry.t) ? entry.t : [];
  }

  const canonical = `${origin}/tac-gia/${encodeURIComponent(authorName)}`;
  const heading = `Tác giả ${authorName}`;
  const pageTitle = `${heading} – Hắc Đạo Truyện`;
  const description = authorCount > 0
    ? `Tuyển tập ${authorCount} truyện dịch tiếng Việt và EPUB của tác giả ${authorName} trên Hắc Đạo Truyện.`
    : `Tuyển tập truyện dịch tiếng Việt và tải EPUB của tác giả ${authorName} trên Hắc Đạo Truyện.`;
  const profileSchema = {
    '@context': 'https://schema.org',
    '@type': 'ProfilePage',
    name: heading,
    url: canonical,
    inLanguage: 'vi',
    description,
    mainEntity: { '@type': 'Person', name: authorName },
    ...(authorTop.length ? {
      hasPart: authorTop.slice(0, 12).map(row => ({
        '@type': 'Book',
        name: String(row[1] || row[0]),
        url: `${origin}/novel/${row[0]}`,
      })),
    } : {}),
  };
  const breadcrumb = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Trang chủ', item: `${origin}/` },
      { '@type': 'ListItem', position: 2, name: heading, item: canonical },
    ],
  };
  const ssrItems = authorTop.slice(0, 12).map(row => {
    const ch = Number(row[2]) || 0;
    return { href: `/novel/${row[0]}`, label: String(row[1] || row[0]), meta: ch > 0 ? `${ch} chương` : 'EPUB' };
  });
  const ssrHtml = buildStaticPageSsrHtml({
    heading: authorCount > 0 ? `${heading} (${authorCount} tác phẩm)` : heading,
    breadcrumb: heading,
    description,
    canonical,
    items: ssrItems,
    links: [{ href: '/epub', label: 'Khám phá kho truyện EPUB' }, { href: '/', label: 'Trang chủ' }],
  });
  return rewriteSeoHtml(indexRes, {
    origin,
    pageTitle,
    description,
    canonical,
    ogType: 'profile',
    ldBlocks: [jsonLdScript(profileSchema), jsonLdScript(breadcrumb)],
    ssrHtml,
  });
}

async function injectHomeSeo(indexRes, url, env, ctx) {
  if (!indexRes.ok || typeof HTMLRewriter === 'undefined') return indexRes;
  const origin = siteOrigin(url, env);
  const canonical = `${origin}/`;
  const hasSearchQuery = Boolean((url.searchParams.get('q') || '').trim());
  const manifest = env?.CHAPTERS ? await loadCatalogManifest(env, ctx).catch(() => null) : null;
  const totalNovels = Number(manifest?.total_novels) || 0;
  const genreLinks = Object.entries(SEO_GENRES).map(([k, v]) => `<a href="/the-loai/${k}">Truyện ${escapeHtmlAttr(v)}</a>`).join(' · ');
  const ssrHtml = [
    '<article class="hd-ssr">',
    '<h1>Hắc Đạo Truyện – Đọc Truyện Dịch Tiếng Việt &amp; EPUB Miễn Phí</h1>',
    `<p>${totalNovels > 0 ? `Thư viện ${totalNovels.toLocaleString('en-US')}+ truyện dịch tiếng Việt, sách kinh điển và EPUB đọc offline miễn phí, không quảng cáo popup.` : 'Thư viện truyện dịch tiếng Việt, sách kinh điển và EPUB đọc offline miễn phí, không quảng cáo popup.'}</p>`,
    '<p><a href="/epub">Kho truyện &amp; EPUB</a> · <a href="/cap-nhat">Chương mới cập nhật</a> · <a href="/cho-dich">Truyện chờ dịch</a></p>',
    `<p>${genreLinks}</p>`,
    '</article>',
  ].join('');
  const headExtras = [
    `<link rel="canonical" href="${escapeHtmlAttr(canonical)}" />`,
    `<meta property="og:url" content="${escapeHtmlAttr(canonical)}" />`,
    ...(hasSearchQuery ? ['<meta name="robots" content="noindex, follow" />'] : []),
  ].join('\n    ');
  const drop = { element(el) { el.remove(); } };
  let rw = new HTMLRewriter()
    .on('link[rel="canonical"]', drop)
    .on('meta[property="og:url"]', drop);
  if (hasSearchQuery) rw = rw.on('meta[name="robots"]', drop);
  return rw
    .on('head', { element(el) { el.append(headExtras, { html: true }); } })
    .on('#root', { element(el) { el.prepend(ssrHtml, { html: true }); } })
    .transform(indexRes);
}

async function injectPageSeo(indexRes, url, env, ctx) {
  if (!indexRes.ok || typeof HTMLRewriter === 'undefined') return indexRes;
  if (url.pathname === '/' || url.pathname === '/index.html') return injectHomeSeo(indexRes, url, env, ctx);
  if (NOINDEX_ROUTE_RE.test(url.pathname)) {
    return injectNoindexSeo(indexRes);
  }
  const origin = siteOrigin(url, env);
  const staticRes = injectStaticPageSeo(indexRes, url.pathname, origin);
  if (staticRes) return staticRes;
  const genreMatch = url.pathname.match(/^\/the-loai\/([^/]+)\/?$/);
  if (genreMatch) {
    return injectGenreSeo(indexRes, genreMatch[1], origin, env, ctx);
  }
  const authorMatch = url.pathname.match(/^\/tac-gia\/([^/]+)\/?$/);
  if (authorMatch) {
    return injectAuthorSeo(indexRes, authorMatch[1], origin, env, ctx);
  }
  if (/^\/novel\/[^/]+(?:\/read\/[^/]+)?\/?$/.test(url.pathname)) {
    return injectNovelSeo(indexRes, url, env);
  }
  // Route không khớp bất kỳ trang hợp lệ nào của SPA → chống Soft-404.
  return injectNotFoundSeo(indexRes);
}

async function injectNovelSeo(indexRes, url, env) {
  if (!indexRes.ok || typeof HTMLRewriter === 'undefined') return indexRes;
  const m = url.pathname.match(/^\/novel\/([^/]+)(?:\/read\/([^/]+))?\/?$/);
  if (!m || !env.DB) return indexRes;
  const slug = m[1];
  const chapterParam = m[2] || null;
  if (!SLUG_RE.test(slug)) return injectNotFoundSeo(indexRes);
  // Chỉ URL chương dạng số mới có title/canonical riêng: tham số tự do (tên file,
  // chuỗi rác) vẫn render SPA nhưng gắn noindex để crawler không sinh vô hạn trang trùng.
  if (chapterParam !== null && !/^\d{1,7}$/.test(chapterParam)) return injectNoindexSeo(indexRes);
  if (chapterParam !== null && Number(chapterParam) < 1) return injectNotFoundSeo(indexRes);
  try {
    const novel = await env.DB.prepare(
      `SELECT slug, title, original_title, author, genre, status, synopsis, cover_url, published,
              rating_sum, rating_count, has_epub, total_chapters, updated_at
       FROM novels WHERE slug = ?`
    ).bind(slug).first();
    // Không tồn tại hoặc đã gỡ (F03 takedown/DMCA) → HTTP 404 + noindex (chống Soft-404).
    if (!novel || !novel.published) return injectNotFoundSeo(indexRes);
    const origin = siteOrigin(url, env);
    const name = displayNovelTitle(novel);
    const novelUrl = `${origin}/novel/${slug}`;
    const chapterLabel = chapterParam ? chapterLabelFromParam(chapterParam) : '';
    const pageTitle = chapterParam ? `${chapterLabel} – ${name} – Hắc Đạo Truyện` : `${name} – Hắc Đạo Truyện`;
    const description = chapterParam
      ? `Đọc ${chapterLabel} truyện ${name} bản dịch tiếng Việt trên Hắc Đạo Truyện.`
      : (synopsisShort(novel.synopsis) || `Đọc truyện ${name} bản dịch tiếng Việt trên Hắc Đạo Truyện.`);
    const canonical = chapterParam ? `${novelUrl}/read/${Number(chapterParam)}` : novelUrl;
    const image = publicCoverUrl(novel.cover_url, origin);
    const breadcrumb = {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Trang chủ', item: `${origin}/` },
        { '@type': 'ListItem', position: 2, name, item: novelUrl },
        ...(chapterParam ? [{ '@type': 'ListItem', position: 3, name: chapterLabel, item: canonical }] : []),
      ],
    };
    const ldBlocks = [jsonLdScript(breadcrumb)];
    if (!chapterParam) {
      const book = {
        '@context': 'https://schema.org',
        '@type': 'Book',
        name,
        url: novelUrl,
        inLanguage: 'vi',
        description,
        ...(novel.original_title ? { alternateName: String(novel.original_title).slice(0, 200) } : {}),
        ...(novel.author ? { author: { '@type': 'Person', name: String(novel.author).slice(0, 120) } } : {}),
        ...(novel.genre ? { genre: splitGenres(novel.genre).slice(0, 6) } : {}),
        ...(novel.has_epub ? { bookFormat: 'https://schema.org/EBook' } : {}),
        ...(image ? { image } : {}),
        ...(toLastmod(novel.updated_at) ? { dateModified: toLastmod(novel.updated_at) } : {}),
        ...(novel.rating_count > 0 ? {
          aggregateRating: {
            '@type': 'AggregateRating',
            ratingValue: Math.round((novel.rating_sum / novel.rating_count) * 10) / 10,
            ratingCount: novel.rating_count,
            bestRating: 5,
            worstRating: 1,
          },
        } : {}),
      };
      ldBlocks.unshift(jsonLdScript(book));
    } else {
      const article = {
        '@context': 'https://schema.org',
        '@type': 'Article',
        headline: `${chapterLabel} – ${name}`,
        url: canonical,
        inLanguage: 'vi',
        description,
        isPartOf: { '@type': 'Book', name, url: novelUrl },
        ...(novel.author ? { author: { '@type': 'Person', name: String(novel.author).slice(0, 120) } } : {}),
        image: image || `${origin}/og-banner.jpg`,
      };
      ldBlocks.unshift(jsonLdScript(article));
    }
    // ?ban=<code> khác bản mặc định → trang bản dịch phụ: noindex (tránh trùng
    // nội dung), canonical vẫn trỏ về URL bản mặc định ở trên (không kèm ?ban).
    const ban = url.searchParams.get('ban');
    const isAltEdition = ban !== null && ban !== '' && ban !== DEFAULT_EDITION_CODE;
    const ssrHtml = buildNovelSsrHtml({
      novel, slug, name, description, canonical, novelUrl, chapterParam, chapterLabel, image,
    });
    return rewriteSeoHtml(indexRes, {
      origin,
      pageTitle,
      description,
      canonical,
      ogType: chapterParam ? 'article' : 'book',
      image,
      robots: isAltEdition ? 'noindex, follow' : '',
      ldBlocks,
      ssrHtml,
    });
  } catch (err) {
    console.warn('SEO inject failed:', err && err.message ? err.message : err);
    return indexRes;
  }
}

// ── Router ────────────────────────────────────────────────────────────────────
async function handleApi(request, url, env, ctx) {
  const path = url.pathname;
  const method = request.method;

  // GET /api/proxy-cover?url=... — đặt TRƯỚC rate limit: ảnh bìa đã có trong
  // edge cache được trả ngay, không tính vào hạn mức 120 request/phút/IP (một
  // trang danh sách có thể kéo vài chục bìa cùng lúc). Chỉ khi MISS (phải tải
  // từ host nguồn) proxyCover mới tự kiểm tra rate limit lớp 'public'.
  if (path === '/api/proxy-cover' && method === 'GET') {
    return proxyCover(request, url, env, ctx);
  }
  // GET /api/covers/:slug — ảnh bìa lưu trực tiếp trên R2 (độc lập host ngoài, edge cache 30 ngày)
  const r2CoverMatch = path.match(/^\/api\/covers\/([^/]+)$/);
  if (r2CoverMatch && (method === 'GET' || method === 'HEAD')) {
    return serveR2Cover(request, url, env, ctx, r2CoverMatch[1]);
  }

  // GET /api/catalog/manifest + /api/catalog/index/:version — catalog snapshot
  // trên R2 (tools/build_catalog_snapshot.py). Trình duyệt tải 1 lần rồi tự
  // tìm kiếm/lọc/sắp xếp → 0 rows_read D1. Manifest có memo 5 phút/isolate;
  // index có tên theo hash nội dung → cache 1 năm, HIT không tính rate limit.
  if (path === '/api/catalog/manifest' && method === 'GET') {
    return catalogManifestResponse(env, ctx);
  }
  const catalogIndexMatch = path.match(/^\/api\/catalog\/index\/([^/]+)$/);
  if (catalogIndexMatch && method === 'GET') {
    return catalogIndexResponse(request, url, env, ctx, catalogIndexMatch[1]);
  }

  const isSync = ['/api/admin/sync-novel', '/api/admin/sync-rankings', '/api/sync/edition'].includes(path) && method === 'POST';
  // Chỉ phân loại sync sau khi xác minh key; header giả không được bypass.
  const verifiedSync = isSync && env.SYNC_KEY && timingSafeEqualStr(request.headers.get('x-sync-key') || '', env.SYNC_KEY);
  const isLogin = ['/api/auth/login','/api/user/login','/api/user/register','/api/user/google-login',
    '/api/user/password','/api/user/account','/api/user/link-google'].includes(path);
  const category = verifiedSync ? 'sync' : isLogin ? 'auth' : 'public';
  const binding = env[category === 'sync' ? 'SYNC_RATE_LIMITER' : category === 'auth' ? 'AUTH_RATE_LIMITER' : 'PUBLIC_RATE_LIMITER'];
  const key = category === 'sync' ? 'sync:authorized' : `${category}:${clientIp(request)}`;
  const maximum = category === 'sync' ? 30 : category === 'auth' ? 10 : 120;
  let permitted;
  try {
    permitted = binding ? (await binding.limit({key})).success : checkRateLimit(key,60_000,maximum);
    // Rate Limiting binding của Cloudflare tự nhận là "permissive, eventually
    // consistent" — xác nhận bằng test thật trên production (2026-09-17): 47
    // request sai mật khẩu liên tiếp không bị chặn dù limit đặt 10/60s. Cộng
    // thêm Map in-memory cho 'auth' là best-effort, KHÔNG phải giới hạn cứng:
    // Cloudflare có thể tạo isolate mới cho mỗi request (traffic thấp →
    // isolate nhàn rỗi bị thu hồi nhanh), lúc đó Map cũng "mới tinh" mỗi lần
    // y hệt hạn chế của binding. Giới hạn cứng thật sự cần bộ đếm dùng chung
    // ngoài isolate (Durable Object/D1 atomic increment) — chưa làm, out of
    // scope phiên này. Giữ lớp này vì "tốt hơn không có gì" khi isolate được
    // tái sử dụng (traffic cao/liên tục), không phải vì nó đảm bảo tuyệt đối.
    if (binding && permitted && category === 'auth') {
      permitted = checkRateLimit(key,60_000,maximum);
    }
  } catch {
    if (category !== 'public') return jsonResponse({error:'Rate limiter unavailable'},503);
    permitted = checkRateLimit(key,60_000,maximum);
  }
  if (!permitted) return jsonResponse({error:'Quá nhiều yêu cầu. Thử lại sau 1 phút.'},429,{'Retry-After':'60'});

  // Chống bypass edge cache bằng header Authorization giả (2026-11-30, sự cố
  // rows_read D1 chạm 87%): trước đây CHỈ CẦN có header là cachedJsonResponse
  // đọc thẳng D1 — ai cũng gửi được "Authorization: x" để ép mục lục chương
  // (hàng nghìn dòng), /api/stats, /api/novels/genres… quét D1 mỗi lượt. Giờ
  // GET công khai chỉ được bỏ qua cache khi token là session độc giả còn hạn
  // hoặc token admin thật; token sai → gỡ header, xử lý như khách (dùng cache).
  // 2026-12-22: token độc giả (u_…) đăng ký tự do không cần xác minh email →
  // trước đây giữ header cho MỌI GET công khai = bypass toàn bộ edge cache,
  // catalog 409 guard, trần OFFSET và SEARCH_RATE_LIMITER. Giờ token độc giả
  // chỉ được giữ ở số ít route thật sự cá nhân hoá theo user; chỉ admin thật
  // mới đọc thẳng D1 ở các GET công khai còn lại.
  if (method === 'GET' && request.headers.has('Authorization') && !isPrivateGetPath(path)) {
    const kind = await trustedAuthorizationKind(request, env);
    if (!kind || (kind === 'user' && !isUserPersonalizedGetPath(path))) {
      request = withoutAuthorization(request);
    }
  }

  const authMethods = {
    '/api/auth/login': 'POST',
    '/api/auth/logout': 'POST',
    '/api/auth/verify': 'GET',
  };
  if (Object.hasOwn(authMethods, path)) {
    if (method !== authMethods[path]) return jsonResponse({ error: 'Method not allowed' }, 405);
    return handleAdminAuth(request, url, env, path);
  }

  // POST /api/admin/sync-novel — high-speed batch sync endpoint
  if (path === '/api/admin/sync-novel' && method === 'POST') {
    return syncNovelBatch(env, request, ctx);
  }

  if (path === '/api/admin/sync-rankings' && method === 'POST') return syncRankings(env, request);

  // POST /api/sync/edition — đẩy 1 lô chương của bản dịch phụ (SYNC_KEY)
  if (path === '/api/sync/edition' && method === 'POST') return syncEdition(env, request, ctx);
  if (path === '/api/rankings' && method === 'GET') {
    return cachedJsonResponse(request, ctx, 3600, () => getRankings(env));
  }

  // GET /api/novels?q=&sort=&order=&genre=&status=&has_epub=&page=&limit=
  if (path === '/api/novels' && method === 'GET') {
    const params = normalizeNovelsParams(url.searchParams);
    const trusted = request.headers.has('Authorization'); // token giả đã bị gỡ ở trên
    // Trang quá sâu: OFFSET buộc D1 đọc qua mọi dòng bị bỏ → khách bị chặn,
    // admin (token thật) vẫn xuất được toàn bộ catalog.
    if (!trusted && novelsOffset(params) > NOVELS_PUBLIC_MAX_OFFSET) {
      return jsonResponse({ error: 'Trang quá sâu. Hãy lọc hoặc tìm kiếm để thu hẹp kết quả.' }, 400, { 'Cache-Control': 'no-store' });
    }
    // Có catalog snapshot → khách tìm kiếm/lọc thể loại/sort rating|title ở
    // trình duyệt (frontend/src/utils/catalog.js); D1 không phải quét ~28,5k
    // dòng cho bot nữa. Không có catalog (chưa tạo lần nào) → giữ đường cũ.
    const catalogManifest = trusted ? null : await loadCatalogManifest(env, ctx);
    if (catalogManifest && needsCatalogQuery(params)) {
      return jsonResponse({
        error: 'Tìm kiếm/lọc được xử lý trên catalog ở trình duyệt.',
        use_catalog: true,
        catalog: '/api/catalog/manifest',
      }, 409, { 'Cache-Control': 'no-store' });
    }
    // Chỉ lọc status/has_epub → tổng lấy từ manifest, khỏi COUNT(*) toàn bảng.
    const knownTotal = catalogTotalFor(catalogManifest, params);
    const { ttl, sMaxAge } = novelsCacheTtl(params);
    return cachedJsonResponse(request, ctx, ttl, async () => {
      // Chỉ chạy khi MISS edge cache. Tìm kiếm/lọc thể loại = LIKE quét toàn
      // bảng novels (+ COUNT) ≈ hàng chục nghìn rows_read mỗi lượt → giới hạn
      // riêng chặt hơn lớp 'public' để bot đổi từ khoá liên tục không đốt quota.
      if (!trusted && isExpensiveNovelsQuery(params) && !(await allowExpensiveQuery(request, env))) {
        return jsonResponse({ error: 'Bạn tìm kiếm quá nhanh. Thử lại sau 1 phút.' }, 429, { 'Retry-After': '60' });
      }
      return getNovels(env, params, ctx, { knownTotal });
    }, { sMaxAge, cacheSearch: params });
  }

  // GET /api/novels/genres — danh sách thể loại distinct
  if (path === '/api/novels/genres' && method === 'GET') {
    // DISTINCT genre quét toàn bảng novels → giữ ở edge 6 giờ (trình duyệt 1 giờ).
    // Có catalog → tính từ genres_raw của manifest (0 rows_read).
    return cachedJsonResponse(request, ctx, 3600, async () => {
      const manifest = await loadCatalogManifest(env, ctx);
      return Array.isArray(manifest?.genres_raw) ? genresResponse(manifest.genres_raw) : getGenres(env);
    }, { sMaxAge: 21600 });
  }

  // GET /api/stats — tổng số truyện/chương/thuật ngữ, tính bằng SQL aggregate
  // ở server thay vì client tự tải toàn bộ catalog rồi cộng dồn (HomePage cũ).
  if (path === '/api/stats' && method === 'GET') {
    // Aggregate quét toàn bảng novels → edge giữ 1 giờ (trình duyệt 5 phút).
    // Khách: số liệu chụp sẵn trong catalog manifest (0 rows_read); admin
    // (token thật) vẫn tính trực tiếp từ D1 để thấy số mới nhất.
    return cachedJsonResponse(request, ctx, 300, async () => {
      if (!request.headers.has('Authorization')) {
        const stats = catalogStats(await loadCatalogManifest(env, ctx));
        if (stats) return jsonResponse(stats, 200, { 'Cache-Control': 'public, max-age=300, s-maxage=300' });
      }
      return getStats(env, ctx);
    }, { sMaxAge: 3600 });
  }

  // GET /api/updates — "Nhật ký cập nhật" công khai: chương mới đăng trong
  // UPDATES_WINDOW_DAYS ngày, gom theo (truyện, ngày giờ VN). Không có query
  // (cache key bỏ query) → mọi khách dùng chung 1 bản edge cache 5 phút.
  if (path === '/api/updates' && method === 'GET') {
    return cachedJsonResponse(request, ctx, 300, () => getUpdatesFeed(env), { sMaxAge: 600 });
  }

  // GET /api/server-info
  if (path === '/api/server-info' && method === 'GET') {
    return jsonResponse({ server_start: new Date().toISOString(), mode: 'cloudflare' });
  }

  // GET /api/version — đối chiếu commit & deployment đang chạy trên Worker
  if (path === '/api/version' && method === 'GET') {
    return jsonResponse(getVersionInfo(env), 200, { 'Cache-Control': 'no-store' });
  }

  // GET /api/debug/chapter/:slug/:num — kiểm tra D1 + R2 cho 1 chapter cụ thể
  // Chỉ admin: lộ r2_key + preview nội dung nội bộ, không để khách xem được.
  const debugMatch = path.match(/^\/api\/debug\/chapter\/([^/]+)\/(\d+)$/);
  if (debugMatch && method === 'GET') {
    if (!(await isAdminRequest(request, env))) {
      return jsonResponse({ error: 'Unauthorized' }, 401);
    }
    const [, dSlug, dNum] = debugMatch;
    const row = await env.DB.prepare(
      `SELECT filename, r2_key, chapter_number FROM chapters
       WHERE novel_slug = ? AND chapter_number = ? LIMIT 1`
    ).bind(dSlug, parseInt(dNum)).first();
    if (!row) return jsonResponse({ step: 'D1', error: 'NOT FOUND in D1', slug: dSlug, chapter_number: parseInt(dNum) }, 404);
    const obj = await env.CHAPTERS.get(row.r2_key);
    if (!obj) return jsonResponse({ step: 'R2', error: 'NOT FOUND in R2', r2_key: row.r2_key, filename: row.filename }, 404);
    const preview = (await obj.text()).slice(0, 200);
    return jsonResponse({ step: 'OK', filename: row.filename, r2_key: row.r2_key, preview });
  }

  // GET /api/novels/:slug
  const novelMatch = path.match(/^\/api\/novels\/([^/]+)$/);
  if (novelMatch && method === 'GET') {
    // Chi tiết truyện đếm lại toàn bộ chương của truyện mỗi lần MISS → edge 15
    // phút; sync/takedown vẫn purge key này (colo hiện tại) nên chương mới hiện sớm.
    return cachedJsonResponse(request, ctx, 300, () => getNovel(env, novelMatch[1], request, ctx), { sMaxAge: 900 });
  }

  // GET|HEAD /api/novels/:slug/epub — tải EPUB đã build (hỗ trợ HTTP Range 206 cho trình đọc stream từng chương).
  // Tải nguyên cuốn hoặc lát > 512 KB dùng hạn mức EPUB chặt; HEAD / Range nhỏ ≤ 512 KB dùng hạn mức đọc chương.
  const epubMatch = path.match(/^\/api\/novels\/([^/]+)\/epub$/);
  if (epubMatch && (method === 'GET' || method === 'HEAD')) {
    const isBoundedRange = method === 'HEAD' || isSmallEpubRangeHeader(request.headers.get('Range'));
    const allowed = isBoundedRange
      ? await allowChapterReadRequest(request, env)
      : await allowEpubRequest(request, env);
    if (!allowed) {
      return jsonResponse(
        { error: 'Bạn đang tải EPUB quá nhanh, vui lòng thử lại sau ít phút.' },
        429,
        { 'Retry-After': '60', 'Cache-Control': 'no-store' },
      );
    }
    return getEpub(env, epubMatch[1], ctx, request);
  }

  // POST /api/novels/:slug/read-start — xin token lượt đọc (không ghi D1)
  const readStartMatch = path.match(/^\/api\/novels\/([^/]+)\/read-start$/);
  if (readStartMatch && method === 'POST') {
    return readStart(env, readStartMatch[1], request);
  }

  // POST /api/novels/:slug/view — báo lượt đọc thật (token ≥ 30 giây)
  const viewMatch = path.match(/^\/api\/novels\/([^/]+)\/view$/);
  if (viewMatch && method === 'POST') {
    return trackView(env, viewMatch[1], request);
  }

  // GET /api/rankings/views?period=day|week|month&limit= — BXH lượt đọc theo kỳ
  if (path === '/api/rankings/views' && method === 'GET') {
    return cachedJsonResponse(request, ctx, 300, () => getViewRankings(env, url), { sMaxAge: 900, cacheParams: ['period', 'limit'] });
  }

  // GET /api/novels/:slug/names — chỉ mục vi → zh từ glossary (hộp sửa name tra chữ Hán)
  const namesMatch = path.match(/^\/api\/novels\/([^/]+)\/names$/);
  if (namesMatch && method === 'GET') {
    return cachedJsonResponse(request, ctx, 600, () => getPublicNames(env, namesMatch[1]), { sMaxAge: 3600 });
  }

  // GET /api/novels/:slug/replacements — quy tắc sửa name công khai đã duyệt
  const replacementsMatch = path.match(/^\/api\/novels\/([^/]+)\/replacements$/);
  if (replacementsMatch && method === 'GET') {
    return cachedJsonResponse(request, ctx, 300, () => getPublicReplacements(env, replacementsMatch[1]), { sMaxAge: 1800 });
  }

  // POST /api/novels/:slug/glossary-suggestions — người đọc góp ý name
  const suggestMatch = path.match(/^\/api\/novels\/([^/]+)\/glossary-suggestions$/);
  if (suggestMatch && method === 'POST') {
    return glossarySuggestionCreate(request, env, suggestMatch[1]);
  }
  if (path === '/api/user/glossary-suggestions' && method === 'GET') {
    return glossarySuggestionsMine(request, env);
  }
  if (path === '/api/admin/glossary-suggestions' && method === 'GET') {
    return adminGlossarySuggestionsList(request, env, url);
  }
  const suggestReviewMatch = path.match(/^\/api\/admin\/glossary-suggestions\/(\d+)\/review$/);
  if (suggestReviewMatch && method === 'POST') {
    return adminGlossarySuggestionReview(request, env, parseInt(suggestReviewMatch[1], 10));
  }

  // GET /api/admin/editions?slug= — admin xem mọi bản dịch phụ (cả bản đang ẩn)
  if (path === '/api/admin/editions' && method === 'GET') {
    return adminEditionsList(request, env, url);
  }
  // GET /api/admin/user-stats — thống kê người dùng đăng nhập (chỉ đọc, không cache)
  if (path === '/api/admin/user-stats' && method === 'GET') {
    return adminUserStats(request, env);
  }
  // POST /api/admin/novels/:slug/editions/:code — admin ẩn/hiện 1 bản dịch phụ
  const adminEditionMatch = path.match(/^\/api\/admin\/novels\/([^/]+)\/editions\/([^/]+)$/);
  if (adminEditionMatch && method === 'POST') {
    return adminEditionSetPublished(request, env, ctx, adminEditionMatch[1], adminEditionMatch[2]);
  }

  // GET/PUT /api/user/prefs — cài đặt Reader + quy tắc thay thế cá nhân
  if (path === '/api/user/prefs' && method === 'GET') return userPrefsGet(request, env);
  if (path === '/api/user/prefs' && method === 'PUT') return userPrefsPut(request, env);

  // POST /api/novels/:slug/rate — đánh giá truyện (1-5 sao)
  const rateMatch = path.match(/^\/api\/novels\/([^/]+)\/rate$/);
  if (rateMatch && method === 'POST') {
    return rateNovel(env, rateMatch[1], request);
  }

  // GET /api/novels/:slug/synopsis — lazy load full synopsis
  const synopsisMatch = path.match(/^\/api\/novels\/([^/]+)\/synopsis$/);
  if (synopsisMatch && method === 'GET') {
    // 1 dòng D1 + 1 object R2 mỗi lượt → cache (takedown đã purge key này).
    return cachedJsonResponse(request, ctx, 600, () => getSynopsis(env, synopsisMatch[1]), { sMaxAge: 3600 });
  }

  // ── Bản dịch phụ (migration 016). Đặt TRƯỚC route chương cũ cho rõ ràng —
  // hai nhóm không thể nuốt nhầm nhau: regex cũ `^/api/novels/([^/]+)/chapters/(.+)$`
  // bắt buộc đoạn thứ 4 là "chapters" (ở đây là "editions") và ngược lại.
  // GET /api/novels/:slug/editions
  const editionsMatch = path.match(/^\/api\/novels\/([^/]+)\/editions$/);
  if (editionsMatch && method === 'GET') {
    return cachedJsonResponse(request, ctx, 600, () => getEditions(env, editionsMatch[1]), { sMaxAge: 1800 });
  }
  // GET /api/novels/:slug/editions/:code/chapters
  const editionChaptersMatch = path.match(/^\/api\/novels\/([^/]+)\/editions\/([^/]+)\/chapters$/);
  if (editionChaptersMatch && method === 'GET') {
    return cachedJsonResponse(request, ctx, 600,
      () => getEditionChapters(env, editionChaptersMatch[1], editionChaptersMatch[2]), { sMaxAge: 1800 });
  }
  // GET /api/novels/:slug/editions/:code/chapters/:id — chi phí như route chương
  // cũ: NGOÀI cache chỉ kiểm novels.published (1 dòng theo PK) → takedown truyện
  // có hiệu lực ngay kể cả khi edge còn giữ bản cache. Kiểm editions.published
  // nằm TRONG loader được cache (memo isolate 60 giây, xem resolveEditionMemo);
  // ẩn bản dịch qua POST /api/sync/edition purge mục lục + các chương của bản
  // đó (colo hiện tại) và xoá memo. Nội dung: trình duyệt 5 phút, edge 1 giờ.
  const editionChapterMatch = path.match(/^\/api\/novels\/([^/]+)\/editions\/([^/]+)\/chapters\/(.+)$/);
  if (editionChapterMatch && method === 'GET') {
    if (!(await allowChapterReadRequest(request, env))) {
      return jsonResponse(
        { error: 'Quá nhiều lượt đọc chương trong thời gian ngắn, vui lòng thử lại sau.' },
        429,
        { 'Retry-After': '60', 'Cache-Control': 'no-store' },
      );
    }
    const [, edSlug, edCode, rawId] = editionChapterMatch;
    let identifier;
    try { identifier = decodeURIComponent(rawId); }
    catch { return jsonResponse({ error: 'Chapter content not found' }, 404); }
    if (!SLUG_RE.test(edSlug) || !isEditionCode(edCode)) {
      return jsonResponse({ error: 'Chapter content not found', identifier }, 404, { 'Cache-Control': 'no-store' });
    }
    const pubRow = await env.DB.prepare(`SELECT published FROM novels WHERE slug = ?`).bind(edSlug).first();
    if (!pubRow || !pubRow.published) {
      return jsonResponse({ error: 'Chapter content not found', identifier }, 404, { 'Cache-Control': 'no-store' });
    }
    return cachedJsonResponse(request, ctx, 300, async () => {
      const ed = await resolveEditionMemo(env, edSlug, edCode);
      if (!ed || !ed.published) return jsonResponse({ error: 'Chapter content not found', identifier }, 404);
      return getEditionChapterContent(env, ed.id, identifier);
    }, { sMaxAge: 3600 });
  }

  // GET /api/novels/:slug/chapters
  const chaptersMatch = path.match(/^\/api\/novels\/([^/]+)\/chapters$/);
  if (chaptersMatch && method === 'GET') {
    // Mục lục đọc MỌI dòng chương của truyện (truyện dài = hàng nghìn dòng D1)
    // + 1 object R2 mỗi lần MISS → edge 30 phút. Sync chương mới purge key này.
    return cachedJsonResponse(request, ctx, 600, () => getChapters(env, chaptersMatch[1], ctx), { sMaxAge: 1800 });
  }

  // GET /api/novels/:slug/chapters/:filename
  // Kiểm tra published TRƯỚC edge cache (1 dòng D1 theo PK, rất rẻ) để truyện
  // bị takedown hết đọc được NGAY, kể cả khi colo nào đó còn giữ bản cache.
  // Nội dung chương: trình duyệt 5 phút, edge 1 giờ. Chương MỚI không bị ảnh
  // hưởng (404 không bao giờ được cache); chương sửa lại được purge best-effort
  // trong syncNovelBatch (chỉ colo hiện tại) — colo khác cũ tối đa 1 giờ.
  const chapterMatch = path.match(/^\/api\/novels\/([^/]+)\/chapters\/(.+)$/);
  if (chapterMatch && method === 'GET') {
    if (!(await allowChapterReadRequest(request, env))) {
      return jsonResponse(
        { error: 'Quá nhiều lượt đọc chương trong thời gian ngắn, vui lòng thử lại sau.' },
        429,
        { 'Retry-After': '60', 'Cache-Control': 'no-store' },
      );
    }
    const chSlug = chapterMatch[1];
    let identifier;
    try { identifier = decodeURIComponent(chapterMatch[2]); }
    catch { return jsonResponse({ error: 'Chapter content not found' }, 404); }
    if (!SLUG_RE.test(chSlug)) return jsonResponse({ error: 'Chapter content not found', identifier, slug: chSlug }, 404);
    const pubRow = await env.DB.prepare(`SELECT published FROM novels WHERE slug = ?`).bind(chSlug).first();
    if (pubRow && !pubRow.published) {
      return jsonResponse({ error: 'Chapter content not found', identifier, slug: chSlug }, 404, { 'Cache-Control': 'no-store' });
    }
    return cachedJsonResponse(request, ctx, 300,
      () => getChapterContent(env, chSlug, identifier, ctx, { publishedChecked: true }),
      { sMaxAge: 3600 });
  }

  // POST /api/novels/:slug/glossary
  const glossaryMatch = path.match(/^\/api\/novels\/([^/]+)\/glossary$/);
  if (glossaryMatch && method === 'POST') {
    return updateGlossary(env, glossaryMatch[1], request);
  }



  // GET /api/novels/:slug/health
  // Chỉ admin (HealthPanel trong /basaadmin): quét mọi dòng chương + 1 R2 GET
  // mỗi lượt, không cache → không để công khai (D1 quota + lộ truyện đã gỡ).
  const healthMatch = path.match(/^\/api\/novels\/([^/]+)\/health$/);
  if (healthMatch && method === 'GET') {
    if (!(await isAdminRequest(request, env))) return jsonResponse({ error: 'Unauthorized' }, 401, { 'Cache-Control': 'no-store' });
    if (!SLUG_RE.test(healthMatch[1])) return jsonResponse({ error: 'Novel not found' }, 404);
    return getHealth(env, healthMatch[1]);
  }

  // ── User account routes (roadmap 3.1–3.4) ───────────────────────────
  // Đặt TRƯỚC block proxy. Lưu ý: /api/user/* vốn không match proxy
  // (proxy chỉ bắt /translate, /tools, /api/logs) nhưng để đây cho rõ ràng.

  // POST /api/user/register | login | logout
  if (path === '/api/user/register' && method === 'POST') {
    return userRegister(request, env);
  }
  if (path === '/api/user/login' && method === 'POST') {
    return userLogin(request, env);
  }
  if (path === '/api/user/google-login' && method === 'POST') {
    return userGoogleLogin(request, env);
  }
  if (path === '/api/user/logout' && method === 'POST') {
    return userLogout(request, env);
  }

  // GET /api/user/me — thông tin tài khoản (kèm phương thức đăng nhập đã liên kết)
  if (path === '/api/user/me' && method === 'GET') return userMe(request, env);

  // Đăng nhập Google an toàn + quản lý tài khoản (plans/KE_HOACH_TRIEN_KHAI_DANG_NHAP_2026-11-27.md)
  if (path === '/api/user/google-nonce' && method === 'GET') return userGoogleNonce(env);
  if (path === '/api/user/sessions' && method === 'GET') return userSessionsList(request, env);
  const sessionDelMatch = path.match(/^\/api\/user\/sessions\/([0-9a-f]{12})$/);
  if (sessionDelMatch && method === 'DELETE') return userSessionRevoke(request, env, sessionDelMatch[1]);
  if (path === '/api/user/logout-all' && method === 'POST') return userLogoutAll(request, env);
  if (path === '/api/user/password' && method === 'POST') return userSetPassword(request, env);
  if (path === '/api/user/link-google' && method === 'POST') return userLinkGoogle(request, env);
  if (path === '/api/user/account' && method === 'DELETE') return userDeleteAccount(request, env);

  // GET /api/user/bookmarks
  if (path === '/api/user/bookmarks' && method === 'GET') {
    return userBookmarksList(request, env);
  }

  // PUT/DELETE /api/user/bookmarks/:slug
  const bookmarkMatch = path.match(/^\/api\/user\/bookmarks\/([^/]+)$/);
  if (bookmarkMatch && (method === 'PUT' || method === 'DELETE')) {
    return userBookmarkModify(request, env, bookmarkMatch[1], method);
  }

  // GET /api/user/progress
  // Lịch sử đọc đồng bộ theo tài khoản (plans/KE_HOACH_DONG_BO_LICH_SU_DOC_2026-11-27.md)
  if (path === '/api/user/history' && method === 'GET') return userHistoryList(request, env, url);
  if (path === '/api/user/history/sync' && method === 'GET') return userHistorySync(request, env, url);
  const historyFinishMatch = path.match(/^\/api\/user\/history\/([^/]+)\/finish$/);
  if (historyFinishMatch && method === 'POST') return userHistoryFinish(request, env, historyFinishMatch[1]);
  const historyItemMatch = path.match(/^\/api\/user\/history\/([^/]+)$/);
  if (historyItemMatch && method === 'DELETE' && historyItemMatch[1] !== 'sync') {
    return userHistoryRemove(request, env, historyItemMatch[1], url);
  }
  const readChaptersMatch = path.match(/^\/api\/user\/read-chapters\/([^/]+)$/);
  if (readChaptersMatch && method === 'GET') return userReadChaptersGet(request, env, readChaptersMatch[1]);
  if (readChaptersMatch && method === 'PUT') return userReadChaptersPut(request, env, readChaptersMatch[1]);

  if (path === '/api/user/progress' && method === 'GET') {
    return userProgressList(request, env);
  }

  // PUT /api/user/progress/:slug
  const progressMatch = path.match(/^\/api\/user\/progress\/([^/]+)$/);
  if (progressMatch && method === 'PUT') {
    return userProgressUpdate(request, env, progressMatch[1]);
  }

  // GET/POST /api/novels/:slug/comments
  const commentsMatch = path.match(/^\/api\/novels\/([^/]+)\/comments$/);
  if (commentsMatch && method === 'GET') {
    // Khách (không Authorization) dùng chung bản cache 60 giây theo ?chapter=;
    // người đã đăng nhập luôn BYPASS nên thấy ngay bình luận & trạng thái like.
    return cachedJsonResponse(request, ctx, 60, () => commentsList(env, commentsMatch[1], url, request), { cacheParams: ['chapter'] });
  }
  if (commentsMatch && method === 'POST') {
    return commentCreate(request, env, commentsMatch[1]);
  }

  // GET /api/comments/recent?limit=5 — bình luận mới nhất toàn site (trang chủ)
  if (path === '/api/comments/recent' && method === 'GET') {
    return cachedJsonResponse(request, ctx, 120, () => recentComments(env, url), { sMaxAge: 300, cacheParams: ['limit'] });
  }

  // DELETE /api/comments/:id
  const commentDelMatch = path.match(/^\/api\/comments\/(\d+)$/);
  if (commentDelMatch && method === 'DELETE') {
    return commentDelete(request, env, parseInt(commentDelMatch[1]));
  }
  // POST /api/comments/:id/like | /report (Migration 021)
  const commentActionMatch = path.match(/^\/api\/comments\/(\d+)\/(like|report)$/);
  if (commentActionMatch && method === 'POST') {
    const cid = parseInt(commentActionMatch[1]);
    return commentActionMatch[2] === 'like'
      ? commentLikeToggle(request, env, cid)
      : commentReportCreate(request, env, cid);
  }
  // POST /api/admin/comments/:id/pin | /hide
  const adminCommentActionMatch = path.match(/^\/api\/admin\/comments\/(\d+)\/(pin|hide)$/);
  if (adminCommentActionMatch && method === 'POST') {
    const cid = parseInt(adminCommentActionMatch[1]);
    return adminCommentActionMatch[2] === 'pin'
      ? adminCommentPinToggle(request, env, cid)
      : adminCommentHide(request, env, cid);
  }
  // GET /api/admin/comment-reports
  if (path === '/api/admin/comment-reports' && method === 'GET') {
    return adminCommentReportsList(request, env, url);
  }
  // POST /api/admin/comment-reports/:id/resolve
  const adminReportResolveMatch = path.match(/^\/api\/admin\/comment-reports\/(\d+)\/resolve$/);
  if (adminReportResolveMatch && method === 'POST') {
    return adminCommentReportResolve(request, env, parseInt(adminReportResolveMatch[1]));
  }

  // ── Request Novel — độc giả gợi ý truyện muốn dịch, hàng đợi công khai + vote ─────
  // POST /api/novel-requests
  if (path === '/api/novel-requests' && method === 'POST') {
    return novelRequestCreate(request, env);
  }
  // GET /api/novel-requests/public?sort=votes|recent (Migration 022)
  if (path === '/api/novel-requests/public' && method === 'GET') {
    return cachedJsonResponse(request, ctx, 60, () => novelRequestsPublic(request, env, url), { sMaxAge: 180, cacheParams: ['sort'] });
  }
  // POST /api/novel-requests/:id/vote
  const novelReqVoteMatch = path.match(/^\/api\/novel-requests\/(\d+)\/vote$/);
  if (novelReqVoteMatch && method === 'POST') {
    return novelRequestVoteToggle(request, env, parseInt(novelReqVoteMatch[1]));
  }
  // GET /api/novel-requests/mine
  if (path === '/api/novel-requests/mine' && method === 'GET') {
    return novelRequestsMine(request, env);
  }
  // GET /api/admin/novel-requests?status=
  if (path === '/api/admin/novel-requests' && method === 'GET') {
    return adminNovelRequestsList(request, env, url);
  }
  // POST /api/admin/novel-requests/:id/review
  const novelReqReviewMatch = path.match(/^\/api\/admin\/novel-requests\/(\d+)\/review$/);
  if (novelReqReviewMatch && method === 'POST') {
    return adminNovelRequestReview(request, env, parseInt(novelReqReviewMatch[1]));
  }

  // F03: POST /api/admin/novels/:slug/takedown | /restore
  const takedownMatch = path.match(/^\/api\/admin\/novels\/([^/]+)\/(takedown|restore)$/);
  if (takedownMatch && method === 'POST') {
    return adminTakedownRestore(request, env, takedownMatch[1], takedownMatch[2]);
  }

  // GET /api/config — cấu hình public cho frontend (vd kênh liên hệ takedown)
  if (path === '/api/config' && method === 'GET') {
    return jsonResponse({ contact_email: env.CONTACT_EMAIL || '' });
  }

  // POST /api/feedback — gửi phản hồi/góp ý của độc giả về CONTACT_EMAIL
  if (path === '/api/feedback' && method === 'POST') {
    return submitFeedback(request, env);
  }

  // ── Proxy translate jobs → Python backend (nếu có BACKEND_URL) ──────
  if (isBackendProxyPath(path)) {
    return proxyToBackend(request, url, env);
  }

  // Không echo lại path/method (tránh phản chiếu input người dùng vào response).
  return jsonResponse({ error: 'Not found' }, 404);
}

// Route do Python backend phục vụ (routers/translate.py, routers/tools.py,
// logs, admin_usage). So khớp CHÍNH XÁC theo prefix/pattern thay vì
// path.includes('/translate') (bản cũ forward cả path lạ chứa chuỗi đó).
const BACKEND_PROXY_PATTERNS = [
  /^\/api\/translate(?:\/|$)/,                        // /api/translate/active
  /^\/api\/translate-quick$/,
  /^\/api\/tools(?:\/|$)/,
  /^\/api\/novels\/[^/]+\/translate(?:\/(?:status|stop))?$/,
  /^\/api\/novels\/[^/]+\/tools\/[^/]+$/,
  /^\/api\/logs$/,
  /^\/api\/admin\/sync-usage$/,
];

function isBackendProxyPath(path) {
  return BACKEND_PROXY_PATTERNS.some(re => re.test(path));
}

// ── Handlers ──────────────────────────────────────────────────────────────────

// Chặn scheme không phải http/https và các host trỏ vào mạng nội bộ/loopback/
// link-local (bao gồm 169.254.169.254 — địa chỉ metadata cloud hay bị lợi dụng
// SSRF). Không giải quyết được DNS rebinding (Workers không cho kiểm soát IP
// kết nối thật của fetch), nhưng chặn được phần lớn payload SSRF phổ biến.
function isSafeCoverUrl(targetUrl) {
  let u;
  try {
    u = new URL(targetUrl);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host === '0.0.0.0' || host === '::1' || host === '') return false;
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const a = parseInt(ipv4[1], 10);
    const b = parseInt(ipv4[2], 10);
    if (a === 127) return false;                     // loopback
    if (a === 10) return false;                       // private
    if (a === 172 && b >= 16 && b <= 31) return false; // private
    if (a === 192 && b === 168) return false;          // private
    if (a === 169 && b === 254) return false;          // link-local / metadata
    if (a === 0) return false;                         // "this network"
  }
  return true;
}

// A01: Chỉ cho phép raster image thật (không SVG/HTML/JSON) và giới hạn kích
// thước để tránh XSS chủ động (SVG có thể chứa <script>, trình duyệt thực thi
// khi mở trực tiếp URL proxy) và DoS bộ nhớ Worker khi ảnh quá lớn.
const COVER_ALLOWED_MIME = new Set([
  'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif',
]);
const COVER_MAX_BYTES = 8 * 1024 * 1024; // 8 MiB

// Magic-byte sniffing: server nguồn có thể khai Content-Type sai (hoặc bị
// tấn công MIME confusion), nên xác thực bằng chữ ký byte thật thay vì chỉ
// tin header. Không nhận diện được => coi là không hợp lệ (fail closed).
function sniffImageMime(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return 'image/gif';
  }
  if (bytes.length >= 12 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return 'image/webp';
  }
  if (bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    return 'image/avif';
  }
  return null;
}

// Ảnh bìa hầu như không đổi → giữ 30 ngày ở trình duyệt lẫn edge. Trước đây
// response chỉ có header s-maxage nhưng KHÔNG ghi vào Cache API, nên edge không
// hề cache: mỗi lượt xem bìa là 1 lần Worker tải lại ảnh từ host nguồn.
const COVER_TTL_S = 30 * 24 * 3600;

async function serveR2Cover(request, url, env, ctx, rawSlug) {
  const slug = String(rawSlug || '').replace(/\.(?:webp|jpe?g|png)$/i, '');
  if (!SLUG_RE.test(slug)) return new Response('Slug không hợp lệ', { status: 400 });
  const isHead = request.method === 'HEAD';
  const finish = (res, cacheStatus) => {
    const out = new Response(isHead ? null : res.body, res);
    if (cacheStatus) out.headers.set('X-Worker-Cache', cacheStatus);
    return out;
  };
  const cache = globalThis.caches?.default;
  const cacheKey = new Request(`${url.origin}/api/covers/${slug}`, { method: 'GET' });
  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) return finish(hit, 'HIT');
    } catch { /* bỏ qua lỗi cache */ }
  }
  if (!(await allowPublicRequest(request, env))) {
    return new Response('Too many requests', {
      status: 429,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '60', 'Cache-Control': 'no-store' },
    });
  }
  if (!env.CHAPTERS) return new Response('Cover not found', { status: 404 });
  const candidates = [
    [`covers/${slug}.webp`, 'image/webp'],
    [`covers/${slug}.jpg`, 'image/jpeg'],
    [`covers/${slug}.png`, 'image/png'],
  ];
  for (const [key, fallbackMime] of candidates) {
    const obj = await env.CHAPTERS.get(key);
    if (!obj) continue;
    const contentType = obj.httpMetadata?.contentType || fallbackMime;
    const headers = new Headers();
    headers.set('Content-Type', contentType);
    if (obj.size) headers.set('Content-Length', String(obj.size));
    headers.set('Access-Control-Allow-Origin', '*');
    headers.set('Cache-Control', `public, max-age=${COVER_TTL_S}, s-maxage=${COVER_TTL_S}`);
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('Content-Disposition', 'inline');
    const response = new Response(obj.body, { status: 200, headers });
    if (cache) {
      const put = cache.put(cacheKey, response.clone()).catch(() => {});
      if (ctx?.waitUntil) ctx.waitUntil(put);
    }
    return finish(response, 'MISS');
  }
  return new Response('Cover not found', {
    status: 404,
    headers: { 'Cache-Control': 'public, max-age=300' },
  });
}

async function proxyCover(request, url, env, ctx) {
  const targetUrl = url.searchParams.get('url');
  if (!targetUrl) return new Response('Missing url', { status: 400 });
  if (!isSafeCoverUrl(targetUrl)) return new Response('URL không hợp lệ', { status: 400 });

  // Cache key chỉ gồm tham số `url` (bỏ tham số rác) → không tạo được vô hạn key.
  const cache = globalThis.caches?.default;
  const cacheKey = new Request(`${url.origin}/api/proxy-cover?url=${encodeURIComponent(targetUrl)}`, { method: 'GET' });
  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) {
        const out = new Response(hit.body, hit);
        out.headers.set('X-Worker-Cache', 'HIT');
        return out;
      }
    } catch { /* cache lỗi → tải mới */ }
  }
  // MISS mới tốn subrequest ra host nguồn → mới phải qua rate limit.
  if (!(await allowPublicRequest(request, env))) {
    return new Response('Too many requests', {
      status: 429,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '60', 'Cache-Control': 'no-store' },
    });
  }
  try {
    // Tránh giả lập User-Agent Chrome cũ vì dễ dính Cloudflare Managed Challenge (403)
    // trên host ảnh nguồn (vd vip.audiotruyenfull.org). Chỉ gửi kèm Referer khi gặp 403.
    let imgRes = await fetch(targetUrl, {
      headers: { 'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8' },
      signal: AbortSignal.timeout(UPSTREAM_COVER_TIMEOUT_MS),
    });
    if (imgRes.status === 403) {
      imgRes = await fetch(targetUrl, {
        headers: {
          'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          'Referer': 'https://audiotruyenfull.org/',
        },
        signal: AbortSignal.timeout(UPSTREAM_COVER_TIMEOUT_MS),
      });
    }
    if (!imgRes.ok || !imgRes.body) {
      return new Response('Cover fetch failed', { status: 502 });
    }
    const declaredLength = parseInt(imgRes.headers.get('Content-Length') || '0', 10);
    if (declaredLength > COVER_MAX_BYTES) {
      return new Response('Ảnh vượt giới hạn kích thước', { status: 502 });
    }

    // Đọc toàn bộ body có giới hạn byte cứng (không tin Content-Length khai báo).
    const reader = imgRes.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > COVER_MAX_BYTES) {
        reader.cancel().catch(() => {});
        return new Response('Ảnh vượt giới hạn kích thước', { status: 502 });
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }

    const sniffed = sniffImageMime(bytes);
    if (!sniffed || !COVER_ALLOWED_MIME.has(sniffed)) {
      return new Response('Định dạng ảnh không được hỗ trợ', { status: 415 });
    }

    const headers = new Headers();
    headers.set('Content-Type', sniffed);
    headers.set('Content-Length', String(bytes.byteLength));
    headers.set('Access-Control-Allow-Origin', '*');
    headers.set('Cache-Control', `public, max-age=${COVER_TTL_S}, s-maxage=${COVER_TTL_S}`);
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('Content-Disposition', 'inline');
    const response = new Response(bytes, { status: 200, headers });
    if (cache) {
      const put = cache.put(cacheKey, response.clone()).catch(err => {
        console.warn('Cover cache put failed:', err && err.message ? err.message : err);
      });
      if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(put); else await put;
    }
    response.headers.set('X-Worker-Cache', cache ? 'MISS' : 'UNAVAILABLE');
    return response;
  } catch (err) {
    if (isUpstreamTimeoutError(err)) {
      return new Response('Cover fetch timeout', { status: 504 });
    }
  }
  return new Response('Cover fetch failed', { status: 502 });
}

// BUG ĐÃ SỬA (2026-08-13): trước đây getNovels() trả `chapter_count` = thẳng
// `n.total_chapters` — cột này là số chương THẤY TRÊN NGUỒN lúc scrape/discover
// (ghi bởi migrate_to_cloudflare.py từ novel.json["total_chapters"]), KHÔNG
// phải số chương ĐÃ THỰC SỰ đồng bộ lên D1/R2. Vì mọi nơi khác (getChapters(),
// getChapterContent(), và toàn bộ frontend — xem AllNovelsSection.jsx,
// NovelTable.jsx...) đều coi `chapter_count` là "số chương đọc được thật" và
// `total_chapters` là "tổng số chương nguồn" (2 khái niệm khác nhau, dùng để
// tính "45/120 chương" hay badge FULL), việc gán chapter_count=total_chapters
// khiến: (1) nút "Đọc truyện" hiện ra dù truyện chưa migrate xong/chưa có
// chương nào trong D1 → bấm vào không tải được gì; (2) mọi truyện có
// total_chapters>0 đều bị tính nhầm là "FULL/hoàn thành" trên trang chủ dù
// chưa dịch xong. Sửa bằng cách đếm THẬT số dòng trong bảng `chapters` (nguồn
// dữ liệu chính mà getChapters() đọc), khớp với getNovel() (trang chi tiết)
// vốn đã tính đúng qua catalog.json. idx_chapters_novel (schema.sql) đảm bảo
// subquery này dùng index, không quét toàn bảng.
// TTL edge cho GET /api/novels theo CHI PHÍ của truy vấn (rows_read D1 mỗi lần MISS):
// - slugs=...           : tra theo khoá chính, rẻ → 2 phút.
// - sort chapter_count: trước migration 014 là quét cả bảng novels + subquery
//   đếm chương cho TỪNG truyện (truy vấn đắt nhất); sau migration dùng index
//   idx_novels_published_chapters. Thứ hạng đổi rất chậm → giữ edge 1 giờ.
// - sort rating / title: không có index → quét + sắp cả bảng novels → edge 30 phút.
// - có q/genre/status/has_epub: lọc LIKE/không index → edge 10 phút.
// - mặc định (updated_at/views, có index): edge 5 phút.
const NOVELS_EXPENSIVE_SORTS = new Set(['rating', 'title']);
// ── Chống lạm dụng rows_read ở /api/novels (2026-11-30) ─────────────────────
const NOVELS_QUERY_MAX_LEN = 60;
const NOVELS_GENRE_MAX_LEN = 40;
// 4.800 dòng ≈ 100 trang × 48: đủ cho cuộn vô hạn ở trang chủ/Kho EPUB.
const NOVELS_PUBLIC_MAX_OFFSET = 4800;
const EXPENSIVE_QUERY_PER_MIN = 20;

function normalizeSearchText(value, max) {
  return String(value || '').normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase().slice(0, max).trim();
}

// Trả URLSearchParams mới: chỉ giữ tham số getNovels đọc, giá trị đã chuẩn hoá.
// getNovels và cache key dùng CHUNG bộ này nên hai nơi không thể lệch nhau.
function normalizeNovelsParams(raw) {
  const out = new URLSearchParams();
  const q = normalizeSearchText(raw.get('q'), NOVELS_QUERY_MAX_LEN);
  if (q) out.set('q', q);
  const genre = String(raw.get('genre') || '').trim().replace(/\s+/g, ' ').slice(0, NOVELS_GENRE_MAX_LEN).trim();
  if (genre) out.set('genre', genre);
  const status = raw.get('status');
  if (status === 'ongoing' || status === 'completed') out.set('status', status);
  const hasEpub = raw.get('has_epub');
  if (hasEpub === '1' || hasEpub === 'true') out.set('has_epub', '1');
  const sort = raw.get('sort');
  if (sort && ['updated_at', 'chapter_count', 'views', 'rating', 'title'].includes(sort)) out.set('sort', sort);
  if (raw.get('order') === 'asc') out.set('order', 'asc');
  const page = Math.max(1, parseInt(raw.get('page') || '1', 10) || 1);
  if (page > 1) out.set('page', String(page));
  if (raw.has('limit')) {
    out.set('limit', String(Math.min(200, Math.max(1, parseInt(raw.get('limit') || '48', 10) || 48))));
  }
  if (raw.has('slugs')) out.set('slugs', String(raw.get('slugs') || '').slice(0, 2600));
  return out;
}

function novelsOffset(params) {
  const page = parseInt(params.get('page') || '1', 10) || 1;
  const limit = parseInt(params.get('limit') || '48', 10) || 48;
  return (page - 1) * limit;
}

function isExpensiveNovelsQuery(params) {
  return Boolean(params.get('q') || params.get('genre'));
}

// Lớp rate limit riêng cho truy vấn quét toàn bảng (chỉ tính lượt MISS cache).
// Binding SEARCH_RATE_LIMITER (wrangler.jsonc) + Map in-memory dự phòng — Map
// luôn được kiểm thêm vì binding của Cloudflare "permissive" (xem handleApi).
// ── Catalog snapshot (R2) ─────────────────────────────────────────────────────
// tools/build_catalog_snapshot.py (GitHub Actions, sau mỗi lần sync/dịch + 1
// lần/ngày) chụp mọi truyện published lên R2:
//   catalog/manifest.json        — version, counts, stats, genres_raw
//   catalog/index-<version>.json — mọi truyện dạng cột gọn {fields, rows}
// Có manifest hợp lệ thì:
//   - /api/catalog/* phục vụ 2 file đó, trình duyệt tự tìm/lọc/sắp xếp;
//   - /api/stats, /api/novels/genres, `total` của /api/novels lấy từ manifest
//     thay vì SUM/DISTINCT/COUNT quét ~28,5k dòng D1;
//   - khách KHÔNG chạy được LIKE/lọc thể loại/sort rating|title trên D1 (409).
// Chưa có manifest → mọi route giữ đường D1 cũ (deploy trước snapshot vẫn an toàn).
// Xem plans/BAO_CAO_CATALOG_SNAPSHOT_2026-12-01.md.
const CATALOG_MANIFEST_KEY = 'catalog/manifest.json';
const CATALOG_VERSION_RE = /^[a-f0-9]{8,64}$/;
const CATALOG_MEMO_MS = 5 * 60 * 1000;
const CATALOG_MISS_MEMO_MS = 60 * 1000;
const CATALOG_STATUSES = new Set(['', 'ongoing', 'completed']);
const CATALOG_STAT_KEYS = ['total_novels', 'total_chapters', 'total_glossary', 'translated_chapters', 'translated_novels'];
let _catalogManifestMemo = null; // { value, expiresAt }
let _catalogAuthorsMemo = null; // { key, value, expiresAt }

async function loadCatalogAuthors(env, ctx, manifest) {
  const key = manifest && typeof manifest.authors_key === 'string' && /^catalog\/authors-[a-f0-9]{8,64}\.json$/.test(manifest.authors_key)
    ? manifest.authors_key
    : null;
  if (!key || !env?.CHAPTERS || typeof env.CHAPTERS.get !== 'function') return null;
  const now = Date.now();
  if (_catalogAuthorsMemo && _catalogAuthorsMemo.key === key && _catalogAuthorsMemo.expiresAt > now) {
    return _catalogAuthorsMemo.value;
  }
  const remember = (value, ms) => {
    _catalogAuthorsMemo = { key, value, expiresAt: now + ms };
    return value;
  };
  const cache = globalThis.caches?.default;
  const cacheKey = new Request(`https://stats-cache.hacdao.internal/${key}`, { method: 'GET' });
  try {
    if (cache) {
      const hit = await cache.match(cacheKey);
      if (hit) {
        const cached = await hit.json();
        if (cached && cached.authors && typeof cached.authors === 'object') return remember(cached, CATALOG_MEMO_MS);
      }
    }
    const obj = await env.CHAPTERS.get(key);
    if (!obj) return remember(null, CATALOG_MISS_MEMO_MS);
    const parsed = JSON.parse(await obj.text());
    if (!parsed || !parsed.authors || typeof parsed.authors !== 'object') return remember(null, CATALOG_MISS_MEMO_MS);
    if (cache) {
      const put = cache.put(cacheKey, new Response(JSON.stringify(parsed), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=86400' },
      })).catch(() => {});
      if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(put); else await put;
    }
    return remember(parsed, CATALOG_MEMO_MS);
  } catch {
    return remember(null, CATALOG_MISS_MEMO_MS);
  }
}

function validCatalogManifest(m) {
  return Boolean(m && m.v === 1 && typeof m.version === 'string' && CATALOG_VERSION_RE.test(m.version)
    && m.index_key === `catalog/index-${m.version}.json`
    && m.counts && typeof m.counts === 'object' && !Array.isArray(m.counts));
}

// Memo theo isolate (5 phút, lỗi/thiếu nhớ 1 phút) → Cache API colo → R2.
async function loadCatalogManifest(env, ctx) {
  const now = Date.now();
  if (_catalogManifestMemo && _catalogManifestMemo.expiresAt > now) return _catalogManifestMemo.value;
  const remember = (value, ms) => {
    _catalogManifestMemo = { value, expiresAt: now + ms };
    return value;
  };
  if (!env.CHAPTERS || typeof env.CHAPTERS.get !== 'function') return remember(null, CATALOG_MISS_MEMO_MS);
  const cache = globalThis.caches?.default;
  const cacheKey = new Request('https://stats-cache.hacdao.internal/catalog_manifest', { method: 'GET' });
  try {
    if (cache) {
      const hit = await cache.match(cacheKey);
      if (hit) {
        const cached = await hit.json();
        if (validCatalogManifest(cached)) return remember(cached, CATALOG_MEMO_MS);
      }
    }
    const obj = await env.CHAPTERS.get(CATALOG_MANIFEST_KEY);
    if (!obj) return remember(null, CATALOG_MISS_MEMO_MS);
    const manifest = JSON.parse(await obj.text());
    if (!validCatalogManifest(manifest)) {
      console.warn('catalog manifest không hợp lệ — bỏ qua');
      return remember(null, CATALOG_MISS_MEMO_MS);
    }
    if (cache) {
      const put = cache.put(cacheKey, new Response(JSON.stringify(manifest), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${CATALOG_MEMO_MS / 1000}` },
      })).catch(() => {});
      if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(put); else await put;
    }
    return remember(manifest, CATALOG_MEMO_MS);
  } catch (err) {
    console.warn('catalog manifest failed:', err && err.message ? err.message : err);
    return remember(null, CATALOG_MISS_MEMO_MS);
  }
}

// Truy vấn mà D1 phải quét toàn bảng novels → khách làm trên catalog.
function needsCatalogQuery(params) {
  return Boolean(params.get('q') || params.get('genre') || ['rating', 'title'].includes(params.get('sort')));
}

// `total` cho /api/novels chỉ lọc status/has_epub (không q/genre/slugs).
function catalogTotalFor(manifest, params) {
  if (!manifest || params.get('q') || params.get('genre') || params.has('slugs')) return null;
  const status = params.get('status') || '';
  if (!CATALOG_STATUSES.has(status)) return null;
  const value = manifest.counts[`${status || 'all'}|${params.get('has_epub') === '1' ? 1 : 0}`];
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function catalogStats(manifest) {
  const stats = manifest && manifest.stats;
  if (!stats || typeof stats !== 'object') return null;
  const out = {};
  for (const key of CATALOG_STAT_KEYS) {
    const value = Number(stats[key]);
    if (!Number.isSafeInteger(value) || value < 0) return null;
    out[key] = value;
  }
  return out;
}

async function catalogManifestResponse(env, ctx) {
  const manifest = await loadCatalogManifest(env, ctx);
  if (!manifest) return jsonResponse({ error: 'Catalog chưa sẵn sàng' }, 404, { 'Cache-Control': 'no-store' });
  return jsonResponse({
    v: manifest.v,
    version: manifest.version,
    generated_at: manifest.generated_at || null,
    total_novels: Number.isSafeInteger(manifest.total_novels) ? manifest.total_novels : null,
    index_url: `/api/catalog/index/${manifest.version}`,
  }, 200, { 'Cache-Control': 'public, max-age=300, s-maxage=300' });
}

// Stream nguyên object R2 (không parse JSON → gần như 0 CPU Worker).
async function catalogIndexResponse(request, url, env, ctx, version) {
  const notFound = () => jsonResponse({ error: 'Not found' }, 404, { 'Cache-Control': 'no-store' });
  if (!CATALOG_VERSION_RE.test(version)) return notFound();
  const tagged = (res, status) => {
    const out = new Response(res.body, res);
    out.headers.set('X-Worker-Cache', status);
    return out;
  };
  const cache = globalThis.caches?.default;
  const cacheKey = new Request(`${url.origin}/api/catalog/index/${version}`, { method: 'GET' });
  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) return tagged(hit, 'HIT');
    } catch { /* cache lỗi → đọc R2 */ }
  }
  if (!(await allowPublicRequest(request, env))) {
    return jsonResponse({ error: 'Quá nhiều yêu cầu. Thử lại sau 1 phút.' }, 429, { 'Retry-After': '60' });
  }
  const obj = env.CHAPTERS ? await env.CHAPTERS.get(`catalog/index-${version}.json`) : null;
  if (!obj) return notFound();
  const res = new Response(obj.body, {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=31536000, s-maxage=31536000, immutable',
      'ETag': `"${version}"`,
    },
  });
  if (cache) {
    const put = cache.put(cacheKey, res.clone()).catch(err => {
      console.warn('catalog index cache put failed:', err && err.message ? err.message : err);
    });
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(put); else await put;
  }
  return tagged(res, 'MISS');
}

async function allowExpensiveQuery(request, env) {
  const key = `search:${clientIp(request)}`;
  let ok = true;
  try {
    if (env.SEARCH_RATE_LIMITER) ok = (await env.SEARCH_RATE_LIMITER.limit({ key })).success;
  } catch { /* binding lỗi → chỉ dựa vào Map */ }
  return ok && checkRateLimit(key, 60_000, EXPENSIVE_QUERY_PER_MIN);
}

// GET thuộc nhóm này tự xác thực (401/403) hoặc chuyển sang backend → giữ
// nguyên header Authorization, không cần kiểm trước.
function isPrivateGetPath(path) {
  return path.startsWith('/api/user/') || path.startsWith('/api/admin/') || path.startsWith('/api/auth/')
    || path.startsWith('/api/debug/') || isBackendProxyPath(path);
}

function withoutAuthorization(request) {
  const headers = new Headers(request.headers);
  headers.delete('Authorization');
  return new Request(request.url, { method: request.method, headers });
}

// Token admin do backend sinh bằng secrets.token_urlsafe(32) (43 ký tự). Chuỗi
// không giống định dạng này không bao giờ được hỏi backend → header rác không
// thể biến Worker thành máy khuếch đại request sang backend.
const ADMIN_TOKEN_SHAPE_RE = /^[A-Za-z0-9_-]{32,128}$/;
const TRUSTED_AUTH_MEMO_MS = 60_000;
const _trustedAuthMemo = new Map(); // header -> { kind, expiresAt }

// GET công khai nhưng response phụ thuộc người xem (trạng thái like/vote, "của tôi").
function isUserPersonalizedGetPath(path) {
  return /^\/api\/novels\/[^/]+\/comments$/.test(path)
    || path === '/api/novel-requests/public'
    || path === '/api/novel-requests/mine';
}

// 'admin' | 'user' | null
async function trustedAuthorizationKind(request, env) {
  const auth = request.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ')) return null;
  const token = auth.slice('Bearer '.length);
  const now = Date.now();
  const memo = _trustedAuthMemo.get(auth);
  if (memo && memo.expiresAt > now) return memo.kind;
  let kind = null;
  try {
    // Cùng tiêu chí với getUserFromRequest (prefix u_): tra 1 dòng theo khoá chính.
    if (token.startsWith('u_')) {
      if (token.length <= 200 && await getUserFromRequest(request, env)) kind = 'user';
    } else if (ADMIN_TOKEN_SHAPE_RE.test(token) && await isAdminRequest(request, env)) {
      kind = 'admin';
    }
  } catch { kind = null; }
  if (_trustedAuthMemo.size >= 1000) _trustedAuthMemo.clear();
  _trustedAuthMemo.set(auth, { kind, expiresAt: now + TRUSTED_AUTH_MEMO_MS });
  return kind;
}

function novelsCacheTtl(params) {
  if (params.has('slugs')) return { ttl: 120, sMaxAge: 120 };
  if (params.get('sort') === 'chapter_count') return { ttl: 300, sMaxAge: 3600 };
  if (NOVELS_EXPENSIVE_SORTS.has(params.get('sort') || '')) return { ttl: 300, sMaxAge: 1800 };
  if (['q', 'genre', 'status', 'has_epub'].some(name => (params.get(name) || '').trim())) return { ttl: 120, sMaxAge: 600 };
  return { ttl: 120, sMaxAge: 300 };
}

// COUNT(*) của danh sách truyện đọc toàn bộ dòng khớp WHERE (~cả bảng novels)
// mỗi lần gọi, trong khi mỗi trang/kiểu sắp xếp là một cache key riêng → cùng
// một bộ lọc bị đếm lại nhiều lần. Nhớ kết quả theo (WHERE, tham số): biến
// module theo isolate + Cache API (key nội bộ) 15 phút. Tổng số chỉ dùng cho
// nhãn "N truyện" và số trang nên trễ 15 phút là chấp nhận được; sync/takedown
// xoá phần nhớ trong isolate hiện tại.
const NOVELS_COUNT_TTL_S = 15 * 60;
const _novelsCountMemo = new Map(); // key -> { value, expiresAt }

function forgetNovelCounts() {
  _novelsCountMemo.clear();
}

async function countNovels(env, ctx, whereStr, binds) {
  const rawKey = JSON.stringify([whereStr, binds]);
  const now = Date.now();
  const memo = _novelsCountMemo.get(rawKey);
  if (memo && memo.expiresAt > now) return memo.value;
  const remember = value => {
    if (_novelsCountMemo.size >= 500) _novelsCountMemo.clear();
    _novelsCountMemo.set(rawKey, { value, expiresAt: now + NOVELS_COUNT_TTL_S * 1000 });
    return value;
  };
  const cache = globalThis.caches?.default;
  let cacheKey = null;
  if (cache) {
    try {
      const digest = toHex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(rawKey)));
      cacheKey = new Request(`https://stats-cache.hacdao.internal/novels_count/${digest}`, { method: 'GET' });
      const hit = await cache.match(cacheKey);
      if (hit) {
        const value = Number((await hit.json()).value);
        if (Number.isFinite(value)) return remember(value);
      }
    } catch { cacheKey = null; }
  }
  const countRes = await env.DB.prepare(`SELECT COUNT(*) as cnt FROM novels n WHERE ${whereStr}`).bind(...binds).first();
  const value = countRes ? Number(countRes.cnt) || 0 : 0;
  if (cache && cacheKey) {
    const put = cache.put(cacheKey, new Response(JSON.stringify({ value }), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${NOVELS_COUNT_TTL_S}` },
    })).catch(() => {});
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(put); else await put;
  }
  return remember(value);
}

// Subquery đếm chương/tên chương mới nhất của truyện `n` — chạy trên bảng
// chapters lớn. Dùng chung cho getNovels() và getNovel() để 2 nơi luôn cùng công thức.
const CHAPTER_COUNT_SQL = `(SELECT COUNT(DISTINCT CASE WHEN c.chapter_number > 0 THEN c.chapter_number END)
            FROM chapters c WHERE c.novel_slug = n.slug)`;
const LATEST_TITLE_SQL = `COALESCE((
           SELECT c.title FROM chapters c
           WHERE c.novel_slug = n.slug AND c.chapter_number > 0
           ORDER BY c.chapter_number DESC,
             CASE
               WHEN LOWER(COALESCE(c.title, '')) LIKE 'chương ' || c.chapter_number || '%'
                 OR LOWER(COALESCE(c.title, '')) LIKE 'chapter ' || c.chapter_number || '%'
                 OR COALESCE(c.title, '') LIKE '第' || c.chapter_number || '章%'
                 THEN 0
               WHEN c.filename GLOB '[0-9]*' THEN 1
               ELSE 2
             END,
             c.filename ASC
           LIMIT 1
         ), '')`;

// ── Thống kê chương theo truyện (chapter_count + latest_chapter_title) ───────
// Subquery đếm chương đọc MỌI dòng index của từng truyện trong trang (truyện
// 1.500 chương = 1.500 rows_read). Danh sách "Mới cập nhật" toàn truyện dài,
// nên mỗi lần edge cache hết hạn (5 phút) tốn hàng chục nghìn rows_read cho
// những con số KHÔNG đổi. Thống kê của một truyện chỉ đổi khi có sync, mà mọi
// đường sync đều ghi lại novels.updated_at → nhớ kết quả theo cặp (slug,
// updated_at): khớp thì dùng lại, lệch (truyện vừa sync) thì tính lại đúng
// truyện đó. Lưu 1 blob JSON trong Cache API (key nội bộ) + biến module.
// - Truyện có updated_at trong 2 phút gần đây KHÔNG được nhớ: updated_at chỉ
//   chính xác tới giây, nhiều chunk sync có thể rơi cùng một giây.
// - Giới hạn đã biết: công cụ sửa/xoá dòng chapters trực tiếp mà không ghi lại
//   novels.updated_at (vd dedupe thủ công) sẽ thấy số cũ tối đa 24 giờ.
// ── Cột novels.chapter_count (migration 014) ─────────────────────────────────
// Số chương lưu sẵn, được Worker sync ghi trong CÙNG lệnh UPDATE novels vốn đã
// có ở mỗi chunk (không thêm dòng ghi), và migrate_to_cloudflare.py ghi sau mỗi
// lượt. Chỉ dùng để SẮP XẾP (sort=chapter_count, có index) — con số hiển thị
// vẫn lấy từ chapterStatsForRows() để khớp trang chi tiết.
// Code phải chạy được cả TRƯỚC khi migration 014 lên production (deploy và
// migration có thể lệch thứ tự): dò cột 1 lần/isolate bằng `LIMIT 0` (0 rows_read);
// thiếu cột → giữ đường cũ (subquery), dò lại sau 10 phút.
const CHAPTER_COUNT_COL_RECHECK_MS = 10 * 60 * 1000;
let _hasChapterCountCol = null;
let _chapterCountColCheckedAt = 0;

async function hasChapterCountColumn(env) {
  if (_hasChapterCountCol === true) return true;
  const now = Date.now();
  if (_hasChapterCountCol === false && now - _chapterCountColCheckedAt < CHAPTER_COUNT_COL_RECHECK_MS) return false;
  _chapterCountColCheckedAt = now;
  try {
    await env.DB.prepare('SELECT chapter_count FROM novels LIMIT 0').all();
    _hasChapterCountCol = true;
  } catch {
    _hasChapterCountCol = false;
  }
  return _hasChapterCountCol;
}

const CHAPTER_STATS_KEY = 'https://stats-cache.hacdao.internal/chapter_stats_v1';
const CHAPTER_STATS_TTL_S = 24 * 3600;
const CHAPTER_STATS_MAX = 3000;
const CHAPTER_STATS_SETTLE_MS = 2 * 60 * 1000;
const CHAPTER_STATS_RELOAD_MS = 60 * 1000;
const _chapterStats = new Map(); // slug -> { u: updated_at, c: chapter_count, t: latest_chapter_title }
let _chapterStatsLoadedAt = 0;

async function loadChapterStats() {
  const cache = globalThis.caches?.default;
  const now = Date.now();
  if (!cache || now - _chapterStatsLoadedAt < CHAPTER_STATS_RELOAD_MS) return;
  _chapterStatsLoadedAt = now;
  try {
    const hit = await cache.match(new Request(CHAPTER_STATS_KEY, { method: 'GET' }));
    if (!hit) return;
    const body = await hit.json();
    for (const entry of Array.isArray(body?.entries) ? body.entries : []) {
      if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue;
      _chapterStats.set(entry[0], { u: entry[1], c: Number(entry[2]) || 0, t: String(entry[3] || '') });
    }
  } catch { /* blob hỏng/cache lỗi → tính lại từ D1 */ }
}

function isSettledTimestamp(updatedAt, now) {
  if (typeof updatedAt !== 'string' || !updatedAt) return false;
  const ms = Date.parse(/Z$|[+-]\d{2}:\d{2}$/.test(updatedAt) ? updatedAt : updatedAt.replace(' ', 'T') + 'Z');
  return Number.isFinite(ms) && now - ms > CHAPTER_STATS_SETTLE_MS;
}

// rows: [{ slug, updated_at }] → Map slug -> { chapter_count, latest_chapter_title }
async function chapterStatsForRows(env, ctx, rows) {
  await loadChapterStats();
  const out = new Map();
  const missing = [];
  for (const r of rows) {
    const known = _chapterStats.get(r.slug);
    if (known && known.u === r.updated_at) out.set(r.slug, { chapter_count: known.c, latest_chapter_title: known.t });
    else missing.push(r);
  }
  if (!missing.length) return out;

  const now = Date.now();
  let changed = false;
  // D1 giới hạn ~100 tham số bind/câu → chia lô 90 slug.
  for (let i = 0; i < missing.length; i += 90) {
    const chunk = missing.slice(i, i + 90);
    const { results: statRows } = await env.DB.prepare(`
      SELECT n.slug, ${CHAPTER_COUNT_SQL} AS chapter_count, ${LATEST_TITLE_SQL} AS latest_chapter_title
      FROM novels n WHERE n.slug IN (${chunk.map(() => '?').join(',')})
    `).bind(...chunk.map(r => r.slug)).all();
    const bySlug = new Map((statRows || []).map(r => [r.slug, r]));
    for (const r of chunk) {
      const stat = bySlug.get(r.slug);
      const value = { chapter_count: Number(stat?.chapter_count) || 0, latest_chapter_title: stat?.latest_chapter_title || '' };
      out.set(r.slug, value);
      if (stat && isSettledTimestamp(r.updated_at, now)) {
        _chapterStats.delete(r.slug); // chèn lại ở cuối → mục cũ nhất nằm đầu Map
        _chapterStats.set(r.slug, { u: r.updated_at, c: value.chapter_count, t: value.latest_chapter_title });
        changed = true;
      }
    }
  }
  if (!changed) return out;
  while (_chapterStats.size > CHAPTER_STATS_MAX) _chapterStats.delete(_chapterStats.keys().next().value);
  const cache = globalThis.caches?.default;
  if (cache) {
    const entries = [..._chapterStats].map(([slug, v]) => [slug, v.u, v.c, v.t]);
    const put = cache.put(new Request(CHAPTER_STATS_KEY, { method: 'GET' }), new Response(JSON.stringify({ entries }), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${CHAPTER_STATS_TTL_S}` },
    })).catch(() => {});
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(put); else await put;
  }
  return out;
}

async function getNovels(env, params = new URLSearchParams(), ctx, { knownTotal = null } = {}) {
  const q       = (params.get('q') || '').trim().toLowerCase();
  const sort    = params.get('sort') || 'updated_at';   // updated_at | chapter_count | views | rating | title
  const order   = params.get('order') === 'asc' ? 'ASC' : 'DESC';
  const genre   = (params.get('genre') || '').trim();
  const status  = params.get('status') || '';           // ongoing | completed
  const hasEpub = params.get('has_epub');               // '1' | 'true' | ''
  const page    = Math.max(1, parseInt(params.get('page') || '1') || 1);
  const limit   = Math.min(200, Math.max(1, parseInt(params.get('limit') || '48') || 48));
  const offset  = (page - 1) * limit;
  // slugs=a,b,c — tra cứu đúng các truyện cho trước (tủ truyện, lịch sử
  // đọc...) trong 1 request thay vì N request /api/novels/:slug. Tối đa 24
  // slug hợp lệ (SLUG_RE), bỏ trùng; slug lạ/không hợp lệ bị bỏ qua.
  const slugsParam = params.has('slugs');
  const slugs = slugsParam
    ? [...new Set((params.get('slugs') || '').split(',').map(x => x.trim()).filter(x => SLUG_RE.test(x)))].slice(0, NOVELS_SLUGS_MAX)
    : null;
  if (slugs && !slugs.length) {
    return jsonResponse({ novels: [], total: 0, page, limit, pages: 0 }, 200, {
      'Cache-Control': 'public, max-age=120, s-maxage=120'
    });
  }

  const SORT_COLS = {
    updated_at:    'n.updated_at',
    chapter_count: 'chapter_count',
    views:         'n.views',
    rating:        'rating',
    title:         'n.title',
  };
  let sortCol = SORT_COLS[sort] || 'n.updated_at';
  // Có cột lưu sẵn (migration 014) → sắp theo cột có index, khỏi subquery cho
  // từng truyện; chưa có → giữ đường cũ.
  if (sortCol === 'chapter_count' && await hasChapterCountColumn(env)) sortCol = 'n.chapter_count';
  const sortByChapterCount = sortCol === 'chapter_count';

  // Build WHERE clauses
  // F03: truyện bị gỡ (takedown) không xuất hiện trong danh sách công khai —
  // không xóa dữ liệu, chỉ ẩn. published mặc định 1 (bao gồm cả row cũ trước
  // khi có cột này, xem migrations/007_takedown.sql).
  const where = ['n.published = 1'];
  const binds = [];

  if (slugs) {
    where.push(`n.slug IN (${slugs.map(() => '?').join(',')})`);
    binds.push(...slugs);
  }
  if (genre) {
    // Khớp cả nhãn tiếng Việt lẫn giá trị thô tương ứng (xem genreFilterVariants).
    const variants = genreFilterVariants(genre);
    where.push(`(${variants.map(() => 'n.genre LIKE ?').join(' OR ')})`);
    binds.push(...variants.map(v => `%${v}%`));
  }
  if (status === 'ongoing' || status === 'completed') {
    where.push("n.status = ?");
    binds.push(status);
  }
  if (hasEpub === '1' || hasEpub === 'true') {
    where.push("n.has_epub = 1");
  }
  if (q) {
    // SQLite LOWER() chỉ hạ chữ ASCII ("Đ" giữ nguyên) trong khi q đã qua JS
    // toLowerCase() → tên có chữ hoa có dấu không bao giờ khớp. Slug là tên
    // đã bỏ dấu, nên so thêm q dạng slug: có dấu/không dấu đều tìm được.
    const qSlug = q.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd')
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    where.push("(LOWER(n.title) LIKE ? OR LOWER(n.slug) LIKE ? OR LOWER(n.author) LIKE ? OR LOWER(n.original_title) LIKE ? OR n.slug LIKE ?)");
    const qLike = `%${q}%`;
    binds.push(qLike, qLike, qLike, qLike, qSlug ? `%${qSlug}%` : qLike);
  }

  const whereStr = where.join(' AND ');

  // Có slugs và không chỉ định sort → giữ đúng thứ tự slug client gửi lên.
  const orderStr = slugs && !params.has('sort')
    ? `CASE n.slug ${slugs.map((_, i) => `WHEN ? THEN ${i}`).join(' ')} END ASC`
    : `${sortCol} ${order}`;
  const orderBinds = slugs && !params.has('sort') ? slugs : [];

  // Tổng số bản ghi khớp: tra theo slugs (≤ 24 khoá chính, gói trong 1 trang)
  // thì chính số dòng trả về là tổng → khỏi COUNT; còn lại dùng countNovels()
  // (có nhớ kết quả) — tính SAU khi đã lấy trang dữ liệu.
  const slugsFitOnePage = Boolean(slugs) && page === 1 && limit >= slugs.length;

  // HIỆU NĂNG: khi sort KHÁC chapter_count, KHÔNG tính subquery cho mọi dòng
  // khớp WHERE (SQLite phải đưa cả cột subquery vào sorter → chạy cho toàn bộ
  // ~28k truyện). Bước 1 chỉ lấy trang cần trả (cột rẻ của novels), bước 2
  // tính chapter_count/latest_chapter_title cho đúng ≤ limit slug đó.
  // Chỉ sort=chapter_count mới buộc phải tính cho toàn bộ (giữ cách cũ).
  const baseCols = `n.slug, n.title, n.original_title, n.author, n.genre, n.notes,
           n.total_chapters, n.cover_url, n.translation_style, n.status,
           n.updated_at, n.views, n.has_epub, n.drive_file_id,
           CASE WHEN n.rating_count > 0 THEN ROUND(CAST(n.rating_sum AS REAL) / n.rating_count, 1) ELSE 0.0 END AS rating,
           n.rating_count,
           SUBSTR(COALESCE(n.synopsis, ''), 1, 1200) AS synopsis_head,
           n.updated_at AS last_created_at,
           n.glossary_count`;
  let rows;
  if (sortByChapterCount) {
    const { results } = await env.DB.prepare(`
      SELECT ${baseCols},
             ${CHAPTER_COUNT_SQL} AS chapter_count,
             ${LATEST_TITLE_SQL} AS latest_chapter_title
      FROM novels n
      WHERE ${whereStr}
      ORDER BY ${orderStr}
      LIMIT ? OFFSET ?
    `).bind(...binds, ...orderBinds, limit, offset).all();
    rows = results || [];
  } else {
    const { results } = await env.DB.prepare(`
      SELECT ${baseCols}
      FROM novels n
      WHERE ${whereStr}
      ORDER BY ${orderStr}
      LIMIT ? OFFSET ?
    `).bind(...binds, ...orderBinds, limit, offset).all();
    rows = results || [];
    const stats = await chapterStatsForRows(env, ctx, rows);
    rows = rows.map(r => ({
      ...r,
      chapter_count: stats.get(r.slug)?.chapter_count || 0,
      latest_chapter_title: stats.get(r.slug)?.latest_chapter_title || '',
    }));
  }

  const total = slugsFitOnePage ? rows.length
    : (Number.isSafeInteger(knownTotal) ? knownTotal : await countNovels(env, ctx, whereStr, binds));

  const novels = rows.map(({ last_created_at, synopsis_head, ...n }) => ({
    ...n,
    synopsis_short: synopsisShort(synopsis_head),
    last_translated_at: last_created_at
      ? Math.floor(Date.parse(/Z$|[+-]\d{2}:\d{2}$/.test(last_created_at) ? last_created_at : last_created_at.replace(' ', 'T') + 'Z') / 1000)
      : null,
    glossary_count: n.glossary_count || 0,
  }));

  return jsonResponse({ novels, total, page, limit, pages: Math.ceil(total / limit) }, 200, {
    'Cache-Control': 'public, max-age=120, s-maxage=120'
  });
}

const NOVELS_SLUGS_MAX = 24;


// ── Thể loại ──────────────────────────────────────────────────────────────────
// Cột novels.genre là chuỗi tự do nhiều nguồn: "Tiên Hiệp, Hệ Thống" (EPUB
// import), "cultivation" (pipeline dịch), slug "tien-hiep" chưa map, "Unknown"...
// Ánh xạ khoá thô (chữ thường) → nhãn tiếng Việt hiển thị. Khoá dạng slug
// cũng khớp bản có dấu cách ("tien hiep") vì so khoá đã đổi khoảng trắng → '-'.
const GENRE_ALIASES = {
  'cultivation': 'Tu Tiên', 'tu-tien': 'Tu Tiên',
  'xianxia': 'Tiên Hiệp', 'tien-hiep': 'Tiên Hiệp',
  'fantasy': 'Huyền Huyễn', 'xuanhuan': 'Huyền Huyễn', 'huyen-huyen': 'Huyền Huyễn',
  'urban': 'Đô Thị', 'do-thi': 'Đô Thị',
  'romance': 'Ngôn Tình', 'ngon-tinh': 'Ngôn Tình',
  'wuxia': 'Kiếm Hiệp', 'kiem-hiep': 'Kiếm Hiệp', 'martial-arts': 'Kiếm Hiệp',
  'system': 'Hệ Thống', 'he-thong': 'Hệ Thống',
  'sci-fi': 'Khoa Huyễn', 'scifi': 'Khoa Huyễn', 'science-fiction': 'Khoa Huyễn', 'khoa-huyen': 'Khoa Huyễn',
  'fanfiction': 'Đồng Nhân', 'fanfic': 'Đồng Nhân', 'dong-nhan': 'Đồng Nhân',
  'game': 'Võng Du', 'gaming': 'Võng Du', 'litrpg': 'Võng Du', 'vong-du': 'Võng Du',
  'history': 'Lịch Sử', 'historical': 'Lịch Sử', 'lich-su': 'Lịch Sử',
  'horror': 'Kinh Dị', 'kinh-di': 'Kinh Dị',
  'mystery': 'Linh Dị', 'supernatural': 'Linh Dị', 'linh-di': 'Linh Dị',
  'military': 'Quân Sự', 'quan-su': 'Quân Sự',
  'isekai': 'Dị Giới', 'di-gioi': 'Dị Giới',
  'transmigration': 'Xuyên Không', 'xuyen-khong': 'Xuyên Không',
  'reincarnation': 'Trọng Sinh', 'rebirth': 'Trọng Sinh', 'trong-sinh': 'Trọng Sinh',
  'apocalypse': 'Mạt Thế', 'post-apocalyptic': 'Mạt Thế', 'mat-the': 'Mạt Thế',
  'dam-my': 'Đam Mỹ',
  'ceo': 'Tổng Tài', 'tong-tai': 'Tổng Tài',
  'ancient': 'Cổ Đại', 'co-dai': 'Cổ Đại',
  'official-career': 'Quan Trường', 'quan-truong': 'Quan Trường',
  'other': 'Khác', 'others': 'Khác', 'misc': 'Khác', 'khac': 'Khác',
};
// Giá trị coi như "không có thể loại" hoặc nhãn trạng thái/nhiễu từ OPF EPUB
// — bị loại khỏi danh sách chip (đồng bộ với frontend/src/utils/genreLabels.js).
const GENRE_IGNORED = new Set([
  '', 'unknown', 'n/a', 'na', 'none', 'null', 'undefined', '-', '—',
  'chưa-rõ', 'chua-ro', 'không-rõ', 'khong-ro', 'đang-cập-nhật', 'dang-cap-nhat',
  'hoàn-thành', 'hoan-thanh', 'đã-hoàn-thành', 'da-hoan-thanh', 'full', 'completed',
  'đang-ra', 'dang-ra', 'ongoing', 'đang-dịch', 'dang-dich', 'tạm-ngưng', 'tam-ngung',
  'truyện-convert', 'truyen-convert', 'nhiều-converter', 'nhieu-converter',
  'tất-cả', 'tat-ca', 'tiểu-thuyết', 'tieu-thuyet', 'tạp-phiến', 'tap-phien',
]);

function genreKey(raw) {
  return String(raw || '').trim().toLowerCase().replace(/[\s_]+/g, '-');
}

// Nhãn hiển thị cho 1 thể loại thô; null nếu là giá trị rác/"Unknown".
function normalizeGenreLabel(raw) {
  const trimmed = String(raw || '').trim().replace(/\s+/g, ' ');
  const key = genreKey(trimmed);
  if (GENRE_IGNORED.has(key)) return null;
  if (Object.hasOwn(GENRE_ALIASES, key)) return GENRE_ALIASES[key];
  // Khoá slug lạ chưa có trong bảng ("xuyen-nhanh") → "Xuyen Nhanh" cho dễ đọc.
  if (/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(trimmed)) {
    return trimmed.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  }
  return trimmed;
}

function splitGenres(value) {
  return String(value || '').split(/[,;|/、，]+/).map(s => s.trim()).filter(Boolean);
}

// Mọi chuỗi thô cần LIKE khi lọc theo 1 thể loại: nhãn tiếng Việt + mọi khoá
// thô ánh xạ về cùng nhãn (cả dạng có dấu cách). Vd "Tu Tiên" → ['Tu Tiên',
// 'cultivation', 'tu-tien', 'tu tien']. LIKE của SQLite không phân biệt hoa
// thường với ASCII nên 'cultivation' khớp cả 'Cultivation'.
// Thêm cả biến thể suy ra từ chính nhãn: genreKey(label) ("Xuyen Nhanh" →
// 'xuyen-nhanh', khớp dữ liệu slug chưa có trong GENRE_ALIASES) + dạng dấu
// cách tương ứng, và dạng thường/Title Case ("Đô thị" ↔ "Đô Thị") vì LIKE của
// SQLite chỉ không phân biệt hoa thường với chữ ASCII (Đ/đ vẫn khác nhau).
function genreFilterVariants(genre) {
  const raw = String(genre).trim();
  const label = normalizeGenreLabel(genre) || raw;
  const variants = new Set([raw, label]);
  for (const key of [genreKey(label), genreKey(raw)]) {
    variants.add(key);
    if (key.includes('-')) variants.add(key.replace(/-/g, ' '));
  }
  variants.add(label.toLocaleLowerCase('vi'));
  variants.add(toTitleCaseVi(label));
  for (const [key, value] of Object.entries(GENRE_ALIASES)) {
    // Khoá quá ngắn (vd 'ceo') dễ LIKE trúng nhầm chuỗi khác → bỏ qua.
    if (value !== label || key.length < 4) continue;
    variants.add(key);
    if (key.includes('-')) variants.add(key.replace(/-/g, ' '));
  }
  return [...variants].filter(Boolean).slice(0, 16);
}

function toTitleCaseVi(label) {
  return String(label).split(' ')
    .map(w => w ? w.charAt(0).toLocaleUpperCase('vi') + w.slice(1) : w).join(' ');
}

function isTitleCaseVi(label) {
  return toTitleCaseVi(label) === label;
}

async function getGenres(env) {
  const { results } = await env.DB.prepare(`
    SELECT DISTINCT genre FROM novels
    WHERE published = 1 AND genre IS NOT NULL AND genre != ''
  `).all();
  return genresResponse((results || []).map(row => row.genre));
}

// Chuỗi thể loại lỗi do bug crawler cũ (khớp KNOWN_BAD_COMBOS ở frontend/genreLabels.js)
// — bỏ qua khi dựng chip thể loại để tránh hiện chip rỗng (0 truyện trên catalog).
const KNOWN_BAD_GENRE_COMBOS = new Set(['tiên hiệp, huyền huyễn, đô thị']);
function isKnownBadGenreCombo(value) {
  return typeof value === 'string' && KNOWN_BAD_GENRE_COMBOS.has(value.replace(/\s+/g, ' ').trim().toLowerCase());
}

// Danh sách chip thể loại từ các chuỗi genre thô (D1 DISTINCT hoặc
// genres_raw của catalog manifest).
function genresResponse(rawList) {
  const results = (rawList || []).filter(v => typeof v === 'string' && v).map(genre => ({ genre }));
  // Gộp nhãn chỉ khác hoa/thường ("Tiên hiệp" vs "Tiên Hiệp") về 1 chip;
  // ưu tiên dạng Title Case nếu dữ liệu có, không thì giữ dạng gặp đầu tiên.
  const byLower = new Map();
  for (const row of results || []) {
    if (isKnownBadGenreCombo(row.genre)) continue;
    for (const part of splitGenres(row.genre)) {
      const label = normalizeGenreLabel(part);
      if (!label) continue;
      const lower = label.toLocaleLowerCase('vi');
      const prev = byLower.get(lower);
      if (!prev || (!isTitleCaseVi(prev) && isTitleCaseVi(label))) byLower.set(lower, label);
    }
  }
  const labels = new Set(byLower.values());
  // "Khác" luôn cuối; còn lại sắp theo tiếng Việt.
  const sorted = [...labels].filter(l => l !== 'Khác').sort((a, b) => a.localeCompare(b, 'vi'));
  if (labels.has('Khác')) sorted.push('Khác');
  return jsonResponse(sorted, 200, {
    'Cache-Control': 'public, max-age=3600, s-maxage=3600'
  });
}

// ── Synopsis ──────────────────────────────────────────────────────────────────
// Dữ liệu import từ EPUB audiotruyenfull hay kèm dòng ghi công ("Epub tạo
// bởi...", "Nguồn: ...") — lọc khi TRẢ VỀ, không sửa dữ liệu gốc trong D1/R2.
const SYNOPSIS_CREDIT_RE = /epub\s+(?:được\s+)?tạo\s+bởi|audiotruyenfull|truyenfull\.|^\s*(?:nguồn|source)\s*[:：]|^\s*(?:tạo|created)\s+(?:bởi|by)\b/i;

// Khối thông tin đầu sách EPUB ("Tác giả", "Tác giả: X", "Thể loại: ...", "Trạng
// thái: Full") — chỉ khớp dòng NHÃN đứng riêng hoặc nhãn + giá trị ngắn, không
// đụng câu văn bình thường bắt đầu bằng "Tác giả ...".
const SYNOPSIS_INFO_LABEL_RE = /^\s*(?:tác\s*giả|thể\s*loại|trạng\s*thái|tình\s*trạng|số\s*chương|nguồn\s*truyện)\s*(?:[:：].{0,80})?\s*$/i;

function cleanSynopsis(text) {
  if (typeof text !== 'string' || !text) return text || '';
  return text.split(/\r?\n/)
    .filter(line => !SYNOPSIS_CREDIT_RE.test(line) && !SYNOPSIS_INFO_LABEL_RE.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const SYNOPSIS_SHORT_MAX = 280;

// Bản ngắn 1 đoạn cho thẻ danh sách / meta description: đã lọc ghi công, gộp
// khoảng trắng, cắt ở ranh giới từ ≤ 280 ký tự.
function synopsisShort(text) {
  // Bỏ ký hiệu markdown đầu dòng (#, >) và nhấn mạnh (*, _, `) — chỉ cần văn bản thuần.
  const flat = cleanSynopsis(text || '').replace(/^[ \t]*[#>]+[ \t]*/gm, '').replace(/[*_`]+/g, '').replace(/\s+/g, ' ').trim();
  if (flat.length <= SYNOPSIS_SHORT_MAX) return flat;
  const cut = flat.slice(0, SYNOPSIS_SHORT_MAX - 1);
  const space = cut.lastIndexOf(' ');
  return (space > SYNOPSIS_SHORT_MAX * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,.;:–-]+$/, '') + '…';
}

// GET /api/stats — 3 số tổng cho StatsSection trang chủ. Aggregate thẳng
// trong SQL (COUNT/SUM) — không tải cả catalog về client rồi cộng dồn.
// External discovery snapshots are independent of translated novels.
async function syncRankings(env, request) {
  if (!env.SYNC_KEY || !timingSafeEqualStr(request.headers.get('x-sync-key') || '', env.SYNC_KEY)) {
    return jsonResponse({ error: 'Unauthorized sync key' }, 401);
  }
  let data;
  try { data = await request.json(); }
  catch { return jsonResponse({ error: 'Invalid JSON' }, 400); }
  const nonempty = value => typeof value === 'string' && value.trim().length > 0;
  if (!data || !nonempty(data.source) || !nonempty(data.snapshot_date) || !Array.isArray(data.entries)) {
    return jsonResponse({ error: 'Expected source, snapshot_date and entries' }, 400);
  }
  const httpUrl = value => {
    try { return ['http:', 'https:'].includes(new URL(value).protocol); } catch { return false; }
  };
  const optional = value => typeof value === 'string' ? value.trim() : '';
  const statements = [];
  let skipped = 0;
  for (const entry of data.entries) {
    if (!entry || !['category', 'window', 'title', 'source_url'].every(k => nonempty(entry[k])) ||
        !Number.isSafeInteger(entry.rank) || entry.rank <= 0 || !httpUrl(entry.source_url)) {
      skipped++;
      continue;
    }
    statements.push(env.DB.prepare(`
      INSERT INTO external_rankings
        (source, category, window, rank, title, author, cover_url, stat_label, source_url, snapshot_date)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source, category, window, rank) DO UPDATE SET
        title=excluded.title, author=excluded.author, cover_url=excluded.cover_url,
        stat_label=excluded.stat_label, source_url=excluded.source_url,
        snapshot_date=excluded.snapshot_date, updated_at=datetime('now')
    `).bind(data.source.trim(), entry.category.trim(), entry.window.trim(), entry.rank,
      entry.title.trim(), optional(entry.author), httpUrl(entry.cover_url) ? entry.cover_url : '',
      optional(entry.stat_label), entry.source_url.trim(), data.snapshot_date.trim()));
  }
  if (statements.length) await env.DB.batch(statements);
  return jsonResponse({ upserted: statements.length, skipped });
}

async function getRankings(env) {
  // Filter old tail slots if a later snapshot contains fewer items.
  let results = [];
  try {
    ({ results } = await env.DB.prepare(`
      SELECT r.* FROM external_rankings r
      JOIN (SELECT source, category, window, MAX(snapshot_date) AS snapshot_date
            FROM external_rankings GROUP BY source, category, window) latest
        USING (source, category, window, snapshot_date)
      ORDER BY r.source, r.category, r.window, r.rank
    `).all());
  } catch (err) {
    if (isMissingTableError(err)) {
      return jsonResponse({ groups: [] }, 200, { 'Cache-Control': 'public, max-age=300, s-maxage=300' });
    }
    throw err;
  }
  const groups = new Map();
  for (const row of results) {
    const key = JSON.stringify([row.source, row.category, row.window]);
    if (!groups.has(key)) groups.set(key, {
      source: row.source, category: row.category, window: row.window,
      snapshot_date: row.snapshot_date, items: [],
    });
    const { rank, title, author, cover_url, stat_label, source_url } = row;
    groups.get(key).items.push({ rank, title, author, cover_url, stat_label, source_url });
  }
  return jsonResponse({ groups: [...groups.values()] }, 200, {
    'Cache-Control': 'public, max-age=3600, s-maxage=3600',
  });
}

// translated_chapters = số dòng chương thật trong D1 (chapter_number > 0).
// COUNT trên bảng chapters lớn tốn rows_read D1 ∝ số chương, nên tách khỏi
// truy vấn novels (TTL 5 phút) và cache riêng 6 giờ: biến module theo isolate
// + Cache API (key nội bộ, không trùng URL công khai). Lỗi → bỏ qua (null),
// không làm hỏng các khoá cũ.
const TRANSLATED_CHAPTERS_TTL_S = 6 * 3600;
let _translatedChaptersMemo = null; // { value, expiresAt }

async function getTranslatedChapterCount(env, ctx) {
  const now = Date.now();
  if (_translatedChaptersMemo && _translatedChaptersMemo.expiresAt > now) return _translatedChaptersMemo.value;
  const cache = globalThis.caches?.default;
  const cacheKey = new Request('https://stats-cache.hacdao.internal/translated_chapters', { method: 'GET' });
  try {
    if (cache) {
      const hit = await cache.match(cacheKey);
      if (hit) {
        const body = await hit.json();
        // Bản cache cũ (trước khi có `novels`) coi như MISS để tính lại đủ 2 số.
        if (Number.isFinite(Number(body.value)) && Number.isFinite(Number(body.novels))) {
          const value = { chapters: Number(body.value), novels: Number(body.novels) };
          _translatedChaptersMemo = { value, expiresAt: now + 10 * 60 * 1000 };
          return value;
        }
      }
    }
    // Cùng MỘT lượt quét index chapters: tổng chương đã dịch + số truyện có
    // ít nhất 1 chương (dùng cho trang tổng quan quản trị, thay cho việc tải
    // toàn bộ catalog về client để đếm).
    const row = await env.DB.prepare(
      `SELECT COUNT(*) AS n, COUNT(DISTINCT novel_slug) AS novels FROM chapters WHERE chapter_number > 0`
    ).first();
    const value = { chapters: Number(row?.n) || 0, novels: Number(row?.novels) || 0 };
    _translatedChaptersMemo = { value, expiresAt: now + TRANSLATED_CHAPTERS_TTL_S * 1000 };
    if (cache) {
      const put = cache.put(cacheKey, new Response(JSON.stringify({ value: value.chapters, novels: value.novels }), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${TRANSLATED_CHAPTERS_TTL_S}` },
      })).catch(() => {});
      if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(put); else await put;
    }
    return value;
  } catch (err) {
    console.warn('translated_chapters failed:', err && err.message ? err.message : err);
    return null;
  }
}

async function getStats(env, ctx) {
  const row = await env.DB.prepare(`
    SELECT
      COUNT(*) AS total_novels,
      COALESCE(SUM(total_chapters), 0) AS total_chapters,
      COALESCE(SUM(glossary_count), 0) AS total_glossary
    FROM novels
    WHERE published = 1
  `).first();
  const translated = await getTranslatedChapterCount(env, ctx);
  return jsonResponse({
    total_novels: row?.total_novels || 0,
    total_chapters: row?.total_chapters || 0,
    total_glossary: row?.total_glossary || 0,
    translated_chapters: translated?.chapters ?? 0,
    translated_novels: translated?.novels ?? 0,
  }, 200, {
    'Cache-Control': 'public, max-age=300, s-maxage=300'
  });
}

// ── Nhật ký cập nhật (GET /api/updates) ─────────────────────────────────────
// Nguồn sự thật: chapters.created_at — đóng dấu MỘT lần khi chương được chèn
// vào D1 (upsert không ghi đè cột này) = thời điểm chương lên site. Không thêm
// bảng log riêng → 0 lượt ghi D1 phát sinh, chỉ thêm index created_at
// (migrations/013) để truy vấn đọc đúng các dòng trong cửa sổ thời gian.
// Nhóm theo ngày giờ Việt Nam (UTC+7) để "hôm nay" khớp cảm nhận độc giả.
const UPDATES_WINDOW_DAYS = 7;
const UPDATES_MAX_GROUPS = 80;

async function getUpdatesFeed(env) {
  const { results } = await env.DB.prepare(`
    SELECT g.novel_slug AS slug, n.title, n.author, n.cover_url, n.genre, n.status,
           g.day, g.count, g.from_chapter, g.to_chapter, g.last_at,
           (SELECT c2.title FROM chapters c2
             WHERE c2.novel_slug = g.novel_slug AND c2.chapter_number = g.to_chapter
             LIMIT 1) AS latest_title
    FROM (
      SELECT c.novel_slug,
             date(c.created_at, '+7 hours') AS day,
             COUNT(*) AS count,
             -- Bỏ chương số 0 (lời tác giả/ngoại truyện/Drive không rõ số)
             -- khi tính chương đầu lô, để không gắn nhầm nhãn "Truyện mới".
             MIN(CASE WHEN c.chapter_number > 0 THEN c.chapter_number END) AS from_chapter,
             MAX(c.chapter_number) AS to_chapter,
             MAX(c.created_at) AS last_at
      FROM chapters c
      WHERE c.created_at >= datetime('now', ?)
      -- "+" chặn SQLite chọn idx_chapters_novel (quét toàn bảng chapters) khi
      -- D1 chưa ANALYZE → luôn dùng idx_chapters_created (created_at > ?).
      GROUP BY +c.novel_slug, day
    ) g
    CROSS JOIN novels n ON n.slug = g.novel_slug AND n.published = 1
    ORDER BY g.last_at DESC
    LIMIT ?
  `).bind(`-${UPDATES_WINDOW_DAYS} days`, UPDATES_MAX_GROUPS).all();

  const items = (results || []).map(r => ({
    slug: r.slug,
    title: r.title,
    author: r.author || '',
    cover_url: r.cover_url || '',
    genre: r.genre || '',
    status: r.status || 'ongoing',
    day: r.day,
    count: Number(r.count) || 0,
    from_chapter: Number(r.from_chapter) || 0,
    to_chapter: Number(r.to_chapter) || 0,
    latest_title: r.latest_title || '',
    // created_at là UTC dạng "YYYY-MM-DD HH:MM:SS" → ISO có hậu tố Z.
    last_at: typeof r.last_at === 'string' ? `${r.last_at.replace(' ', 'T')}Z` : null,
    // Lô bắt đầu đúng từ chương 1 = truyện vừa lên site (không suy diễn gì thêm).
    // Giới hạn đã biết: nếu bật ENABLE_DRIVE_CACHE_WRITES (mặc định tắt), chương
    // cũ tự ghi cache từ Drive khi có người đọc cũng mang created_at mới.
    is_new_novel: Number(r.from_chapter) === 1,
  }));

  const novelsUpdated = new Set(items.map(i => i.slug)).size;
  const totalChapters = items.reduce((sum, i) => sum + i.count, 0);
  return jsonResponse({
    generated_at: new Date().toISOString(),
    window_days: UPDATES_WINDOW_DAYS,
    summary: { novels_updated: novelsUpdated, new_chapters: totalChapters },
    // true = chạm trần UPDATES_MAX_GROUPS, số tổng ở summary có thể thiếu.
    truncated: items.length >= UPDATES_MAX_GROUPS,
    items,
  });
}

// Rate-limit nhẹ theo IP, best-effort trong bộ nhớ của 1 isolate (không cần
// thêm KV/D1 mới). Reset khi Worker khởi động lại isolate — chấp nhận được vì
// mục tiêu chỉ là chặn spam tự động, không phải giới hạn cứng tuyệt đối.
const _rateLimitMap = new Map(); // key -> { count, resetAt }

function checkRateLimit(key, windowMs, maxRequests = 1) {
  const now = Date.now();
  let entry = _rateLimitMap.get(key);
  if (!entry && _rateLimitMap.size >= 5000) {
    for (const [k,v] of _rateLimitMap) if (now > v.resetAt) _rateLimitMap.delete(k);
    if (_rateLimitMap.size >= 5000) return false;
  }
  if (!entry || now > entry.resetAt) {
    entry = { count: 0, resetAt: now + windowMs };
  }
  entry.count++;
  _rateLimitMap.set(key, entry);
  if (_rateLimitMap.size > 5000) {
    for (const [k, v] of _rateLimitMap) if (now > v.resetAt) _rateLimitMap.delete(k);
  }
  return entry.count <= maxRequests;
}

function clientIp(request) {
  return request.headers.get('CF-Connecting-IP') || 'unknown';
}

// Truyện tồn tại VÀ đang công khai? Dùng cho các route ghi công khai (view,
// rate, comment) — không cho ghi số liệu/bình luận vào slug rác hay truyện
// đã bị takedown (F03).
async function isPublishedNovel(env, slug) {
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) return false;
  const row = await env.DB.prepare(`SELECT published FROM novels WHERE slug = ?`).bind(slug).first();
  return Boolean(row && row.published);
}

// ── Lượt đọc THẬT (học từ truyentrung.com) ────────────────────────────────────
// Bản cũ cộng views mỗi lần mở Reader (chặn 10 giây/IP) → lướt mục lục, mở rồi
// thoát ngay cũng tính. Bản mới: Reader xin token khi mở chương (KHÔNG ghi D1),
// chỉ gửi lại sau ≥ 30 giây tab hiển thị + cuộn gần cuối. Token ký HMAC nên
// client không tự đặt thời điểm bắt đầu được. Chưa đặt secret VIEW_TOKEN_SECRET
// (≥ 16 ký tự, `wrangler secret put VIEW_TOKEN_SECRET`) → giữ hành vi cũ để không
// mất số liệu. Cố ý KHÔNG dùng chung SYNC_KEY (lộ khoá này = ghi được D1 qua sync).
const READ_TOKEN_MIN_MS = 25_000;            // client đợi 30 giây; nới 5 giây cho mạng chậm
const READ_TOKEN_MAX_MS = 6 * 3600 * 1000;   // token cũ hơn 6 giờ bị bỏ
const READ_DEDUPE_MS = 10 * 60 * 1000;       // 1 lượt / IP / chương / 10 phút (best-effort)
const READ_NOVEL_DEDUPE_MS = 60 * 1000;      // + tối đa 1 lượt / IP / truyện / phút (chặn xin token hàng loạt chương)
const READ_START_PER_MIN = 20;               // read-start / IP / phút
const READ_IP_DAILY_CAP = 300;               // lượt được đếm / IP / ngày (mỗi isolate)

// Nonce đã dùng: Map RIÊNG (không dùng _rateLimitMap — mục sống 6 giờ sẽ làm đầy
// trần 5000 chung rồi chặn nhầm rate limit của route khác). Đầy thì bỏ mục cũ nhất.
const _usedReadNonces = new Map(); // nonce -> expiresAt
const USED_NONCES_MAX = 20000;
function consumeReadNonce(nonce, now = Date.now()) {
  const exp = _usedReadNonces.get(nonce);
  if (exp && exp > now) return false;
  _usedReadNonces.set(nonce, now + READ_TOKEN_MAX_MS);
  if (_usedReadNonces.size > USED_NONCES_MAX) {
    for (const [k, v] of _usedReadNonces) {
      if (v <= now || _usedReadNonces.size > USED_NONCES_MAX) _usedReadNonces.delete(k);
      if (_usedReadNonces.size <= USED_NONCES_MAX * 0.9) break;
    }
  }
  return true;
}
const VN_OFFSET_MS = 7 * 3600 * 1000;

function viewTokenSecret(env) {
  const s = env.VIEW_TOKEN_SECRET;
  return typeof s === 'string' && s.length >= 16 ? s : null;
}

// 'YYYY-MM-DD' theo giờ Việt Nam — BXH "hôm nay" đổi ngày lúc 0h VN, không phải 7h sáng.
function vnDay(ms = Date.now()) {
  return new Date(ms + VN_OFFSET_MS).toISOString().slice(0, 10);
}

async function hmacSha256Hex(secret, message) {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  return toHex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message)));
}

async function readOptionalJson(request, maxBytes) {
  if (!request.body) return {};
  const parsed = await readLimitedJson(request, maxBytes);
  return parsed.ok && parsed.body && typeof parsed.body === 'object' ? parsed.body : {};
}

function safeChapterNumber(value) {
  return Number.isInteger(value) && value >= 0 && value <= 1_000_000 ? value : 0;
}

async function readStart(env, slug, request) {
  if (!(await isPublishedNovel(env, slug))) return jsonResponse({ error: 'Novel not found' }, 404);
  if (!checkRateLimit(`readstart:${clientIp(request)}`, 60_000, READ_START_PER_MIN)) {
    return jsonResponse({ error: 'Quá nhiều yêu cầu' }, 429, { 'Retry-After': '60' });
  }
  const body = await readOptionalJson(request, 1024);
  const chapter = safeChapterNumber(body.chapter);
  const secret = viewTokenSecret(env);
  if (!secret) return jsonResponse({ token: null, min_seconds: 30 }, 200, { 'Cache-Control': 'no-store' });
  const nonce = toHex(crypto.getRandomValues(new Uint8Array(8)));
  const payload = `${slug}.${chapter}.${Date.now()}.${nonce}`;
  const sig = (await hmacSha256Hex(secret, payload)).slice(0, 32);
  return jsonResponse({ token: `${payload}.${sig}`, min_seconds: 30 }, 200, { 'Cache-Control': 'no-store' });
}

// Trả { chapter, nonce } nếu token hợp lệ cho slug, ngược lại { error }.
async function verifyReadToken(secret, slug, token, now = Date.now()) {
  if (typeof token !== 'string' || token.length > 200) return { error: 'bad_token' };
  const parts = token.split('.');
  if (parts.length !== 5) return { error: 'bad_token' };
  const [tSlug, tChapter, tIssued, nonce, sig] = parts;
  if (tSlug !== slug || !/^\d{1,7}$/.test(tChapter) || !/^\d{10,16}$/.test(tIssued) || !/^[0-9a-f]{16}$/.test(nonce)) {
    return { error: 'bad_token' };
  }
  const expected = (await hmacSha256Hex(secret, parts.slice(0, 4).join('.'))).slice(0, 32);
  if (!timingSafeEqualStr(sig, expected)) return { error: 'bad_token' };
  const age = now - Number(tIssued);
  if (age < READ_TOKEN_MIN_MS) return { error: 'too_early' };
  if (age > READ_TOKEN_MAX_MS) return { error: 'expired' };
  return { chapter: Number(tChapter), nonce };
}

async function trackView(env, slug, request) {
  if (!(await isPublishedNovel(env, slug))) return jsonResponse({ error: 'Novel not found' }, 404);
  const secret = viewTokenSecret(env);
  let dedupeKey = `view:${clientIp(request)}:${slug}`;
  let dedupeMs = 10_000;
  if (secret) {
    const body = await readOptionalJson(request, 1024);
    if (!body.token) return jsonResponse({ ok: true, counted: false, reason: 'token_required' });
    const verified = await verifyReadToken(secret, slug, body.token);
    if (verified.error) return jsonResponse({ ok: false, counted: false, reason: verified.error }, 400);
    // Mỗi token chỉ dùng 1 lần (trong isolate) + 1 lượt / IP / chương / 10 phút
    // + 1 lượt / IP / truyện / phút + trần lượt / IP / ngày. Tất cả là best-effort
    // theo isolate — mục tiêu là chặn bơm số rẻ tiền và giữ số dòng ghi D1 có trần.
    if (!consumeReadNonce(verified.nonce)) {
      return jsonResponse({ ok: true, counted: false, reason: 'duplicate' });
    }
    const ip = clientIp(request);
    if (!checkRateLimit(`viewn:${ip}:${slug}`, READ_NOVEL_DEDUPE_MS)
      || !checkRateLimit(`viewday:${ip}`, 86_400_000, READ_IP_DAILY_CAP)) {
      return jsonResponse({ ok: true, counted: false, throttled: true });
    }
    dedupeKey = `view:${ip}:${slug}:${verified.chapter}`;
    dedupeMs = READ_DEDUPE_MS;
  }
  if (!checkRateLimit(dedupeKey, dedupeMs)) {
    return jsonResponse({ ok: true, counted: false, throttled: true });
  }
  const bumpTotal = env.DB.prepare(`UPDATE novels SET views = views + 1 WHERE slug = ?`).bind(slug);
  try {
    await env.DB.batch([
      bumpTotal,
      env.DB.prepare(`
        INSERT INTO novel_views_daily (slug, day, views) VALUES (?, ?, 1)
        ON CONFLICT(slug, day) DO UPDATE SET views = views + 1
      `).bind(slug, vnDay()),
    ]);
  } catch (err) {
    // Migration 015 chưa chạy → batch (1 transaction) rollback cả hai; vẫn cộng tổng như cũ.
    if (!/no such table/i.test(String(err && err.message))) throw err;
    await env.DB.prepare(`UPDATE novels SET views = views + 1 WHERE slug = ?`).bind(slug).run();
  }
  return jsonResponse({ ok: true, counted: true });
}

const VIEW_PERIOD_DAYS = { day: 1, week: 7, month: 30 };

async function getViewRankings(env, url) {
  const period = url.searchParams.get('period') || 'week';
  const days = VIEW_PERIOD_DAYS[period];
  if (!days) return jsonResponse({ error: "period phải là 'day', 'week' hoặc 'month'" }, 400);
  const limit = Math.min(50, Math.max(1, parseInt(url.searchParams.get('limit') || '20', 10) || 20));
  const since = vnDay(Date.now() - (days - 1) * 86_400_000);
  try {
    const { results } = await env.DB.prepare(`
      SELECT n.slug, n.title, n.original_title, n.author, n.genre, n.status, n.cover_url,
             n.views, n.rating_sum, n.rating_count, n.updated_at, t.period_views
      FROM (
        SELECT slug, SUM(views) AS period_views FROM novel_views_daily
        WHERE day >= ? GROUP BY +slug
      ) t CROSS JOIN novels n ON n.slug = t.slug
      WHERE n.published = 1
      ORDER BY t.period_views DESC, n.views DESC
      LIMIT ?
    `).bind(since, limit).all();
    const items = (results || []).map(row => ({
      ...row,
      rating: row.rating_count > 0 ? Math.round((row.rating_sum / row.rating_count) * 10) / 10 : 0,
      title_is_slug: !String(row.title || '').trim() || String(row.title).trim() === row.slug,
    }));
    return jsonResponse({ period, since, items });
  } catch (err) {
    if (!/no such table/i.test(String(err && err.message))) throw err;
    return jsonResponse({ period, since, items: [], unavailable: true });
  }
}

// ── Góp ý name/cụm từ (học từ sangtacviet "name chung") ──────────────────────
// Người đọc bôi đen cụm sai trong Reader → gửi đề xuất. Admin duyệt → thêm vào
// R2 <slug>/replacements.json (mọi người đọc áp ngay khi đọc, KHÔNG cần dịch
// lại chương) và, nếu có chữ Hán gốc, ghi luôn glossary R2 cho các chương dịch sau.
const SUGGESTION_TEXT_MAX = 100;
const SUGGESTION_ORIGINAL_MAX = 50;
const SUGGESTION_NOTE_MAX = 300;
const MAX_PENDING_SUGGESTIONS = 20;
const PUBLIC_REPLACEMENTS_MAX = 2000;
const SUGGESTION_STATUSES = new Set(['pending', 'approved', 'rejected']);
const SUGGESTION_UNSAFE_RE = /[[\]()!<>*_#`|~\\]/;

function isMissingTableError(err) {
  return /no such table/i.test(String(err && err.message));
}

function cleanShortText(value, max) {
  // Gộp khoảng trắng, bỏ ký tự điều khiển — cụm name chỉ là 1 dòng ngắn.
  const text = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length > max ? null : text;
}

// Đọc-sửa-ghi 1 file JSON trên R2 có điều kiện etag: hai admin duyệt 2 góp ý
// khác nhau của cùng truyện cùng lúc thì bên ghi sau đọc lại và thử lại, không
// đè mất quy tắc của bên kia. File chưa tồn tại → ghi thẳng (khe hở rất nhỏ).
async function updateR2Json(env, key, mutate, attempts = 4) {
  for (let i = 0; i < attempts; i++) {
    const obj = await env.CHAPTERS.get(key);
    let data = null;
    if (obj) { try { data = await obj.json(); } catch { data = null; } }
    const next = mutate(data);
    const body = JSON.stringify(next, null, 2);
    const opts = { httpMetadata: { contentType: 'application/json; charset=utf-8' } };
    if (obj && obj.etag) opts.onlyIf = { etagMatches: obj.etag };
    const put = await env.CHAPTERS.put(key, body, opts);
    if (put !== null) return next; // null = điều kiện etag không khớp → thử lại
  }
  throw new Error(`R2 conflict khi ghi ${key}`);
}

async function loadPublicReplacements(env, slug) {
  try {
    const obj = await env.CHAPTERS.get(`${slug}/replacements.json`);
    if (!obj) return [];
    const data = await obj.json();
    const rules = Array.isArray(data) ? data : (Array.isArray(data?.rules) ? data.rules : []);
    return rules.filter(r => r && typeof r.from === 'string' && typeof r.to === 'string' && r.from.trim());
  } catch {
    return [];
  }
}

async function getPublicReplacements(env, slug) {
  if (!(await isPublishedNovel(env, slug))) return jsonResponse({ error: 'Novel not found' }, 404);
  const rules = await loadPublicReplacements(env, slug);
  // whole: quy tắc công khai chỉ khớp NGUYÊN TỪ — không thay "An" dính liền trong "Anh".
  // LƯU Ý: tiếng Việt tách âm tiết bằng dấu cách nên quy tắc 1 âm tiết "Lâm" → "Lam"
  // VẪN đổi "Lâm Phong" thành "Lam Phong" (trang admin cảnh báo cụm ngắn).
  // Quy tắc cũ không có cờ vẫn trả whole: true (mọi quy tắc công khai là name do admin duyệt).
  return jsonResponse({ slug, rules: rules.map(r => ({ from: r.from, to: r.to, whole: r.whole !== false })) });
}

// ── Chỉ mục name vi → zh (học từ sangtacviet: mỗi từ giữ chữ Hán gốc) ─────────
// Bản dịch AI chỉ có tiếng Việt, nhưng pipeline dịch đã gộp tên mới (zh → vi) vào
// glossary R2 sau mỗi batch → đảo ngược glossary là biết chữ Hán của phần lớn name.
// Reader tải lười khi mở hộp sửa name. Tắt công khai bằng biến PUBLIC_NAMES=off.
const PUBLIC_NAMES_MAX = 20000;
const PUBLIC_NAME_MAX_LEN = 60;

function buildNamesIndex(glossary) {
  const byVi = new Map(); // vi (lower) -> { vi, zh: Set }
  if (!glossary || typeof glossary !== 'object' || Array.isArray(glossary)) return [];
  for (const [zhRaw, viRaw] of Object.entries(glossary)) {
    if (typeof viRaw !== 'string') continue;
    const zh = String(zhRaw).trim();
    const vi = viRaw.replace(/\s+/g, ' ').trim();
    if (!zh || !vi || zh.length > PUBLIC_NAME_MAX_LEN || vi.length > PUBLIC_NAME_MAX_LEN) continue;
    const key = vi.toLowerCase();
    let entry = byVi.get(key);
    if (!entry) {
      if (byVi.size >= PUBLIC_NAMES_MAX) break;
      entry = { vi, zh: new Set() };
      byVi.set(key, entry);
    }
    entry.zh.add(zh);
  }
  return [...byVi.values()]
    .map(e => ({ vi: e.vi, zh: [...e.zh].slice(0, 5) }))
    .sort((a, b) => b.vi.length - a.vi.length || (a.vi < b.vi ? -1 : a.vi > b.vi ? 1 : 0));
}

async function getPublicNames(env, slug) {
  if (String(env.PUBLIC_NAMES || '').toLowerCase() === 'off') return jsonResponse({ error: 'Not found' }, 404);
  if (!(await isPublishedNovel(env, slug))) return jsonResponse({ error: 'Novel not found' }, 404);
  let glossary = {};
  try {
    const obj = await env.CHAPTERS.get(`${slug}/glossary.json`);
    if (obj) glossary = await obj.json();
  } catch { glossary = {}; }
  const names = buildNamesIndex(glossary);
  return jsonResponse({ slug, count: names.length, names });
}

async function glossarySuggestionCreate(request, env, slug) {
  const user = await getUserFromRequest(request, env);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!SLUG_RE.test(slug)) return jsonResponse({ error: 'Slug không hợp lệ' }, 400);
  if (!(await isPublishedNovel(env, slug))) return jsonResponse({ error: 'Novel not found' }, 404);
  const parsed = await readLimitedJson(request, 4 * 1024);
  if (!parsed.ok) return jsonResponse({ error: 'Invalid JSON body or payload too large' }, parsed.status);
  const body = parsed.body || {};
  const fromText = cleanShortText(body.from, SUGGESTION_TEXT_MAX);
  const toText = cleanShortText(body.to, SUGGESTION_TEXT_MAX);
  const original = cleanShortText(body.original, SUGGESTION_ORIGINAL_MAX);
  const note = cleanShortText(body.note, SUGGESTION_NOTE_MAX);
  if (!fromText || !toText) {
    return jsonResponse({ error: `Cụm gốc và cụm đề xuất phải từ 1 đến ${SUGGESTION_TEXT_MAX} ký tự` }, 400);
  }
  if (fromText === toText) return jsonResponse({ error: 'Cụm đề xuất phải khác cụm hiện tại' }, 400);
  if ([...fromText].length < 2) return jsonResponse({ error: 'Cụm gốc phải có ít nhất 2 ký tự' }, 400);
  // Quy tắc công khai được chèn vào markdown chương của MỌI người đọc → không cho
  // ký tự markdown/HTML (chặn chèn ảnh theo dõi, link lạ, phá định dạng).
  if (SUGGESTION_UNSAFE_RE.test(fromText) || SUGGESTION_UNSAFE_RE.test(toText)) {
    return jsonResponse({ error: 'Không dùng các ký tự [ ] ( ) ! < > * _ # ` | ~ \\ trong góp ý' }, 400);
  }
  if (original === null) return jsonResponse({ error: `Chữ gốc tối đa ${SUGGESTION_ORIGINAL_MAX} ký tự` }, 400);
  if (note === null) return jsonResponse({ error: `Ghi chú tối đa ${SUGGESTION_NOTE_MAX} ký tự` }, 400);
  const chapter = Number.isInteger(body.chapter) && body.chapter >= 0 && body.chapter <= 1_000_000 ? body.chapter : null;
  try {
    // Kiểm tra hạn mức pending + ghi trong MỘT statement (giống novelRequestCreate).
    const { meta } = await env.DB.prepare(`
      INSERT INTO glossary_suggestions (slug, user_id, chapter, from_text, to_text, original, note)
      SELECT ?, ?, ?, ?, ?, ?, ?
      WHERE (SELECT COUNT(*) FROM glossary_suggestions WHERE user_id = ? AND status = 'pending') < ?
    `).bind(slug, user.id, chapter, fromText, toText, original || null, note || null, user.id, MAX_PENDING_SUGGESTIONS).run();
    if (!meta.changes) {
      return jsonResponse({ error: `Bạn đang có ${MAX_PENDING_SUGGESTIONS} góp ý chờ duyệt, vui lòng đợi admin xử lý.` }, 429);
    }
    return jsonResponse({ id: meta.last_row_id }, 201);
  } catch (err) {
    if (isMissingTableError(err)) return jsonResponse({ error: 'Tính năng góp ý chưa sẵn sàng' }, 503);
    throw err;
  }
}

async function glossarySuggestionsMine(request, env) {
  const user = await getUserFromRequest(request, env);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  try {
    const { results } = await env.DB.prepare(`
      SELECT id, slug, chapter, from_text, to_text, original, note, status, admin_note, created_at, reviewed_at
      FROM glossary_suggestions WHERE user_id = ? ORDER BY id DESC LIMIT 100
    `).bind(user.id).all();
    return jsonResponse(results || []);
  } catch (err) {
    if (isMissingTableError(err)) return jsonResponse([]);
    throw err;
  }
}

async function adminGlossarySuggestionsList(request, env, url) {
  if (!(await isAdminRequest(request, env))) return jsonResponse({ error: 'Unauthorized' }, 403);
  const status = url.searchParams.get('status');
  const slug = url.searchParams.get('slug');
  const where = [];
  const binds = [];
  if (status) {
    if (!SUGGESTION_STATUSES.has(status)) return jsonResponse({ error: 'status không hợp lệ' }, 400);
    where.push('s.status = ?'); binds.push(status);
  }
  if (slug) {
    if (!SLUG_RE.test(slug)) return jsonResponse({ error: 'Slug không hợp lệ' }, 400);
    where.push('s.slug = ?'); binds.push(slug);
  }
  try {
    const { results } = await env.DB.prepare(`
      SELECT s.id, s.slug, COALESCE(n.title, s.slug) AS novel_title, s.chapter, s.from_text, s.to_text,
             s.original, s.note, s.status, s.admin_note, s.created_at, s.reviewed_at,
             s.user_id, COALESCE(u.name, '') AS user_name, COALESCE(u.email, '') AS email
      FROM glossary_suggestions s
      LEFT JOIN users u ON u.id = s.user_id
      LEFT JOIN novels n ON n.slug = s.slug
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY s.id DESC LIMIT 200
    `).bind(...binds).all();
    return jsonResponse(results || []);
  } catch (err) {
    if (isMissingTableError(err)) return jsonResponse([]);
    throw err;
  }
}

async function adminGlossarySuggestionReview(request, env, id) {
  if (!(await isAdminRequest(request, env))) return jsonResponse({ error: 'Unauthorized' }, 403);
  const parsed = await readLimitedJson(request, DEFAULT_JSON_MAX_BYTES);
  if (!parsed.ok) return jsonResponse({ error: 'Invalid JSON body or payload too large' }, parsed.status);
  const body = parsed.body || {};
  const status = String(body.status || '');
  if (status !== 'approved' && status !== 'rejected') {
    return jsonResponse({ error: "status chỉ nhận 'approved' hoặc 'rejected'" }, 400);
  }
  const adminNote = cleanShortText(body.admin_note, MAX_REQUEST_NOTE_LENGTH);
  if (adminNote === null) return jsonResponse({ error: `Ghi chú admin tối đa ${MAX_REQUEST_NOTE_LENGTH} ký tự` }, 400);

  let row;
  try {
    row = await env.DB.prepare(`SELECT * FROM glossary_suggestions WHERE id = ?`).bind(id).first();
  } catch (err) {
    if (isMissingTableError(err)) return jsonResponse({ error: 'Tính năng góp ý chưa sẵn sàng' }, 503);
    throw err;
  }
  if (!row) return jsonResponse({ error: 'Không tìm thấy góp ý' }, 404);
  if (row.status !== 'pending') return jsonResponse({ error: 'Góp ý này đã được xử lý trước đó' }, 409);

  // Admin được sửa lại cụm đề xuất / chữ gốc trước khi duyệt.
  const toText = body.to !== undefined ? cleanShortText(body.to, SUGGESTION_TEXT_MAX) : row.to_text;
  const original = body.original !== undefined ? cleanShortText(body.original, SUGGESTION_ORIGINAL_MAX) : (row.original || '');
  if (status === 'approved' && (!toText || original === null || SUGGESTION_UNSAFE_RE.test(toText))) {
    return jsonResponse({ error: 'Cụm đề xuất/chữ gốc không hợp lệ' }, 400);
  }
  const applyGlossary = status === 'approved' && body.apply_glossary !== false && Boolean(original);

  // Giữ chỗ trước (pending → status) để 2 admin duyệt cùng lúc không ghi R2 hai lần.
  const { meta } = await env.DB.prepare(`
    UPDATE glossary_suggestions SET status = ?, admin_note = ?, to_text = ?, original = ?, reviewed_at = datetime('now')
    WHERE id = ? AND status = 'pending'
  `).bind(status, adminNote || null, toText || row.to_text, original || null, id).run();
  if (!meta.changes) return jsonResponse({ error: 'Góp ý này đã được xử lý trước đó' }, 409);

  let glossaryCount = null;
  if (status === 'approved') {
    try {
      // Glossary TRƯỚC, quy tắc công khai SAU: nếu bước sau lỗi thì góp ý quay về
      // pending mà người đọc chưa thấy gì; duyệt lại ghi đè cùng giá trị (idempotent).
      if (applyGlossary) {
        const glossary = await updateR2Json(env, `${row.slug}/glossary.json`, data => {
          const g = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
          g[original] = toText;
          return g;
        });
        glossaryCount = Object.keys(glossary).length;
        await env.DB.prepare(`UPDATE novels SET glossary_count = ? WHERE slug = ?`).bind(glossaryCount, row.slug).run();
      }
      await updateR2Json(env, `${row.slug}/replacements.json`, data => {
        const rules = (Array.isArray(data?.rules) ? data.rules : Array.isArray(data) ? data : [])
          .filter(r => r && typeof r.from === 'string' && typeof r.to === 'string');
        const idx = rules.findIndex(r => r.from.toLowerCase() === row.from_text.toLowerCase());
        const rule = { from: row.from_text, to: toText, whole: true, suggestion_id: id, updated_at: new Date().toISOString() };
        if (idx >= 0) rules[idx] = { ...rules[idx], ...rule };
        else rules.push(rule);
        return { rules: rules.slice(-PUBLIC_REPLACEMENTS_MAX) };
      });
    } catch (err) {
      // R2 lỗi → trả góp ý về pending để admin duyệt lại, không "duyệt mà không áp".
      await env.DB.prepare(`UPDATE glossary_suggestions SET status = 'pending', reviewed_at = NULL WHERE id = ?`).bind(id).run();
      console.error('Apply glossary suggestion failed:', err && err.stack ? err.stack : err);
      return jsonResponse({ error: 'Không ghi được R2, góp ý vẫn ở trạng thái chờ' }, 502);
    }
    const origin = new URL(request.url).origin;
    await purgeEdgeCache([`${origin}/api/novels/${row.slug}/replacements`, `${origin}/api/novels/${row.slug}/names`]);
  }
  await env.DB.prepare(`INSERT INTO admin_actions (action, slug, note) VALUES (?, ?, ?)`)
    .bind(`glossary_suggestion_${status}`, row.slug, `#${id}: ${row.from_text} → ${toText || row.to_text}`.slice(0, 2000)).run();
  return jsonResponse({ ok: true, status, applied_glossary: applyGlossary, glossary_count: glossaryCount });
}

// ── Cài đặt người dùng đồng bộ theo tài khoản (học từ truyentrung) ──────────
const PREFS_MAX_BYTES = 48 * 1024;
const PREFS_ALLOWED_KEYS = new Set(['v', 'reader', 'replacements']);

async function userPrefsGet(request, env) {
  const user = await getUserFromRequest(request, env);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  try {
    const row = await env.DB.prepare(`SELECT prefs, updated_at, client_updated_at FROM user_prefs WHERE user_id = ?`)
      .bind(user.id).first();
    if (!row) return jsonResponse({ prefs: null, updated_at: null, client_updated_at: null });
    let prefs = null;
    try { prefs = JSON.parse(row.prefs); } catch { prefs = null; }
    return jsonResponse({ prefs, updated_at: row.updated_at, client_updated_at: row.client_updated_at });
  } catch (err) {
    if (isMissingTableError(err)) return jsonResponse({ prefs: null, updated_at: null, client_updated_at: null, unavailable: true });
    throw err;
  }
}

async function userPrefsPut(request, env) {
  const user = await getUserFromRequest(request, env);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  const parsed = await readLimitedJson(request, PREFS_MAX_BYTES);
  if (!parsed.ok) return jsonResponse({ error: 'Invalid JSON body or payload too large' }, parsed.status);
  const prefs = parsed.body && parsed.body.prefs;
  if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs)) {
    return jsonResponse({ error: 'prefs phải là object' }, 400);
  }
  for (const key of Object.keys(prefs)) {
    if (!PREFS_ALLOWED_KEYS.has(key)) return jsonResponse({ error: `Khoá prefs không hỗ trợ: ${key.slice(0, 40)}` }, 400);
  }
  const serialized = JSON.stringify(prefs);
  if (serialized.length > PREFS_MAX_BYTES - 1024) return jsonResponse({ error: 'prefs quá lớn' }, 413);
  // Kẹp mốc client không vượt giờ server + 5 phút: một máy lệch đồng hồ không
  // được khoá đồng bộ của mọi máy khác (409 mãi) bằng mốc ở tương lai.
  const rawClientAt = Number.isSafeInteger(parsed.body.client_updated_at) ? parsed.body.client_updated_at : null;
  const clientUpdatedAt = rawClientAt === null ? null : Math.min(rawClientAt, Date.now() + 5 * 60 * 1000);
  try {
    // Cùng cơ chế chống ghi đè bản mới bằng request cũ như reading_progress (C03).
    const { meta } = await env.DB.prepare(`
      INSERT INTO user_prefs (user_id, prefs, updated_at, client_updated_at)
      VALUES (?, ?, datetime('now'), ?)
      ON CONFLICT(user_id) DO UPDATE SET
        prefs = excluded.prefs, updated_at = excluded.updated_at, client_updated_at = excluded.client_updated_at
      WHERE excluded.client_updated_at IS NULL
         OR user_prefs.client_updated_at IS NULL
         OR excluded.client_updated_at >= user_prefs.client_updated_at
    `).bind(user.id, serialized, clientUpdatedAt).run();
    if (!meta.changes) return jsonResponse({ ok: false, error: 'Đã có cài đặt mới hơn trên server' }, 409);
    return jsonResponse({ ok: true, client_updated_at: clientUpdatedAt });
  } catch (err) {
    if (isMissingTableError(err)) return jsonResponse({ error: 'Tính năng đồng bộ chưa sẵn sàng' }, 503);
    throw err;
  }
}

// F02: mỗi định danh (user đăng nhập hoặc guest_id do client tự sinh) chỉ có
// MỘT phiếu đánh giá / truyện — gửi lại thì CẬP NHẬT phiếu cũ, không cộng dồn
// vô hạn. guest_id chỉ để chống double-submit vô ý, KHÔNG phải chống gian lận
// tuyệt đối (client kiểm soát giá trị này). Nếu không có user lẫn guest_id,
// từ chối thay vì âm thầm cộng dồn không định danh (hành vi cũ, đã gây lỗi).
async function rateNovel(env, slug, request) {
  if (!(await isPublishedNovel(env, slug))) return jsonResponse({ error: 'Novel not found' }, 404);
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'Invalid JSON' }, 400); }
  const stars = parseInt(body.stars);
  if (!stars || stars < 1 || stars > 5) return jsonResponse({ error: 'stars must be 1-5' }, 400);

  const user = await getUserFromRequest(request, env);
  const guestId = (request.headers.get('X-Guest-Id') || '').trim();
  if (!user && (!guestId || guestId.length > 100 || !/^[A-Za-z0-9_-]+$/.test(guestId))) {
    return jsonResponse({ error: 'Thiếu định danh người đánh giá (đăng nhập hoặc guest_id hợp lệ)' }, 400);
  }

  // Vẫn giữ rate limit chống double-submit nhanh (double click, script lặp).
  const identityKey = user ? `u:${user.id}` : `g:${guestId}`;
  if (!checkRateLimit(`rate:${identityKey}:${slug}`, 5_000)) {
    return jsonResponse({ error: 'Vui lòng thử lại sau vài giây' }, 429);
  }

  if (user) {
    await env.DB.prepare(`
      INSERT INTO novel_ratings (slug, user_id, stars, updated_at) VALUES (?, ?, ?, datetime('now'))
      ON CONFLICT(slug, user_id) WHERE user_id IS NOT NULL
      DO UPDATE SET stars = excluded.stars, updated_at = datetime('now')
    `).bind(slug, user.id, stars).run();
  } else {
    await env.DB.prepare(`
      INSERT INTO novel_ratings (slug, guest_id, stars, updated_at) VALUES (?, ?, ?, datetime('now'))
      ON CONFLICT(slug, guest_id) WHERE guest_id IS NOT NULL
      DO UPDATE SET stars = excluded.stars, updated_at = datetime('now')
    `).bind(slug, guestId, stars).run();
  }

  const agg = await env.DB.prepare(`
    SELECT COALESCE(SUM(stars), 0) AS rating_sum, COUNT(*) AS rating_count
    FROM novel_ratings WHERE slug = ?
  `).bind(slug).first();
  await env.DB.prepare(`
    UPDATE novels SET rating_sum = ?, rating_count = ? WHERE slug = ?
  `).bind(agg.rating_sum, agg.rating_count, slug).run();

  const avg = agg.rating_count > 0 ? Math.round((agg.rating_sum / agg.rating_count) * 10) / 10 : 0;
  return jsonResponse({ ok: true, rating: avg, rating_count: agg.rating_count });
}



/**
 * Xác thực admin: Worker không giữ session token (token sống trong Python
 * backend), nên khi có Authorization header thì hỏi backend qua BACKEND_URL.
 * Không có BACKEND_URL (chế độ Cloudflare thuần) → mọi request là guest.
 */
const ADMIN_TOKEN_TTL_SEC = 7 * 24 * 3600;
const WORKER_ADMIN_TOKEN_RE = /^adm_(\d+)_([0-9a-f]{64})$/;

function workerAdminSigningKey(env) {
  const base = (typeof env?.AUTH_SECRET === 'string' && env.AUTH_SECRET.length >= 16)
    ? env.AUTH_SECRET
    : (typeof env?.ADMIN_PASSWORD === 'string' ? env.ADMIN_PASSWORD : '');
  return base ? `hacdao-admin-v1:${base}` : '';
}

async function issueWorkerAdminToken(env, nowSec = Math.floor(Date.now() / 1000)) {
  const key = workerAdminSigningKey(env);
  if (!key) return null;
  const exp = nowSec + ADMIN_TOKEN_TTL_SEC;
  const sig = await hmacSha256Hex(key, `adm:v1:${exp}`);
  return `adm_${exp}_${sig}`;
}

async function verifyWorkerAdminToken(token, env, nowSec = Math.floor(Date.now() / 1000)) {
  if (!token || typeof env?.ADMIN_PASSWORD !== 'string' || !env.ADMIN_PASSWORD) return false;
  const m = WORKER_ADMIN_TOKEN_RE.exec(token);
  if (!m) return false;
  const exp = parseInt(m[1], 10);
  if (!Number.isFinite(exp) || exp <= nowSec) return false;
  const key = workerAdminSigningKey(env);
  if (!key) return false;
  const expected = await hmacSha256Hex(key, `adm:v1:${exp}`);
  return timingSafeEqualStr(m[2], expected);
}

async function handleAdminAuth(request, url, env, path) {
  const hasWorkerAdmin = typeof env?.ADMIN_PASSWORD === 'string' && env.ADMIN_PASSWORD.length > 0;

  if (path === '/api/auth/login') {
    if (!hasWorkerAdmin) return proxyToBackend(request, url, env);
    let body;
    try { body = await request.json(); }
    catch { return jsonResponse({ detail: 'Dữ liệu đăng nhập không hợp lệ' }, 400, { 'Cache-Control': 'no-store' }); }
    const password = typeof body?.password === 'string' ? body.password : '';
    if (!password) {
      return jsonResponse({ detail: 'Vui lòng nhập mật khẩu quản trị' }, 400, { 'Cache-Control': 'no-store' });
    }
    if (!timingSafeEqualStr(password, env.ADMIN_PASSWORD)) {
      return jsonResponse({ detail: 'Sai mật khẩu quản trị' }, 401, { 'Cache-Control': 'no-store' });
    }
    const token = await issueWorkerAdminToken(env);
    return jsonResponse({ status: 'success', token }, 200, { 'Cache-Control': 'no-store' });
  }

  if (path === '/api/auth/verify') {
    const auth = request.headers.get('Authorization') || '';
    const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
    if (token && !USER_TOKEN_RE.test(token) && await verifyWorkerAdminToken(token, env)) {
      return jsonResponse({ status: 'valid', mode: 'worker' }, 200, { 'Cache-Control': 'no-store' });
    }
    if (env?.BACKEND_URL && !WORKER_ADMIN_TOKEN_RE.test(token)) {
      return proxyToBackend(request, url, env);
    }
    return jsonResponse({ detail: 'Phiên quản trị không hợp lệ hoặc đã hết hạn' }, 401, { 'Cache-Control': 'no-store' });
  }

  // POST /api/auth/logout
  const auth = request.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
  if (hasWorkerAdmin && (!env?.BACKEND_URL || WORKER_ADMIN_TOKEN_RE.test(token))) {
    return jsonResponse({ status: 'logged_out' }, 200, { 'Cache-Control': 'no-store' });
  }
  return proxyToBackend(request, url, env);
}

async function isAdminRequest(request, env) {
  const auth = request.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ')) return false;
  const token = auth.slice('Bearer '.length);
  // Token độc giả (sinh bởi createUserSession: 'u_' + 64 ký tự hex thường)
  // KHÔNG bao giờ là admin — không forward sang backend (tránh lộ session
  // người dùng cho bên thứ ba và tốn 1 round-trip vô ích). So ĐÚNG định dạng
  // thay vì chỉ prefix 'u_': token admin secrets.token_urlsafe(32) cũng có thể
  // tình cờ bắt đầu bằng 'u_' và vẫn phải được hỏi backend.
  if (USER_TOKEN_RE.test(token)) return false;
  if (await verifyWorkerAdminToken(token, env)) return true;
  if (!env.BACKEND_URL) return false;
  try {
    const res = await fetch(`${env.BACKEND_URL}/api/auth/verify`, {
      headers: { Authorization: auth },
      signal: AbortSignal.timeout(3000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

// Field công khai của novel — đồng bộ với _PUBLIC_FIELDS trong routers/novels.py.
// KHÔNG có source_url/last_translated_url (lộ nguồn crawl) và glossary (nặng, chỉ admin).
const NOVEL_PUBLIC_FIELDS = [
  'slug', 'title', 'original_title', 'author', 'genre', 'notes',
  'total_chapters', 'cover_url', 'translation_style', 'status', 'updated_at', 'synopsis',
  // Migration 020: tag phụ tách khỏi genre (cột chưa có → không có key, frontend hiểu là rỗng).
  'tags',
];

async function getNovel(env, slug, request, ctx) {
  const novel = await env.DB.prepare(`
    SELECT * FROM novels WHERE slug = ?
  `).bind(slug).first();

  if (!novel) return jsonResponse({ error: 'Novel not found' }, 404);

  const isAdmin = request && await isAdminRequest(request, env);
  if (!novel.published && !isAdmin) {
    // F03: guest coi truyện bị gỡ như KHÔNG tồn tại — không phân biệt với 404
    // thật để tránh xác nhận sự tồn tại của nội dung đã bị gỡ. Admin vẫn xem
    // được (để quản lý/restore) — xử lý ở nhánh admin bên dưới như cũ.
    return jsonResponse({ error: 'Novel not found' }, 404);
  }

  // chapter_count phải dùng CÙNG công thức với getNovels(): đếm số chương
  // dương KHÁC NHAU, không đếm số dòng thô vì một lần đồng bộ lỗi có thể tạo
  // nhiều filename cho cùng chapter_number. Author note không có số không
  // được tính vào tiến độ dịch.
  // Dùng chung bộ nhớ (slug, updated_at) với danh sách: truyện không có sync
  // mới thì không phải đếm lại toàn bộ chương của nó mỗi lần cache hết hạn.
  const chapStats = (await chapterStatsForRows(env, ctx, [{ slug: novel.slug, updated_at: novel.updated_at }])).get(novel.slug);
  const chapter_count = chapStats?.chapter_count || 0;
  const latest_chapter_title = chapStats?.latest_chapter_title || null;

  const common = {
    chapter_count,
    latest_chapter_title,
    // title trống hoặc chỉ là slug (dữ liệu import thiếu tên) → giữ nguyên
    // giá trị cũ nhưng báo cờ để frontend tự dùng tên fallback đẹp hơn.
    title_is_slug: !String(novel.title || '').trim() || String(novel.title).trim() === novel.slug,
    last_translated_at: novel.updated_at
      ? Math.floor(Date.parse(/Z$|[+-]\d{2}:\d{2}$/.test(novel.updated_at) ? novel.updated_at : novel.updated_at.replace(' ', 'T') + 'Z') / 1000)
      : null,
    glossary_count: novel.glossary_count || 0,
    // Điểm thật từ novel_ratings (đã tổng hợp vào novels khi chấm) — NovelRating hiển thị.
    rating: novel.rating_count > 0 ? Math.round((novel.rating_sum / novel.rating_count) * 10) / 10 : 0,
    rating_count: novel.rating_count || 0,
    // Migration 016: số bản dịch phụ đang published (cột chưa có → 0). Frontend
    // chỉ tải /editions khi > 0 để truyện thường không tốn thêm request.
    edition_count: Number(novel.edition_count) || 0,
  };

  if (!isAdmin) {
    // Guest: chỉ field whitelist + thống kê
    const pub = {};
    for (const k of NOVEL_PUBLIC_FIELDS) if (k in novel) pub[k] = novel[k];
    // Lọc dòng ghi công audiotruyenfull ("Epub tạo bởi...", "Nguồn:") khi trả về.
    if (typeof pub.synopsis === 'string') pub.synopsis = cleanSynopsis(pub.synopsis);
    pub.synopsis_short = synopsisShort(pub.synopsis);
    // synopsis preview: cắt 500 ký tự cho NovelPage, lazy load full qua /synopsis
    if (pub.synopsis && pub.synopsis.length > 500) {
      pub.synopsis_preview = pub.synopsis.slice(0, 500);
      pub.synopsis = pub.synopsis.slice(0, 500);
      pub.has_more_synopsis = true;
    } else {
      pub.synopsis_preview = pub.synopsis || '';
      pub.has_more_synopsis = false;
    }
    return jsonResponse({ ...pub, ...common });
  }

  // Admin: full novel.json gồm glossary (đọc từ R2 do giới hạn row D1)
  try {
    const glossaryObj = await env.CHAPTERS.get(`${slug}/glossary.json`);
    if (glossaryObj) {
      novel.glossary = await glossaryObj.json();
    } else {
      novel.glossary = JSON.parse(novel.glossary || '{}');
    }
  } catch (err) {
    console.error('Error fetching glossary from R2:', err);
    try {
      novel.glossary = JSON.parse(novel.glossary || '{}');
    } catch {
      novel.glossary = {};
    }
  }
  return jsonResponse({ ...novel, ...common });
}

// ── Cache EPUB (Google Drive) ở edge ─────────────────────────────────────────
// Response do Worker tạo KHÔNG tự vào edge cache dù có Cache-Control, nên mỗi
// lượt mở EPUB là một lần tải cả file từ Drive (chậm, dễ bị Drive giới hạn).
// Ghi vào Cache API theo key (slug, drive_file_id): đổi file trên Drive → key mới.
// Vẫn đọc D1 trước (1 dòng) để truyện bị gỡ không bao giờ trả bản đã cache.
// Bộ nhớ: tee() giữ phần chênh giữa nhánh ghi cache và nhánh trả client trong RAM
// isolate (128 MB) — tệ nhất bằng cả file nếu client chậm. Chỉ cache khi Drive
// báo Content-Length ≤ 20 MB; lớn hơn hoặc không rõ kích thước → stream như cũ.
const EPUB_EDGE_CACHE_MAX_BYTES = 20 * 1024 * 1024;
const EPUB_EDGE_CACHE_TTL_S = 7 * 24 * 3600;

// Ngưỡng lát Range đọc chương (≤ 512 KB) được tính vào hạn mức đọc chương thay vì tải nguyên cuốn.
const EPUB_SMALL_RANGE_MAX_BYTES = 512 * 1024;

function parseHttpRange(rangeHeader, totalSize) {
  if (!rangeHeader || typeof rangeHeader !== 'string') return null;
  const m = rangeHeader.trim().match(/^bytes=(\d*)-(\d*)$/i);
  if (!m) return { invalid: true };
  const [, startStr, endStr] = m;
  if (!Number.isSafeInteger(totalSize) || totalSize <= 0) return { invalid: true };
  let start;
  let end;
  if (startStr === '' && endStr === '') return { invalid: true };
  if (startStr === '') {
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(startStr);
    if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) return { invalid: true };
    if (endStr === '') {
      end = totalSize - 1;
    } else {
      end = Number(endStr);
      if (!Number.isSafeInteger(end) || end < start) return { invalid: true };
      end = Math.min(end, totalSize - 1);
    }
  }
  return { start, end, length: end - start + 1 };
}

function isSmallEpubRangeHeader(rangeHeader) {
  if (!rangeHeader || typeof rangeHeader !== 'string') return false;
  const m = rangeHeader.trim().match(/^bytes=(\d*)-(\d*)$/i);
  if (!m) return false;
  const [, startStr, endStr] = m;
  if (startStr === '' && endStr !== '') {
    const suffix = Number(endStr);
    return Number.isSafeInteger(suffix) && suffix > 0 && suffix <= EPUB_SMALL_RANGE_MAX_BYTES;
  }
  if (startStr !== '' && endStr !== '') {
    const s = Number(startStr);
    const e = Number(endStr);
    return Number.isSafeInteger(s) && Number.isSafeInteger(e) && e >= s && (e - s + 1) <= EPUB_SMALL_RANGE_MAX_BYTES;
  }
  return false;
}

function epubResponse(body, slug, extraHeaders = {}, status = 200) {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'application/epub+zip',
      'Content-Disposition': `inline; filename="${slug}.epub"`,
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Range, Content-Length',
      'Cache-Control': 'public, max-age=86400',
      ...extraHeaders,
    },
  });
}

function rangeNotSatisfiable(totalSize) {
  return new Response(null, {
    status: 416,
    headers: {
      'Content-Range': `bytes */${totalSize}`,
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Range, Content-Length',
      'Cache-Control': 'no-store',
    },
  });
}

async function sliceBufferResponse(arrayBuffer, slug, rangeHeader, isHead, extraHeaders = {}) {
  const totalSize = arrayBuffer.byteLength;
  if (isHead) {
    return epubResponse(null, slug, { ...extraHeaders, 'Content-Length': String(totalSize) }, 200);
  }
  if (rangeHeader) {
    const parsed = parseHttpRange(rangeHeader, totalSize);
    if (!parsed || parsed.invalid) return rangeNotSatisfiable(totalSize);
    const slice = arrayBuffer.slice(parsed.start, parsed.end + 1);
    return epubResponse(slice, slug, {
      ...extraHeaders,
      'Content-Range': `bytes ${parsed.start}-${parsed.end}/${totalSize}`,
      'Content-Length': String(parsed.length),
    }, 206);
  }
  return epubResponse(arrayBuffer, slug, { ...extraHeaders, 'Content-Length': String(totalSize) }, 200);
}

async function getEpub(env, slug, ctx, request = null) {
  const isHead = request?.method === 'HEAD';
  const rangeHeader = request?.headers?.get('Range') || '';

  // 1. Kiểm tra drive_file_id từ Google Drive Library trong D1
  const novel = await env.DB.prepare(`SELECT drive_file_id, published FROM novels WHERE slug = ?`).bind(slug).first();
  // F03: truyện bị gỡ không được tiếp tục trả EPUB qua Drive/R2 fallback nào.
  if (novel && !novel.published) return jsonResponse({ error: 'Novel not found' }, 404);
  if (novel?.drive_file_id) {
    const cache = globalThis.caches?.default;
    const cacheKey = new Request(
      `https://epub-cache.hacdao.internal/${slug}/${encodeURIComponent(novel.drive_file_id)}`, { method: 'GET' });
    if (cache) {
      try {
        const hit = await cache.match(cacheKey);
        if (hit) {
          const len = Number(hit.headers.get('Content-Length'));
          if (isHead && Number.isSafeInteger(len) && len > 0) {
            return epubResponse(null, slug, { 'X-Worker-Cache': 'HIT', 'Content-Length': String(len) });
          }
          if (hit.body) {
            if (rangeHeader) {
              const buf = await hit.arrayBuffer();
              return sliceBufferResponse(buf, slug, rangeHeader, false, { 'X-Worker-Cache': 'HIT' });
            }
            return epubResponse(hit.body, slug, { 'X-Worker-Cache': 'HIT', ...(len ? { 'Content-Length': String(len) } : {}) });
          }
        }
      } catch { /* cache lỗi → tải từ Drive */ }
    }
    const driveUrl = `https://drive.usercontent.google.com/download?id=${novel.drive_file_id}&export=download&confirm=t`;
    try {
      const fetchOpts = {
        redirect: 'follow',
        signal: AbortSignal.timeout(
          rangeHeader || isHead ? UPSTREAM_DRIVE_RANGE_TIMEOUT_MS : UPSTREAM_DRIVE_EPUB_TIMEOUT_MS,
        ),
      };
      if (rangeHeader) fetchOpts.headers = { Range: rangeHeader };
      const driveRes = await fetch(driveUrl, fetchOpts);
      if ((driveRes.ok || driveRes.status === 206) && (driveRes.body || isHead)) {
        const len = Number(driveRes.headers.get('Content-Length'));
        const sizeHeader = Number.isSafeInteger(len) && len > 0 ? { 'Content-Length': String(len) } : {};
        const contentRange = driveRes.headers.get('Content-Range');
        // Drive trả trang HTML (cảnh báo virus/quá hạn mức) với status 200 → không cache.
        const isHtml = /text\/html/i.test(driveRes.headers.get('Content-Type') || '');
        if (driveRes.status === 206 && contentRange && !isHtml) {
          return epubResponse(isHead ? null : driveRes.body, slug, {
            'Content-Range': contentRange,
            ...sizeHeader,
          }, 206);
        }
        if (cache && !isHtml && !rangeHeader && !isHead && sizeHeader['Content-Length'] && len <= EPUB_EDGE_CACHE_MAX_BYTES) {
          const [toClient, toCache] = driveRes.body.tee();
          const put = cache.put(cacheKey, new Response(toCache, {
            headers: {
              'Content-Type': 'application/epub+zip',
              'Content-Length': String(len),
              'Cache-Control': `public, max-age=${EPUB_EDGE_CACHE_TTL_S}`,
            },
          })).catch(() => {});
          if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(put);
          return epubResponse(toClient, slug, { 'X-Worker-Cache': 'MISS', ...sizeHeader });
        }
        if (rangeHeader && !isHtml) {
          const buf = await driveRes.arrayBuffer();
          return sliceBufferResponse(buf, slug, rangeHeader, isHead);
        }
        return epubResponse(isHead ? null : driveRes.body, slug, sizeHeader);
      }
    } catch { /* fallback to R2 */ }
  }

  // 2. Fallback: EPUB từ R2 key "<slug>/book.epub" — hỗ trợ HEAD + HTTP Range (206) gốc từ R2
  const r2Key = `${slug}/book.epub`;
  if (isHead || rangeHeader) {
    const headObj = typeof env.CHAPTERS?.head === 'function' ? await env.CHAPTERS.head(r2Key) : null;
    if (isHead) {
      if (!headObj) return jsonResponse({ error: 'EPUB chưa có cho truyện này.' }, 404);
      return epubResponse(null, slug, { 'Content-Length': String(headObj.size) }, 200);
    }
    if (headObj) {
      const parsed = parseHttpRange(rangeHeader, headObj.size);
      if (!parsed || parsed.invalid) return rangeNotSatisfiable(headObj.size);
      const rangedObj = await env.CHAPTERS.get(r2Key, { range: { offset: parsed.start, length: parsed.length } });
      if (!rangedObj) return jsonResponse({ error: 'EPUB chưa có cho truyện này.' }, 404);
      return epubResponse(rangedObj.body, slug, {
        'Content-Range': `bytes ${parsed.start}-${parsed.end}/${headObj.size}`,
        'Content-Length': String(parsed.length),
      }, 206);
    }
  }

  const obj = await env.CHAPTERS.get(r2Key);
  if (!obj) {
    return jsonResponse({ error: 'EPUB chưa có cho truyện này.' }, 404);
  }
  const sizeHeaders = Number.isSafeInteger(obj.size) && obj.size >= 0 ? { 'Content-Length': String(obj.size) } : {};
  if (rangeHeader) {
    const buf = await obj.arrayBuffer();
    return sliceBufferResponse(buf, slug, rangeHeader, false);
  }
  return epubResponse(obj.body, slug, sizeHeaders, 200);
}
function catalogChapterNumber(item) {
  const raw = item?.chapter_number ?? item?.number;
  const number = Number(raw);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function canonicalChapterScore(item, number) {
  const n = escapeRegex(number);
  const title = String(item?.title || '');
  const filename = String(item?.filename || '');
  let score = 0;
  if (new RegExp(`(?:第\\s*0*${n}\\s*章|(?:chương|chapter)\\s*0*${n}(?:\\D|$))`, 'i').test(title)) score += 100;
  if (new RegExp(`^0*${n}(?:\\D|$)`).test(filename)) score += 50;
  if (new RegExp(`(?:第\\s*0*${n}\\s*章|(?:chương|chapter)[-_\\s]*0*${n}(?:\\D|$))`, 'i').test(filename)) score += 25;
  return score;
}

function preferCanonicalChapter(current, candidate, number) {
  const scoreDiff = canonicalChapterScore(candidate, number) - canonicalChapterScore(current, number);
  if (scoreDiff !== 0) return scoreDiff > 0 ? candidate : current;
  const filenameDiff = String(candidate.filename).localeCompare(String(current.filename), undefined, { numeric: true });
  return filenameDiff < 0 ? candidate : current;
}

function pickCanonicalChapter(catalog, number) {
  let best = null;
  for (const item of catalog || []) {
    if (!item?.filename || catalogChapterNumber(item) !== number) continue;
    best = best ? preferCanonicalChapter(best, item, number) : item;
  }
  return best;
}

function sortAndDeduplicateCatalog(catalog) {
  if (!Array.isArray(catalog)) return [];

  const byFilename = new Map();
  for (const item of catalog) {
    if (item?.filename && !byFilename.has(item.filename)) byFilename.set(item.filename, item);
  }

  const byNumber = new Map();
  const unnumbered = [];
  for (const item of byFilename.values()) {
    const number = catalogChapterNumber(item);
    if (number === null) {
      unnumbered.push(item);
      continue;
    }
    const current = byNumber.get(number);
    byNumber.set(number, current ? preferCanonicalChapter(current, item, number) : item);
  }

  const numbered = [...byNumber.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, item]) => item);
  unnumbered.sort((a, b) => String(a.filename).localeCompare(String(b.filename), undefined, { numeric: true }));
  return [...numbered, ...unnumbered];
}

// Tra cuu "upload_state.json" (ghi boi cong cu upload len Google Drive, KHAC
// voi tools/remote_state.json cua cloud_to_cloud_syncer.py) de lay file_id
// cua "chapters.json" tren Drive cho 1 truyen, roi tai va parse file do.
// Duoc dung chung boi ca getChaptersFromDriveFallback() (muc luc) LAN
// getChapterContentFromDrive() (noi dung tung chuong, xem ben duoi) de tranh
// lap code fetch/parse Drive o 2 noi.
//
// HIỆU NĂNG/DoS: upload_state.json ~15 MB / 28k mục — bản cũ GET R2 + parse
// toàn bộ file ở MỖI request (kể cả slug rác). Giờ:
//   1. Validate slug bằng SLUG_RE trước mọi thứ.
//   2. Chỉ mục slug → Drive file id của chapters.json được giữ trong biến
//      module theo isolate (TTL 10 phút, dedupe request đồng thời bằng chung
//      1 promise). Chỉ giữ chuỗi id, bỏ phần còn lại của file.
//   3. Slug không có trong chỉ mục → trả null ngay, không gọi Drive.
//   4. chapters.json đã tải: LRU Map nhỏ trong isolate + Cache API (edge,
//      1 giờ) theo file id, để isolate mới không phải tải lại từ Drive.
//
// RAM: isolate Workers chỉ có 128 MB; chapters.json 10-30 MB parse ra mảng còn
// nặng hơn nhiều lần chuỗi gốc. LRU vì vậy giới hạn theo TỔNG BYTE (đo xấp xỉ
// bằng độ dài chuỗi text trước khi parse) thay vì số mục, và file > 4 MB không
// bao giờ được giữ trong RAM (chỉ Cache API edge giữ hộ).
const DRIVE_INDEX_TTL_MS = 10 * 60 * 1000;
const DRIVE_CHAPTERS_LRU_MAX = 3;
const DRIVE_CHAPTERS_LRU_MAX_BYTES = 8 * 1024 * 1024;
const DRIVE_CHAPTERS_LRU_ITEM_MAX_BYTES = 4 * 1024 * 1024;
const DRIVE_CHAPTERS_EDGE_TTL = 3600;
let _driveIndex = null;          // { map: Map<slug, fileId>, expiresAt }
let _driveIndexPromise = null;
const _driveChaptersLru = new Map(); // fileId → { chapters, bytes } (thứ tự chèn = LRU)
let _driveChaptersLruBytes = 0;

async function loadDriveIndex(env) {
  const now = Date.now();
  if (_driveIndex && _driveIndex.expiresAt > now) return _driveIndex.map;
  if (!_driveIndexPromise) {
    _driveIndexPromise = (async () => {
      const map = new Map();
      try {
        const stateObj = await env.CHAPTERS.get('upload_state.json');
        const state = stateObj ? await stateObj.json() : null;
        const uploaded = state && typeof state.uploaded === 'object' ? state.uploaded : {};
        for (const [slug, data] of Object.entries(uploaded || {})) {
          const id = data?.files?.chapters?.id;
          if (SLUG_RE.test(slug) && typeof id === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(id)) map.set(slug, id);
        }
      } catch (err) {
        console.warn('Drive index load failed:', err && err.message ? err.message : err);
      }
      // Kể cả khi rỗng/lỗi cũng giữ đến hết TTL — tránh mỗi request lại đọc R2.
      _driveIndex = { map, expiresAt: Date.now() + DRIVE_INDEX_TTL_MS };
      return map;
    })().finally(() => { _driveIndexPromise = null; });
  }
  return _driveIndexPromise;
}

function forgetDriveChapters(fileId) {
  const prev = _driveChaptersLru.get(fileId);
  if (!prev) return;
  _driveChaptersLru.delete(fileId);
  _driveChaptersLruBytes -= prev.bytes;
}

// bytes = độ dài chuỗi JSON gốc. File quá lớn → không giữ (chỉ trả về cho
// request hiện tại rồi để GC thu hồi); còn lại đẩy mục cũ nhất ra tới khi tổng
// byte và số mục đều nằm trong giới hạn.
function rememberDriveChapters(fileId, chapters, bytes) {
  forgetDriveChapters(fileId);
  if (!Number.isFinite(bytes) || bytes > DRIVE_CHAPTERS_LRU_ITEM_MAX_BYTES) return;
  _driveChaptersLru.set(fileId, { chapters, bytes });
  _driveChaptersLruBytes += bytes;
  while (_driveChaptersLru.size > 0 && (_driveChaptersLruBytes > DRIVE_CHAPTERS_LRU_MAX_BYTES
    || _driveChaptersLru.size > DRIVE_CHAPTERS_LRU_MAX)) {
    forgetDriveChapters(_driveChaptersLru.keys().next().value);
  }
}

async function fetchDriveAllChapters(env, slug, ctx) {
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) return null;
  try {
    const index = await loadDriveIndex(env);
    const chapsFileId = index.get(slug);
    if (!chapsFileId) return null;

    const hit = _driveChaptersLru.get(chapsFileId);
    if (hit) {
      // Chạm lại để thành mục mới nhất (LRU).
      _driveChaptersLru.delete(chapsFileId);
      _driveChaptersLru.set(chapsFileId, hit);
      return hit.chapters;
    }

    const cache = globalThis.caches?.default;
    const cacheKey = new Request(`https://drive-cache.hacdao.internal/chapters/${chapsFileId}`, { method: 'GET' });
    let text = null;
    if (cache) {
      try {
        const cached = await cache.match(cacheKey);
        if (cached) text = await cached.text();
      } catch { /* cache lỗi → tải Drive */ }
    }
    if (text === null) {
      const driveUrl = `https://drive.usercontent.google.com/download?id=${chapsFileId}&export=download`;
      const res = await fetch(driveUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
        redirect: 'follow',
        signal: AbortSignal.timeout(UPSTREAM_DRIVE_CHAPTERS_TIMEOUT_MS),
      });
      if (!res.ok) return null;
      text = await res.text();
      if (cache) {
        const put = cache.put(cacheKey, new Response(text, {
          headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${DRIVE_CHAPTERS_EDGE_TTL}` },
        })).catch(() => {});
        if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(put); else await put;
      }
    }

    const bytes = text.length;
    const allChaps = JSON.parse(text);
    // Bỏ tham chiếu chuỗi gốc ngay sau khi parse để GC thu hồi sớm (không giữ
    // cùng lúc cả chuỗi 10-30 MB lẫn mảng đã parse suốt phần còn lại request).
    text = null;
    if (!Array.isArray(allChaps)) return null;
    rememberDriveChapters(chapsFileId, allChaps, bytes);
    return allChaps;
  } catch (e) {
    return null;
  }
}

async function getChaptersFromDriveFallback(env, slug, ctx) {
  const allChaps = await fetchDriveAllChapters(env, slug, ctx);
  if (!allChaps) return null;

  const catalog = sortAndDeduplicateCatalog(allChaps.map(c => ({
    filename: c.filename,
    title: c.title,
    chapter_number: c.number || 0
  })));

  if (env.ENABLE_DRIVE_CACHE_WRITES !== 'true') return {catalog, allChaps};

  if (ctx && ctx.waitUntil) {
    ctx.waitUntil(env.CHAPTERS.put(`${slug}/catalog.json`, JSON.stringify(catalog)));
  } else {
    await env.CHAPTERS.put(`${slug}/catalog.json`, JSON.stringify(catalog));
  }

  return { catalog, allChaps };
}

// [MOI] Bug da phat hien: getChaptersFromDriveFallback() o tren chi lay
// filename/title/chapter_number tu Drive de hien muc luc (va TU CACHE muc luc
// do vao R2 catalog.json) nhung KHONG luu lai noi dung that cua tung chuong.
// Vi vay, voi truyen chi moi duoc "kham pha" qua duong nay (chua tung chay
// migrate_to_cloudflare.py/cloud_to_cloud_syncer.py that su dong bo noi dung
// vao R2) - muc luc hien binh thuong nhung bam vao chuong cu the se 404, vi
// R2 khong co object noi dung ("slug/b64_<filename>") du catalog.json da co.
//
// Ham nay la du phong CUOI CUNG cho getChapterContent(): khi D1 va R2 (ke ca
// bundle) deu khong tim thay noi dung, thu tai lai "chapters.json" tu Drive
// (nguon du lieu goc ma cloud_to_cloud_syncer.py dung) va lay dung noi dung
// chuong duoc yeu cau. Sau khi lay duoc, TU GHI (self-heal) vao R2 + bang D1
// `chapters` qua ctx.waitUntil() de nhung lan doc sau lay thang tu R2, khong
// can goi lai Drive nua - giong cach getChaptersFromDriveFallback() dang tu
// cache catalog.json. Loi khi ghi cache (neu co) KHONG duoc lam hong response
// tra ve cho nguoi doc (chi la toi uu, khong phai dieu kien bat buoc).
//
// LUU Y CHI PHI: thao tac ghi nay la traffic DOC THAT tu doc gia, KHONG nam
// trong SyncBudget cua tools/cloud_to_cloud_syncer.py (ngan sach do chi dem
// thao tac cua rieng script do). Nhung day chi la 1 lan ghi/chuong duy nhat
// (lan doc dau tien), khong phai backfill hang loat toan bo truyen, nen rui
// ro vuot free tier R2/D1 rat thap.
async function getChapterContentFromDrive(env, slug, num, identifier, ctx) {
  const allChaps = await fetchDriveAllChapters(env, slug, ctx);
  if (!allChaps) return null;

  const exact = !/^\d+$/.test(identifier)
    ? allChaps.find(c => c?.filename === identifier)
    : null;
  const ch = exact || (num > 0 ? pickCanonicalChapter(allChaps, num) : null);
  if (!ch || typeof ch.content !== 'string' || !ch.filename) return null;

  const body = ch.content.startsWith('#') ? ch.content : `# ${ch.title || ch.filename}\n\n${ch.content}`;

  // Mặc định TẮT (wrangler.jsonc không đặt biến này). Lưu ý nếu bật: đường ghi
  // này KHÔNG cập nhật novels.chapter_count/updated_at (cố ý — mỗi lượt đọc mà
  // ghi thêm dòng novels thì tốn ghi D1), nên sắp xếp "Nhiều chương" sẽ trễ tới lần sync kế.
  if (env.ENABLE_DRIVE_CACHE_WRITES !== 'true') return body;

  const encoded = btoa(unescape(encodeURIComponent(ch.filename))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const r2Key = `${slug}/b64_${encoded}`;
  const chapterNumber = ch.number || 0;

  const cacheWrite = (async () => {
    await env.CHAPTERS.put(r2Key, body);
    await env.DB.prepare(`
      INSERT INTO chapters (novel_slug, filename, title, chapter_number, r2_key)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(novel_slug, filename) DO NOTHING
    `).bind(slug, ch.filename, ch.title || '', chapterNumber, r2Key).run();
  })().catch(() => {});


  if (ctx && ctx.waitUntil) {
    ctx.waitUntil(cacheWrite);
  } else {
    await cacheWrite;
  }

  return body;
}

async function getChapters(env, slug, ctx) {
  if (!SLUG_RE.test(slug)) return jsonResponse({ error: 'Novel not found' }, 404);
  // F03: truyện bị gỡ không được liệt kê chương qua đường này (bao gồm cả
  // fallback catalog.json/Drive bên dưới).
  const pubRow = await env.DB.prepare(`SELECT published FROM novels WHERE slug = ?`).bind(slug).first();
  if (pubRow && !pubRow.published) return jsonResponse({ error: 'Novel not found' }, 404);

  // Legacy catalog may include chapters not indexed yet (Drive lazy cache).
  // Merge rather than infer completeness from a nonempty D1 result.
  let legacy = [];
  const catObj = await env.CHAPTERS.get(`${slug}/catalog.json`);
  if (catObj) {
    try { legacy = JSON.parse((await catObj.text()).replace(/^\uFEFF/, '').trim()); }
    catch { /* A corrupt cache must not hide the authoritative index. */ }
  }
  if (!Array.isArray(legacy)) legacy = [];
  const {results} = await env.DB.prepare(`SELECT filename,title,chapter_number,created_at FROM chapters
    WHERE novel_slug = ? ORDER BY chapter_number ASC`).bind(slug).all();
  const merged = new Map(legacy.map(c => [c.filename,c]));
  for (const row of results || []) merged.set(row.filename,row);
  if (merged.size) return jsonResponse(sortAndDeduplicateCatalog([...merged.values()]));
  const driveResult = await getChaptersFromDriveFallback(env, slug, ctx);
  return jsonResponse(driveResult?.catalog || []);
}

// ── [MOI - THU NGHIEM] Doc chuong tu bundle JSON (che do --batch-upload) ────
// tools/migrate_to_cloudflare.py --batch-upload (opt-in, mac dinh KHONG bat)
// gop nhieu chuong lien tiep thanh 1 object JSON duy nhat
// "<slug>/bundles/bundle-NNNN.json" (dang { "<b64_key>": "<noi dung>", ... })
// thay vi PUT tung chuong rieng le, cung voi "<slug>/bundles/manifest.json"
// anh xa filename -> bundle R2 key.
//
// CANH BAO: TINH NANG NAY CHUA TUNG DUOC TEST VOI R2 THAT. Chi co du lieu de
// doc neu ai do da chu dong chay migrate voi --batch-upload. Voi toan bo du
// lieu hien co (upload theo tung-chuong nhu cu), ham nay luon tra ve null o
// buoc doc manifest (vi manifest.json chua ton tai) - KHONG anh huong gi toi
// hang nghin chuong da upload theo cach cu.
async function getChapterFromBundle(env, slug, filename) {
  if (!filename) return null;
  try {
    const manifestObj = await env.CHAPTERS.get(`${slug}/bundles/manifest.json`);
    if (!manifestObj) return null;
    const manifest = await manifestObj.json();
    const bundleKey = manifest[filename];
    if (!bundleKey) return null;

    const bundleObj = await env.CHAPTERS.get(bundleKey);
    if (!bundleObj) return null;
    const bundleData = await bundleObj.json();

    // Key ben trong bundle = base64url(filename) KHONG kem tien to "b64_" va
    // KHONG kem padding "=" - PHAI trung khop voi filename_to_bundle_key()
    // trong tools/migrate_to_cloudflare.py (sua 1 ben thi phai sua dong bo ben kia).
    const encoded = btoa(unescape(encodeURIComponent(filename)))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const content = bundleData[encoded];
    return typeof content === 'string' ? content : null;
  } catch (e) {
    // Bundle hong/khong dung dinh dang - coi nhu khong co, de cac fallback khac xu ly
    return null;
  }
}

async function getChapterContent(env, slug, identifier, ctx, { publishedChecked = false } = {}) {
  if (!SLUG_RE.test(slug)) return jsonResponse({ error: 'Chapter content not found', identifier, slug }, 404);
  // F03: truyện bị gỡ không được trả nội dung chương qua bất kỳ fallback nào
  // (D1/catalog/bundle/Drive) bên dưới. Router đã kiểm tra thì bỏ qua để
  // không tốn thêm 1 lượt đọc D1.
  if (!publishedChecked) {
    const pubRow = await env.DB.prepare(`SELECT published FROM novels WHERE slug = ?`).bind(slug).first();
    if (pubRow && !pubRow.published) {
      return jsonResponse({ error: 'Chapter content not found', identifier, slug }, 404);
    }
  }

  const numericIdentifier = /^\d+$/.test(identifier);
  let num = numericIdentifier ? parseInt(identifier) : 0;
  if (!num) {
    const m = identifier.match(/(?:Chương|第)\s*(\d+)/i) || identifier.match(/(\d+)/);
    if (m) num = parseInt(m[1]);
  }

  // 1. Ưu tiên tra cứu r2_key trực tiếp từ D1 Database. Với URL dùng số
  // chương, lấy mọi candidate rồi chọn bản canonical; LIMIT 1 không có ORDER
  // có thể trả nhầm bản ghi lẫn truyện khi D1 chứa chapter_number trùng.
  try {
    let row = null;
    if (!numericIdentifier) {
      row = await env.DB.prepare(`
        SELECT r2_key, filename, title, chapter_number FROM chapters
        WHERE novel_slug = ? AND filename = ? LIMIT 1
      `).bind(slug, identifier).first();
    }
    if (!row && num > 0) {
      const { results } = await env.DB.prepare(`
        SELECT r2_key, filename, title, chapter_number FROM chapters
        WHERE novel_slug = ? AND chapter_number = ?
      `).bind(slug, num).all();
      row = pickCanonicalChapter(results, num);
    }

    if (row && row.r2_key) {
      const obj = await env.CHAPTERS.get(row.r2_key);
      if (obj) {
        const text = await obj.text();
        return await chapterResponse(text);
      }
    }

    // [MOI - THU NGHIEM] Khong co object don le (vd da sync bang --batch-upload)
    // -> thu tim trong bundle JSON bang filename tu D1. Voi du lieu cu (khong
    // dung batch-upload), manifest.json khong ton tai nen ham nay tra null
    // ngay, khong anh huong gi toi flow hien co.
    if (row && row.filename) {
      const bundleContent = await getChapterFromBundle(env, slug, row.filename);
      if (bundleContent !== null) {
        return await chapterResponse(bundleContent);
      }
    }
  } catch { /* fallback */ }

  // 2. Fallback: tra cứu từ catalog.json R2
  try {
    const catObj = await env.CHAPTERS.get(`${slug}/catalog.json`);
    if (catObj) {
      let rawText = await catObj.text();
      rawText = rawText.replace(/^\uFEFF/, '').trim();
      const catalog = JSON.parse(rawText);
      const exact = !numericIdentifier && Array.isArray(catalog)
        ? catalog.find(c => c?.filename === identifier)
        : null;
      const ch = exact || (num > 0 ? pickCanonicalChapter(catalog, num) : null);
      if (ch && ch.filename) {
        const encoded = btoa(unescape(encodeURIComponent(ch.filename))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        const r2Key = `${slug}/b64_${encoded}`;
        const obj = await env.CHAPTERS.get(r2Key);
        if (obj) {
          const text = await obj.text();
          return await chapterResponse(text);
        }

        // [MOI - THU NGHIEM] Thu bundle JSON bang filename lay tu catalog.
        const bundleContent = await getChapterFromBundle(env, slug, ch.filename);
        if (bundleContent !== null) {
          return await chapterResponse(bundleContent);
        }
      }
    }
  } catch { /* fallback */ }

  // 3. Du phong cuoi cung: lay truc tiep noi dung chuong tu Google Drive - xu
  // ly dung truong hop truyen chi moi duoc "kham pha" qua muc luc
  // (getChaptersFromDriveFallback o tren, dong 1) nhung noi dung chuong that
  // CHUA TUNG duoc dong bo vao R2 (xem giai thich chi tiet o
  // getChapterContentFromDrive()). Tu ghi cache khi lay duoc de lan sau nhanh
  // hon, khong can goi lai Drive.
  try {
    const driveContent = await getChapterContentFromDrive(env, slug, num, identifier, ctx);
    if (driveContent !== null) {
      return await chapterResponse(driveContent);
    }
  } catch { /* het du phong, tra 404 ben duoi */ }

  return jsonResponse({ error: 'Chapter content not found', identifier, slug }, 404);
}

async function updateGlossary(env, slug, request) {
  // Ghi glossary là hành động quản trị — phải qua isAdminRequest như các route
  // ghi khác (vd commentDelete), tránh khách ghi đè glossary của bất kỳ truyện nào.
  if (!(await isAdminRequest(request, env))) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }
  const GLOSSARY_MAX_BYTES = 2 * 1024 * 1024; // đủ cho vài nghìn thuật ngữ, chặn payload bất thường
  const parsed = await readLimitedJson(request, GLOSSARY_MAX_BYTES);
  if (!parsed.ok) return jsonResponse({ error: 'Payload không hợp lệ hoặc quá lớn' }, parsed.status);
  const body = parsed.body;
  const glossary = (body && typeof body === 'object' && body.glossary && typeof body.glossary === 'object') ? body.glossary : {};

  // 1. Lưu glossary dạng file JSON lên R2 (để lưu trữ không giới hạn kích thước)
  await env.CHAPTERS.put(`${slug}/glossary.json`, JSON.stringify(glossary, null, 2));

  // 2. Cập nhật D1 (cột glossary để '{}' tránh SQLITE_TOOBIG; lưu glossary_count
  // để danh sách /api/novels có số thuật ngữ thật mà không phải đọc R2)
  await env.DB.prepare(`
    UPDATE novels SET glossary = ?, glossary_count = ?, updated_at = ? WHERE slug = ?
  `).bind('{}', Object.keys(glossary).length, new Date().toISOString(), slug).run();
  // Chỉ mục name công khai đọc từ glossary R2 → purge để hộp sửa name thấy ngay (colo hiện tại).
  await purgeEdgeCache([`${new URL(request.url).origin}/api/novels/${slug}/names`]);

  return jsonResponse({ status: 'success', message: 'Glossary updated and saved to R2' });
}

// B03: `getSynopsis` được gọi ở route /api/novels/:slug/synopsis nhưng CHƯA
// TỪNG được định nghĩa — mọi request thật sự đến đây ném ReferenceError, bị
// try/catch tầng trên nuốt thành 500 (đã tái hiện). R2 `${slug}/synopsis.md`
// là nguồn MỚI NHẤT (được ghi đè ở mỗi lần sync is_first_chunk có synopsis),
// còn cột D1 `novels.synopsis` KHÔNG được cập nhật khi novel đã tồn tại (xem
// ON CONFLICT DO UPDATE trong syncNovelBatch — chỉ update total_chapters),
// nên D1 có thể cũ hơn R2. Ưu tiên đọc R2, fallback D1 khi R2 thiếu/lỗi.
async function getSynopsis(env, slug) {
  const novel = await env.DB.prepare(`SELECT synopsis, published FROM novels WHERE slug = ?`).bind(slug).first();
  if (!novel || !novel.published) return jsonResponse({ error: 'Novel not found' }, 404);

  try {
    const obj = await env.CHAPTERS.get(`${slug}/synopsis.md`);
    if (obj) {
      const text = await obj.text();
      return jsonResponse({ slug, synopsis: cleanSynopsis(text), source: 'r2' });
    }
  } catch { /* R2 lỗi tạm thời → fallback D1 bên dưới, không 500 */ }

  return jsonResponse({ slug, synopsis: cleanSynopsis(novel.synopsis || ''), source: 'd1' });
}

async function getHealth(env, slug) {
  const novel = await env.DB.prepare(
    `SELECT total_chapters FROM novels WHERE slug = ?`
  ).bind(slug).first();

  if (!novel) return jsonResponse({ error: 'Novel not found' }, 404);

  const {results} = await env.DB.prepare(
    'SELECT filename FROM chapters WHERE novel_slug = ?'
  ).bind(slug).all();
  const filenames = new Set((results || []).map(row => row.filename));
  try {
    const object = await env.CHAPTERS.get(`${slug}/catalog.json`);
    const catalog = object ? await object.json() : [];
    if (Array.isArray(catalog)) {
      for (const chapter of catalog) if (chapter.filename) filenames.add(chapter.filename);
    }
  } catch { /* D1 remains available when the legacy catalog is corrupt. */ }
  const totalTranslated = filenames.size;

  return jsonResponse({
    summary: {
      total_translated: totalTranslated,
      total_raw: novel?.total_chapters || 0,
    },
    issues: [],
  });
}

async function syncNovelBatch(env, request, ctx) {
  const authHeader = request.headers.get('x-sync-key') || '';
  if (!env.SYNC_KEY || !timingSafeEqualStr(authHeader, env.SYNC_KEY)) {
    return jsonResponse({ error: 'Unauthorized sync key' }, 401);
  }
  if (env.ALLOW_SYNC_WRITES !== 'true') return jsonResponse({error:'Cloud sync writes are disabled'},503);
  const maxBytes = 2 * 1024 * 1024;
  const reader = request.body?.getReader();
  if (!reader) return jsonResponse({ error: 'Missing body' }, 400);
  let size = 0;
  const parts = [];
  while (true) {
    const {done, value} = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) { await reader.cancel(); return jsonResponse({error: 'Payload too large'}, 413); }
    parts.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.length; }
  let data;
  try { data = JSON.parse(new TextDecoder().decode(bytes)); }
  catch { return jsonResponse({error: 'Invalid JSON'}, 400); }
  const {slug, chapters} = data || {};
  if (typeof slug !== 'string' || !SLUG_RE.test(slug) || !Array.isArray(chapters) || chapters.length < 1 || chapters.length > 25) {
    return jsonResponse({error: 'Expected safe slug and 1–25 chapters'}, 400);
  }
  const filenames = new Set();
  for (const c of chapters) {
    if (!c || typeof c.filename !== 'string' || !c.filename || c.filename.length > 240 || /[\\/\x00-\x1f]/.test(c.filename)
        || c.filename === '.' || c.filename === '..' || filenames.has(c.filename)
        || typeof c.title !== 'string' || c.title.length > 500
        || typeof c.content !== 'string' || !c.content.trim()
        || !Number.isSafeInteger(c.number) || c.number < 0
        || (c.expected_r2_key !== undefined && c.expected_r2_key !== null && typeof c.expected_r2_key !== 'string')) {
      return jsonResponse({error: 'Invalid or duplicate chapter'}, 400);
    }
    filenames.add(c.filename);
  }
  for (const field of ['title','original_title','author','genre','synopsis','drive_file_id']) {
    if (data[field] !== undefined && typeof data[field] !== 'string') return jsonResponse({error: `Invalid ${field}`},400);
  }
  if (data.total_chapter_count !== undefined && (!Number.isSafeInteger(data.total_chapter_count) || data.total_chapter_count < chapters.length)) {
    return jsonResponse({error: 'Invalid total_chapter_count'},400);
  }
  const placeholders = chapters.map(() => '?').join(',');
  const readRows = () => env.DB.prepare(`SELECT filename, r2_key FROM chapters WHERE novel_slug = ? AND filename IN (${placeholders})`)
    .bind(slug, ...chapters.map(c => c.filename)).all();
  const {results: previous} = await readRows();
  const oldKeys = new Map(previous.map(c => [c.filename, c.r2_key]));
  const prepared = [];
  for (const c of chapters) {
    const body = c.content.startsWith('#') ? c.content : `# ${c.title}\n\n${c.content}`;
    const hash = toHex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body)));
    const key = `${slug}/content/${hash}.md`;
    const old = oldKeys.get(c.filename) || null;
    // Idempotent retry accepts the same hash. Replacing existing content needs
    // the explicit previous key; stale clients cannot silently overwrite it.
    if (old && old !== key && c.expected_r2_key !== old) {
      return jsonResponse({error: 'Chapter changed; reconcile before replacing', filename: c.filename},409);
    }
    prepared.push({...c, body, key, old});
  }
  // Immutable objects first. Failed commits may leave unreferenced objects;
  // they are safe to retry and are never deleted automatically here.
  for (const c of prepared) await env.CHAPTERS.put(c.key, c.body);
  if (data.is_first_chunk !== false && data.synopsis) {
    await env.CHAPTERS.put(`${slug}/synopsis.md`, data.synopsis);
  }
  const totalChapters = data.total_chapter_count || chapters.length;
  const withChapterCount = await hasChapterCountColumn(env);
  // Có cột chapter_count: novels phải tồn tại TRƯỚC khi chèn chapters (FOREIGN
  // KEY) nhưng chapter_count chỉ đếm được SAU → INSERT … DO NOTHING ở đầu (truyện
  // đã có: 0 dòng ghi) và dồn total_chapters/updated_at/chapter_count vào MỘT
  // lệnh UPDATE ở cuối batch. Truyện đã có vẫn chỉ 1 lần ghi dòng novels/chunk như
  // cũ; thêm đúng 1 mục index idx_novels_published_chapters khi số chương đổi —
  // vẫn nằm trong phần "+5" của ước tính 4 × số chương + 5 (tools/sync_transport.py).
  const operations = [env.DB.prepare(`
    INSERT INTO novels (slug,title,original_title,author,genre,total_chapters,drive_file_id,synopsis)
    VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(slug) DO ${withChapterCount ? 'NOTHING' : `UPDATE SET
      total_chapters=MAX(novels.total_chapters,excluded.total_chapters), updated_at=datetime('now')`}
  `).bind(slug, data.title || slug, data.original_title || '', data.author || '', data.genre || '',
    totalChapters, data.drive_file_id || '', (data.synopsis || '').slice(0,2000))];
  for (const c of prepared) {
    operations.push(env.DB.prepare(`
      INSERT INTO chapters (novel_slug,filename,title,chapter_number,r2_key) VALUES (?,?,?,?,?)
      ON CONFLICT(novel_slug,filename) DO UPDATE SET
        title=excluded.title,chapter_number=excluded.chapter_number,r2_key=excluded.r2_key
      WHERE chapters.r2_key = ? OR chapters.r2_key = excluded.r2_key
    `).bind(slug,c.filename,c.title,c.number,c.key,c.old));
  }
  if (withChapterCount) {
    // Cùng công thức với CHAPTER_COUNT_SQL; đọc index idx_chapters_novel của
    // riêng truyện này (truyện N chương ≈ N rows_read mỗi chunk).
    operations.push(env.DB.prepare(`
      UPDATE novels SET
        total_chapters = MAX(total_chapters, ?),
        updated_at = datetime('now'),
        chapter_count = (SELECT COUNT(DISTINCT CASE WHEN c.chapter_number > 0 THEN c.chapter_number END)
                         FROM chapters c WHERE c.novel_slug = novels.slug)
      WHERE slug = ?
    `).bind(totalChapters, slug));
  }
  await env.DB.batch(operations);
  const {results: committed} = await readRows();
  const keys = new Map(committed.map(c => [c.filename,c.r2_key]));
  if (prepared.some(c => keys.get(c.filename) !== c.key)) return jsonResponse({error:'Concurrent chapter change; reconcile and retry'},409);
  forgetNovelCounts();
  // Catalog remains a legacy read source. Never overwrite it from a chunk.
  // getChapters merges D1 entries over legacy entries by filename.
  // Purge edge cache (colo hiện tại) của mục lục/chi tiết/nội dung chương vừa
  // ghi để chương sửa lại hiện ngay; colo khác hết hạn theo TTL (≤ 1 giờ).
  const origin = new URL(request.url).origin;
  const base = `${origin}/api/novels/${slug}`;
  // Giới hạn số lệnh cache.delete mỗi request (mỗi lệnh là 1 subrequest; gói
  // Free chỉ 50/request và batch còn tốn R2/D1). Ưu tiên chi tiết truyện + mục
  // lục, rồi tới các chương số lớn nhất (mới nhất) — chương cũ còn lại tự hết
  // hạn theo TTL edge (≤ 1 giờ).
  const purgeUrls = new Set([base, `${base}/chapters`]);
  const newestFirst = [...prepared].sort((a, b) => (Number(b.number) || 0) - (Number(a.number) || 0));
  for (const c of newestFirst) {
    if (c.number > 0) purgeUrls.add(`${base}/chapters/${c.number}`);
    purgeUrls.add(`${base}/chapters/${encodeURIComponent(c.filename)}`);
    if (purgeUrls.size >= PURGE_MAX_PER_REQUEST) break;
  }
  const purge = purgeEdgeCache([...purgeUrls].slice(0, PURGE_MAX_PER_REQUEST));
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(purge); else await purge;
  return jsonResponse({success:true,slug,chapters_synced:chapters.length});
}

// ── Nhiều bản dịch cho một truyện (migration 016, học từ truyentrung) ────────
// Bản AI hiện có là bản MẶC ĐỊNH NGẦM ĐỊNH code 'he-thong': không có dòng DB,
// vẫn đọc qua route cũ /api/novels/:slug/chapters[/:id] (không đổi gì). Bản dịch
// khác (dịch giả người, convert...) nằm ở bảng editions + edition_chapters, nội
// dung R2 `<slug>/ed/<code>/content/<sha256>.md` (đặt tên theo nội dung như
// syncNovelBatch). Mọi route ở đây chịu được việc migration 016 CHƯA chạy:
// /editions chỉ trả bản mặc định, route bản dịch khác 404, sync 503 — không 500.
const DEFAULT_EDITION_CODE = 'he-thong';
const DEFAULT_EDITION = Object.freeze({ code: DEFAULT_EDITION_CODE, name: 'Bản dịch AI (Hắc Đạo)', kind: 'ai', default: true });
const EDITION_CODE_RE = /^[a-z0-9-]{1,40}$/;
const EDITION_KINDS = new Set(['ai', 'human', 'convert']);
const EDITION_SYNC_MAX_BYTES = 2 * 1024 * 1024;
const EDITION_SYNC_MAX_CHAPTERS = 25;
const EDITION_NAME_MAX = 120;
const EDITION_TRANSLATOR_MAX = 120;
const EDITION_LICENSE_MAX = 2000;

function isEditionCode(code) {
  return typeof code === 'string' && EDITION_CODE_RE.test(code) && code !== DEFAULT_EDITION_CODE;
}

// Dò cột novels.edition_count (migration 016) giống hasChapterCountColumn: 1 lần
// / isolate bằng LIMIT 0 (0 rows_read); thiếu cột → sync bỏ qua bước cập nhật,
// dò lại sau 10 phút.
let _hasEditionCountCol = null;
let _editionCountColCheckedAt = 0;
async function hasEditionCountColumn(env) {
  if (_hasEditionCountCol === true) return true;
  const now = Date.now();
  if (_hasEditionCountCol === false && now - _editionCountColCheckedAt < CHAPTER_COUNT_COL_RECHECK_MS) return false;
  _editionCountColCheckedAt = now;
  try {
    await env.DB.prepare('SELECT edition_count FROM novels LIMIT 0').all();
    _hasEditionCountCol = true;
  } catch {
    _hasEditionCountCol = false;
  }
  return _hasEditionCountCol;
}

// GET /api/novels/:slug/editions — bản mặc định luôn đứng đầu + các bản published.
async function getEditions(env, slug) {
  if (!SLUG_RE.test(slug)) return jsonResponse({ error: 'Novel not found' }, 404);
  const novel = await env.DB.prepare(`SELECT published FROM novels WHERE slug = ?`).bind(slug).first();
  if (!novel || !novel.published) return jsonResponse({ error: 'Novel not found' }, 404);
  let rows = [];
  try {
    ({ results: rows } = await env.DB.prepare(`
      SELECT code, name, translator, kind, license_note, chapter_count, updated_at
      FROM editions WHERE novel_slug = ? AND published = 1 ORDER BY id ASC
    `).bind(slug).all());
  } catch (err) {
    if (!isMissingTableError(err)) throw err;
    rows = []; // migration 016 chưa chạy → chỉ có bản mặc định
  }
  const editions = [{ ...DEFAULT_EDITION }];
  for (const r of rows || []) {
    if (!isEditionCode(r.code)) continue;
    editions.push({
      code: r.code,
      name: r.name,
      translator: r.translator || '',
      kind: EDITION_KINDS.has(r.kind) ? r.kind : 'human',
      license_note: r.license_note || '',
      chapter_count: r.chapter_count || 0,
      updated_at: r.updated_at || null,
      default: false,
    });
  }
  return jsonResponse({ slug, default: DEFAULT_EDITION_CODE, editions });
}

// Tra bản dịch đang mở được (truyện published + bản dịch published). Trả id
// hoặc null. Bảng chưa có → null (route trả 404 như bản dịch không tồn tại).
async function findOpenEdition(env, slug, code) {
  if (!SLUG_RE.test(slug) || !isEditionCode(code)) return null;
  try {
    const row = await env.DB.prepare(`
      SELECT e.id AS id, e.published AS ed_published, n.published AS novel_published
      FROM editions e JOIN novels n ON n.slug = e.novel_slug
      WHERE e.novel_slug = ? AND e.code = ?
    `).bind(slug, code).first();
    if (!row || !row.ed_published || !row.novel_published) return null;
    return row.id;
  } catch (err) {
    if (isMissingTableError(err)) return null;
    throw err;
  }
}

// Memo trong isolate `slug:code → { id, published, ts }` (TTL 60 giây) cho
// loader nội dung chương bản phụ — lượt MISS edge liên tiếp (đọc nhiều chương
// cùng bản) không tốn thêm dòng D1. Chỉ là memo best-effort: isolate khác có
// thể thấy trạng thái cũ ≤ 60 giây sau khi ẩn bản dịch.
const EDITION_MEMO_TTL_MS = 60_000;
const EDITION_MEMO_MAX = 500;
const _editionMemo = new Map();

async function resolveEditionMemo(env, slug, code) {
  const key = `${slug}:${code}`;
  const now = Date.now();
  const hit = _editionMemo.get(key);
  if (hit && now - hit.ts < EDITION_MEMO_TTL_MS) return hit.id ? hit : null;
  let row = null;
  try {
    row = await env.DB.prepare(`SELECT id, published FROM editions WHERE novel_slug = ? AND code = ?`).bind(slug, code).first();
  } catch (err) {
    if (!isMissingTableError(err)) throw err;
  }
  if (_editionMemo.size >= EDITION_MEMO_MAX) _editionMemo.clear(); // chặn phình bộ nhớ isolate
  const entry = { id: row ? row.id : null, published: Boolean(row && row.published), ts: now };
  _editionMemo.set(key, entry);
  return entry.id ? entry : null;
}

/** Xoá memo của 1 bản dịch (code) hoặc mọi bản dịch của truyện (code bỏ trống). */
function forgetEditionMemo(slug, code) {
  if (code) { _editionMemo.delete(`${slug}:${code}`); return; }
  const prefix = `${slug}:`;
  for (const k of [..._editionMemo.keys()]) if (k.startsWith(prefix)) _editionMemo.delete(k);
}

// GET /api/novels/:slug/editions/:code/chapters — mục lục bản dịch (KHÔNG
// fallback catalog/Drive/bundle). Cùng dạng mảng với route mục lục cũ.
async function getEditionChapters(env, slug, code) {
  const editionId = await findOpenEdition(env, slug, code);
  if (!editionId) return jsonResponse({ error: 'Edition not found' }, 404);
  const { results } = await env.DB.prepare(`
    SELECT filename, title, chapter_number, created_at FROM edition_chapters
    WHERE edition_id = ? ORDER BY chapter_number ASC
  `).bind(editionId).all();
  return jsonResponse(sortAndDeduplicateCatalog(results || []));
}

// Nội dung 1 chương của bản dịch; identifier = số chương hoặc filename như route cũ.
async function getEditionChapterContent(env, editionId, identifier) {
  const numericIdentifier = /^\d+$/.test(identifier);
  let num = numericIdentifier ? parseInt(identifier, 10) : 0;
  if (!num) {
    const m = identifier.match(/(?:Chương|第)\s*(\d+)/i) || identifier.match(/(\d+)/);
    if (m) num = parseInt(m[1], 10);
  }
  let row = null;
  if (!numericIdentifier) {
    row = await env.DB.prepare(`
      SELECT r2_key, filename, title, chapter_number FROM edition_chapters
      WHERE edition_id = ? AND filename = ? LIMIT 1
    `).bind(editionId, identifier).first();
  }
  if (!row && num > 0) {
    const { results } = await env.DB.prepare(`
      SELECT r2_key, filename, title, chapter_number FROM edition_chapters
      WHERE edition_id = ? AND chapter_number = ?
    `).bind(editionId, num).all();
    row = pickCanonicalChapter(results, num);
  }
  if (row && row.r2_key) {
    const obj = await env.CHAPTERS.get(row.r2_key);
    if (obj) return chapterResponse(await obj.text());
  }
  return jsonResponse({ error: 'Chapter content not found', identifier }, 404);
}

function validEditionChapter(c) {
  return c && typeof c.filename === 'string' && c.filename && c.filename.length <= 240
    && !/[\\/\x00-\x1f]/.test(c.filename) && c.filename !== '.' && c.filename !== '..'
    && typeof c.title === 'string' && c.title.length <= 500
    && typeof c.content === 'string' && c.content.trim()
    && Number.isSafeInteger(c.number) && c.number >= 0;
}

// POST /api/sync/edition — đẩy 1 lô ≤ 25 chương của một bản dịch (tools:
// migrate_to_cloudflare.py --edition). Body:
//   { slug, edition: { code, name, translator?, kind, license_note, published? },
//     chapters: [{ filename, title, number, content }] }
// Đồng bộ lại cùng nội dung (cùng hash, cùng tiêu đề/số) → 0 lượt ghi R2/D1.
// Ghi đè nội dung đã có được phép (một nguồn ghi duy nhất là công cụ của admin).
async function syncEdition(env, request, ctx) {
  const authHeader = request.headers.get('x-sync-key') || '';
  if (!env.SYNC_KEY || !timingSafeEqualStr(authHeader, env.SYNC_KEY)) {
    return jsonResponse({ error: 'Unauthorized sync key' }, 401);
  }
  if (env.ALLOW_SYNC_WRITES !== 'true') return jsonResponse({ error: 'Cloud sync writes are disabled' }, 503);
  const parsed = await readLimitedJson(request, EDITION_SYNC_MAX_BYTES);
  if (!parsed.ok) return jsonResponse({ error: parsed.status === 413 ? 'Payload too large' : 'Invalid JSON' }, parsed.status);
  const data = parsed.body || {};
  const { slug, edition, chapters } = data;
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) return jsonResponse({ error: 'Invalid slug' }, 400);
  if (!edition || typeof edition !== 'object' || !isEditionCode(edition.code)) {
    return jsonResponse({ error: `Invalid edition code (chỉ [a-z0-9-]{1,40}, khác '${DEFAULT_EDITION_CODE}')` }, 400);
  }
  const code = edition.code;
  const name = typeof edition.name === 'string' ? edition.name.trim() : '';
  const translator = edition.translator === undefined || edition.translator === null ? '' : edition.translator;
  const licenseNote = typeof edition.license_note === 'string' ? edition.license_note.trim() : '';
  if (!name || name.length > EDITION_NAME_MAX) return jsonResponse({ error: 'Invalid edition name' }, 400);
  if (typeof translator !== 'string' || translator.length > EDITION_TRANSLATOR_MAX) return jsonResponse({ error: 'Invalid translator' }, 400);
  if (!EDITION_KINDS.has(edition.kind)) return jsonResponse({ error: 'Invalid kind (ai|human|convert)' }, 400);
  // Bắt buộc ghi rõ giấy phép/nguồn gốc — bản dịch của người khác không có
  // căn cứ được phép đăng thì KHÔNG được lên site.
  if (!licenseNote || licenseNote.length > EDITION_LICENSE_MAX) return jsonResponse({ error: 'license_note is required' }, 400);
  if (edition.published !== undefined && typeof edition.published !== 'boolean') return jsonResponse({ error: 'Invalid published' }, 400);
  const published = edition.published === undefined ? null : (edition.published ? 1 : 0);
  if (!Array.isArray(chapters) || chapters.length > EDITION_SYNC_MAX_CHAPTERS) {
    return jsonResponse({ error: `Expected 0–${EDITION_SYNC_MAX_CHAPTERS} chapters` }, 400);
  }
  const filenames = new Set();
  for (const c of chapters) {
    if (!validEditionChapter(c) || filenames.has(c.filename)) return jsonResponse({ error: 'Invalid or duplicate chapter' }, 400);
    filenames.add(c.filename);
  }

  const novel = await env.DB.prepare(`SELECT slug FROM novels WHERE slug = ?`).bind(slug).first();
  if (!novel) return jsonResponse({ error: 'Novel not found' }, 404);

  let existing;
  try {
    existing = await env.DB.prepare(`
      SELECT id, name, translator, kind, license_note, published FROM editions WHERE novel_slug = ? AND code = ?
    `).bind(slug, code).first();
  } catch (err) {
    if (isMissingTableError(err)) return jsonResponse({ error: 'Editions are not enabled (migration 016 chưa chạy)' }, 503);
    throw err;
  }

  const oldRows = new Map();
  if (existing && chapters.length) {
    const placeholders = chapters.map(() => '?').join(',');
    const { results } = await env.DB.prepare(`
      SELECT filename, title, chapter_number, r2_key FROM edition_chapters
      WHERE edition_id = ? AND filename IN (${placeholders})
    `).bind(existing.id, ...chapters.map(c => c.filename)).all();
    for (const r of results || []) oldRows.set(r.filename, r);
  }

  const changed = [];
  for (const c of chapters) {
    const body = c.content.startsWith('#') ? c.content : `# ${c.title}\n\n${c.content}`;
    const hash = toHex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body)));
    const key = `${slug}/ed/${code}/content/${hash}.md`;
    const old = oldRows.get(c.filename);
    if (old && old.r2_key === key && old.title === c.title && Number(old.chapter_number) === c.number) continue;
    changed.push({ ...c, body, key, putR2: !old || old.r2_key !== key });
  }

  const metaChanged = !existing
    || existing.name !== name || (existing.translator || '') !== translator
    || existing.kind !== edition.kind || (existing.license_note || '') !== licenseNote
    || (published !== null && Number(existing.published) !== published);
  const publishedChanged = !existing || (published !== null && Number(existing.published) !== published);

  // Không có gì đổi → không ghi R2/D1, không purge.
  if (!metaChanged && !changed.length) {
    return jsonResponse({ success: true, slug, code, chapters_synced: chapters.length, chapters_written: 0, edition_written: false });
  }

  // Object bất biến (đặt tên theo hash) ghi TRƯỚC D1; commit lỗi chỉ để lại object mồ côi, gửi lại an toàn.
  for (const c of changed) if (c.putR2) await env.CHAPTERS.put(c.key, c.body);

  const operations = [];
  if (metaChanged) {
    operations.push(env.DB.prepare(`
      INSERT INTO editions (novel_slug, code, name, translator, kind, license_note, published)
      VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, 0))
      ON CONFLICT(novel_slug, code) DO UPDATE SET
        name = excluded.name, translator = excluded.translator, kind = excluded.kind,
        license_note = excluded.license_note,
        published = COALESCE(?, editions.published),
        updated_at = datetime('now')
    `).bind(slug, code, name, translator, edition.kind, licenseNote, published, published));
  }
  for (const c of changed) {
    operations.push(env.DB.prepare(`
      INSERT INTO edition_chapters (edition_id, filename, title, chapter_number, r2_key)
      VALUES ((SELECT id FROM editions WHERE novel_slug = ? AND code = ?), ?, ?, ?, ?)
      ON CONFLICT(edition_id, filename) DO UPDATE SET
        title = excluded.title, chapter_number = excluded.chapter_number, r2_key = excluded.r2_key
    `).bind(slug, code, c.filename, c.title, c.number, c.key));
  }
  if (changed.length) {
    // Cùng công thức đếm với novels.chapter_count (chương số > 0, khác nhau).
    operations.push(env.DB.prepare(`
      UPDATE editions SET
        chapter_count = (SELECT COUNT(DISTINCT CASE WHEN ec.chapter_number > 0 THEN ec.chapter_number END)
                         FROM edition_chapters ec WHERE ec.edition_id = editions.id),
        updated_at = datetime('now')
      WHERE novel_slug = ? AND code = ?
    `).bind(slug, code));
  }
  const withEditionCount = publishedChanged && await hasEditionCountColumn(env);
  if (withEditionCount) {
    // edition_count = số bản dịch KHÁC mặc định đang published (frontend chỉ hiện bộ chọn khi > 0).
    operations.push(env.DB.prepare(`
      UPDATE novels SET edition_count = (SELECT COUNT(*) FROM editions e WHERE e.novel_slug = novels.slug AND e.published = 1)
      WHERE slug = ?
    `).bind(slug));
  }
  await env.DB.batch(operations);
  forgetEditionMemo(slug, code);

  // Purge best-effort (colo hiện tại): danh sách bản dịch, mục lục bản dịch,
  // chi tiết truyện (edition_count) và các chương vừa ghi (số lớn trước).
  const origin = new URL(request.url).origin;
  const base = `${origin}/api/novels/${slug}`;
  const edBase = `${base}/editions/${code}`;
  const purgeUrls = new Set([`${base}/editions`, `${edBase}/chapters`]);
  if (withEditionCount) purgeUrls.add(base);
  const addChapterUrls = (list) => {
    for (const c of list) {
      if (purgeUrls.size >= PURGE_MAX_PER_REQUEST) break;
      if (c.number > 0) purgeUrls.add(`${edBase}/chapters/${c.number}`);
      purgeUrls.add(`${edBase}/chapters/${encodeURIComponent(c.filename)}`);
    }
  };
  addChapterUrls([...changed].sort((a, b) => (Number(b.number) || 0) - (Number(a.number) || 0)));
  if (existing && publishedChanged && published === 0) {
    // Vừa ẩn bản dịch: nội dung chương đã cache không còn qua bước kiểm
    // editions.published → purge thêm các chương mới nhất (người đọc tập trung
    // ở đây) trong giới hạn PURGE_MAX_PER_REQUEST; chương cũ hơn hết hạn ≤ 1 giờ.
    try {
      const { results } = await env.DB.prepare(`
        SELECT filename, chapter_number AS number FROM edition_chapters
        WHERE edition_id = ? ORDER BY chapter_number DESC LIMIT ?
      `).bind(existing.id, PURGE_MAX_PER_REQUEST).all();
      addChapterUrls(results || []);
    } catch (err) {
      console.warn('edition purge list failed:', err && err.message ? err.message : err);
    }
  }
  const purge = purgeEdgeCache([...purgeUrls].slice(0, PURGE_MAX_PER_REQUEST));
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(purge); else await purge;
  return jsonResponse({
    success: true, slug, code,
    chapters_synced: chapters.length, chapters_written: changed.length, edition_written: metaChanged,
  });
}

// GET /api/admin/editions?slug= — danh sách bản dịch phụ cho trang admin, gồm
// cả bản unpublished (route công khai /editions chỉ trả bản published). Bỏ trống
// slug → 200 bản mới cập nhật nhất toàn site. Bảng chưa có (migration 016 chưa
// chạy) → []. KHÔNG cache: admin cần thấy trạng thái thật ngay sau khi ẩn/hiện.
const ADMIN_EDITIONS_LIMIT = 200;
async function adminEditionsList(request, env, url) {
  if (!(await isAdminRequest(request, env))) return jsonResponse({ error: 'Unauthorized' }, 403);
  const slug = (url.searchParams.get('slug') || '').trim();
  if (slug && !SLUG_RE.test(slug)) return jsonResponse({ error: 'Slug không hợp lệ' }, 400);
  try {
    const { results } = await env.DB.prepare(`
      SELECT e.novel_slug AS slug, n.title AS novel_title, e.code, e.name, e.translator, e.kind,
             e.license_note, e.published, e.chapter_count, e.created_at, e.updated_at
      FROM editions e LEFT JOIN novels n ON n.slug = e.novel_slug
      ${slug ? 'WHERE e.novel_slug = ?' : ''}
      ORDER BY e.updated_at DESC, e.id DESC LIMIT ${ADMIN_EDITIONS_LIMIT}
    `).bind(...(slug ? [slug] : [])).all();
    return jsonResponse((results || []).map(r => ({
      slug: r.slug,
      novel_title: r.novel_title || '',
      code: r.code,
      name: r.name,
      translator: r.translator || '',
      kind: r.kind,
      license_note: r.license_note || '',
      published: Boolean(r.published),
      chapter_count: Number(r.chapter_count) || 0,
      created_at: r.created_at || null,
      updated_at: r.updated_at || null,
    })));
  } catch (err) {
    if (isMissingTableError(err)) return jsonResponse([]);
    throw err;
  }
}

// POST /api/admin/novels/:slug/editions/:code  body { published: boolean } —
// ẩn/hiện 1 bản dịch phụ. Cập nhật editions.published + novels.edition_count
// trong MỘT batch, ghi admin_actions (audit), xoá memo isolate và purge edge
// cache giống POST /api/sync/edition khi ẩn: /editions, chi tiết truyện, mục lục
// bản dịch + các chương mới nhất (≤ PURGE_MAX_PER_REQUEST). Bản mặc định
// 'he-thong' không có dòng DB → isEditionCode từ chối (400).
async function adminEditionSetPublished(request, env, ctx, slug, rawCode) {
  if (!(await isAdminRequest(request, env))) return jsonResponse({ error: 'Unauthorized' }, 403);
  let code = rawCode;
  try { code = decodeURIComponent(rawCode); } catch { /* giữ nguyên → isEditionCode loại */ }
  if (!SLUG_RE.test(slug)) return jsonResponse({ error: 'Slug không hợp lệ' }, 400);
  if (!isEditionCode(code)) {
    return jsonResponse({ error: `Mã bản dịch không hợp lệ (không sửa được bản mặc định '${DEFAULT_EDITION_CODE}')` }, 400);
  }
  const parsed = await readLimitedJson(request, DEFAULT_JSON_MAX_BYTES);
  if (!parsed.ok) return jsonResponse({ error: 'Invalid JSON body or payload too large' }, parsed.status);
  if (!parsed.body || typeof parsed.body.published !== 'boolean') {
    return jsonResponse({ error: 'published phải là boolean' }, 400);
  }
  const published = parsed.body.published ? 1 : 0;

  let existing;
  try {
    existing = await env.DB.prepare(`SELECT id, published FROM editions WHERE novel_slug = ? AND code = ?`).bind(slug, code).first();
  } catch (err) {
    if (isMissingTableError(err)) return jsonResponse({ error: 'Edition not found' }, 404);
    throw err;
  }
  if (!existing) return jsonResponse({ error: 'Edition not found' }, 404);

  const withEditionCount = await hasEditionCountColumn(env);
  const operations = [
    env.DB.prepare(`UPDATE editions SET published = ?, updated_at = datetime('now') WHERE id = ?`).bind(published, existing.id),
  ];
  if (withEditionCount) {
    operations.push(env.DB.prepare(`
      UPDATE novels SET edition_count = (SELECT COUNT(*) FROM editions e WHERE e.novel_slug = novels.slug AND e.published = 1)
      WHERE slug = ?
    `).bind(slug));
  }
  operations.push(env.DB.prepare(`INSERT INTO admin_actions (action, slug, note) VALUES (?, ?, ?)`)
    .bind(published ? 'edition_show' : 'edition_hide', slug, code));
  await env.DB.batch(operations);
  forgetEditionMemo(slug, code);

  const origin = new URL(request.url).origin;
  const base = `${origin}/api/novels/${slug}`;
  const edBase = `${base}/editions/${code}`;
  const purgeUrls = new Set([`${base}/editions`, `${edBase}/chapters`, base]);
  if (!published) {
    // Vừa ẩn: chương đã cache không còn qua bước kiểm editions.published →
    // purge các chương mới nhất (theo số + filename) trong giới hạn; chương cũ
    // hơn hết hạn edge ≤ 1 giờ (cùng chính sách với /api/sync/edition).
    try {
      const { results } = await env.DB.prepare(`
        SELECT filename, chapter_number AS number FROM edition_chapters
        WHERE edition_id = ? ORDER BY chapter_number DESC LIMIT ?
      `).bind(existing.id, PURGE_MAX_PER_REQUEST).all();
      for (const c of results || []) {
        if (purgeUrls.size >= PURGE_MAX_PER_REQUEST) break;
        if (Number(c.number) > 0) purgeUrls.add(`${edBase}/chapters/${c.number}`);
        purgeUrls.add(`${edBase}/chapters/${encodeURIComponent(c.filename)}`);
      }
    } catch (err) {
      console.warn('edition purge list failed:', err && err.message ? err.message : err);
    }
  }
  const purge = purgeEdgeCache([...purgeUrls].slice(0, PURGE_MAX_PER_REQUEST));
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(purge); else await purge;

  let editionCount = null;
  if (withEditionCount) {
    const row = await env.DB.prepare(`SELECT edition_count FROM novels WHERE slug = ?`).bind(slug).first();
    editionCount = row ? Number(row.edition_count) || 0 : 0;
  }
  return jsonResponse({ ok: true, slug, code, published: Boolean(published), edition_count: editionCount });
}

// ── User account system (roadmap 3.1–3.4) ────────────────────────────────────
// Mirror hợp đồng API của backend FastAPI: register/login/logout/me,
// bookmarks, reading progress, comments. Dữ liệu ở D1 (migrations/002_users.sql).

const SLUG_RE = /^[a-z0-9-]{1,100}$/;
// Định dạng chính xác token độc giả do createUserSession sinh: 'u_' + toHex(32 byte).
const USER_TOKEN_RE = /^u_[0-9a-f]{64}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 ngày

// A05: đọc body JSON với giới hạn byte cứng — chặn trước khi materialize
// body quá lớn bằng cách kiểm tra Content-Length khai báo, đồng thời đếm byte
// thật khi đọc stream (không tin tưởng tuyệt đối header, có thể thiếu/sai).
// Trả { ok:false, status } khi vượt giới hạn hoặc JSON hỏng, { ok:true, body }
// khi thành công.
async function readLimitedJson(request, maxBytes) {
  const declared = parseInt(request.headers.get('Content-Length') || '0', 10);
  if (declared > maxBytes) return { ok: false, status: 413 };
  const reader = request.body?.getReader();
  if (!reader) return { ok: false, status: 400 };
  let size = 0;
  const parts = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      return { ok: false, status: 413 };
    }
    parts.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.length; }
  try {
    return { ok: true, body: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    return { ok: false, status: 400 };
  }
}

// Giới hạn mặc định cho body auth/bookmark/progress/comment/novel-request —
// các payload này chỉ chứa vài trường text ngắn, không cần lớn.
const DEFAULT_JSON_MAX_BYTES = 64 * 1024; // 64 KiB

// ── Password hashing (PBKDF2-SHA256, tương thích hashlib.pbkdf2_hmac Python) ──

function toHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// C07: sw.js cache-first nội dung chương theo URL, không tự phát hiện khi
// chương được dịch lại/sửa (URL không đổi). `version` = hash nội dung, cho
// phép service worker so sánh bản cache với bản mới nhất (stale-while-
// revalidate) mà không cần đổi contract URL hiện có.
async function chapterResponse(content) {
  const version = toHex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content))).slice(0, 16);
  return jsonResponse({ content, version });
}

function fromHex(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

async function pbkdf2Sha256(password, salt, iterations) {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']
  );
  return crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256
  );
}

// Format lưu trữ: pbkdf2$100000$<salt_hex>$<hash_hex>
async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const bits = await pbkdf2Sha256(password, salt, 100000);
  return `pbkdf2$100000$${toHex(salt)}$${toHex(bits)}`;
}

// So sánh timing-safe đơn giản: XOR từng ký tự, không return sớm
function timingSafeEqualStr(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verifyPassword(password, stored) {
  const parts = (stored || '').split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iterations = parseInt(parts[1]);
  if (!Number.isInteger(iterations) || iterations <= 0) return false;
  let salt;
  try {
    salt = fromHex(parts[2]);
  } catch {
    return false;
  }
  const bits = await pbkdf2Sha256(password, salt, iterations);
  return timingSafeEqualStr(toHex(bits), parts[3]);
}

// ── Session helpers ───────────────────────────────────────────────────────────

// D1 dùng UTC "YYYY-MM-DD HH:MM:SS" (datetime('now')) → format giống hệt để so sánh
function sqliteDatetime(date) {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

async function createUserSession(env, userId, request = null) {
  const token = 'u_' + toHex(crypto.getRandomValues(new Uint8Array(32)));
  const expiresAt = sqliteDatetime(new Date(Date.now() + SESSION_TTL_MS));
  const cols = await authColumns(env);
  if (cols.sessionMeta) {
    // Migration 017: lưu thời điểm tạo + trình duyệt (rút gọn) để trang Tài khoản
    // liệt kê "thiết bị đang đăng nhập". KHÔNG lưu IP.
    const ua = String(request?.headers?.get('User-Agent') || '').slice(0, 200);
    await env.DB.prepare(
      `INSERT INTO user_sessions (token, user_id, expires_at, created_at, user_agent) VALUES (?, ?, ?, datetime('now'), ?)`
    ).bind(token, userId, expiresAt, ua).run();
  } else {
    await env.DB.prepare(
      `INSERT INTO user_sessions (token, user_id, expires_at) VALUES (?, ?, ?)`
    ).bind(token, userId, expiresAt).run();
  }
  if (cols.userMeta) {
    await env.DB.prepare(`UPDATE users SET last_login_at = datetime('now') WHERE id = ?`).bind(userId).run();
  }
  return token;
}

// ── Dò cột migration 017 (chạy được cả trước lẫn sau migration) ───────────────
const AUTH_COLS_RECHECK_MS = 10 * 60 * 1000;
let _authCols = null; // { userMeta, sessionMeta, checkedAt }
async function authColumns(env) {
  const now = Date.now();
  if (_authCols && now - _authCols.checkedAt < AUTH_COLS_RECHECK_MS) return _authCols;
  let userMeta = false, sessionMeta = false;
  try {
    const u = await env.DB.prepare(`PRAGMA table_info(users)`).all();
    const uc = new Set((u.results || []).map(r => r.name));
    userMeta = uc.has('email_verified_at') && uc.has('last_login_at') && uc.has('deleted_at');
    const se = await env.DB.prepare(`PRAGMA table_info(user_sessions)`).all();
    const sc = new Set((se.results || []).map(r => r.name));
    sessionMeta = sc.has('created_at') && sc.has('user_agent');
  } catch { /* PRAGMA lỗi → coi như chưa migration */ }
  _authCols = { userMeta, sessionMeta, checkedAt: now };
  return _authCols;
}

// id công khai của 1 session: 12 ký tự đầu SHA-256(token) — liệt kê/thu hồi
// thiết bị mà không bao giờ trả token thật về client.
async function sessionPublicId(token) {
  return toHex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))).slice(0, 12);
}

function extractUserToken(request) {
  const auth = request.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer u_')) return null;
  return auth.slice('Bearer '.length);
}

// Trả về user row {id,email,name} hoặc null; đồng thời dọn session hết hạn của token
async function getUserFromRequest(request, env) {
  const token = extractUserToken(request);
  if (!token) return null;
  const row = await env.DB.prepare(`
    SELECT u.id, u.email, u.name, s.expires_at
    FROM user_sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ?
  `).bind(token).first();
  if (!row) return null;
  if (row.expires_at <= sqliteDatetime(new Date())) {
    // Session quá hạn → xóa luôn khỏi DB
    await env.DB.prepare(`DELETE FROM user_sessions WHERE token = ?`).bind(token).run();
    return null;
  }
  return { id: row.id, email: row.email, name: row.name };
}

// ── Auth handlers ─────────────────────────────────────────────────────────────

async function userRegister(request, env) {
  const __parsed = await readLimitedJson(request, DEFAULT_JSON_MAX_BYTES);
  if (!__parsed.ok) return jsonResponse({ error: 'Invalid JSON body or payload too large' }, __parsed.status);
  const body = __parsed.body;

  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  const name = String(body.name || '').trim();

  if (!EMAIL_RE.test(email) || email.length > 254) return jsonResponse({ error: 'Email không hợp lệ' }, 400);
  if (password.length < 8 || password.length > 256) return jsonResponse({ error: 'Mật khẩu phải từ 8 đến 256 ký tự' }, 400);
  if (name.length > 100) return jsonResponse({ error: 'Tên quá dài' }, 400);

  const existing = await env.DB.prepare(
    `SELECT id FROM users WHERE email = ?`
  ).bind(email).first();
  if (existing) return jsonResponse({ error: 'Email đã được đăng ký' }, 409);

  const passwordHash = await hashPassword(password);
  let userId;
  try {
    const { meta } = await env.DB.prepare(
      `INSERT INTO users (email, name, password_hash) VALUES (?, ?, ?)`
    ).bind(email, name, passwordHash).run();
    userId = meta.last_row_id;
  } catch (err) {
    // Race hiếm gặp: UNIQUE constraint khi 2 request đăng ký cùng lúc
    if (String(err.message || '').includes('UNIQUE')) {
      return jsonResponse({ error: 'Email đã được đăng ký' }, 409);
    }
    throw err;
  }

  const token = await createUserSession(env, userId, request);
  return jsonResponse({ token, user: { id: userId, email, name } }, 201);
}

async function userLogin(request, env) {
  const __parsed = await readLimitedJson(request, DEFAULT_JSON_MAX_BYTES);
  if (!__parsed.ok) return jsonResponse({ error: 'Invalid JSON body or payload too large' }, __parsed.status);
  const body = __parsed.body;

  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  if (email.length > 254 || password.length > 256) {
    return jsonResponse({ error: 'Email hoặc mật khẩu không hợp lệ' }, 400);
  }

  const user = await env.DB.prepare(
    `SELECT id, email, name, password_hash FROM users WHERE email = ?`
  ).bind(email).first();

  // Không phân biệt "email không tồn tại" và "sai mật khẩu" (tránh dò email)
  if (!user || !(await verifyPassword(password, user.password_hash))) {
    return jsonResponse({ error: 'Email hoặc mật khẩu không đúng' }, 401);
  }

  const token = await createUserSession(env, user.id, request);
  return jsonResponse({ token, user: { id: user.id, email: user.email, name: user.name } });
}

// ── Đăng nhập Google: tự xác minh id_token (JWT RS256) bằng khoá công khai JWKS ─
// Bản cũ gọi oauth2.googleapis.com/tokeninfo — Google xếp endpoint đó vào loại
// dùng để debug. Ở đây verify theo đúng hướng dẫn backend-auth của Google:
// chữ ký RS256 với khoá trong JWKS (WebCrypto chuẩn, không tự viết thuật toán
// mật mã), iss ∈ {accounts.google.com, https://accounts.google.com}, aud =
// GOOGLE_CLIENT_ID, exp/iat/nbf còn hiệu lực, email_verified, và nonce chống
// phát lại khi có AUTH_SECRET. Test đầy đủ ở tests/worker/auth-google.test.mjs.
// https://developers.google.com/identity/gsi/web/guides/verify-google-id-token
const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);
const JWT_CLOCK_SKEW_S = 120;
const GOOGLE_NONCE_TTL_MS = 10 * 60 * 1000;
let _googleJwks = null; // { keys: Map(kid -> CryptoKey), expiresAt }
let _googleJwksForcedAt = 0; // kid lạ chỉ được ép tải lại JWKS tối đa 1 lần / 60 giây (chống DoS nhẹ)

function b64urlToBytes(str) {
  const b64 = String(str).replace(/-/g, '+').replace(/_/g, '/');
  const pad = b64.length % 4 ? '='.repeat(4 - (b64.length % 4)) : '';
  const bin = atob(b64 + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64urlToJson(str) {
  return JSON.parse(new TextDecoder().decode(b64urlToBytes(str)));
}

async function loadGoogleJwks(force = false) {
  const now = Date.now();
  if (!force && _googleJwks && _googleJwks.expiresAt > now) return _googleJwks.keys;
  const res = await fetch(GOOGLE_JWKS_URL, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`JWKS HTTP ${res.status}`);
  const data = await res.json();
  const keys = new Map();
  for (const jwk of Array.isArray(data?.keys) ? data.keys : []) {
    if (!jwk || jwk.kty !== 'RSA' || !jwk.kid || (jwk.alg && jwk.alg !== 'RS256')) continue;
    try {
      const key = await crypto.subtle.importKey(
        'jwk', { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'],
      );
      keys.set(jwk.kid, key);
    } catch { /* khoá hỏng → bỏ qua */ }
  }
  const maxAge = Number((res.headers.get('Cache-Control') || '').match(/max-age=(\d+)/)?.[1] || 3600);
  _googleJwks = { keys, expiresAt: now + Math.min(Math.max(maxAge, 60), 24 * 3600) * 1000 };
  return keys;
}

// Trả { payload } nếu hợp lệ, ngược lại { error, status }.
async function verifyGoogleJwt(idToken, expectedAudience, now = Date.now()) {
  const parts = String(idToken).split('.');
  if (parts.length !== 3) return { error: 'malformed', status: 401 };
  let header, payload;
  try { header = b64urlToJson(parts[0]); payload = b64urlToJson(parts[1]); }
  catch { return { error: 'malformed', status: 401 }; }
  if (!header || header.alg !== 'RS256' || typeof header.kid !== 'string') return { error: 'bad_alg', status: 401 };

  let keys;
  try {
    keys = await loadGoogleJwks();
    if (!keys.has(header.kid) && now - _googleJwksForcedAt > 60_000) {
      _googleJwksForcedAt = now;
      keys = await loadGoogleJwks(true); // Google vừa xoay khoá
    }
  } catch (err) {
    console.error('Google JWKS fetch failed:', err && err.message ? err.message : err);
    return { error: 'jwks_unavailable', status: 503 };
  }
  const key = keys.get(header.kid);
  if (!key) return { error: 'unknown_kid', status: 401 };
  let valid = false;
  try {
    valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlToBytes(parts[2]),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  } catch { valid = false; }
  if (!valid) return { error: 'bad_signature', status: 401 };

  const nowS = Math.floor(now / 1000);
  // Google luôn phát aud là chuỗi; nếu là mảng thì bắt buộc azp = client của mình.
  const audOk = typeof payload.aud === 'string'
    ? payload.aud === expectedAudience
    : Array.isArray(payload.aud) && payload.aud.includes(expectedAudience) && payload.azp === expectedAudience;
  if (!audOk) return { error: 'bad_aud', status: 401 };
  if (!GOOGLE_ISSUERS.has(payload.iss)) return { error: 'bad_iss', status: 401 };
  if (!Number.isFinite(payload.exp) || payload.exp + JWT_CLOCK_SKEW_S < nowS) return { error: 'expired', status: 401 };
  if (Number.isFinite(payload.iat) && payload.iat - JWT_CLOCK_SKEW_S > nowS) return { error: 'iat_future', status: 401 };
  if (Number.isFinite(payload.nbf) && payload.nbf - JWT_CLOCK_SKEW_S > nowS) return { error: 'not_yet_valid', status: 401 };
  if (!payload.sub || !payload.email) return { error: 'missing_claims', status: 401 };
  if (payload.email_verified !== true && payload.email_verified !== 'true') return { error: 'email_unverified', status: 403 };
  return { payload };
}

function authSecret(env) {
  const s = env.AUTH_SECRET;
  return typeof s === 'string' && s.length >= 16 ? s : null;
}

// Nonce dạng "<ts>.<rand>.<hmac>" — stateless, client truyền vào GIS initialize;
// id_token mang lại đúng nonce. Dùng một lần (memo trong isolate, best-effort).
const _usedGoogleNonces = new Map(); // nonce -> expiresAt
async function userGoogleNonce(env) {
  const secret = authSecret(env);
  if (!secret) return jsonResponse({ nonce: null }, 200, { 'Cache-Control': 'no-store' });
  const payload = `${Date.now()}.${toHex(crypto.getRandomValues(new Uint8Array(12)))}`;
  const sig = (await hmacSha256Hex(secret, `gn.${payload}`)).slice(0, 32);
  return jsonResponse({ nonce: `${payload}.${sig}` }, 200, { 'Cache-Control': 'no-store' });
}

async function checkGoogleNonce(secret, nonce, now = Date.now()) {
  if (typeof nonce !== 'string' || nonce.length > 120) return false;
  const parts = nonce.split('.');
  if (parts.length !== 3 || !/^\d{10,16}$/.test(parts[0]) || !/^[0-9a-f]{24}$/.test(parts[1])) return false;
  const expected = (await hmacSha256Hex(secret, `gn.${parts[0]}.${parts[1]}`)).slice(0, 32);
  if (!timingSafeEqualStr(parts[2], expected)) return false;
  const age = now - Number(parts[0]);
  if (age < -60_000 || age > GOOGLE_NONCE_TTL_MS) return false;
  const used = _usedGoogleNonces.get(nonce);
  if (used && used > now) return false;
  _usedGoogleNonces.set(nonce, now + GOOGLE_NONCE_TTL_MS);
  if (_usedGoogleNonces.size > 5000) {
    for (const [k, v] of _usedGoogleNonces) if (v <= now) _usedGoogleNonces.delete(k);
  }
  return true;
}

// Google chỉ bảo đảm người dùng HIỆN sở hữu email khi đó là @gmail.com hoặc tài
// khoản Workspace (có claim hd). Email khác: email_verified chỉ phản ánh lúc tạo
// tài khoản Google → KHÔNG đủ để tự liên kết/chiếm tài khoản có sẵn theo email.
function googleOwnsEmail(payload) {
  const email = String(payload.email || '').toLowerCase();
  return email.endsWith('@gmail.com') || (typeof payload.hd === 'string' && payload.hd.length > 0);
}

let _warnedNoAuthSecret = false;

async function userGoogleLogin(request, env) {
  if (!env.GOOGLE_CLIENT_ID) {
    return jsonResponse({ error: 'Đăng nhập Google chưa được cấu hình trên server' }, 503);
  }
  const __parsed = await readLimitedJson(request, DEFAULT_JSON_MAX_BYTES);
  if (!__parsed.ok) return jsonResponse({ error: 'Invalid JSON body or payload too large' }, __parsed.status);
  const credential = String(__parsed.body.credential || '');
  if (!credential || credential.length > 4096) {
    return jsonResponse({ error: 'Thiếu hoặc sai định dạng credential' }, 400);
  }

  const verified = await verifyGoogleJwt(credential, env.GOOGLE_CLIENT_ID);
  if (verified.error) {
    const msg = verified.status === 403 ? 'Email Google chưa được xác minh'
      : verified.status === 503 ? 'Tạm thời không xác minh được với Google, thử lại sau' : 'Xác thực Google thất bại';
    return jsonResponse({ error: msg, reason: verified.error }, verified.status);
  }
  const payload = verified.payload;
  const secret = authSecret(env);
  if (secret && !(await checkGoogleNonce(secret, payload.nonce))) {
    return jsonResponse({ error: 'Phiên đăng nhập Google đã hết hạn, vui lòng thử lại', reason: 'bad_nonce' }, 401);
  }
  if (!secret && !_warnedNoAuthSecret) {
    _warnedNoAuthSecret = true;
    console.warn('AUTH_SECRET chưa đặt — đăng nhập Google chạy KHÔNG có nonce chống phát lại. Chạy: wrangler secret put AUTH_SECRET');
  }

  const email = String(payload.email).trim().toLowerCase();
  const googleId = String(payload.sub);
  const name = String(payload.name || '').trim().slice(0, 100);
  const avatarUrl = /^https:\/\//.test(String(payload.picture || '')) ? String(payload.picture).slice(0, 512) : '';
  const cols = await authColumns(env);

  // 1) Đã liên kết theo google_id (định danh bất biến) → đăng nhập.
  let user = await env.DB.prepare(`SELECT id, email, name FROM users WHERE google_id = ?`).bind(googleId).first();
  let created = false;

  if (!user) {
    const byEmail = await env.DB.prepare(
      `SELECT * FROM users WHERE email = ?`
    ).bind(email).first();
    if (byEmail && byEmail.google_id && byEmail.google_id !== googleId) {
      // Email này đã gắn với một tài khoản Google KHÁC (vd email Workspace cấp lại
      // cho người khác) → không ghi đè liên kết cũ.
      return jsonResponse({ error: 'Email này đã liên kết với một tài khoản Google khác', reason: 'google_conflict' }, 409);
    }
    if (byEmail && !googleOwnsEmail(payload)) {
      return jsonResponse({
        error: 'Email này đã có tài khoản. Hãy đăng nhập bằng mật khẩu rồi liên kết Google trong trang Tài khoản.',
        reason: 'link_required',
      }, 409);
    }
    if (byEmail) {
      // 2) Cùng email với tài khoản email/mật khẩu có sẵn. Đăng ký email KHÔNG
      // xác minh hộp thư → kẻ xấu có thể đăng ký trước bằng email của nạn nhân
      // (pre-account hijacking). Google đã xác minh email này thuộc người đang
      // đăng nhập → nếu tài khoản có mật khẩu mà email chưa từng được xác minh
      // thì XOÁ mật khẩu + MỌI session cũ trước khi liên kết. Chủ thật đặt lại
      // mật khẩu trong trang Tài khoản nếu muốn.
      const hadUnverifiedPassword = Boolean(byEmail.password_hash) && !byEmail.email_verified_at;
      const stmts = [];
      if (hadUnverifiedPassword) {
        // Dọn dấu vết người đăng ký trước: mật khẩu, mọi phiên, tên hiển thị.
        stmts.push(env.DB.prepare(`DELETE FROM user_sessions WHERE user_id = ?`).bind(byEmail.id));
        stmts.push(env.DB.prepare(`UPDATE users SET password_hash = '', name = ? WHERE id = ?`).bind(name, byEmail.id));
      }
      stmts.push(env.DB.prepare(
        `UPDATE users SET google_id = ?, avatar_url = COALESCE(NULLIF(avatar_url, ''), ?) WHERE id = ?`
      ).bind(googleId, avatarUrl, byEmail.id));
      if (cols.userMeta) {
        stmts.push(env.DB.prepare(`UPDATE users SET email_verified_at = COALESCE(email_verified_at, datetime('now')) WHERE id = ?`).bind(byEmail.id));
      }
      await env.DB.batch(stmts);
      if (hadUnverifiedPassword) {
        // Cài đặt/quy tắc do người đăng ký trước để lại không được "đi theo" chủ thật.
        try { await env.DB.prepare(`DELETE FROM user_prefs WHERE user_id = ?`).bind(byEmail.id).run(); }
        catch (err) { if (!isMissingTableError(err)) throw err; }
      }
      user = { id: byEmail.id, email: byEmail.email, name: hadUnverifiedPassword ? name : byEmail.name };
    } else {
      // 3) Tài khoản mới — email đã được Google xác minh.
      try {
        const { meta } = await env.DB.prepare(
          `INSERT INTO users (email, name, password_hash, google_id, avatar_url) VALUES (?, ?, '', ?, ?)`
        ).bind(email, name, googleId, avatarUrl).run();
        user = { id: meta.last_row_id, email, name };
        created = true;
        if (cols.userMeta) {
          await env.DB.prepare(`UPDATE users SET email_verified_at = datetime('now') WHERE id = ?`).bind(user.id).run();
        }
      } catch (err) {
        if (String(err.message || '').includes('UNIQUE')) {
          return jsonResponse({ error: 'Email đã được đăng ký' }, 409);
        }
        throw err;
      }
    }
  }

  const token = await createUserSession(env, user.id, request);
  return jsonResponse({ token, user: { id: user.id, email: user.email, name: user.name }, created });
}

// ── Tài khoản: thông tin, thiết bị, mật khẩu, xoá ────────────────────────────
async function userMe(request, env) {
  const user = await getUserFromRequest(request, env);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  const row = await env.DB.prepare(`SELECT * FROM users WHERE id = ?`).bind(user.id).first();
  return jsonResponse({
    id: user.id,
    email: user.email,
    name: user.name,
    avatar_url: row?.avatar_url || null,
    has_password: Boolean(row?.password_hash),
    has_google: Boolean(row?.google_id),
    email_verified: Boolean(row?.email_verified_at),
    created_at: row?.created_at || null,
    last_login_at: row?.last_login_at || null,
  }, 200, { 'Cache-Control': 'no-store' });
}

async function userSessionsList(request, env) {
  const user = await getUserFromRequest(request, env);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  const current = extractUserToken(request);
  const cols = await authColumns(env);
  const { results } = await env.DB.prepare(`
    SELECT token, expires_at${cols.sessionMeta ? ', created_at, user_agent' : ''}
    FROM user_sessions WHERE user_id = ? AND expires_at > ? ORDER BY expires_at DESC LIMIT 50
  `).bind(user.id, sqliteDatetime(new Date())).all();
  const out = [];
  for (const r of results || []) {
    out.push({
      id: await sessionPublicId(r.token),
      created_at: r.created_at || null,
      expires_at: r.expires_at,
      user_agent: r.user_agent || '',
      current: r.token === current,
    });
  }
  return jsonResponse(out, 200, { 'Cache-Control': 'no-store' });
}

async function userSessionRevoke(request, env, publicId) {
  const user = await getUserFromRequest(request, env);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  const { results } = await env.DB.prepare(`SELECT token FROM user_sessions WHERE user_id = ?`).bind(user.id).all();
  for (const r of results || []) {
    if (await sessionPublicId(r.token) === publicId) {
      await env.DB.prepare(`DELETE FROM user_sessions WHERE token = ? AND user_id = ?`).bind(r.token, user.id).run();
      return jsonResponse({ ok: true });
    }
  }
  return jsonResponse({ error: 'Không tìm thấy phiên đăng nhập' }, 404);
}

async function userLogoutAll(request, env) {
  const user = await getUserFromRequest(request, env);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  const { meta } = await env.DB.prepare(`DELETE FROM user_sessions WHERE user_id = ?`).bind(user.id).run();
  return jsonResponse({ ok: true, revoked: meta.changes || 0 });
}

// Xác thực lại cho thao tác nhạy cảm (đặt mật khẩu lần đầu, xoá tài khoản):
// chấp nhận MỘT trong: mật khẩu hiện tại đúng; id_token Google mới (cùng sub với
// tài khoản); hoặc phiên vừa đăng nhập ≤ 10 phút (cần cột created_at — migration 017).
// Chặn kẻ cầm token bị lộ (localStorage) tự đặt mật khẩu riêng để bám tài khoản.
const REAUTH_WINDOW_MS = 10 * 60 * 1000;
async function verifyReauth(request, env, user, body, row) {
  const pw = typeof body?.current_password === 'string' ? body.current_password : '';
  if (pw) return Boolean(row?.password_hash) && pw.length <= 256 && verifyPassword(pw, row.password_hash);
  const credential = typeof body?.credential === 'string' ? body.credential : '';
  if (credential && env.GOOGLE_CLIENT_ID && row?.google_id && credential.length <= 4096) {
    const v = await verifyGoogleJwt(credential, env.GOOGLE_CLIENT_ID);
    if (v.error || String(v.payload.sub) !== row.google_id) return false;
    const secret = authSecret(env);
    return !secret || checkGoogleNonce(secret, v.payload.nonce);
  }
  const cols = await authColumns(env);
  if (!cols.sessionMeta) return false;
  const sess = await env.DB.prepare(`SELECT created_at FROM user_sessions WHERE token = ?`)
    .bind(extractUserToken(request)).first();
  if (!sess?.created_at) return false;
  const created = Date.parse(String(sess.created_at).replace(' ', 'T') + 'Z');
  return Number.isFinite(created) && Date.now() - created <= REAUTH_WINDOW_MS;
}

// POST /api/user/link-google — người đã đăng nhập (vd bằng mật khẩu) liên kết
// thêm tài khoản Google. Không tự đổi email tài khoản.
async function userLinkGoogle(request, env) {
  const user = await getUserFromRequest(request, env);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!env.GOOGLE_CLIENT_ID) return jsonResponse({ error: 'Đăng nhập Google chưa được cấu hình trên server' }, 503);
  const parsed = await readLimitedJson(request, DEFAULT_JSON_MAX_BYTES);
  if (!parsed.ok) return jsonResponse({ error: 'Invalid JSON body or payload too large' }, parsed.status);
  const credential = String(parsed.body?.credential || '');
  if (!credential || credential.length > 4096) return jsonResponse({ error: 'Thiếu credential' }, 400);
  const v = await verifyGoogleJwt(credential, env.GOOGLE_CLIENT_ID);
  if (v.error) return jsonResponse({ error: 'Xác thực Google thất bại', reason: v.error }, v.status);
  const secret = authSecret(env);
  if (secret && !(await checkGoogleNonce(secret, v.payload.nonce))) {
    return jsonResponse({ error: 'Phiên Google đã hết hạn, vui lòng thử lại', reason: 'bad_nonce' }, 401);
  }
  const sub = String(v.payload.sub);
  const row = await env.DB.prepare(`SELECT * FROM users WHERE id = ?`).bind(user.id).first();
  if (row.google_id && row.google_id !== sub) {
    return jsonResponse({ error: 'Tài khoản đã liên kết với một tài khoản Google khác', reason: 'google_conflict' }, 409);
  }
  const owner = await env.DB.prepare(`SELECT id FROM users WHERE google_id = ?`).bind(sub).first();
  if (owner && owner.id !== user.id) {
    return jsonResponse({ error: 'Tài khoản Google này đã dùng cho một tài khoản khác', reason: 'google_taken' }, 409);
  }
  const picture = /^https:\/\//.test(String(v.payload.picture || '')) ? String(v.payload.picture).slice(0, 512) : '';
  await env.DB.prepare(
    `UPDATE users SET google_id = ?, avatar_url = COALESCE(NULLIF(avatar_url, ''), ?) WHERE id = ?`
  ).bind(sub, picture, user.id).run();
  const cols = await authColumns(env);
  if (cols.userMeta && String(v.payload.email || '').toLowerCase() === String(user.email).toLowerCase() && googleOwnsEmail(v.payload)) {
    await env.DB.prepare(`UPDATE users SET email_verified_at = COALESCE(email_verified_at, datetime('now')) WHERE id = ?`).bind(user.id).run();
  }
  return jsonResponse({ ok: true, has_google: true });
}

async function userSetPassword(request, env) {
  const user = await getUserFromRequest(request, env);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  const parsed = await readLimitedJson(request, DEFAULT_JSON_MAX_BYTES);
  if (!parsed.ok) return jsonResponse({ error: 'Invalid JSON body or payload too large' }, parsed.status);
  const newPassword = String(parsed.body?.new_password || '');
  if (newPassword.length < 8 || newPassword.length > 256) {
    return jsonResponse({ error: 'Mật khẩu mới phải từ 8 đến 256 ký tự' }, 400);
  }
  // Chống dò mật khẩu hiện tại theo TÀI KHOẢN (rate limit nhóm auth chỉ theo IP).
  if (!checkRateLimit(`pw:${user.id}`, 15 * 60 * 1000, 10)) {
    return jsonResponse({ error: 'Thử quá nhiều lần, vui lòng đợi 15 phút' }, 429, { 'Retry-After': '900' });
  }
  const row = await env.DB.prepare(`SELECT password_hash, google_id FROM users WHERE id = ?`).bind(user.id).first();
  if (!row?.password_hash && !(await verifyReauth(request, env, user, parsed.body, row))) {
    // Đặt mật khẩu LẦN ĐẦU (tài khoản chỉ có Google) cần xác thực lại.
    return jsonResponse({ error: 'Vui lòng xác nhận lại bằng Google trước khi đặt mật khẩu', reason: 'reauth_required' }, 403);
  }
  if (row?.password_hash) {
    // Đổi mật khẩu: bắt buộc mật khẩu hiện tại. Sai → 403 (KHÔNG 401 — client
    // hiểu 401 là phiên hết hạn và sẽ xoá phiên).
    const current = String(parsed.body?.current_password || '');
    if (!current || current.length > 256 || !(await verifyPassword(current, row.password_hash))) {
      return jsonResponse({ error: 'Mật khẩu hiện tại không đúng' }, 403);
    }
  }
  const hash = await hashPassword(newPassword);
  const token = extractUserToken(request);
  await env.DB.batch([
    env.DB.prepare(`UPDATE users SET password_hash = ? WHERE id = ?`).bind(hash, user.id),
    // Đặt/đổi mật khẩu → đăng xuất mọi thiết bị KHÁC (giữ phiên đang thao tác).
    env.DB.prepare(`DELETE FROM user_sessions WHERE user_id = ? AND token != ?`).bind(user.id, token),
  ]);
  return jsonResponse({ ok: true, has_password: true });
}

async function userDeleteAccount(request, env) {
  const user = await getUserFromRequest(request, env);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  const parsed = await readLimitedJson(request, DEFAULT_JSON_MAX_BYTES);
  if (!parsed.ok) return jsonResponse({ error: 'Invalid JSON body or payload too large' }, parsed.status);
  const confirm = String(parsed.body?.confirm || '').trim().toLowerCase();
  if (!confirm || confirm !== String(user.email).toLowerCase()) {
    return jsonResponse({ error: 'Email xác nhận không khớp' }, 400);
  }
  if (!checkRateLimit(`pw:${user.id}`, 15 * 60 * 1000, 10)) {
    return jsonResponse({ error: 'Thử quá nhiều lần, vui lòng đợi 15 phút' }, 429, { 'Retry-After': '900' });
  }
  const accountRow = await env.DB.prepare(`SELECT password_hash, google_id FROM users WHERE id = ?`).bind(user.id).first();
  if (!(await verifyReauth(request, env, user, parsed.body, accountRow))) {
    return jsonResponse({
      error: accountRow?.password_hash ? 'Mật khẩu không đúng' : 'Vui lòng xác nhận lại bằng Google trước khi xoá tài khoản',
      reason: 'reauth_required',
    }, 403);
  }
  const cols = await authColumns(env);
  const { results: rated } = await env.DB.prepare(
    `SELECT DISTINCT slug FROM novel_ratings WHERE user_id = ?`
  ).bind(user.id).all();
  const stmts = [
    env.DB.prepare(`DELETE FROM novel_ratings WHERE user_id = ?`).bind(user.id),
    env.DB.prepare(`DELETE FROM bookmarks WHERE user_id = ?`).bind(user.id),
    env.DB.prepare(`DELETE FROM reading_progress WHERE user_id = ?`).bind(user.id),
    env.DB.prepare(`DELETE FROM user_sessions WHERE user_id = ?`).bind(user.id),
    // Giữ dòng users (bình luận/góp ý cũ tham chiếu khoá ngoại) nhưng xoá mọi
    // thông tin định danh: email thay bằng địa chỉ không tồn tại, bỏ mật khẩu,
    // google_id, ảnh — không đăng nhập lại được bằng bất kỳ cách nào.
    env.DB.prepare(`
      UPDATE users SET email = ?, name = 'Người dùng đã xoá', password_hash = '', google_id = NULL, avatar_url = NULL
      WHERE id = ?
    `).bind(`deleted-${user.id}@invalid`, user.id),
  ];
  if (cols.userMeta) {
    stmts.push(env.DB.prepare(`UPDATE users SET deleted_at = datetime('now'), email_verified_at = NULL WHERE id = ?`).bind(user.id));
  }
  for (const r of rated || []) {
    stmts.push(env.DB.prepare(`
      UPDATE novels SET
        rating_sum = (SELECT COALESCE(SUM(stars), 0) FROM novel_ratings WHERE slug = ?),
        rating_count = (SELECT COUNT(*) FROM novel_ratings WHERE slug = ?)
      WHERE slug = ?
    `).bind(r.slug, r.slug, r.slug));
  }
  // Yêu cầu truyện: xoá cái đang chờ, xoá trắng ghi chú cái đã xử lý (giữ URL cho lịch sử admin).
  stmts.push(env.DB.prepare(`DELETE FROM novel_requests WHERE user_id = ? AND status = 'pending'`).bind(user.id));
  stmts.push(env.DB.prepare(`UPDATE novel_requests SET note = '' WHERE user_id = ?`).bind(user.id));
  await env.DB.batch(stmts);
  // Bảng của migration 015 có thể chưa tồn tại → xoá riêng, bỏ qua lỗi "no such table".
  for (const sql of [
    `DELETE FROM user_prefs WHERE user_id = ?`,
    `DELETE FROM user_read_chapters WHERE user_id = ?`,
    `DELETE FROM glossary_suggestions WHERE user_id = ? AND status = 'pending'`,
    `UPDATE glossary_suggestions SET note = NULL WHERE user_id = ?`,
  ]) {
    try { await env.DB.prepare(sql).bind(user.id).run(); }
    catch (err) { if (!isMissingTableError(err)) throw err; }
  }
  return jsonResponse({ ok: true });
}

async function userLogout(request, env) {
  const token = extractUserToken(request);
  if (!token) return jsonResponse({ error: 'Unauthorized' }, 401);
  await env.DB.prepare(`DELETE FROM user_sessions WHERE token = ?`).bind(token).run();
  return jsonResponse({ ok: true });
}

// ── POST /api/feedback — gửi phản hồi từ độc giả qua Cloudflare Email Sending ──
const FEEDBACK_TOPICS = {
  bug: 'Báo lỗi truyện / chương',
  feature: 'Góp ý tính năng',
  copyright: 'Bản quyền / Gỡ bỏ',
  other: 'Phản hồi khác',
};
const FEEDBACK_EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const _feedbackRateMap = new Map();
const FEEDBACK_RATE_LIMIT = 3;
const FEEDBACK_RATE_WINDOW_MS = 10 * 60 * 1000;

function allowFeedbackFromIp(ip) {
  const now = Date.now();
  const key = ip || 'unknown';
  const list = (_feedbackRateMap.get(key) || []).filter(ts => now - ts < FEEDBACK_RATE_WINDOW_MS);
  if (list.length >= FEEDBACK_RATE_LIMIT) {
    _feedbackRateMap.set(key, list);
    return false;
  }
  list.push(now);
  _feedbackRateMap.set(key, list);
  if (_feedbackRateMap.size > 1000) {
    for (const [k, v] of _feedbackRateMap) {
      if (!v.some(ts => now - ts < FEEDBACK_RATE_WINDOW_MS)) _feedbackRateMap.delete(k);
    }
  }
  return true;
}

async function submitFeedback(request, env) {
  const ip = request.headers.get('CF-Connecting-IP') || '';
  if (!allowFeedbackFromIp(ip)) {
    return jsonResponse(
      { error: 'Bạn gửi phản hồi quá nhanh. Vui lòng thử lại sau ít phút.' },
      429,
      { 'Cache-Control': 'no-store', 'Retry-After': '600' },
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'Dữ liệu gửi lên không hợp lệ.' }, 400, { 'Cache-Control': 'no-store' });
  }

  // Honeypot chống bot: nếu bot điền trường ẩn `website`, trả 200 giả và không gửi mail.
  if (typeof body?.website === 'string' && body.website.trim().length > 0) {
    return jsonResponse({ ok: true, sent: true }, 200, { 'Cache-Control': 'no-store' });
  }

  const rawTopic = typeof body?.topic === 'string' ? body.topic.trim() : 'other';
  const topicKey = Object.prototype.hasOwnProperty.call(FEEDBACK_TOPICS, rawTopic) ? rawTopic : 'other';
  const topicLabel = FEEDBACK_TOPICS[topicKey];

  const subject = typeof body?.subject === 'string' ? body.subject.replace(/[\r\n]+/g, ' ').trim().slice(0, 120) : '';
  const message = typeof body?.message === 'string' ? body.message.trim() : '';
  if (message.length < 10) {
    return jsonResponse({ error: 'Nội dung phản hồi cần tối thiểu 10 ký tự.' }, 400, { 'Cache-Control': 'no-store' });
  }
  if (message.length > 2000) {
    return jsonResponse({ error: 'Nội dung phản hồi tối đa 2.000 ký tự.' }, 400, { 'Cache-Control': 'no-store' });
  }

  const senderName = typeof body?.sender_name === 'string' ? body.sender_name.replace(/[\r\n]+/g, ' ').trim().slice(0, 80) : '';
  const senderEmail = typeof body?.sender_email === 'string' ? body.sender_email.trim().slice(0, 120) : '';
  if (senderEmail && !FEEDBACK_EMAIL_RE.test(senderEmail)) {
    return jsonResponse({ error: 'Địa chỉ email liên hệ không đúng định dạng.' }, 400, { 'Cache-Control': 'no-store' });
  }

  let pageUrl = typeof body?.page_url === 'string' ? body.page_url.trim().slice(0, 300) : '';
  if (pageUrl && !/^(?:https?:\/\/|\/)/.test(pageUrl)) pageUrl = '';

  const to = (env.CONTACT_EMAIL || 'lienhe@hacdaotruyen.com').trim();
  if (!env.FEEDBACK_EMAIL || typeof env.FEEDBACK_EMAIL.send !== 'function') {
    return jsonResponse(
      {
        error: 'Hệ thống gửi email tự động chưa sẵn sàng. Bạn có thể gửi trực tiếp tới email bên dưới.',
        fallback_email: to,
      },
      503,
      { 'Cache-Control': 'no-store' },
    );
  }

  const ua = String(request.headers.get('User-Agent') || '').slice(0, 200);
  const sentAtVn = new Date(Date.now() + VN_OFFSET_MS).toISOString().replace('T', ' ').slice(0, 19) + ' (VN)';
  const mailSubject = `[Phản hồi · ${topicLabel}] ${subject || 'Góp ý từ độc giả'}`.slice(0, 180);

  const textLines = [
    `Chủ đề: ${topicLabel}`,
    subject ? `Tiêu đề: ${subject}` : null,
    `Người gửi: ${senderName || '(Ẩn danh)'}`,
    `Email phản hồi: ${senderEmail || '(Không cung cấp)'}`,
    pageUrl ? `Trang liên quan: ${pageUrl}` : null,
    `Thời gian: ${sentAtVn}`,
    ua ? `Trình duyệt: ${ua}` : null,
    '',
    '--- Nội dung ---',
    message,
  ].filter(line => line !== null);

  const htmlBody = [
    `<p><strong>Chủ đề:</strong> ${escapeHtmlAttr(topicLabel)}</p>`,
    subject ? `<p><strong>Tiêu đề:</strong> ${escapeHtmlAttr(subject)}</p>` : '',
    `<p><strong>Người gửi:</strong> ${escapeHtmlAttr(senderName || '(Ẩn danh)')}</p>`,
    `<p><strong>Email phản hồi:</strong> ${escapeHtmlAttr(senderEmail || '(Không cung cấp)')}</p>`,
    pageUrl ? `<p><strong>Trang liên quan:</strong> ${escapeHtmlAttr(pageUrl)}</p>` : '',
    `<p><strong>Thời gian:</strong> ${escapeHtmlAttr(sentAtVn)}</p>`,
    '<hr />',
    `<pre style="white-space:pre-wrap;font-family:sans-serif;line-height:1.5">${escapeHtmlAttr(message)}</pre>`,
  ].join('');

  const payload = {
    to,
    from: 'noreply@hacdaotruyen.com',
    subject: mailSubject,
    text: textLines.join('\n'),
    html: htmlBody,
  };
  if (senderEmail) payload.replyTo = senderEmail;

  try {
    await env.FEEDBACK_EMAIL.send(payload);
    return jsonResponse({ ok: true, sent: true }, 200, { 'Cache-Control': 'no-store' });
  } catch (err) {
    console.error('Feedback email send failed:', err?.message || err);
    return jsonResponse(
      {
        error: 'Không thể gửi email lúc này. Bạn có thể gửi trực tiếp tới email bên dưới.',
        fallback_email: to,
      },
      503,
      { 'Cache-Control': 'no-store' },
    );
  }
}

// GET /api/admin/user-stats — thống kê người dùng đăng nhập cho Admin Dashboard.
// Chỉ đọc (SELECT), yêu cầu quyền admin, không cache (Cache-Control: no-store).
// Quy ước trạng thái:
//   - "Đang tu hành" (cultivating):
//       + total: tài khoản có ít nhất 1 phiên đăng nhập còn hạn (expires_at > now)
//       + today / month: tài khoản có hoạt động đăng nhập trong hôm nay / tháng này (giờ VN UTC+7)
//   - "Đang bế quan" (secluded): tài khoản chưa xoá còn lại (total_users - cultivating_*)
const ADMIN_USER_STATS_RECENT_LIMIT = 15;
async function adminUserStats(request, env) {
  if (!(await isAdminRequest(request, env))) {
    return jsonResponse({ error: 'Unauthorized' }, 403, { 'Cache-Control': 'no-store' });
  }
  const cols = await authColumns(env);
  const activeFilter = cols.userMeta ? 'u.deleted_at IS NULL' : '1 = 1';
  const lastLoginExpr = cols.userMeta && cols.sessionMeta
    ? 'COALESCE(u.last_login_at, (SELECT MAX(s.created_at) FROM user_sessions s WHERE s.user_id = u.id))'
    : cols.userMeta
      ? 'u.last_login_at'
      : cols.sessionMeta
        ? '(SELECT MAX(s.created_at) FROM user_sessions s WHERE s.user_id = u.id)'
        : 'u.created_at';

  const todayVn = vnDay(Date.now());
  const monthVn = todayVn.slice(0, 7);
  const emptySummary = {
    total_users: 0,
    cultivating_total: 0,
    secluded_total: 0,
    cultivating_today: 0,
    secluded_today: 0,
    cultivating_month: 0,
    secluded_month: 0,
    new_today: 0,
    new_month: 0,
    active_sessions: 0,
    google_users: 0,
    password_users: 0,
  };

  try {
    const summaryRow = await env.DB.prepare(`
      WITH scoped AS (
        SELECT
          u.id,
          u.google_id,
          u.password_hash,
          u.created_at,
          ${lastLoginExpr} AS activity_at,
          EXISTS (
            SELECT 1 FROM user_sessions s
            WHERE s.user_id = u.id AND s.expires_at > datetime('now')
          ) AS has_active_session
        FROM users u
        WHERE ${activeFilter}
      )
      SELECT
        COUNT(*) AS total_users,
        COALESCE(SUM(CASE WHEN has_active_session = 1 THEN 1 ELSE 0 END), 0) AS cultivating_total,
        COALESCE(SUM(CASE WHEN activity_at IS NOT NULL AND date(activity_at, '+7 hours') = ? THEN 1 ELSE 0 END), 0) AS cultivating_today,
        COALESCE(SUM(CASE WHEN activity_at IS NOT NULL AND strftime('%Y-%m', activity_at, '+7 hours') = ? THEN 1 ELSE 0 END), 0) AS cultivating_month,
        COALESCE(SUM(CASE WHEN created_at IS NOT NULL AND date(created_at, '+7 hours') = ? THEN 1 ELSE 0 END), 0) AS new_today,
        COALESCE(SUM(CASE WHEN created_at IS NOT NULL AND strftime('%Y-%m', created_at, '+7 hours') = ? THEN 1 ELSE 0 END), 0) AS new_month,
        COALESCE(SUM(CASE WHEN google_id IS NOT NULL AND google_id != '' THEN 1 ELSE 0 END), 0) AS google_users,
        COALESCE(SUM(CASE WHEN password_hash IS NOT NULL AND password_hash != '' THEN 1 ELSE 0 END), 0) AS password_users,
        (SELECT COUNT(*) FROM user_sessions s
         JOIN users u2 ON u2.id = s.user_id
         WHERE s.expires_at > datetime('now') AND ${cols.userMeta ? 'u2.deleted_at IS NULL' : '1 = 1'}) AS active_sessions
      FROM scoped
    `).bind(todayVn, monthVn, todayVn, monthVn).first();

    const { results: recentRows } = await env.DB.prepare(`
      SELECT
        u.id,
        u.email,
        u.name,
        CASE WHEN u.google_id IS NOT NULL AND u.google_id != '' THEN 1 ELSE 0 END AS has_google,
        CASE WHEN u.password_hash IS NOT NULL AND u.password_hash != '' THEN 1 ELSE 0 END AS has_password,
        u.created_at,
        ${lastLoginExpr} AS last_login_at,
        (SELECT COUNT(*) FROM user_sessions s
         WHERE s.user_id = u.id AND s.expires_at > datetime('now')) AS active_sessions
      FROM users u
      WHERE ${activeFilter}
      ORDER BY COALESCE(${lastLoginExpr}, u.created_at) DESC, u.id DESC
      LIMIT ${ADMIN_USER_STATS_RECENT_LIMIT}
    `).all();

    const totalUsers = Number(summaryRow?.total_users) || 0;
    const cultivatingTotal = Number(summaryRow?.cultivating_total) || 0;
    const cultivatingToday = Number(summaryRow?.cultivating_today) || 0;
    const cultivatingMonth = Number(summaryRow?.cultivating_month) || 0;

    return jsonResponse({
      generated_at: new Date().toISOString(),
      timezone: 'Asia/Ho_Chi_Minh',
      date_vn: todayVn,
      month_vn: monthVn,
      summary: {
        total_users: totalUsers,
        cultivating_total: cultivatingTotal,
        secluded_total: Math.max(0, totalUsers - cultivatingTotal),
        cultivating_today: cultivatingToday,
        secluded_today: Math.max(0, totalUsers - cultivatingToday),
        cultivating_month: cultivatingMonth,
        secluded_month: Math.max(0, totalUsers - cultivatingMonth),
        new_today: Number(summaryRow?.new_today) || 0,
        new_month: Number(summaryRow?.new_month) || 0,
        active_sessions: Number(summaryRow?.active_sessions) || 0,
        google_users: Number(summaryRow?.google_users) || 0,
        password_users: Number(summaryRow?.password_users) || 0,
      },
      recent_users: (recentRows || []).map(r => {
        const hasGoogle = Boolean(r.has_google);
        const hasPassword = Boolean(r.has_password);
        const activeSessions = Number(r.active_sessions) || 0;
        return {
          id: r.id,
          email: r.email || '',
          name: r.name || '',
          method: hasGoogle && hasPassword ? 'both' : hasGoogle ? 'google' : 'password',
          status: activeSessions > 0 ? 'cultivating' : 'secluded',
          active_sessions: activeSessions,
          created_at: r.created_at || null,
          last_login_at: r.last_login_at || null,
        };
      }),
    }, 200, { 'Cache-Control': 'no-store' });
  } catch (err) {
    if (isMissingTableError(err)) {
      return jsonResponse({
        generated_at: new Date().toISOString(),
        timezone: 'Asia/Ho_Chi_Minh',
        date_vn: todayVn,
        month_vn: monthVn,
        summary: emptySummary,
        recent_users: [],
      }, 200, { 'Cache-Control': 'no-store' });
    }
    throw err;
  }
}

// ── Bookmarks ─────────────────────────────────────────────────────────────────

async function userBookmarksList(request, env) {
  const user = await getUserFromRequest(request, env);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  const { results } = await env.DB.prepare(`
    SELECT slug, created_at FROM bookmarks
    WHERE user_id = ? ORDER BY created_at DESC
  `).bind(user.id).all();
  return jsonResponse(results);
}

async function userBookmarkModify(request, env, slug, method) {
  const user = await getUserFromRequest(request, env);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!SLUG_RE.test(slug)) return jsonResponse({ error: 'Slug không hợp lệ' }, 400);

  if (method === 'PUT') {
    // Idempotent: bookmark đã tồn tại thì bỏ qua
    await env.DB.prepare(
      `INSERT INTO bookmarks (user_id, slug) VALUES (?, ?)
       ON CONFLICT(user_id, slug) DO NOTHING`
    ).bind(user.id, slug).run();
  } else {
    await env.DB.prepare(
      `DELETE FROM bookmarks WHERE user_id = ? AND slug = ?`
    ).bind(user.id, slug).run();
  }
  return jsonResponse({ ok: true });
}

// ── Reading progress ──────────────────────────────────────────────────────────

async function userProgressList(request, env) {
  const user = await getUserFromRequest(request, env);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  const { results } = await env.DB.prepare(`
    SELECT slug, chapter, position, type, updated_at FROM reading_progress
    WHERE user_id = ? ORDER BY updated_at DESC
  `).bind(user.id).all();
  return jsonResponse(results);
}

async function userProgressUpdate(request, env, slug) {
  const user = await getUserFromRequest(request, env);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!SLUG_RE.test(slug)) return jsonResponse({ error: 'Slug không hợp lệ' }, 400);

  const __parsed = await readLimitedJson(request, DEFAULT_JSON_MAX_BYTES);
  if (!__parsed.ok) return jsonResponse({ error: 'Invalid JSON body or payload too large' }, __parsed.status);
  const body = __parsed.body;
  const type = body && body.type !== undefined ? body.type : 'chapter';
  if (type !== 'chapter' && type !== 'epub') {
    return jsonResponse({ error: "type phải là 'chapter' hoặc 'epub'" }, 400);
  }

  let chapter = null;
  let position;
  if (type === 'chapter') {
    if (!body || !Number.isInteger(body.chapter)) {
      return jsonResponse({ error: 'chapter phải là số nguyên' }, 400);
    }
    chapter = body.chapter;
    // Tiến độ tới từng đoạn văn (học từ truyentrung): "12#p34" = chương 12,
    // đoạn thứ 34. Client cũ không gửi paragraph → giữ định dạng "12" như trước.
    const paragraph = Number.isInteger(body.paragraph) && body.paragraph >= 0 && body.paragraph <= 100_000
      ? body.paragraph : null;
    position = paragraph === null ? String(body.chapter) : `${body.chapter}#p${paragraph}`;
  } else {
    if (!body || typeof body.position !== 'string' || !body.position || body.position.length > 2000) {
      return jsonResponse({ error: 'position phải là chuỗi CFI không rỗng và không quá 2000 ký tự' }, 400);
    }
    position = body.position;
  }

  // C03: client_updated_at (epoch ms, optional — tương thích client cũ) chặn
  // request cũ đến muộn (network delay/retry) ghi đè bản mới hơn đã lưu.
  // Điều kiện đặt NGAY TRONG WHERE của DO UPDATE để toàn bộ so sánh + ghi là
  // MỘT statement nguyên tử (không tách SELECT rồi UPDATE — sẽ có race).
  // KHÔNG lấy max(chapter): đọc lại chương trước là tiến độ mới hợp lệ.
  const clientUpdatedAt = Number.isSafeInteger(body?.client_updated_at) ? body.client_updated_at : null;
  // keep_paragraph (tuỳ chọn): client đang đọc BẢN DỊCH PHỤ (?ban=) chỉ biết số
  // chương, không biết đoạn của bản mặc định. Nếu cùng chương với tiến độ đã lưu
  // thì giữ nguyên position cũ ("12#p34") thay vì ghi đè thành "12"; khác chương
  // thì ghi như thường. So sánh nằm trong CASE của DO UPDATE → vẫn MỘT statement
  // nguyên tử (không SELECT rồi UPDATE). Chỉ áp dụng cho type 'chapter'.
  const keepParagraph = type === 'chapter' && body && body.keep_paragraph === true ? 1 : 0;
  // Migration 018: đọc lại truyện đã "xoá khỏi lịch sử" → hiện lại NGAY trong cùng
  // lệnh upsert (dòng đằng nào cũng được ghi → không tốn thêm dòng ghi/round-trip).
  const unhideSql = (await historyColumns(env)).progressMeta
    ? `hidden = 0, sync_at = CASE WHEN reading_progress.hidden = 1 THEN datetime('now') ELSE reading_progress.sync_at END,`
    : '';
  const { meta } = await env.DB.prepare(`
    INSERT INTO reading_progress (user_id, slug, chapter, position, type, updated_at, client_updated_at)
    VALUES (?, ?, ?, ?, ?, datetime('now'), ?)
    ON CONFLICT(user_id, slug) DO UPDATE SET
      ${unhideSql}
      chapter = excluded.chapter,
      position = CASE
        WHEN ? = 1 AND reading_progress.type = 'chapter' AND reading_progress.chapter = excluded.chapter
          AND reading_progress.position IS NOT NULL
        THEN reading_progress.position ELSE excluded.position END,
      type = excluded.type, updated_at = excluded.updated_at,
      client_updated_at = excluded.client_updated_at
    WHERE excluded.client_updated_at IS NULL
       OR reading_progress.client_updated_at IS NULL
       OR excluded.client_updated_at >= reading_progress.client_updated_at
  `).bind(user.id, slug, chapter, position, type, clientUpdatedAt, keepParagraph).run();

  if (!meta.changes) {
    return jsonResponse({ ok: false, error: 'Đã có tiến độ mới hơn được lưu, bỏ qua request cũ này' }, 409);
  }
  return jsonResponse({ ok: true });
}

// ── Lịch sử đọc + chương đã đọc (migration 018) ──────────────────────────────
// Chương đã đọc lưu dạng khoảng nén "1-120,125,130-142" — 1 dòng / user / truyện,
// mỗi lần đồng bộ = 1 dòng ghi. Server HỢP khoảng (không ghi đè) nên 2 máy đọc
// song song không làm mất dấu ✓ của nhau.
const READ_RANGES_MAX_CHARS = 8 * 1024;
const READ_RANGES_MAX_SEGMENTS = 2000;
const READ_CHAPTER_MAX = 1_000_000;
const HISTORY_COLS_RECHECK_MS = 10 * 60 * 1000;
const HISTORY_SYNC_PAGE = 500;
let _historyCols = null; // { progressMeta, readTable, checkedAt }

async function historyColumns(env) {
  const now = Date.now();
  if (_historyCols && now - _historyCols.checkedAt < HISTORY_COLS_RECHECK_MS) return _historyCols;
  let progressMeta = false, readTable = false;
  try {
    const r = await env.DB.prepare(`PRAGMA table_info(reading_progress)`).all();
    const c = new Set((r.results || []).map(x => x.name));
    progressMeta = c.has('chapters_read') && c.has('finished_at') && c.has('hidden') && c.has('sync_at');
    const t = await env.DB.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'user_read_chapters'`).first();
    readTable = Boolean(t);
  } catch { /* coi như chưa migration */ }
  _historyCols = { progressMeta, readTable, checkedAt: now };
  return _historyCols;
}

// "1-3,5,7-9" → [[1,3],[5,5],[7,9]] đã sắp + gộp (kề nhau cũng gộp). null nếu sai định dạng.
function parseChapterRanges(str) {
  if (str === '' || str === null || str === undefined) return [];
  if (typeof str !== 'string' || str.length > READ_RANGES_MAX_CHARS) return null;
  const out = [];
  for (const part of str.split(',')) {
    const m = part.trim().match(/^(\d{1,7})(?:-(\d{1,7}))?$/);
    if (!m) return null;
    const a = Number(m[1]);
    const b = m[2] === undefined ? a : Number(m[2]);
    if (a < 1 || b < a || b > READ_CHAPTER_MAX) return null;
    out.push([a, b]);
    if (out.length > READ_RANGES_MAX_SEGMENTS * 2) return null;
  }
  return mergeChapterRanges(out);
}

function mergeChapterRanges(list) {
  const sorted = [...list].sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const out = [];
  for (const [a, b] of sorted) {
    const last = out[out.length - 1];
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

function formatChapterRanges(list) {
  return list.map(([a, b]) => (a === b ? String(a) : `${a}-${b}`)).join(',');
}

function countChapterRanges(list) {
  return list.reduce((n, [a, b]) => n + (b - a + 1), 0);
}

function historyUnavailable() {
  return jsonResponse({ items: [], next_before: null, unavailable: true }, 200, { 'Cache-Control': 'no-store' });
}

async function userHistoryList(request, env, url) {
  const user = await getUserFromRequest(request, env);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  const cols = await historyColumns(env);
  const status = url.searchParams.get('status') || 'all';
  if (!['all', 'reading', 'finished'].includes(status)) return jsonResponse({ error: 'status không hợp lệ' }, 400);
  const limit = Math.min(50, Math.max(1, parseInt(url.searchParams.get('limit') || '24', 10) || 24));
  // Con trỏ trang "<updated_at>|<slug>" (slug phá thế hoà khi nhiều truyện trùng
  // đúng giây). Chấp nhận cả dạng cũ chỉ có thời gian.
  const before = url.searchParams.get('before');
  const cursor = before === null ? null : before.match(/^(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2})(?:\|([a-z0-9-]{1,100}))?$/);
  if (before !== null && !cursor) return jsonResponse({ error: 'before không hợp lệ' }, 400);
  const hasCount = await hasChapterCountColumn(env);
  const chapterCountExpr = hasCount ? 'COALESCE(n.chapter_count, 0)' : '0';
  // "Đọc xong": người dùng tự đánh dấu, HOẶC truyện đã hoàn thành và đã đọc đủ số chương.
  const finishedExpr = cols.progressMeta
    ? `(p.finished_at IS NOT NULL OR (n.status = 'completed' AND ${chapterCountExpr} > 0 AND p.chapters_read >= ${chapterCountExpr}))`
    : '0';
  const where = ['p.user_id = ?', 'n.published = 1', 'p.updated_at IS NOT NULL'];
  const binds = [user.id];
  if (cols.progressMeta) where.push('p.hidden = 0');
  if (status === 'finished') where.push(`${finishedExpr} = 1`);
  if (status === 'reading') where.push(`${finishedExpr} = 0`);
  if (cursor) {
    const ts = cursor[1].replace('T', ' ');
    if (cursor[2]) { where.push('(p.updated_at < ? OR (p.updated_at = ? AND p.slug < ?))'); binds.push(ts, ts, cursor[2]); }
    else { where.push('p.updated_at < ?'); binds.push(ts); }
  }
  const { results } = await env.DB.prepare(`
    SELECT p.slug, p.chapter, p.position, p.type, p.updated_at, p.client_updated_at,
           ${cols.progressMeta ? 'p.chapters_read, p.finished_at' : '0 AS chapters_read, NULL AS finished_at'},
           ${finishedExpr} AS finished,
           n.title, n.cover_url, n.author, n.status AS novel_status, ${chapterCountExpr} AS chapter_count
    FROM reading_progress p JOIN novels n ON n.slug = p.slug
    WHERE ${where.join(' AND ')}
    ORDER BY p.updated_at DESC, p.slug DESC
    LIMIT ?
  `).bind(...binds, limit + 1).all();
  const rows = results || [];
  const items = rows.slice(0, limit).map(r => ({
    ...r,
    finished: Boolean(r.finished),
    title_is_slug: !String(r.title || '').trim() || String(r.title).trim() === r.slug,
  }));
  const last = items[items.length - 1];
  const nextBefore = rows.length > limit ? `${last.updated_at}|${last.slug}` : null;
  return jsonResponse({ items, next_before: nextBefore, unavailable: !cols.progressMeta }, 200, { 'Cache-Control': 'no-store' });
}

// Máy mới / quay lại sau một lúc: kéo mọi thay đổi sau mốc `since` (giờ server).
async function userHistorySync(request, env, url) {
  const user = await getUserFromRequest(request, env);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  const cols = await historyColumns(env);
  const sinceRaw = url.searchParams.get('since') || '';
  const since = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/.test(sinceRaw) ? sinceRaw.replace('T', ' ').slice(0, 19) : '1970-01-01 00:00:00';
  const serverTime = sqliteDatetime(new Date());
  let { results: progress } = await env.DB.prepare(`
    SELECT slug, chapter, position, type, updated_at, client_updated_at
           ${cols.progressMeta ? ', chapters_read, finished_at, hidden, sync_at' : ''}
    FROM reading_progress
    WHERE user_id = ? AND (updated_at >= ?${cols.progressMeta ? ' OR sync_at >= ?' : ''})
    ORDER BY ${cols.progressMeta ? "MAX(COALESCE(updated_at, ''), COALESCE(sync_at, ''))" : 'updated_at'} ASC
    LIMIT ${HISTORY_SYNC_PAGE + 1}
  `).bind(...(cols.progressMeta ? [user.id, since, since] : [user.id, since])).all();
  let readChapters = [];
  if (cols.readTable) {
    const r = await env.DB.prepare(`
      SELECT slug, ranges, updated_at FROM user_read_chapters
      WHERE user_id = ? AND updated_at >= ? ORDER BY updated_at ASC LIMIT ${HISTORY_SYNC_PAGE + 1}
    `).bind(user.id, since).all();
    readChapters = r.results || [];
  }
  // Quá 1 trang: KHÔNG trả server_time mới — trả mốc lớn nhất đã gửi để client kéo
  // tiếp từ đó (sắp tăng dần), không bỏ sót khi tài khoản có > 500 truyện.
  const progressRows = progress || [];
  const hasMore = progressRows.length > HISTORY_SYNC_PAGE || readChapters.length > HISTORY_SYNC_PAGE;
  let nextSince = serverTime;
  if (hasMore) {
    const marks = [];
    if (progressRows.length > HISTORY_SYNC_PAGE) {
      const lastP = progressRows[HISTORY_SYNC_PAGE - 1];
      marks.push([lastP.updated_at || '', lastP.sync_at || ''].sort().pop());
    }
    if (readChapters.length > HISTORY_SYNC_PAGE) marks.push(readChapters[HISTORY_SYNC_PAGE - 1].updated_at);
    nextSince = marks.sort()[0];
  }
  progress = progressRows.slice(0, HISTORY_SYNC_PAGE);
  readChapters = readChapters.slice(0, HISTORY_SYNC_PAGE);
  return jsonResponse({
    server_time: nextSince,
    has_more: hasMore,
    progress: progress.map(p => ({ ...p, hidden: Boolean(p.hidden) })),
    read_chapters: readChapters,
    unavailable: !cols.readTable,
  }, 200, { 'Cache-Control': 'no-store' });
}

async function userReadChaptersGet(request, env, slug) {
  const user = await getUserFromRequest(request, env);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!SLUG_RE.test(slug)) return jsonResponse({ error: 'Slug không hợp lệ' }, 400);
  const cols = await historyColumns(env);
  if (!cols.readTable) return jsonResponse({ slug, ranges: '', count: 0, updated_at: null, unavailable: true });
  const row = await env.DB.prepare(`SELECT ranges, updated_at FROM user_read_chapters WHERE user_id = ? AND slug = ?`)
    .bind(user.id, slug).first();
  const list = parseChapterRanges(row?.ranges || '') || [];
  return jsonResponse({ slug, ranges: formatChapterRanges(list), count: countChapterRanges(list), updated_at: row?.updated_at || null },
    200, { 'Cache-Control': 'no-store' });
}

async function userReadChaptersPut(request, env, slug) {
  const user = await getUserFromRequest(request, env);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!SLUG_RE.test(slug)) return jsonResponse({ error: 'Slug không hợp lệ' }, 400);
  const parsed = await readLimitedJson(request, READ_RANGES_MAX_CHARS + 1024);
  if (!parsed.ok) return jsonResponse({ error: 'Invalid JSON body or payload too large' }, parsed.status);
  const add = parseChapterRanges(parsed.body?.add);
  if (!add) return jsonResponse({ error: 'add phải dạng "1-10,12,15-20"' }, 400);
  const cols = await historyColumns(env);
  if (!cols.readTable) return jsonResponse({ error: 'Tính năng đồng bộ chương đã đọc chưa sẵn sàng' }, 503);
  if (!add.length) return jsonResponse({ ok: true, unchanged: true });
  if (!(await isPublishedNovel(env, slug))) return jsonResponse({ error: 'Novel not found' }, 404);
  // Chặn khoảng vô lý (vd "1-1000000" từ client lỗi) theo số chương thật của truyện.
  if (await hasChapterCountColumn(env)) {
    const nv = await env.DB.prepare(`SELECT chapter_count, total_chapters FROM novels WHERE slug = ?`).bind(slug).first();
    const cap = Math.max(Number(nv?.chapter_count) || 0, Number(nv?.total_chapters) || 0);
    if (cap > 0 && add[add.length - 1][1] > cap + 50) {
      return jsonResponse({ error: 'Số chương vượt quá số chương của truyện' }, 400);
    }
  }

  // Đọc - hợp - ghi có điều kiện (ranges cũ không đổi) + thử lại: 2 máy cùng đẩy
  // không làm mất khoảng của nhau.
  for (let attempt = 0; attempt < 4; attempt++) {
    const row = await env.DB.prepare(`SELECT ranges FROM user_read_chapters WHERE user_id = ? AND slug = ?`)
      .bind(user.id, slug).first();
    const current = parseChapterRanges(row?.ranges || '') || [];
    const merged = mergeChapterRanges([...current, ...add]);
    if (merged.length > READ_RANGES_MAX_SEGMENTS) return jsonResponse({ error: 'Quá nhiều khoảng chương' }, 413);
    const next = formatChapterRanges(merged);
    const count = countChapterRanges(merged);
    if (row && next === row.ranges) return jsonResponse({ ok: true, unchanged: true, ranges: next, count });
    let changed;
    if (row) {
      const { meta } = await env.DB.prepare(`
        UPDATE user_read_chapters SET ranges = ?, updated_at = datetime('now') WHERE user_id = ? AND slug = ? AND ranges = ?
      `).bind(next, user.id, slug, row.ranges).run();
      changed = meta.changes;
    } else {
      const { meta } = await env.DB.prepare(`
        INSERT INTO user_read_chapters (user_id, slug, ranges, updated_at) VALUES (?, ?, ?, datetime('now'))
        ON CONFLICT(user_id, slug) DO NOTHING
      `).bind(user.id, slug, next).run();
      changed = meta.changes;
    }
    if (!changed) continue; // máy khác vừa ghi → đọc lại rồi hợp tiếp
    if (cols.progressMeta) {
      await env.DB.prepare(`UPDATE reading_progress SET chapters_read = ?, sync_at = datetime('now') WHERE user_id = ? AND slug = ?`)
        .bind(count, user.id, slug).run();
    }
    return jsonResponse({ ok: true, ranges: next, count });
  }
  return jsonResponse({ error: 'Đang có cập nhật khác, thử lại sau' }, 409);
}

async function userHistoryFinish(request, env, slug) {
  const user = await getUserFromRequest(request, env);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!SLUG_RE.test(slug)) return jsonResponse({ error: 'Slug không hợp lệ' }, 400);
  const parsed = await readLimitedJson(request, 1024);
  if (!parsed.ok) return jsonResponse({ error: 'Invalid JSON body' }, parsed.status);
  if (typeof parsed.body?.finished !== 'boolean') return jsonResponse({ error: 'finished phải là boolean' }, 400);
  const cols = await historyColumns(env);
  if (!cols.progressMeta) return jsonResponse({ error: 'Tính năng chưa sẵn sàng' }, 503);
  const { meta } = await env.DB.prepare(`
    UPDATE reading_progress SET finished_at = ${parsed.body.finished ? "COALESCE(finished_at, datetime('now'))" : 'NULL'},
      sync_at = datetime('now')
    WHERE user_id = ? AND slug = ?
  `).bind(user.id, slug).run();
  if (!meta.changes) return jsonResponse({ error: 'Không có truyện này trong lịch sử' }, 404);
  return jsonResponse({ ok: true, finished: parsed.body.finished });
}

async function userHistoryRemove(request, env, slug, url) {
  const user = await getUserFromRequest(request, env);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!SLUG_RE.test(slug)) return jsonResponse({ error: 'Slug không hợp lệ' }, 400);
  const cols = await historyColumns(env);
  const purge = url.searchParams.get('purge') === '1';
  if (!cols.progressMeta) {
    // Chưa có cột hidden (migration 018 chưa chạy) → chỉ còn cách xoá hẳn.
    await env.DB.prepare(`DELETE FROM reading_progress WHERE user_id = ? AND slug = ?`).bind(user.id, slug).run();
    return jsonResponse({ ok: true, purged: true });
  }
  if (purge) {
    // Xoá hẳn nhưng GIỮ dòng tiến độ dạng "bia mộ" (hidden + sync_at, xoá vị trí/đếm)
    // để /history/sync báo được cho máy khác; dấu ✓ chương xoá luôn.
    const stmts = [env.DB.prepare(`
      UPDATE reading_progress SET hidden = 1, position = NULL, chapters_read = 0, finished_at = NULL, sync_at = datetime('now')
      WHERE user_id = ? AND slug = ?
    `).bind(user.id, slug)];
    if (cols.readTable) stmts.push(env.DB.prepare(`DELETE FROM user_read_chapters WHERE user_id = ? AND slug = ?`).bind(user.id, slug));
    await env.DB.batch(stmts);
    return jsonResponse({ ok: true, purged: true });
  }
  // sync_at (không phải updated_at) → máy khác nhận được qua /history/sync mà
  // thứ tự "đọc gần đây" không bị xáo trộn.
  const { meta } = await env.DB.prepare(`UPDATE reading_progress SET hidden = 1, sync_at = datetime('now') WHERE user_id = ? AND slug = ?`)
    .bind(user.id, slug).run();
  if (!meta.changes) return jsonResponse({ error: 'Không có truyện này trong lịch sử' }, 404);
  return jsonResponse({ ok: true, hidden: true });
}

// ── Comments (v2: cấp truyện/chương, trả lời 1 cấp, thích, ghim, báo cáo, cảnh giới) ──

function isMissingColumnError(err) {
  return /no such column/i.test(String(err?.message || err || ''));
}

async function commentsList(env, slug, url, request = null) {
  if (!SLUG_RE.test(slug)) return jsonResponse({ error: 'Slug không hợp lệ' }, 400);
  // F03: truyện bị gỡ/không tồn tại → 404, không lộ bình luận cũ.
  if (!(await isPublishedNovel(env, slug))) return jsonResponse({ error: 'Novel not found' }, 404);
  const chapNum = parseCommentChapterParam(url.searchParams.get('chapter'));

  const viewer = request ? await getUserFromRequest(request, env) : null;

  try {
    // V2 query: lấy cả bình luận gốc, trả lời và trạng thái liked_by_me trong
    // MỘT truy vấn D1 duy nhất (giảm tối đa số query D1), rồi gom cây 1 cấp ở JS.
    const whereChap = chapNum !== null ? 'AND c.chapter = ?' : '';
    const likedExpr = viewer
      ? `EXISTS (SELECT 1 FROM comment_reactions cr WHERE cr.comment_id = c.id AND cr.user_id = ?)`
      : '0';
    const binds = [];
    if (viewer) binds.push(viewer.id);
    binds.push(slug);
    if (chapNum !== null) binds.push(chapNum);
    const { results: rows } = await env.DB.prepare(`
      SELECT c.id, c.user_id, u.name AS user_name, c.chapter, c.content, c.created_at,
             c.parent_id, c.reading_chapter, c.pinned_at,
             COALESCE(c.likes_count, 0) AS likes_count,
             COALESCE((SELECT SUM(rp.chapters_read) FROM reading_progress rp WHERE rp.user_id = c.user_id), 0) AS user_chapters_read,
             ${likedExpr} AS liked_by_me
      FROM comments c JOIN users u ON u.id = c.user_id
      WHERE c.slug = ? ${whereChap} AND COALESCE(c.hidden, 0) = 0
      ORDER BY (c.pinned_at IS NOT NULL) DESC, c.pinned_at DESC, c.id DESC
      LIMIT 300
    `).bind(...binds).all();

    const allRows = rows || [];
    if (!allRows.length) return jsonResponse([]);

    const roots = allRows.filter(r => r.parent_id == null).slice(0, 100);
    const rootSet = new Set(roots.map(r => r.id));
    const replyRows = allRows.filter(r => r.parent_id != null && rootSet.has(r.parent_id)).reverse();

    const repliesByParent = new Map();
    for (const r of replyRows) {
      const arr = repliesByParent.get(r.parent_id) || [];
      arr.push({ ...r, liked_by_me: Boolean(r.liked_by_me) });
      repliesByParent.set(r.parent_id, arr);
    }

    const shaped = roots.map(c => {
      const replies = repliesByParent.get(c.id) || [];
      return {
        ...c,
        liked_by_me: Boolean(c.liked_by_me),
        replies_count: replies.length,
        replies,
      };
    });
    return jsonResponse(shaped);
  } catch (err) {
    // Fallback v1 khi DB chưa chạy migration 021
    if (!isMissingColumnError(err) && !isMissingTableError(err)) return jsonResponse([]);
    try {
      const stmt = chapNum !== null
        ? env.DB.prepare(`
            SELECT c.id, c.user_id, u.name AS user_name, c.chapter, c.content, c.created_at
            FROM comments c JOIN users u ON u.id = c.user_id
            WHERE c.slug = ? AND c.chapter = ?
            ORDER BY c.id DESC LIMIT 100
          `).bind(slug, chapNum)
        : env.DB.prepare(`
            SELECT c.id, c.user_id, u.name AS user_name, c.chapter, c.content, c.created_at
            FROM comments c JOIN users u ON u.id = c.user_id
            WHERE c.slug = ?
            ORDER BY c.id DESC LIMIT 100
          `).bind(slug);
      const { results } = await stmt.all();
      return jsonResponse(results || []);
    } catch {
      return jsonResponse([]);
    }
  }
}

// Bình luận mới nhất TOÀN SITE cho trang chủ — bỏ qua bình luận bị ẩn (hidden=1).
async function recentComments(env, url) {
  const limit = Math.min(20, Math.max(1, parseInt(url.searchParams.get('limit') || '5', 10) || 5));
  try {
    const { results } = await env.DB.prepare(`
      SELECT c.id, c.slug, n.title AS novel_title, u.name AS user_name, c.chapter, c.content, c.created_at
      FROM comments c
      CROSS JOIN users u ON u.id = c.user_id
      CROSS JOIN novels n ON n.slug = c.slug
      WHERE n.published = 1 AND COALESCE(c.hidden, 0) = 0
      ORDER BY c.id DESC LIMIT ?
    `).bind(limit).all();
    return jsonResponse(results || []);
  } catch (err) {
    if (!isMissingColumnError(err)) return jsonResponse([]);
    try {
      const { results } = await env.DB.prepare(`
        SELECT c.id, c.slug, n.title AS novel_title, u.name AS user_name, c.chapter, c.content, c.created_at
        FROM comments c
        CROSS JOIN users u ON u.id = c.user_id
        CROSS JOIN novels n ON n.slug = c.slug
        WHERE n.published = 1
        ORDER BY c.id DESC LIMIT ?
      `).bind(limit).all();
      return jsonResponse(results || []);
    } catch {
      return jsonResponse([]);
    }
  }
}

async function commentCreate(request, env, slug) {
  const user = await getUserFromRequest(request, env);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!SLUG_RE.test(slug)) return jsonResponse({ error: 'Slug không hợp lệ' }, 400);
  if (!(await isPublishedNovel(env, slug))) return jsonResponse({ error: 'Novel not found' }, 404);

  const __parsed = await readLimitedJson(request, DEFAULT_JSON_MAX_BYTES);
  if (!__parsed.ok) return jsonResponse({ error: 'Invalid JSON body or payload too large' }, __parsed.status);
  const body = __parsed.body || {};

  const content = String(body.content || '').trim();
  let chapter = Number.isInteger(body.chapter) && body.chapter >= 0 ? body.chapter : 0;
  const readingChapter = Number.isInteger(body.reading_chapter) && body.reading_chapter > 0 && body.reading_chapter <= 1_000_000
    ? body.reading_chapter
    : null;
  const parentId = Number.isInteger(body.parent_id) && body.parent_id > 0 ? body.parent_id : null;

  if (!content || content.length > 2000) {
    return jsonResponse({ error: 'Nội dung phải từ 1 đến 2000 ký tự' }, 400);
  }

  if (parentId !== null) {
    try {
      const parent = await env.DB.prepare(
        `SELECT id, slug, chapter, parent_id, COALESCE(hidden, 0) AS hidden FROM comments WHERE id = ?`,
      ).bind(parentId).first();
      if (!parent || parent.slug !== slug || parent.hidden) {
        return jsonResponse({ error: 'Bình luận gốc không tồn tại' }, 404);
      }
      if (parent.parent_id !== null) {
        return jsonResponse({ error: 'Chỉ hỗ trợ trả lời tối đa 1 cấp' }, 400);
      }
      chapter = Number.isInteger(parent.chapter) ? parent.chapter : chapter;
    } catch (err) {
      if (isMissingColumnError(err)) return jsonResponse({ error: 'Tính năng trả lời chưa sẵn sàng' }, 503);
      throw err;
    }
  }

  // F01: cooldown 1 comment / 20 giây / user nguyên tử trong 1 statement.
  try {
    const { meta } = await env.DB.prepare(`
      INSERT INTO comments (user_id, slug, chapter, content, parent_id, reading_chapter)
      SELECT ?, ?, ?, ?, ?, ?
      WHERE NOT EXISTS (
        SELECT 1 FROM comments WHERE user_id = ? AND created_at > datetime('now', '-20 seconds')
      )
    `).bind(user.id, slug, chapter, content, parentId, readingChapter, user.id).run();
    if (!meta.changes) return jsonResponse({ error: 'Bình luận quá nhanh, thử lại sau 20 giây' }, 429);
    return jsonResponse({ id: meta.last_row_id }, 201);
  } catch (err) {
    if (!isMissingColumnError(err)) throw err;
    const { meta } = await env.DB.prepare(`
      INSERT INTO comments (user_id, slug, chapter, content)
      SELECT ?, ?, ?, ?
      WHERE NOT EXISTS (
        SELECT 1 FROM comments WHERE user_id = ? AND created_at > datetime('now', '-20 seconds')
      )
    `).bind(user.id, slug, chapter, content, user.id).run();
    if (!meta.changes) return jsonResponse({ error: 'Bình luận quá nhanh, thử lại sau 20 giây' }, 429);
    return jsonResponse({ id: meta.last_row_id }, 201);
  }
}

async function commentLikeToggle(request, env, id) {
  const user = await getUserFromRequest(request, env);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  try {
    const comment = await env.DB.prepare(`SELECT id, COALESCE(hidden, 0) AS hidden FROM comments WHERE id = ?`).bind(id).first();
    if (!comment || comment.hidden) return jsonResponse({ error: 'Comment not found' }, 404);
    const existing = await env.DB.prepare(
      `SELECT 1 FROM comment_reactions WHERE comment_id = ? AND user_id = ?`,
    ).bind(id, user.id).first();
    if (existing) {
      await env.DB.batch([
        env.DB.prepare(`DELETE FROM comment_reactions WHERE comment_id = ? AND user_id = ?`).bind(id, user.id),
        env.DB.prepare(`UPDATE comments SET likes_count = MAX(0, COALESCE(likes_count, 0) - 1) WHERE id = ?`).bind(id),
      ]);
    } else {
      await env.DB.batch([
        env.DB.prepare(`INSERT OR IGNORE INTO comment_reactions (comment_id, user_id, kind) VALUES (?, ?, 'like')`).bind(id, user.id),
        env.DB.prepare(`UPDATE comments SET likes_count = (SELECT COUNT(*) FROM comment_reactions WHERE comment_id = ?) WHERE id = ?`).bind(id, id),
      ]);
    }
    const updated = await env.DB.prepare(`SELECT COALESCE(likes_count, 0) AS likes_count FROM comments WHERE id = ?`).bind(id).first();
    return jsonResponse({ ok: true, liked: !existing, likes_count: updated?.likes_count ?? 0 });
  } catch (err) {
    if (isMissingTableError(err) || isMissingColumnError(err)) {
      return jsonResponse({ error: 'Tính năng thích bình luận chưa sẵn sàng' }, 503);
    }
    throw err;
  }
}

async function commentReportCreate(request, env, id) {
  const user = await getUserFromRequest(request, env);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  const __parsed = await readLimitedJson(request, 4 * 1024);
  if (!__parsed.ok && __parsed.status === 413) return jsonResponse({ error: 'Payload too large' }, 413);
  const reason = String((__parsed.ok && __parsed.body?.reason) || '').trim().slice(0, 300);
  try {
    const comment = await env.DB.prepare(`SELECT id FROM comments WHERE id = ?`).bind(id).first();
    if (!comment) return jsonResponse({ error: 'Comment not found' }, 404);
    await env.DB.prepare(
      `INSERT OR IGNORE INTO comment_reports (comment_id, user_id, reason) VALUES (?, ?, ?)`,
    ).bind(id, user.id, reason || 'Vi phạm nội quy').run();
    return jsonResponse({ ok: true }, 201);
  } catch (err) {
    if (isMissingTableError(err)) return jsonResponse({ error: 'Tính năng báo cáo chưa sẵn sàng' }, 503);
    throw err;
  }
}

async function adminCommentPinToggle(request, env, id) {
  if (!(await isAdminRequest(request, env))) return jsonResponse({ error: 'Unauthorized' }, 403);
  try {
    const comment = await env.DB.prepare(`SELECT id, pinned_at, parent_id FROM comments WHERE id = ?`).bind(id).first();
    if (!comment) return jsonResponse({ error: 'Comment not found' }, 404);
    if (comment.parent_id !== null) return jsonResponse({ error: 'Chỉ ghim được bình luận gốc' }, 400);
    const nextPinned = !comment.pinned_at;
    await env.DB.prepare(`UPDATE comments SET pinned_at = ? WHERE id = ?`)
      .bind(nextPinned ? new Date().toISOString().replace('T', ' ').slice(0, 19) : null, id).run();
    return jsonResponse({ ok: true, pinned: nextPinned });
  } catch (err) {
    if (isMissingColumnError(err)) return jsonResponse({ error: 'Cần chạy migration 021' }, 503);
    throw err;
  }
}

async function adminCommentHide(request, env, id) {
  if (!(await isAdminRequest(request, env))) return jsonResponse({ error: 'Unauthorized' }, 403);
  const __parsed = await readLimitedJson(request, 2 * 1024);
  const hidden = __parsed.ok && __parsed.body && typeof __parsed.body.hidden === 'boolean' ? __parsed.body.hidden : true;
  try {
    const { meta } = await env.DB.prepare(`UPDATE comments SET hidden = ? WHERE id = ?`).bind(hidden ? 1 : 0, id).run();
    if (!meta.changes) return jsonResponse({ error: 'Comment not found' }, 404);
    return jsonResponse({ ok: true, hidden });
  } catch (err) {
    if (isMissingColumnError(err)) return jsonResponse({ error: 'Cần chạy migration 021' }, 503);
    throw err;
  }
}

async function adminCommentReportsList(request, env, url) {
  if (!(await isAdminRequest(request, env))) return jsonResponse({ error: 'Unauthorized' }, 403);
  const status = url.searchParams.get('status') || 'pending';
  try {
    const where = status && status !== 'all' ? 'WHERE r.status = ?' : '';
    const binds = status && status !== 'all' ? [status] : [];
    const { results } = await env.DB.prepare(`
      SELECT r.id, r.comment_id, r.reason, r.status, r.created_at,
             COALESCE(ru.email, '') AS reporter_email,
             c.slug, c.chapter, c.content, COALESCE(c.hidden, 0) AS comment_hidden,
             COALESCE(cu.name, '') AS author_name
      FROM comment_reports r
      LEFT JOIN users ru ON ru.id = r.user_id
      LEFT JOIN comments c ON c.id = r.comment_id
      LEFT JOIN users cu ON cu.id = c.user_id
      ${where}
      ORDER BY r.id DESC
      LIMIT 100
    `).bind(...binds).all();
    return jsonResponse(results || []);
  } catch (err) {
    if (isMissingTableError(err)) return jsonResponse([]);
    throw err;
  }
}

async function adminCommentReportResolve(request, env, id) {
  if (!(await isAdminRequest(request, env))) return jsonResponse({ error: 'Unauthorized' }, 403);
  const __parsed = await readLimitedJson(request, 2 * 1024);
  const body = (__parsed.ok && __parsed.body) || {};
  const action = body.action === 'hide' ? 'hide' : 'dismiss';
  const nextStatus = action === 'hide' ? 'resolved' : 'dismissed';
  try {
    const report = await env.DB.prepare(`SELECT id, comment_id FROM comment_reports WHERE id = ?`).bind(id).first();
    if (!report) return jsonResponse({ error: 'Report not found' }, 404);
    const stmts = [
      env.DB.prepare(`UPDATE comment_reports SET status = ? WHERE comment_id = ? AND status = 'pending'`).bind(nextStatus, report.comment_id),
    ];
    if (action === 'hide') {
      stmts.push(env.DB.prepare(`UPDATE comments SET hidden = 1 WHERE id = ?`).bind(report.comment_id));
    }
    await env.DB.batch(stmts);
    return jsonResponse({ ok: true, status: nextStatus, hidden: action === 'hide' });
  } catch (err) {
    if (isMissingTableError(err) || isMissingColumnError(err)) return jsonResponse({ error: 'Cần chạy migration 021' }, 503);
    throw err;
  }
}

async function commentDelete(request, env, id) {
  const comment = await env.DB.prepare(
    `SELECT id, user_id FROM comments WHERE id = ?`
  ).bind(id).first();
  if (!comment) return jsonResponse({ error: 'Comment not found' }, 404);

  // Chính chủ (token u_...) xóa được comment của mình; token admin hỏi backend
  const user = await getUserFromRequest(request, env);
  const allowed = (user && user.id === comment.user_id) || (await isAdminRequest(request, env));
  if (!allowed) return jsonResponse({ error: 'Forbidden' }, 403);

  await env.DB.prepare(`DELETE FROM comments WHERE id = ?`).bind(id).run();
  return jsonResponse({ ok: true });
}

// ── Request Novel (v2: hàng đợi công khai /cho-dich + vote ưu tiên dịch) ─────
const MAX_REQUEST_URL_LENGTH = 500;
const MAX_REQUEST_NOTE_LENGTH = 500;
const MAX_REQUEST_TITLE_LENGTH = 200;
const MAX_PENDING_NOVEL_REQUESTS = 3;
const NOVEL_REQUEST_STATUSES = new Set(['approved', 'rejected']);

function detectSourceSite(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
    if (host.includes('qidian')) return 'Qidian';
    if (host.includes('69shu')) return '69shuba';
    if (host.includes('fanqie')) return 'Fanqie';
    if (host.includes('faloo')) return 'Faloo';
    if (host.includes('novel543')) return 'Novel543';
    if (host.includes('biquge')) return 'Biquge';
    return host.slice(0, 60);
  } catch {
    return '';
  }
}

async function novelRequestCreate(request, env) {
  const user = await getUserFromRequest(request, env);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);

  const __parsed = await readLimitedJson(request, DEFAULT_JSON_MAX_BYTES);
  if (!__parsed.ok) return jsonResponse({ error: 'Invalid JSON body or payload too large' }, __parsed.status);
  const body = __parsed.body || {};

  const requestUrl = String(body.url || '').trim();
  const note = String(body.note || '').trim();
  const title = String(body.title || '').trim().slice(0, MAX_REQUEST_TITLE_LENGTH);
  const sourceSite = String(body.source_site || '').trim().slice(0, 60) || detectSourceSite(requestUrl);

  if (!(requestUrl.startsWith('http://') || requestUrl.startsWith('https://'))) {
    return jsonResponse({ error: 'URL phải bắt đầu bằng http:// hoặc https://' }, 400);
  }
  if (requestUrl.length < 1 || requestUrl.length > MAX_REQUEST_URL_LENGTH) {
    return jsonResponse({ error: `URL phải từ 1 đến ${MAX_REQUEST_URL_LENGTH} ký tự` }, 400);
  }
  if (note.length > MAX_REQUEST_NOTE_LENGTH) {
    return jsonResponse({ error: `Ghi chú tối đa ${MAX_REQUEST_NOTE_LENGTH} ký tự` }, 400);
  }

  // F01: quota nguyên tử trong 1 statement.
  try {
    const { meta } = await env.DB.prepare(`
      INSERT INTO novel_requests (user_id, url, note, title, source_site, vote_count)
      SELECT ?, ?, ?, ?, ?, 1
      WHERE (SELECT COUNT(*) FROM novel_requests WHERE user_id = ? AND status = 'pending') < ?
    `).bind(user.id, requestUrl, note, title, sourceSite, user.id, MAX_PENDING_NOVEL_REQUESTS).run();

    if (!meta.changes) {
      return jsonResponse({
        error: `Bạn đang có ${MAX_PENDING_NOVEL_REQUESTS} yêu cầu chờ duyệt. `
          + 'Vui lòng đợi admin xử lý trước khi gửi thêm.',
      }, 429);
    }
    // Tự động ghi phiếu ủng hộ đầu tiên của người gửi (best-effort)
    try {
      await env.DB.prepare(
        `INSERT OR IGNORE INTO novel_request_votes (request_id, user_id) VALUES (?, ?)`,
      ).bind(meta.last_row_id, user.id).run();
    } catch { /* bảng vote chưa có */ }
    return jsonResponse({ id: meta.last_row_id }, 201);
  } catch (err) {
    if (!isMissingColumnError(err)) throw err;
    const { meta } = await env.DB.prepare(`
      INSERT INTO novel_requests (user_id, url, note)
      SELECT ?, ?, ?
      WHERE (SELECT COUNT(*) FROM novel_requests WHERE user_id = ? AND status = 'pending') < ?
    `).bind(user.id, requestUrl, note, user.id, MAX_PENDING_NOVEL_REQUESTS).run();
    if (!meta.changes) {
      return jsonResponse({
        error: `Bạn đang có ${MAX_PENDING_NOVEL_REQUESTS} yêu cầu chờ duyệt. `
          + 'Vui lòng đợi admin xử lý trước khi gửi thêm.',
      }, 429);
    }
    return jsonResponse({ id: meta.last_row_id }, 201);
  }
}

async function novelRequestsPublic(request, env, url) {
  const sort = url.searchParams.get('sort') === 'recent' ? 'recent' : 'votes';
  const viewer = await getUserFromRequest(request, env);
  try {
    // vote_count DEFAULT 1 (migration 022) → ORDER BY cột trần để dùng được idx_novel_requests_votes.
    const orderSql = sort === 'recent' ? 'id DESC' : 'vote_count DESC, id DESC';
    const { results } = await env.DB.prepare(`
      SELECT id, url, COALESCE(title, '') AS title, COALESCE(source_site, '') AS source_site,
             note, status, COALESCE(vote_count, 1) AS vote_count, created_at
      FROM novel_requests
      WHERE status IN ('pending', 'approved')
      ORDER BY ${orderSql}
      LIMIT 100
    `).all();
    const list = results || [];
    const votedSet = new Set();
    if (viewer && list.length) {
      try {
        const ids = list.map(r => r.id);
        const ph = ids.map(() => '?').join(',');
        const { results: vRows } = await env.DB.prepare(
          `SELECT request_id FROM novel_request_votes WHERE user_id = ? AND request_id IN (${ph})`,
        ).bind(viewer.id, ...ids).all();
        for (const row of vRows || []) votedSet.add(row.request_id);
      } catch { /* bỏ qua nếu bảng chưa có */ }
    }
    return jsonResponse(list.map(r => ({ ...r, voted_by_me: votedSet.has(r.id) })));
  } catch (err) {
    if (!isMissingColumnError(err)) return jsonResponse([]);
    try {
      const { results } = await env.DB.prepare(`
        SELECT id, url, '' AS title, '' AS source_site, note, status, 1 AS vote_count, created_at
        FROM novel_requests
        WHERE status IN ('pending', 'approved')
        ORDER BY id DESC LIMIT 100
      `).all();
      return jsonResponse((results || []).map(r => ({ ...r, voted_by_me: false })));
    } catch {
      return jsonResponse([]);
    }
  }
}

async function novelRequestVoteToggle(request, env, id) {
  const user = await getUserFromRequest(request, env);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  try {
    const reqRow = await env.DB.prepare(
      `SELECT id, status FROM novel_requests WHERE id = ?`,
    ).bind(id).first();
    if (!reqRow || reqRow.status === 'rejected') {
      return jsonResponse({ error: 'Không tìm thấy yêu cầu này' }, 404);
    }
    const existing = await env.DB.prepare(
      `SELECT 1 FROM novel_request_votes WHERE request_id = ? AND user_id = ?`,
    ).bind(id, user.id).first();
    if (existing) {
      await env.DB.batch([
        env.DB.prepare(`DELETE FROM novel_request_votes WHERE request_id = ? AND user_id = ?`).bind(id, user.id),
        env.DB.prepare(`UPDATE novel_requests SET vote_count = MAX(1, COALESCE(vote_count, 1) - 1) WHERE id = ?`).bind(id),
      ]);
    } else {
      await env.DB.batch([
        env.DB.prepare(`INSERT OR IGNORE INTO novel_request_votes (request_id, user_id) VALUES (?, ?)`).bind(id, user.id),
        env.DB.prepare(`UPDATE novel_requests SET vote_count = MAX(1, COALESCE(vote_count, 1) + 1) WHERE id = ?`).bind(id),
      ]);
    }
    const updated = await env.DB.prepare(`SELECT COALESCE(vote_count, 1) AS vote_count FROM novel_requests WHERE id = ?`).bind(id).first();
    return jsonResponse({ ok: true, voted: !existing, vote_count: updated?.vote_count ?? 1 });
  } catch (err) {
    if (isMissingTableError(err) || isMissingColumnError(err)) {
      return jsonResponse({ error: 'Tính năng ủng hộ chưa sẵn sàng' }, 503);
    }
    throw err;
  }
}

async function novelRequestsMine(request, env) {
  const user = await getUserFromRequest(request, env);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  const { results } = await env.DB.prepare(`
    SELECT id, url, note, status, admin_note, created_at, reviewed_at
    FROM novel_requests WHERE user_id = ? ORDER BY id DESC
  `).bind(user.id).all();
  return jsonResponse(results || []);
}

async function adminNovelRequestsList(request, env, url) {
  if (!(await isAdminRequest(request, env))) {
    return jsonResponse({ error: 'Unauthorized' }, 403);
  }
  const status = url.searchParams.get('status');
  let stmt;
  if (status) {
    stmt = env.DB.prepare(`
      SELECT r.id, r.user_id, COALESCE(u.email, '') AS email, r.url, r.note,
             r.status, r.admin_note, r.created_at, r.reviewed_at
      FROM novel_requests r LEFT JOIN users u ON u.id = r.user_id
      WHERE r.status = ? ORDER BY r.id DESC
    `).bind(status);
  } else {
    stmt = env.DB.prepare(`
      SELECT r.id, r.user_id, COALESCE(u.email, '') AS email, r.url, r.note,
             r.status, r.admin_note, r.created_at, r.reviewed_at
      FROM novel_requests r LEFT JOIN users u ON u.id = r.user_id
      ORDER BY r.id DESC
    `);
  }
  const { results } = await stmt.all();
  return jsonResponse(results || []);
}

async function adminNovelRequestReview(request, env, id) {
  if (!(await isAdminRequest(request, env))) {
    return jsonResponse({ error: 'Unauthorized' }, 403);
  }
  const __parsed = await readLimitedJson(request, DEFAULT_JSON_MAX_BYTES);
  if (!__parsed.ok) return jsonResponse({ error: 'Invalid JSON body or payload too large' }, __parsed.status);
  const body = __parsed.body;

  const status = String(body.status || '');
  const adminNote = String(body.admin_note || '').trim();
  if (!NOVEL_REQUEST_STATUSES.has(status)) {
    return jsonResponse({ error: "status chỉ nhận 'approved' hoặc 'rejected'" }, 400);
  }
  if (adminNote.length > MAX_REQUEST_NOTE_LENGTH) {
    return jsonResponse({ error: `Ghi chú admin tối đa ${MAX_REQUEST_NOTE_LENGTH} ký tự` }, 400);
  }

  const { meta } = await env.DB.prepare(
    `UPDATE novel_requests SET status = ?, admin_note = ?, reviewed_at = datetime('now') WHERE id = ? AND status = 'pending'`
  ).bind(status, adminNote, id).run();
  if (!meta.changes) {
    // UPDATE không đổi dòng nào — có thể do id không tồn tại, hoặc id tồn tại
    // nhưng đã được duyệt/từ chối trước đó (double-review). Phân biệt 2 case
    // bằng cách query lại status hiện tại.
    const existing = await env.DB.prepare(
      `SELECT status FROM novel_requests WHERE id = ?`
    ).bind(id).first();
    if (!existing) return jsonResponse({ error: 'Không tìm thấy yêu cầu' }, 404);
    return jsonResponse({ error: 'Yêu cầu này đã được xử lý trước đó' }, 409);
  }
  return jsonResponse({ ok: true });
}

// F03: gỡ/khôi phục xuất bản — TÁCH BIỆT hoàn toàn khỏi status ongoing/
// completed. published=0 ẩn khỏi mọi đường đọc công khai (getNovels/getNovel/
// getChapters/getChapterContent/getEpub/getSynopsis) nhưng KHÔNG xóa dữ liệu.
// Mọi thao tác ghi vào admin_actions để có audit trail.
async function adminTakedownRestore(request, env, slug, action) {
  if (!(await isAdminRequest(request, env))) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }
  if (!SLUG_RE.test(slug)) return jsonResponse({ error: 'Slug không hợp lệ' }, 400);

  let reason = '';
  if (action === 'takedown') {
    const __parsed = await readLimitedJson(request, DEFAULT_JSON_MAX_BYTES);
    // Body rỗng vẫn hợp lệ (lý do tùy chọn) — chỉ từ chối khi JSON thật sự hỏng/quá lớn.
    if (!__parsed.ok && __parsed.status === 413) return jsonResponse({ error: 'Payload quá lớn' }, 413);
    reason = String((__parsed.ok && __parsed.body && __parsed.body.reason) || '').slice(0, 2000);
  }

  const published = action === 'restore' ? 1 : 0;
  const { meta } = await env.DB.prepare(`
    UPDATE novels SET published = ?, takedown_reason = ?, takedown_at = ?
    WHERE slug = ?
  `).bind(
    published,
    action === 'restore' ? '' : reason,
    action === 'restore' ? null : new Date().toISOString(),
    slug,
  ).run();
  if (!meta.changes) return jsonResponse({ error: 'Novel not found' }, 404);
  forgetNovelCounts();

  await env.DB.prepare(`
    INSERT INTO admin_actions (action, slug, note) VALUES (?, ?, ?)
  `).bind(action, slug, reason).run();

  // Purge best-effort edge cache chi tiết/mục lục (colo hiện tại). Nội dung
  // chương (cả bản dịch phụ) luôn kiểm tra novels.published trước cache nên
  // không cần purge từng chương.
  const origin = new URL(request.url).origin;
  const base = `${origin}/api/novels/${slug}`;
  // /api/updates cũng liệt kê truyện → purge để truyện vừa gỡ không còn trong feed.
  const purgeUrls = [base, `${base}/chapters`, `${base}/synopsis`, `${origin}/api/updates`, `${base}/editions`];
  // Mục lục từng bản dịch phụ: không biết code → đọc từ D1 (bảng có thể chưa
  // có nếu migration 016 chưa chạy → bỏ qua).
  try {
    const { results } = await env.DB.prepare(`SELECT code FROM editions WHERE novel_slug = ? LIMIT 30`).bind(slug).all();
    for (const r of results || []) {
      if (isEditionCode(r.code)) purgeUrls.push(`${base}/editions/${r.code}/chapters`);
    }
  } catch { /* migration 016 chưa chạy / D1 lỗi — purge phần còn lại */ }
  forgetEditionMemo(slug);
  await purgeEdgeCache(purgeUrls);

  return jsonResponse({ status: 'success', published: Boolean(published) });
}

// ── Proxy to Python backend ───────────────────────────────────────────────────
async function proxyToBackend(request, url, env) {
  const backendUrl = env.BACKEND_URL;
  if (!backendUrl) {
    return jsonResponse({ error: 'Backend không khả dụng trong Cloudflare mode. Cần chạy Python server local.' }, 503);
  }

  const targetUrl = `${backendUrl}${url.pathname}${url.search}`;
  const proxied = new Request(targetUrl, request);

  try {
    return await fetch(proxied, { signal: AbortSignal.timeout(UPSTREAM_BACKEND_TIMEOUT_MS) });
  } catch (err) {
    const errorCode = crypto.randomUUID().slice(0, 8);
    console.error(`[${errorCode}] proxyToBackend ${url.pathname}`, err && err.stack ? err.stack : err);
    if (isUpstreamTimeoutError(err)) {
      return jsonResponse({ error: 'Backend phản hồi quá lâu (hết thời gian chờ).', code: errorCode }, 504);
    }
    return jsonResponse({ error: 'Không thể kết nối backend.', code: errorCode }, 502);
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────
// ?chapter= của bình luận: "12", "Chương 12", "第12"… → 12; không có số → null.
// Dùng CHUNG cho commentsList và cache key để 2 bên không bao giờ lệch nhau.
function parseCommentChapterParam(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw);
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  const m = s.match(/(?:Chương|第)\s*(\d+)/i) || s.match(/(\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

// Chuẩn hoá giá trị query đưa vào cache key — khớp đúng cách handler đọc tham số.
function normalizeCacheParamValue(name, raw) {
  const value = String(raw ?? '').trim();
  if (name === 'chapter') {
    const n = parseCommentChapterParam(raw);
    return n === null ? null : String(n);
  }
  if (name === 'limit') {
    // Handler: Math.min(max, Math.max(1, parseInt(..) || default)) → NaN/0 dùng default.
    const n = parseInt(value, 10);
    if (!Number.isFinite(n) || n === 0) return null;
    return String(Math.min(200, Math.max(1, n)));
  }
  if (name === 'sort') return value === 'recent' ? 'recent' : 'votes';
  if (name === 'period') return value.slice(0, 16);
  return value.slice(0, 64);
}

// options.sMaxAge: TTL riêng cho edge/shared cache (mặc định = ttlSeconds).
async function cachedJsonResponse(request, ctx, ttlSeconds, loadResponse, options = {}) {
  const withCacheHeaders = (response, status, cacheControl) => {
    const result = new Response(response.body, response);
    result.headers.set('Cache-Control', cacheControl);
    result.headers.set('X-Worker-Cache', status);
    const vary = result.headers.get('Vary');
    if (!vary || !vary.split(',').some(value => value.trim().toLowerCase() === 'authorization')) {
      result.headers.append('Vary', 'Authorization');
    }
    return result;
  };

  // Có Authorization thì luôn đọc dữ liệu thật. Ngoài việc không dùng Cache
  // API, no-store còn ngăn response admin (ví dụ full glossary ở getNovel)
  // bị browser hay một Cache Rule bên ngoài lưu nhầm.
  if (request.method !== 'GET' || request.headers.has('Authorization')) {
    const response = await loadResponse();
    return withCacheHeaders(response, 'BYPASS', 'private, no-store');
  }

  const cache = globalThis.caches?.default;
  const sMaxAge = Number.isSafeInteger(options.sMaxAge) ? options.sMaxAge : ttlSeconds;
  const publicCacheControl = `public, max-age=${ttlSeconds}, s-maxage=${sMaxAge}`;
  if (!cache) {
    const response = await loadResponse();
    return withCacheHeaders(response, 'UNAVAILABLE', response.ok ? publicCacheControl : 'no-store');
  }

  // Chuẩn hóa query để crawler không thể thêm tham số rác nhằm tạo vô hạn
  // cache miss. Chỉ /api/novels có query ảnh hưởng response; các route còn
  // lại gọi helper này đều không đọc query string.
  const cacheUrl = new URL(request.url);
  if (cacheUrl.pathname === '/api/novels') {
    // Dùng bộ tham số ĐÃ CHUẨN HOÁ (normalizeNovelsParams): "Abc", " abc ",
    // page=01, limit=48x… cùng chung 1 cache key thay vì mỗi biến thể 1 MISS.
    const source = options.cacheSearch instanceof URLSearchParams ? options.cacheSearch : cacheUrl.searchParams;
    const allowed = ['genre', 'has_epub', 'limit', 'order', 'page', 'q', 'slugs', 'sort', 'status'];
    const normalized = new URLSearchParams();
    for (const name of allowed) {
      if (source.has(name)) normalized.set(name, source.get(name));
    }
    cacheUrl.search = normalized.toString();
  } else if (Array.isArray(options.cacheParams) && options.cacheParams.length) {
    // Route khác có query ảnh hưởng response phải khai báo rõ tham số nào được
    // đưa vào cache key (vd ?chapter= của bình luận); tham số lạ vẫn bị bỏ.
    // Giá trị cũng được chuẩn hoá (limit=20a → 20, chapter=1_x → 1) để không
    // thể sinh vô hạn cache key mà handler vẫn trả cùng một nội dung.
    const normalized = new URLSearchParams();
    for (const name of [...options.cacheParams].sort()) {
      if (!cacheUrl.searchParams.has(name)) continue;
      const value = normalizeCacheParamValue(name, cacheUrl.searchParams.get(name));
      if (value !== null) normalized.set(name, value);
    }
    cacheUrl.search = normalized.toString();
  } else {
    cacheUrl.search = '';
  }

  // Không cache CORS ở đây: corsResponse() chạy sau helper nên từng Origin
  // vẫn nhận đúng header, không thể làm nhiễm cache dùng chung.
  const cacheKey = new Request(cacheUrl.toString(), { method: 'GET' });
  const cached = await cache.match(cacheKey);
  if (cached) return withCacheHeaders(cached, 'HIT', publicCacheControl);

  const loaded = await loadResponse();
  // Lỗi/404 (vd chương chưa dịch, truyện vừa bị gỡ) không được để trình duyệt
  // giữ lại — nếu không chương mới đăng vẫn "404" thêm vài phút ở client.
  if (!loaded.ok) return withCacheHeaders(loaded, 'MISS', 'no-store');
  const response = withCacheHeaders(loaded, 'MISS', publicCacheControl);
  const cacheWrite = cache.put(cacheKey, response.clone()).catch(err => {
    console.warn('Edge cache put failed:', err && err.message ? err.message : err);
  });
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(cacheWrite);
  else await cacheWrite;
  return response;
}

// Xoá best-effort các key edge cache (Cache API chỉ purge được colo hiện tại;
// colo khác tự hết hạn theo TTL). Không bao giờ ném lỗi ra ngoài.
const PURGE_MAX_PER_REQUEST = 40;
async function purgeEdgeCache(urls) {
  const cache = globalThis.caches?.default;
  if (!cache) return;
  await Promise.all(urls.slice(0, PURGE_MAX_PER_REQUEST).map(u => cache.delete(new Request(u, { method: 'GET' })).catch(() => false)));
}

function getVersionInfo(env) {
  const commitSha = env && typeof env.APP_COMMIT_SHA === 'string' ? env.APP_COMMIT_SHA.trim() : '';
  const buildTime = env && typeof env.APP_BUILD_TIME === 'string' ? env.APP_BUILD_TIME.trim() : '';
  const meta = env && env.CF_VERSION_METADATA && typeof env.CF_VERSION_METADATA === 'object'
    ? env.CF_VERSION_METADATA
    : null;
  return {
    commit_sha: commitSha || null,
    build_time: buildTime || null,
    cf_version_id: meta && meta.id ? String(meta.id) : null,
    cf_deployed_at: meta && meta.timestamp ? String(meta.timestamp) : null,
    mode: 'cloudflare',
  };
}

function jsonResponse(data, status = 200, customHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...customHeaders },
  });
}

// Domain thật của site — có thể override qua secret ALLOWED_ORIGINS (danh sách
// cách nhau bởi dấu phẩy) mà không cần sửa code, giống ALLOWED_ORIGINS bên
// FastAPI. Frontend gọi API bằng URL tương đối (baseURL: '/api') nên đây là
// same-origin với đa số request thật — allowlist chỉ ảnh hưởng request
// cross-origin (vd gọi thẳng từ domain khác), không làm gãy site chính.
const DEFAULT_ALLOWED_ORIGINS = [
  'https://hacdaotruyen.com',
  'https://www.hacdaotruyen.com',
  'https://nguyenbaosang1998.workers.dev',
];

function getAllowedOrigins(env) {
  if (env && typeof env.ALLOWED_ORIGINS === 'string' && env.ALLOWED_ORIGINS.trim()) {
    return env.ALLOWED_ORIGINS.split(',').map(s => s.trim()).filter(Boolean);
  }
  return DEFAULT_ALLOWED_ORIGINS;
}

function corsResponse(response, request, env) {
  const res = new Response(response.body, response);
  const origin = request && request.headers.get('Origin');
  if (origin && getAllowedOrigins(env).includes(origin)) {
    res.headers.set('Access-Control-Allow-Origin', origin);
    res.headers.append('Vary', 'Origin');
  }
  res.headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Guest-Id');
  const commitSha = env && typeof env.APP_COMMIT_SHA === 'string' ? env.APP_COMMIT_SHA.trim() : '';
  if (commitSha) {
    res.headers.set('X-App-Version', commitSha);
  }
  return res;
}
