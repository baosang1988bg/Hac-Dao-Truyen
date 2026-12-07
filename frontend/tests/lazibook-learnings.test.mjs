import test from 'node:test'
import assert from 'node:assert/strict'

import { BOOK_GENRES, genreLabel, isBookGenre, partitionGenres } from '../src/utils/genreLabels.js'
import { formatReaderCopy } from '../src/utils/copyAttribution.js'
import { deriveBoardPalette, DEFAULT_BOARD_PALETTE } from '../src/utils/coverPalette.js'
import {
  polishVietnameseJustify,
  isCjkOnlyLine,
  computePagedMetrics,
  computePaperEdges,
  estimateReadingTimeLabel,
  extractSampleParagraphs,
} from '../src/utils/typography.js'
import { sanitizeSettings } from '../src/utils/readerSettingsSchema.js'
import { syncableReaderSettings, applyRemoteReaderSettings } from '../src/utils/userPrefsSync.js'
import {
  buildCatalog,
  getRefiningFacets,
  buildCuratedShelves,
  recommendFromHistory,
  vietnamDateKey,
  deterministicDayHash,
} from '../src/utils/catalog.js'
import {
  openRangeEpub,
  extractEpubChapterBlocks,
  RangeEpubUnsupportedError,
} from '../src/utils/rangeEpub.js'

// ── 1. Soft Copy Protection & Attribution ────────────────────────────────────
test('formatReaderCopy: giữ nguyên cụm ngắn (< 40 ký tự) để không cản Sửa Name / tra từ', () => {
  assert.equal(formatReaderCopy('Trần Bình An', { novelTitle: 'Kiếm Lai' }), 'Trần Bình An')
  assert.equal(formatReaderCopy('   ', { novelTitle: 'Kiếm Lai' }), '')
})

test('formatReaderCopy: đoạn dài >= 40 ký tự thêm nguồn và cắt tối đa maxChars theo ranh giới từ', () => {
  const longText = 'Mồng hai tháng hai, rồng ngẩng đầu. '.repeat(30).trim()
  const out = formatReaderCopy(longText, { novelTitle: 'Kiếm Lai', chapterLabel: 'Chương 1', maxChars: 120 })
  assert.match(out, /…\n— Kiếm Lai \(Chương 1\), đọc tại Hắc Đạo Truyện/)
  const firstLine = out.split('\n')[0]
  assert.ok(firstLine.length <= 121, `dòng trích không vượt giới hạn: ${firstLine.length}`)
})

