// extension/extractor.js
// Trích xuất tự động Mục lục & Nội dung chương từ DOM của BẤT KỲ trang truyện Trung Quốc nào.
// Không dùng eval; chạy an toàn trong tab hiện tại khi người dùng bấm nút trên Extension.

(function initHacDaoExtractor() {
  const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/g;
  const CHAPTER_TITLE_RE = /(?:第\s*[一二三四五六七八九十百千万零两兩\d]+\s*[章节回卷節话話]|序章|楔子|番外|Chapter\s*\d+|Chương\s*\d+)/i;
  const TITLE_PAGE_SUFFIX_RE = /\s*[\(\（]\s*\d+\s*\/\s*\d+\s*[\)\）]\s*$/;
  const SITE_SUFFIX_RE = /\s*[-–—_|｜]\s*[^-–—_|｜]{1,28}$/;

  const BAD_TOKENS = [
    'comment', 'sidebar', 'recommend', 'hot', 'rank', 'footer', 'header',
    'menu', 'nav', 'ad', 'banner', 'share', 'tool', 'btn', 'copyright',
    'catalog', 'chapter-list', 'listmain', 'booklist', 'related', 'tui',
  ];
  const GOOD_TOKENS = [
    'content', 'chapter', 'txtnav', 'txtcontent', 'read', 'article',
    'booktext', 'showtxt', 'nr_nr', 'chaptercontent', 'novel-content',
  ];
  const SKIP_HREF = [
    'javascript:', 'mailto:', '#', '/login', '/register', '/search',
    '/rank', '/top', '/sort', '/class', '/author', '/bookshelf', '/user',
  ];
  const NOISE_LINES = [
    /请收藏|请记住|最新章节|手机版|返回书架|加入书架|推荐票|月票|打赏/i,
    /笔趣阁|顶点小说|起点中文|晋江文学|飘天文学|半夏小说|全本小说/i,
    /本章未完.*(?:点击下一页|继续阅读)|天才一秒记住/i,
  ];

  function countCjk(text) {
    const m = (text || '').match(CJK_RE);
    return m ? m.length : 0;
  }

  function cnNumToInt(str) {
    if (!str) return null;
    const digit = str.match(/第\s*(\d+)\s*[章节回卷節]|Chapter\s*(\d+)|Chương\s*(\d+)/i);
    if (digit) {
      return parseInt(digit[1] || digit[2] || digit[3], 10);
    }
    const cnMatch = str.match(/第\s*([一二三四五六七八九十百千万零两兩]+)\s*[章节回卷節]/);
    if (!cnMatch) return null;
    const cnMap = { '零': 0, '一': 1, '二': 2, '两': 2, '兩': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
    const unitMap = { '十': 10, '百': 100, '千': 1000, '万': 10000 };
    let total = 0;
    let temp = 0;
    for (const ch of cnMatch[1]) {
      if (ch in cnMap) {
        temp = cnMap[ch];
      } else if (ch in unitMap) {
        const u = unitMap[ch];
        if (u === 10 && temp === 0) temp = 1;
        temp *= u;
        if (u >= 10000) {
          total = (total + temp) * u;
          temp = 0;
        } else {
          total += temp;
          temp = 0;
        }
      }
    }
    return total + temp;
  }

  function pickMeta(selectors, isImage = false) {
    for (const sel of selectors) {
      let el = null;
      try {
        el = document.querySelector(sel);
      } catch (_e) {
        continue;
      }
      if (!el) continue;
      let val = '';
      if (el.tagName === 'META') {
        val = el.getAttribute('content') || '';
      } else if (isImage || el.tagName === 'IMG') {
        val = el.currentSrc || el.getAttribute('src') || el.getAttribute('data-src') || '';
      } else {
        val = (el.textContent || '').trim();
      }
      if (val && val.trim()) return val.trim();
    }
    return '';
  }

  function isElementHidden(el) {
    if (!el || el.nodeType !== 1) return false;
    try {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.fontSize === '0px') {
        return true;
      }
    } catch (_e) {
      // ignore
    }
    return false;
  }

  function extractMetadata() {
    const rawTitle = pickMeta([
      "meta[property='og:novel:book_name']",
      '.booknav2 h1 a',
      '.booknav2 h1',
      '#info h1',
      '.book-describe h1',
      'h1',
      "meta[property='og:title']",
    ]) || document.title || '';
    const title = rawTitle.replace(SITE_SUFFIX_RE, '').replace(TITLE_PAGE_SUFFIX_RE, '').trim();

    let author = pickMeta([
      "meta[property='og:novel:author']",
      ".booknav2 p a[href*='author']",
      '.author',
      '.writer',
      "a[href*='author']",
    ]);
    if (!author) {
      const bodyText = (document.body?.innerText || '').slice(0, 4000);
      const m = bodyText.match(/作\s*者\s*[：:/／]\s*([^\s|,，。]{1,30})/);
      if (m) author = m[1].trim();
    }
    author = author.replace(/^作\s*者\s*[：:]\s*/, '').trim();

    const coverUrl = pickMeta([
      "meta[property='og:image']",
      '.bookimg2 img',
      '#fmimg img',
      "img[src*='cover']",
    ], true);

    const genre = pickMeta([
      "meta[property='og:novel:category']",
      '.tag',
      '.sort',
      '.category',
    ]);

    const synopsis = pickMeta([
      "meta[property='og:description']",
      '#intro',
      '.intro',
      '.navtxt',
      '.describe-html',
    ]);

    return {
      original_title: title,
      author,
      cover_url: coverUrl,
      genre,
      synopsis,
      source_url: window.location.href,
    };
  }

  function urlPathTemplate(absUrl) {
    try {
      const u = new URL(absUrl);
      return u.host.toLowerCase() + u.pathname.replace(/\d+/g, '{N}');
    } catch (_e) {
      return '';
    }
  }

  function dedupeLatestPrefix(items) {
    if (items.length < 8) return items;
    let list = items.slice();
    if (list.length > 20) {
      const laterUrls = new Set(list.slice(20).map(i => i.url));
      let dupPrefix = 0;
      for (let i = 0; i < 20; i++) {
        if (laterUrls.has(list[i].url)) dupPrefix++;
        else break;
      }
      if (dupPrefix >= 3) list = list.slice(dupPrefix);
    }
    if (list.length >= 10) {
      for (let i = 1; i < Math.min(18, list.length - 1); i++) {
        const prevN = list[i - 1].parsedNum;
        const curN = list[i].parsedNum;
        const nextN = list[i + 1].parsedNum;
        if (prevN && curN && prevN >= 30 && curN <= 5 && prevN - curN >= 25 && nextN && nextN >= curN) {
          list = list.slice(i);
          break;
        }
      }
    }
    const seen = new Set();
    return list.filter(item => {
      if (seen.has(item.url)) return false;
      seen.add(item.url);
      return true;
    });
  }

  function extractToc() {
    const curHost = window.location.host.toLowerCase();
    const curHref = window.location.href;
    const clusters = new Map();

    for (const a of document.querySelectorAll('a[href]')) {
      const rawHref = a.getAttribute('href') || '';
      if (!rawHref || SKIP_HREF.some(tok => rawHref.toLowerCase().includes(tok))) continue;
      let absUrl = '';
      try {
        absUrl = new URL(rawHref, curHref).href;
      } catch (_e) {
        continue;
      }
      if (!absUrl || absUrl === curHref) continue;
      try {
        if (new URL(absUrl).host.toLowerCase() !== curHost) continue;
      } catch (_e) {
        continue;
      }
      const text = (a.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text || text.length > 140) continue;
      const tpl = urlPathTemplate(absUrl);
      const isCh = CHAPTER_TITLE_RE.test(text);
      if (!tpl.includes('{N}') && !isCh) continue;

      if (!clusters.has(tpl)) clusters.set(tpl, []);
      clusters.get(tpl).push({
        original_title: text.replace(TITLE_PAGE_SUFFIX_RE, '').trim(),
        url: absUrl,
        parsedNum: cnNumToInt(text),
        matchesChapter: isCh,
      });
    }

    let bestCluster = [];
    let bestScore = 0;
    for (const items of clusters.values()) {
      const uniqCount = new Set(items.map(i => i.url)).size;
      if (uniqCount < 3) continue;
      const chMatches = items.filter(i => i.matchesChapter).length;
      if (chMatches === 0 && uniqCount < 10) continue;
      const ratio = chMatches / Math.max(items.length, 1);
      const score = uniqCount * (1 + ratio * 3);
      if (score > bestScore) {
        bestScore = score;
        bestCluster = items;
      }
    }

    const cleaned = dedupeLatestPrefix(bestCluster);
    return cleaned.map((item, idx) => ({
      number: item.parsedNum || (idx + 1),
      title: `Chương ${item.parsedNum || (idx + 1)}`,
      original_title: item.original_title,
      url: item.url,
    }));
  }

  function extractChapter() {
    const rawTitle = pickMeta([
      'h1.hide720', '.txtnav h1', '.bookname h1', '#nr_title', '#ChapterTitle', 'h1', '.read-title', '.title',
    ]) || document.title || '';
    const title = rawTitle.replace(SITE_SUFFIX_RE, '').replace(TITLE_PAGE_SUFFIX_RE, '').trim();

    let bestScore = 0;
    let bestCjk = 0;
    let bestEl = null;
    const scored = [];

    const candidates = document.querySelectorAll('div, article, section, main, td, dd');
    for (const el of candidates) {
      if (isElementHidden(el)) continue;
      const text = (el.innerText || '').trim();
      const totalLen = text.length;
      if (totalLen < 120) continue;
      const cjk = countCjk(text);
      if (cjk < 50 && totalLen < 250) continue;

      let linkChars = 0;
      let noiseChars = 0;
      for (const a of el.querySelectorAll('a')) {
        linkChars += (a.textContent || '').trim().length;
      }
      for (const noise of el.querySelectorAll('#comment, .comments-area, .recommend-wrap, .bh-rec-embed, .recommend-list')) {
        noiseChars += (noise.innerText || '').trim().length;
      }
      const effTotal = Math.max(totalLen - noiseChars, 1);
      const linkDensity = Math.max(0, linkChars - noiseChars) / effTotal;
      if (linkDensity > 0.45) continue;

      const pBr = el.querySelectorAll('p, br').length;
      const clsId = ((el.className || '') + ' ' + (el.id || '')).toString().toLowerCase();
      let badHits = 0;
      for (const tok of BAD_TOKENS) if (clsId.includes(tok)) badHits++;
      let goodHits = 0;
      for (const tok of GOOD_TOKENS) if (clsId.includes(tok)) goodHits++;

      const eff = cjk >= 50 ? cjk : totalLen * 0.5;
      const score = eff * (1 - linkDensity * 1.4) + Math.min(pBr, 80) * 15 + goodHits * 180 - badHits * 220;
      scored.push({ score, cjk, el });
    }

    scored.sort((a, b) => b.score - a.score);
    if (scored.length > 0) {
      ({ score: bestScore, cjk: bestCjk, el: bestEl } = scored[0]);
      for (const cand of scored.slice(1, 12)) {
        if (bestEl.contains(cand.el) && cand.cjk >= bestCjk * 0.85 && cand.score >= bestScore * 0.78) {
          bestScore = cand.score;
          bestCjk = cand.cjk;
          bestEl = cand.el;
        }
      }
    }

    let content = '';
    if (bestEl) {
      const clone = bestEl.cloneNode(true);
      for (const bad of clone.querySelectorAll('script, style, iframe, ins, noscript, .txtad, .bottom-ad, .hide720, .txtinfo, .ad, #comment, .comments-area, .recommend-wrap, .bh-rec-embed, .recommend-list')) {
        bad.remove();
      }
      const lines = (clone.innerText || clone.textContent || '')
        .split(/\r?\n/)
        .map(l => l.replace(/[\u3000\u00a0]/g, ' ').trim())
        .filter(l => l && !NOISE_LINES.some(rx => rx.test(l)));
      content = lines.join('\n');
    } else if (document.body && countCjk(document.body.innerText || '') >= 200) {
      const clone = document.body.cloneNode(true);
      for (const bad of clone.querySelectorAll('script, style, table, nav, header, footer, h1, h2, a, #comment, .recommend-wrap')) {
        bad.remove();
      }
      content = (clone.innerText || clone.textContent || '')
        .split(/\r?\n/)
        .map(l => l.replace(/[\u3000\u00a0]/g, ' ').trim())
        .filter(l => l && !NOISE_LINES.some(rx => rx.test(l)))
        .join('\n');
    }

    // Dò link chương kế
    let nextUrl = null;
    for (const a of document.querySelectorAll('a[href]')) {
      const txt = (a.textContent || '').trim();
      if (/下一章|下一页|下一頁|Next/i.test(txt)) {
        try {
          nextUrl = new URL(a.getAttribute('href'), window.location.href).href;
          break;
        } catch (_e) {
          // ignore
        }
      }
    }

    return {
      chapter_number: cnNumToInt(title) || 1,
      original_title: title,
      content_raw: content,
      cjk_chars: countCjk(content),
      source_url: window.location.href,
      next_url: nextUrl,
    };
  }

  function extractPage() {
    const meta = extractMetadata();
    const chapters = extractToc();
    const chapter = extractChapter();

    let pageType = 'unknown';
    if (chapters.length >= 5 && chapter.cjk_chars < 600) {
      pageType = 'toc';
    } else if (chapter.cjk_chars >= 100 || chapter.content_raw.length >= 200) {
      pageType = 'chapter';
    } else if (chapters.length >= 3) {
      pageType = 'toc';
    }

    return {
      pageType,
      meta,
      chapters,
      chapter,
    };
  }

  window.__hacdaoExtractPage = extractPage;
  return extractPage();
})();
