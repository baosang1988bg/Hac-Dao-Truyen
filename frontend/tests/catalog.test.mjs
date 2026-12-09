import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildCatalog, queryCatalog, foldText, needsCatalog, catalogNovels, _resetCatalogForTests,
  findNovelsByAuthor, findSimilarNovels, recommendFromHistory, getPopularTags, isMeaningfulAuthor,
} from '../src/utils/catalog.js'
import { normalizeGenreList, SEO_GENRE_SLUGS, genreLabelFromSlug, genreSlugFromLabel } from '../src/utils/genreLabels.js'

const FIELDS = ['slug', 'title', 'original_title', 'author', 'genre', 'status', 'total_chapters',
  'chapter_count', 'views', 'updated_at', 'has_epub', 'rating', 'rating_count', 'cover_url']
const RAW = {
  v: 1, version: 'abcdef0123456789', fields: FIELDS,
  rows: [
    ['lanh-chua', 'Lãnh Chúa Cầu Sinh', '领主求生', 'Tác Giả A', 'Tiên Hiệp, Hệ Thống', 'ongoing', 1500, 1200, 50, 300, 0, 4.5, 2, ''],
    ['do-thi-vo-dich', 'Đô Thị Vô Địch', '', 'Tác Giả B', 'urban', 'completed', 800, 0, 900, 100, 1, 0, 0, ''],
    ['kiem-khach', 'Kiếm Khách', '', 'Tác Giả C', 'wuxia', 'completed', 300, 0, 10, 200, 1, 3.0, 1, ''],
    ['rac', 'Truyện Rác', '', '', 'Tiên Hiệp, Huyền Huyễn, Đô Thị', 'ongoing', 10, 0, 5, 50, 0, 0, 0, ''],
  ],
}
const catalog = buildCatalog(RAW)
const slugs = r => r.items.map(n => n.slug)

test('foldText bỏ dấu + đ', () => {
  assert.equal(foldText('  Lãnh   CHÚA Đại '), 'lanh chua dai')
})

test('needsCatalog chỉ bật cho truy vấn quét bảng', () => {
  assert.equal(needsCatalog({ q: 'abc' }), true)
  assert.equal(needsCatalog({ genre: 'Tu Tiên' }), true)
  assert.equal(needsCatalog({ sort: 'rating', limit: 10 }), true)
  assert.equal(needsCatalog({ sort: 'views', limit: 30 }), false)
  assert.equal(needsCatalog({ q: '  ' }), false)
  assert.equal(needsCatalog({ q: 'x', slugs: 'a,b' }), false)
})

test('tìm kiếm có dấu / không dấu / tên gốc / slug', () => {
  assert.deepEqual(slugs(queryCatalog(catalog, { q: 'lãnh chúa' })), ['lanh-chua'])
  assert.deepEqual(slugs(queryCatalog(catalog, { q: 'LANH CHUA' })), ['lanh-chua'])
  assert.deepEqual(slugs(queryCatalog(catalog, { q: '领主' })), ['lanh-chua'])
  assert.deepEqual(slugs(queryCatalog(catalog, { q: 'do-thi' })), ['do-thi-vo-dich'])
  assert.deepEqual(slugs(queryCatalog(catalog, { q: 'tác giả c' })), ['kiem-khach'])
})

test('lọc thể loại hiểu nhãn Worker + mã thô, bỏ chuỗi thể loại rác', () => {
  assert.deepEqual(slugs(queryCatalog(catalog, { genre: 'Đô Thị' })), ['do-thi-vo-dich'])
  assert.deepEqual(slugs(queryCatalog(catalog, { genre: 'Kiếm Hiệp' })), ['kiem-khach'])
  assert.deepEqual(slugs(queryCatalog(catalog, { genre: 'Hệ Thống' })), ['lanh-chua'])
  assert.deepEqual(slugs(queryCatalog(catalog, { genre: 'Tiên Hiệp' })), ['lanh-chua'])
})