// ── 2. Cover Palette & Typography & Paginated Geometry ───────────────────────
test('deriveBoardPalette: tính màu bìa cứng trầm sang, fallback khi input rỗng', () => {
  assert.deepEqual(deriveBoardPalette({}), DEFAULT_BOARD_PALETTE)
  const warm = deriveBoardPalette({ r: 210, g: 165, b: 60 })
  assert.match(warm.board, /^#[0-9a-f]{6}$/)
  assert.match(warm.edge, /^#[0-9a-f]{6}$/)
  assert.notEqual(warm.board, warm.edge)
  const gray = deriveBoardPalette({ r: 120, g: 120, b: 120 })
  assert.match(gray.board, /^#[0-9a-f]{6}$/)
})

test('typography: polishVietnameseJustify, isCjkOnlyLine, computePagedMetrics, computePaperEdges', () => {
  const polished = polishVietnameseJustify('Một thiếu niên đi ra khỏi phòng và nhìn bầu trời đêm.')
  assert.ok(polished.includes('\u00A0'), 'phải gắn nbsp cho hư từ / từ cuối đoạn')
  assert.equal(polishVietnameseJustify('Ngắn thôi.'), 'Ngắn thôi.')

  assert.equal(isCjkOnlyLine('惊蛰'), true)
  assert.equal(isCjkOnlyLine('第一章 惊蛰'), true)
  assert.equal(isCjkOnlyLine('Chương 1: Kinh trập'), false)
  assert.equal(isCjkOnlyLine(''), false)

  const spread = computePagedMetrics({ containerWidth: 1120, containerHeight: 680 })
  assert.equal(spread.isSpread, true)
  assert.equal(spread.columnsPerView, 2)
  assert.equal(spread.stepPx, spread.columnWidth * 2 + spread.columnGap * 2)

  const mobile = computePagedMetrics({ containerWidth: 390, containerHeight: 660 })
  assert.equal(mobile.isSpread, false)
  assert.equal(mobile.columnsPerView, 1)

  const eStart = computePaperEdges(0, 10)
  const eEnd = computePaperEdges(9, 10)
  assert.ok(eStart.leftPx < eStart.rightPx, 'trang đầu: mép giấy trái mỏng hơn mép phải')
  assert.ok(eEnd.leftPx > eEnd.rightPx, 'trang cuối: mép giấy trái dày hơn mép phải')

  assert.equal(estimateReadingTimeLabel(0), '')
  assert.equal(estimateReadingTimeLabel(5), '~33 phút đọc')
  assert.equal(estimateReadingTimeLabel(120), '~13 giờ đọc')

  const sample = extractSampleParagraphs(
    '# Chương 1: Kinh trập\n\n惊蛰\n\n---\n\n**Mồng hai tháng hai**, rồng ngẩng đầu.\n\n[Trần Bình An](https://x) cầm nến bước ra.\n\nĐoạn thứ ba đủ dài để hiển thị.\n\nĐoạn thứ tư kết thúc trích đoạn.\n\nĐoạn thứ năm không nằm trong 4 đoạn đầu.',
    4,
  )
  assert.equal(sample.length, 4)
  assert.equal(sample[0], 'Mồng hai tháng hai, rồng ngẩng đầu.')
  assert.equal(sample[1], 'Trần Bình An cầm nến bước ra.')
})

// ── 3. Reader Settings Schema & Prefs Sync (readMode) ────────────────────────
test('readerSettingsSchema + userPrefsSync hỗ trợ readMode scroll|paged', () => {
  assert.equal(sanitizeSettings({}).readMode, 'scroll')
  assert.equal(sanitizeSettings({ readMode: 'paged' }).readMode, 'paged')
  assert.equal(sanitizeSettings({ readMode: 'invalid' }).readMode, 'scroll')

  const syncable = syncableReaderSettings({ readMode: 'paged', ttsVoice: 'local-only' })
  assert.equal(syncable.readMode, 'paged')
  assert.equal('ttsVoice' in syncable, false)

  const merged = applyRemoteReaderSettings({ readMode: 'scroll' }, { readMode: 'paged' })
  assert.equal(merged.readMode, 'paged')
})

// ── 4. Faceted Drilldown & Curated Shelves (0 D1 reads) ──────────────────────
test('getRefiningFacets chỉ trả chip thu hẹp thực sự (0 < count < total) và loại bộ lọc đang chọn', () => {
  const catalog = buildCatalog({
    version: 'test1',
    fields: ['slug', 'title', 'original_title', 'author', 'genre', 'status', 'total_chapters', 'chapter_count', 'views', 'updated_at', 'has_epub', 'rating', 'rating_count', 'cover_url', 'tags'],
    rows: [
      ['a', 'Truyện A', '', 'Tác Giả Một', 'Tiên Hiệp, Huyền Huyễn', 'completed', 800, 800, 5000, 1700000000, 1, 4.8, 12, '', 'Hệ Thống, Kiếm Đạo'],
      ['b', 'Truyện B', '', 'Tác Giả Một', 'Tiên Hiệp, Kiếm Hiệp', 'ongoing', 400, 400, 3000, 1700000000, 1, 4.5, 5, '', 'Hệ Thống, Cổ Điển'],
      ['c', 'Truyện C', '', 'Tác Giả Hai', 'Tiên Hiệp', 'completed', 600, 600, 2000, 1700000000, 0, 4.2, 3, '', 'Kiếm Đạo'],
      ['d', 'Truyện D', '', 'Tác Giả Ba', 'Đô Thị', 'ongoing', 100, 100, 1000, 1700000000, 0, 0, 0, '', 'Hài Hước'],
    ],
  })

  const facets = getRefiningFacets(catalog, { genre: 'Tiên Hiệp' })
  assert.equal(facets.total, 3)
  // 'Tiên Hiệp' đang lọc (3/3) nên không xuất hiện lại
  assert.ok(!facets.genres.some(g => g.label === 'Tiên Hiệp'))
  assert.ok(facets.genres.some(g => g.label === 'Huyền Huyễn' && g.count === 1))
  assert.ok(facets.tags.some(t => t.label === 'Hệ Thống' && t.count === 2))
  assert.ok(facets.tags.some(t => t.label === 'Kiếm Đạo' && t.count === 2))
  assert.ok(facets.authors.some(a => a.label === 'Tác Giả Một' && a.count === 2))

  // Khi lọc còn 1 truyện → không có chip thu hẹp
  const single = getRefiningFacets(catalog, { genre: 'Đô Thị' })
  assert.equal(single.total, 1)
  assert.deepEqual(single.genres, [])
  assert.deepEqual(single.tags, [])

  // Kệ biên tập xoay vòng ổn định trong ngày
  const dKey = vietnamDateKey(new Date('2026-12-06T12:00:00Z'))
  assert.equal(dKey, '2026-12-06')
  assert.equal(deterministicDayHash('a', dKey), deterministicDayHash('a', dKey))
  const shelves = buildCuratedShelves(catalog, { dateKey: dKey, limit: 4 })
  assert.ok(shelves.length >= 2)
  assert.equal(shelves[0].id, 'tinh-chon-hom-nay')
  assert.equal(shelves[1].id, 'hoan-thanh-dang-doc')

  const rec = recommendFromHistory(catalog, [{ slug: 'a' }], { limit: 4, dateKey: dKey })
  assert.ok(rec.items.length >= 1)
  assert.ok(!rec.items.some(i => i.slug === 'a'))
})

// ── 5. HTTP Range Streaming EPUB Reader (ZIP thật + DEFLATE + mock 206) ──────
async function deflateRaw(bytes) {
  const cs = new CompressionStream('deflate-raw')
  const w = cs.writable.getWriter()
  w.write(bytes)
  w.close()
  const r = cs.readable.getReader()
  const chunks = []
  let len = 0
  for (;;) {
    const { done, value } = await r.read()
    if (done) break
    chunks.push(value)
    len += value.byteLength
  }
  const out = new Uint8Array(len)
  let off = 0
  for (const c of chunks) { out.set(c, off); off += c.byteLength }
  return out
}

async function buildTestZip(fileSpecs) {
  const enc = new TextEncoder()
  const localParts = []
  const cdParts = []
  let offset = 0

  for (const spec of fileSpecs) {
    const nameBytes = enc.encode(spec.name)
    const rawBytes = typeof spec.content === 'string' ? enc.encode(spec.content) : spec.content
    const method = spec.deflate ? 8 : 0
    const compBytes = spec.deflate ? await deflateRaw(rawBytes) : rawBytes

    // Local File Header (30 + nameLen)
    const lfh = new Uint8Array(30 + nameBytes.length)
    const lv = new DataView(lfh.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(8, method, true)
    lv.setUint32(18, compBytes.length, true)
    lv.setUint32(22, rawBytes.length, true)
    lv.setUint16(26, nameBytes.length, true)
    lfh.set(nameBytes, 30)

    localParts.push(lfh, compBytes)

    // Central Directory Header (46 + nameLen)
    const cd = new Uint8Array(46 + nameBytes.length)
    const cv = new DataView(cd.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(10, method, true)
    cv.setUint32(20, compBytes.length, true)
    cv.setUint32(24, rawBytes.length, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint32(42, offset, true)
    cd.set(nameBytes, 46)
    cdParts.push(cd)

    offset += lfh.length + compBytes.length
  }

  const cdOffset = offset
  let cdSize = 0
  for (const c of cdParts) cdSize += c.length

  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, fileSpecs.length, true)
  ev.setUint16(10, fileSpecs.length, true)
  ev.setUint32(12, cdSize, true)
  ev.setUint32(16, cdOffset, true)

  const totalLen = cdOffset + cdSize + 22
  const out = new Uint8Array(totalLen)
  let pos = 0
  for (const p of [...localParts, ...cdParts, eocd]) {
    out.set(p, pos)
    pos += p.length
  }
  return out
}

test('openRangeEpub: đọc EPUB lớn qua HTTP Range 206 chỉ tải lát byte nhỏ, lọc XSS sạch', async () => {
  const filler = new Uint8Array(120_000).fill(65) // mô phỏng file ảnh/chương nặng không cần tải ngay
  const epubBytes = await buildTestZip([
    { name: 'mimetype', content: 'application/epub+zip', deflate: false },
    {
      name: 'META-INF/container.xml',
      content: `<?xml version="1.0"?><container version="1.0"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
      deflate: true,
    },
    {
      name: 'OEBPS/content.opf',
      content: `<package><metadata><dc:title>Kiếm Lai Test</dc:title><dc:creator>Phong Hỏa</dc:creator></metadata><manifest>
        <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
        <item id="c1" href="Text/ch1.xhtml" media-type="application/xhtml+xml"/>
        <item id="c2" href="Text/ch2.xhtml" media-type="application/xhtml+xml"/>
      </manifest><spine toc="ncx"><itemref idref="c1"/><itemref idref="c2"/></spine></package>`,
      deflate: true,
    },
    {
      name: 'OEBPS/toc.ncx',
      content: `<ncx><navMap>
        <navPoint id="p1"><navLabel><text>Chương 1: Kinh trập</text></navLabel><content src="Text/ch1.xhtml"/></navPoint>
        <navPoint id="p2"><navLabel><text>Chương 2: Mở cửa</text></navLabel><content src="Text/ch2.xhtml"/></navPoint>
      </navMap></ncx>`,
      deflate: true,
    },
    { name: 'OEBPS/Images/huge.bin', content: filler, deflate: false },
    {
      name: 'OEBPS/Text/ch1.xhtml',
      content: `<html><body><h1>Chương 1: Kinh trập</h1><script>alert("xss")</script><p>Mồng hai tháng hai, rồng ngẩng đầu.</p><p>Trần Bình An cầm nến.</p></body></html>`,
      deflate: true,
    },
    {
      name: 'OEBPS/Text/ch2.xhtml',
      content: `<html><body><h2>Chương 2: Mở cửa</h2><p>Gió xuân thổi qua ngõ Nê Bình.</p></body></html>`,
      deflate: true,
    },
  ])

  let bytesTransferred = 0
  const mockFetch = async (_url, init = {}) => {
    const range = init.headers?.Range || ''
    const total = epubBytes.byteLength
    const m = range.match(/^bytes=(\d*)-(\d*)$/)
    assert.ok(m, `phải gửi header Range hợp lệ, nhận: ${range}`)
    let start
    let end
    if (m[1] === '') {
      const suf = Number(m[2])
      start = Math.max(0, total - suf)
      end = total - 1
    } else {
      start = Number(m[1])
      end = Math.min(total - 1, Number(m[2]))
    }
    const slice = epubBytes.subarray(start, end + 1)
    bytesTransferred += slice.byteLength
    return {
      ok: true,
      status: 206,
      headers: new Headers({ 'Content-Range': `bytes ${start}-${end}/${total}` }),
      arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
    }
  }

  const book = await openRangeEpub('https://test.invalid/api/novels/kiem-lai/epub', { fetchFn: mockFetch })
  assert.equal(book.title, 'Kiếm Lai Test')
  assert.equal(book.streamed, true)
  assert.equal(book.toc.length, 2)
  assert.equal(book.spine.length, 2)

  const ch1 = await book.loadChapter(0)
  assert.equal(ch1.title, 'Chương 1: Kinh trập')
  assert.deepEqual(ch1.paragraphs, ['Mồng hai tháng hai, rồng ngẩng đầu.', 'Trần Bình An cầm nến.'])
  assert.ok(!ch1.paragraphs.join(' ').includes('alert'), 'thẻ <script> phải bị loại bỏ hoàn toàn')

  const ch2 = await book.loadChapter(1)
  assert.equal(ch2.title, 'Chương 2: Mở cửa')
  assert.deepEqual(ch2.paragraphs, ['Gió xuân thổi qua ngõ Nê Bình.'])

  // Tổng byte tải phải nhỏ hơn nhiều so với kích thước file chứa ảnh nặng
  assert.ok(bytesTransferred < epubBytes.byteLength, `chỉ tải lát cần thiết (${bytesTransferred} < ${epubBytes.byteLength})`)
})

test('openRangeEpub ném RangeEpubUnsupportedError khi dữ liệu không phải ZIP hợp lệ', async () => {
  const badFetch = async () => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    arrayBuffer: async () => new TextEncoder().encode('not-a-zip-file').buffer,
  })
  await assert.rejects(
    () => openRangeEpub('https://test.invalid/bad.epub', { fetchFn: badFetch }),
    RangeEpubUnsupportedError,
  )
})

test('extractEpubChapterBlocks xử lý <br>, thực thể XML và lọc script/style', () => {
  const { heading, paragraphs } = extractEpubChapterBlocks(
    '<body><h1>Tiêu đề &amp; Thử</h1><style>.x{color:red}</style><p>Đoạn 1<br/>Đoạn 2</p></body>',
  )
  assert.equal(heading, 'Tiêu đề & Thử')
  assert.deepEqual(paragraphs, ['Đoạn 1', 'Đoạn 2'])
})

test('genreLabels: BOOK_GENRES, isBookGenre, partitionGenres và nhãn tiếng Anh mới', () => {
  assert.ok(BOOK_GENRES.includes('Văn Học') && BOOK_GENRES.includes('Trinh Thám') && BOOK_GENRES.includes('Triết Học'))
  assert.equal(genreLabel('detective'), 'Trinh Thám')
  assert.equal(genreLabel('philosophy'), 'Triết Học')
  assert.equal(genreLabel('self-help'), 'Kỹ Năng')
  assert.equal(genreLabel('business'), 'Kinh Doanh')
  assert.equal(isBookGenre('Trinh Thám'), true)
  assert.equal(isBookGenre('Tiên Hiệp'), false)

  const { webnovel, book } = partitionGenres(['Huyền Huyễn', 'Tiên Hiệp', 'Văn Học', 'Trinh Thám', 'Triết Học', 'Cổ Điển'])
  assert.deepEqual(webnovel, ['Huyền Huyễn', 'Tiên Hiệp'])
  assert.deepEqual(book, ['Văn Học', 'Trinh Thám', 'Triết Học', 'Cổ Điển'])
})