test('status / has_epub / sắp xếp / phân trang', () => {
  assert.deepEqual(slugs(queryCatalog(catalog, { status: 'completed', has_epub: '1', sort: 'views' })), ['do-thi-vo-dich', 'kiem-khach'])
  assert.deepEqual(slugs(queryCatalog(catalog, { sort: 'rating', limit: 2 })), ['lanh-chua', 'kiem-khach'])
  assert.deepEqual(slugs(queryCatalog(catalog, { sort: 'title', order: 'asc' })), ['do-thi-vo-dich', 'kiem-khach', 'lanh-chua', 'rac'])
  const p2 = queryCatalog(catalog, { sort: 'updated_at', limit: 3, page: 2 })
  assert.deepEqual(slugs(p2), ['rac'])
  assert.equal(p2.total, 4)
  assert.equal(p2.pages, 2)
})

function fakeHttp(calls) {
  return {
    async get(url) {
      calls.push(url)
      if (url === '/catalog/manifest') return { data: { version: RAW.version, index_url: `/api/catalog/index/${RAW.version}` } }
      if (url === `/catalog/index/${RAW.version}`) return { data: RAW }
      throw Object.assign(new Error('404'), { response: { status: 404 } })
    },
  }
}

test('catalogNovels: tải index 1 lần, làm đầy bằng slugs, nhớ chi tiết', async () => {
  _resetCatalogForTests()
  const calls = []
  const http = fakeHttp(calls)
  const asked = []
  const fetchBySlugs = async (_http, list) => {
    asked.push(list)
    return new Map(list.map(slug => [slug, { slug, synopsis_short: `tóm tắt ${slug}` }]))
  }
  const a = await catalogNovels(http, { q: 'tác giả', limit: 2 }, { fetchBySlugs })
  assert.equal(a.total, 3)
  assert.equal(a.novels.length, 2)
  assert.equal(a.novels[0].synopsis_short, `tóm tắt ${a.novels[0].slug}`)
  assert.equal(a.source, 'catalog')
  await catalogNovels(http, { q: 'tác giả', limit: 2 }, { fetchBySlugs })
  assert.equal(calls.filter(u => u.startsWith('/catalog/index/')).length, 1)
  assert.equal(asked.length, 1) // lần 2 dùng chi tiết đã nhớ
})

test('catalogNovels: chưa có catalog → CatalogUnavailableError', async () => {
  _resetCatalogForTests()
  const http = { async get() { throw Object.assign(new Error('404'), { response: { status: 404 } }) } }
  await assert.rejects(catalogNovels(http, { q: 'x' }), { name: 'CatalogUnavailableError' })
})

test('slugs lỗi → vẫn trả dạng tối thiểu từ catalog', async () => {
  _resetCatalogForTests()
  const res = await catalogNovels(fakeHttp([]), { genre: 'Kiếm Hiệp' }, { fetchBySlugs: async () => { throw new Error('net') } })
  assert.equal(res.novels[0].slug, 'kiem-khach')
  assert.equal(res.novels[0].title, 'Kiếm Khách')
  assert.equal(res.novels[0].synopsis_short, '')
})

test('cột tags (migration 020): đọc theo tên cột + tìm kiếm theo tag', () => {
  const raw = {
    v: 1, version: '0123456789abcdef', fields: [...FIELDS, 'tags'],
    rows: [
      ['co-tag', 'Truyện Có Tag', '', 'X', 'Đô Thị', 'ongoing', 10, 0, 1, 10, 1, 0, 0, '', 'Hệ Thống, Vô Sỉ'],
      ['khong-tag', 'Truyện Khác', '', 'Y', 'Đô Thị', 'ongoing', 10, 0, 1, 10, 1, 0, 0, '', ''],
    ],
  }
  const c = buildCatalog(raw)
  assert.equal(c.novels[0].tags, 'Hệ Thống, Vô Sỉ')
  assert.deepEqual(slugs(queryCatalog(c, { q: 'vô sỉ' })), ['co-tag'])
  assert.equal(catalog.novels[0].tags, '') // index cũ chưa có cột tags
})

test('needsCatalog bật cho tag, author, min_chapters, content_mode', () => {
  assert.equal(needsCatalog({ tag: 'Hệ Thống' }), true)
  assert.equal(needsCatalog({ author: 'Thần Đông' }), true)
  assert.equal(needsCatalog({ min_chapters: '500' }), true)
  assert.equal(needsCatalog({ content_mode: 'translated' }), true)
  assert.equal(needsCatalog({ content_mode: 'epub_only' }), true)
  assert.equal(needsCatalog({ min_chapters: '0', content_mode: '' }), false)
})

test('lọc nâng cao Phase 1: tag, author, min_chapters, content_mode', () => {
  const raw = {
    v: 1, version: 'phase1test000001', fields: [...FIELDS, 'tags'],
    rows: [
      ['a1', 'Truyện A1', '', 'Thần Đông', 'Tiên Hiệp, Huyền Huyễn', 'ongoing', 1600, 1200, 500, 300, 0, 4.8, 10, '', 'Hệ Thống, Vô Địch'],
      ['a2', 'Truyện A2', '', 'Thần Đông', 'Huyền Huyễn', 'completed', 900, 0, 800, 200, 1, 4.2, 5, '', 'Vô Địch, Nhiệt Huyết'],
      ['b1', 'Truyện B1', '', 'Nhĩ Căn', 'Tiên Hiệp', 'ongoing', 400, 400, 300, 250, 0, 4.5, 4, '', 'Hệ Thống, Cẩn Thận'],
      ['c1', 'Truyện C1', '', 'Chưa rõ', 'Đô Thị', 'completed', 2100, 0, 1000, 100, 1, 3.9, 2, '', 'Trọng Sinh'],
    ],
  }
  const c = buildCatalog(raw)
  assert.deepEqual(slugs(queryCatalog(c, { tag: 'hệ thống' })), ['a1', 'b1'])
  assert.deepEqual(slugs(queryCatalog(c, { author: 'thần đông' })), ['a1', 'a2'])
  assert.deepEqual(slugs(queryCatalog(c, { min_chapters: 1000 })), ['a1', 'c1'])
  assert.deepEqual(slugs(queryCatalog(c, { content_mode: 'translated' })), ['a1', 'b1'])
  assert.deepEqual(slugs(queryCatalog(c, { content_mode: 'epub_only' })), ['a2', 'c1'])

  // findNovelsByAuthor: bỏ truyện hiện tại & bỏ tác giả "Chưa rõ"
  assert.equal(isMeaningfulAuthor('Thần Đông'), true)
  assert.equal(isMeaningfulAuthor('Chưa rõ'), false)
  assert.deepEqual(findNovelsByAuthor(c, 'Thần Đông', { excludeSlug: 'a1' }).map(n => n.slug), ['a2'])
  assert.deepEqual(findNovelsByAuthor(c, 'Chưa rõ', { excludeSlug: 'c1' }), [])

  // findSimilarNovels: ưu tiên giao thể loại + tag, bỏ chính nó & cùng tác giả
  const sim = findSimilarNovels(c, c.novels[0], { limit: 4 })
  assert.deepEqual(sim.map(n => n.slug), ['b1'])

  // recommendFromHistory: loại truyện đã đọc, gợi ý đúng gu
  const rec = recommendFromHistory(c, [{ slug: 'a1' }], { limit: 4 })
  assert.ok(!rec.items.some(n => n.slug === 'a1'))
  assert.equal(rec.items[0].slug, 'b1')
  assert.ok(rec.topGenres.includes('Tiên Hiệp'))

  // getPopularTags: đếm đúng tần suất
  const tags = getPopularTags(c, { limit: 5 })
  assert.equal(tags[0].count, 2)
  assert.ok(['Hệ Thống', 'Vô Địch'].includes(tags[0].tag))
})

test('normalizeGenreList loại bỏ nhãn trạng thái và nhãn nhiễu OPF', () => {
  const clean = normalizeGenreList(['Tiên Hiệp', 'Hoàn thành', 'Full', 'Không rõ', 'Truyện convert', 'Đang ra', 'Đô Thị'])
  assert.deepEqual(clean, ['Tiên Hiệp', 'Đô Thị'])
})

test('SEO_GENRE_SLUGS: chuyển đổi 2 chiều slug ↔ nhãn thể loại', () => {
  assert.equal(Object.keys(SEO_GENRE_SLUGS).length, 16)
  assert.equal(genreLabelFromSlug('tien-hiep'), 'Tiên Hiệp')
  assert.equal(genreLabelFromSlug('DO-THI'), 'Đô Thị')
  assert.equal(genreLabelFromSlug('khong-ton-tai'), '')
  assert.equal(genreSlugFromLabel('Tiên Hiệp'), 'tien-hiep')
  assert.equal(genreSlugFromLabel('huyền huyễn'), 'huyen-huyen')
  assert.equal(genreSlugFromLabel('Thể loại lạ'), '')
})
