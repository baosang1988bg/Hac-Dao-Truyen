// Test thuần cho đồng bộ lịch sử đọc theo tài khoản (2026-11-30):
// utils/chapterRanges.js, utils/historySync.js, utils/historyView.js, authMerge (chương đã đọc).
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  parseRanges, formatRanges, mergeRanges, countRanges, unionRanges, subtractRanges, rangesHas,
  idsToRanges, rangesToIds, chapterIdNumber, capRanges, RANGES_MAX_CHARS,
} from '../src/utils/chapterRanges.js'
import {
  mergeServerProgress, applySyncPayload, computePending, shouldPush, shouldPull, parsePosition, serverTimeMs,
  createHistorySync, clearAccountLocalData, unionLocalIds, readPushedMap, syncAtKey, pushedKey, recentCacheKey,
  SYNC_INTERVAL_MS, PUSH_INTERVAL_MS, readDirtyMap, dirtyKey, getReadOwner, claimReadOwner, needsOwnerDecision,
  resolveOwnerDecision, purgeSlugLocalData, isTombstone, PULL_MAX_ROUNDS,
} from '../src/utils/historySync.js'
import { serverItemToCard, readProgress, filterCards, foldVietnamese, chapterLabel } from '../src/utils/historyView.js'
import { selectReadChaptersToPush, runAuthMerge, mergeFlagKey } from '../src/utils/authMerge.js'

function memoryStorage(init = {}) {
  const m = new Map(Object.entries(init))
  return {
    getItem: k => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)) },
    removeItem: k => { m.delete(k) },
    key: i => [...m.keys()][i] ?? null,
    get length() { return m.size },
    _map: m,
  }
}
const json = (s, k) => JSON.parse(s.getItem(k))
const T = Date.parse('2026-11-30T10:00:00Z')

// ── chapterRanges ───────────────────────────────────────────────────────────
test('parseRanges: sắp xếp, gộp chồng/kề nhau, ngoài thứ tự; dữ liệu hỏng → null', () => {
  assert.deepEqual(parseRanges(''), [])
  assert.deepEqual(parseRanges(null), [])
  assert.deepEqual(parseRanges('5,1-3,4'), [[1, 5]], 'kề nhau 1-3 + 4 + 5 → 1-5')
  assert.deepEqual(parseRanges('10-12, 1-2 ,11-20'), [[1, 2], [10, 20]])
  assert.deepEqual(parseRanges('7,7,7'), [[7, 7]])
  for (const bad of ['0', '3-1', 'a', '1-', '-2', '1,,2', '1-2-3', '1000001', 12, '1.5']) {
    assert.equal(parseRanges(bad), null, `"${bad}" phải hỏng`)
  }
  assert.equal(parseRanges('1,'.repeat(5000)), null, 'quá 8 KB')
})

test('formatRanges / countRanges / unionRanges / rangesHas khớp Worker', () => {
  const r = parseRanges('1-120,125,130-142')
  assert.equal(formatRanges(r), '1-120,125,130-142')
  assert.equal(countRanges(r), 120 + 1 + 13)
  assert.deepEqual(unionRanges(parseRanges('1-3'), parseRanges('4-6,10')), [[1, 6], [10, 10]])
  assert.equal(rangesHas(r, 125), true)
  assert.equal(rangesHas(r, 126), false)
  assert.equal(rangesHas(r, 1), true)
  assert.equal(rangesHas(r, 142), true)
  assert.equal(rangesHas(r, 143), false)
  assert.deepEqual(mergeRanges([[3, 1], [2, 2], ['x', 1]]), [[2, 2]], 'bỏ cặp sai')
})

test('subtractRanges: phần chưa đồng bộ = local − đã đẩy', () => {
  assert.deepEqual(subtractRanges([[1, 10]], [[3, 4], [6, 6]]), [[1, 2], [5, 5], [7, 10]])
  assert.deepEqual(subtractRanges([[1, 10]], []), [[1, 10]])
  assert.deepEqual(subtractRanges([[1, 10]], [[1, 10]]), [])
  assert.deepEqual(subtractRanges([[1, 3], [8, 9]], [[2, 8]]), [[1, 1], [9, 9]])
  assert.deepEqual(subtractRanges([], [[1, 2]]), [])
})

test('idsToRanges chỉ lấy id số nguyên dương (filename/0/rác bỏ qua); rangesToIds có giới hạn', () => {
  assert.deepEqual(idsToRanges(['3', '1', 2, '0005_VI.md', '0', '-1', 'abc', '5', '4']), [[1, 5]])
  assert.equal(chapterIdNumber('0007'), 7)
  assert.equal(chapterIdNumber('chuong-7'), null)
  assert.deepEqual(rangesToIds([[1, 3], [7, 7]]), ['1', '2', '3', '7'])
  assert.equal(rangesToIds([[1, 1_000_000]], 50).length, 50)
})

test('capRanges giữ chuỗi ≤ 8 KB', () => {
  const many = Array.from({ length: 3000 }, (_, i) => [i * 3 + 1, i * 3 + 1])
  const capped = capRanges(many)
  assert.ok(formatRanges(capped).length <= RANGES_MAX_CHARS)
  assert.ok(capped.length > 100 && capped.length < many.length)
  assert.ok(parseRanges(formatRanges(capped)), 'Worker phải đọc được')
})

// ── Gộp local ↔ server ─────────────────────────────────────────────────────
test('parsePosition / serverTimeMs', () => {
  assert.deepEqual(parsePosition('12#p34'), { chapter: 12, paragraph: 34 })
  assert.deepEqual(parsePosition('12'), { chapter: 12, paragraph: null })
  assert.deepEqual(parsePosition('epubcfi(/6/2)'), { chapter: null, paragraph: null })
  assert.equal(serverTimeMs('2026-11-30 10:00:00'), T)
  assert.equal(serverTimeMs(''), 0)
})

test('mergeServerProgress: bản mới hơn thắng, giữ tên/bìa local, đoạn N#pM, hidden → bỏ, EPUB bỏ qua', () => {
  const local = [
    { slug: 'a', chapter: '5', title: 'Truyện A', cover_url: 'a.jpg', timestamp: T - 3600_000, paragraph: 9, ban: 'nhom' },
    { slug: 'b', chapter: '20', title: 'Truyện B', cover_url: null, timestamp: T + 1 },
    { slug: 'c', chapter: '1', title: 'Truyện C', timestamp: T - 10 },
  ]
  const server = [
    { slug: 'a', chapter: 7, position: '7#p3', type: 'chapter', updated_at: '2026-11-30 10:00:00' }, // mới hơn
    { slug: 'b', chapter: 18, position: '18', type: 'chapter', updated_at: '2026-11-30 09:00:00' }, // cũ hơn
    { slug: 'c', chapter: 1, type: 'chapter', updated_at: '2026-11-30 11:00:00', hidden: true },
    { slug: 'd', chapter: 3, position: '3#p1', type: 'chapter', updated_at: '2026-11-30 08:00:00' }, // chỉ server có
    { slug: 'e', chapter: null, position: 'epubcfi(/6/2)', type: 'epub', updated_at: '2026-11-30 12:00:00' },
  ]
  const { list, changed, removed } = mergeServerProgress(local, server)
  assert.deepEqual(removed, ['c'])
  assert.deepEqual(changed.map(e => e.slug).sort(), ['a', 'd'])
  const a = list.find(e => e.slug === 'a')
  assert.deepEqual(a, { slug: 'a', chapter: '7', title: 'Truyện A', cover_url: 'a.jpg', timestamp: T, paragraph: 3 })
  assert.equal('ban' in a, false, 'đổi chương → bỏ bản dịch phụ')
  assert.equal(list.find(e => e.slug === 'b').chapter, '20', 'local mới hơn giữ nguyên')
  assert.equal(list.find(e => e.slug === 'e'), undefined, 'EPUB không vào lịch sử chương')
  assert.deepEqual(list.map(e => e.slug), ['b', 'a', 'd'], 'mới nhất trước')
})

test('mergeServerProgress: cùng chương → giữ ban + đoạn local nếu server không có đoạn; paragraph_at chặn đè lùi', () => {
  const local = [{ slug: 'a', chapter: '5', title: 'A', timestamp: T - 60_000, paragraph: 40, paragraph_at: T + 30_000, ban: 'nhom' }]
  // Server ghi lúc T (sau lúc mở chương) nhưng TRƯỚC lần ghi đoạn local (T+30s) → không đè.
  let r = mergeServerProgress(local, [{ slug: 'a', chapter: 5, position: '5#p10', updated_at: '2026-11-30 10:00:00' }])
  assert.equal(r.changed.length, 0)
  assert.equal(r.list[0].paragraph, 40)
  // Server mới hơn cả đoạn local, vị trí "5" không kèm đoạn → giữ đoạn + ban local.
  r = mergeServerProgress(local, [{ slug: 'a', chapter: 5, position: '5', updated_at: '2026-11-30 10:05:00' }])
  assert.equal(r.list[0].paragraph, 40)
  assert.equal(r.list[0].ban, 'nhom')
  // Khác chương: so GIỜ SERVER (updated_at), không tin client_updated_at của máy khác (có thể lệch giờ).
  r = mergeServerProgress([{ slug: 'x', chapter: '1', timestamp: T }], [{ slug: 'x', chapter: 2, updated_at: '2026-11-30 10:05:00', client_updated_at: T - 1 }])
  assert.equal(r.changed.length, 1, 'updated_at server mới hơn → server thắng dù đồng hồ máy kia chậm')
  r = mergeServerProgress([{ slug: 'x', chapter: '1', timestamp: T }], [{ slug: 'x', chapter: 2, updated_at: '2026-11-30 09:00:00', client_updated_at: T + 3600_000 }])
  assert.equal(r.changed.length, 0, 'updated_at server cũ hơn → giữ local dù đồng hồ máy kia chạy nhanh')
})

test('applySyncPayload ghi lịch sử + khoá per-slug, ẩn → xoá khoá + cookie, hợp ranges + đánh dấu đã đẩy', () => {
  const s = memoryStorage({
    reading_history_v2: JSON.stringify([{ slug: 'old', chapter: '2', title: 'Cũ', timestamp: T - 1 }]),
    last_read_chapter_old: '2', last_read_time_old: String(T - 1), last_read_novel: 'old',
    last_read_chapter_legacy: '9', // dữ liệu cũ chỉ có khoá per-slug
    read_chapters_x: JSON.stringify(['1', '0002_VI.md']),
  })
  const removedCookies = []
  const info = applySyncPayload(s, {
    server_time: '2026-11-30 10:00:00',
    progress: [
      { slug: 'x', chapter: 4, position: '4#p2', type: 'chapter', updated_at: '2026-11-30 10:00:00' },
      { slug: 'old', chapter: 2, type: 'chapter', updated_at: '2026-11-30 10:00:00', hidden: true },
      { slug: 'legacy', chapter: 9, type: 'chapter', updated_at: '2026-11-30 10:00:00', hidden: true },
    ],
    read_chapters: [{ slug: 'x', ranges: '1-3', updated_at: '2026-11-30 10:00:00' }, { slug: 'y', ranges: 'rác' }],
  }, { identity: 'user:1', cookies: { remove: n => removedCookies.push(n), removeIfEquals: () => {} } })
  assert.deepEqual(info.changedSlugs, ['x'])
  assert.deepEqual(info.removedSlugs.sort(), ['legacy', 'old'])
  assert.deepEqual(info.readSlugs, ['x'])
  assert.deepEqual(json(s, 'reading_history_v2').map(e => e.slug), ['x'])
  assert.equal(s.getItem('last_read_chapter_x'), '4')
  assert.equal(s.getItem('last_read_time_x'), String(T))
  assert.equal(s.getItem('last_read_chapter_old'), null)
  assert.equal(s.getItem('last_read_novel'), null)
  assert.equal(s.getItem('last_read_chapter_legacy'), null)
  assert.ok(removedCookies.includes('last_read_chapter_old') && removedCookies.includes('last_read_chapter_legacy'))
  assert.deepEqual(json(s, 'read_chapters_x'), ['1', '0002_VI.md', '2', '3'], 'hợp, giữ filename cũ')
  assert.equal(readPushedMap(s, 'user:1').x.r, '1-3', 'ranges server = đã có trên server')
})

test('unionLocalIds: không đổi → null', () => {
  assert.equal(unionLocalIds(['1', '2'], '1-2'), null)
  assert.deepEqual(unionLocalIds(['1'], [[1, 2]]), ['1', '2'])
})

// ── Quyết định đẩy / gom ───────────────────────────────────────────────────
test('computePending + shouldPush (1 lần / 2 phút / truyện)', () => {
  const pending = computePending(['1', '2', '3', '5', 'x.md'], '1-2')
  assert.deepEqual(pending, [[3, 3], [5, 5]])
  assert.equal(shouldPush({ pending: [], lastPushAt: 0, now: T }), false, 'không có gì')
  assert.equal(shouldPush({ pending, lastPushAt: 0, now: T }), true, 'chưa đẩy lần nào')
  assert.equal(shouldPush({ pending, lastPushAt: T - 60_000, now: T }), false, 'mới đẩy 1 phút trước')
  assert.equal(shouldPush({ pending, lastPushAt: T - PUSH_INTERVAL_MS, now: T }), true)
  assert.equal(shouldPush({ pending, lastPushAt: T - 1000, now: T, force: true }), true)
  assert.equal(shouldPull(null, T), true)
  assert.equal(shouldPull({ at: T - 60_000 }, T), false)
  assert.equal(shouldPull({ at: T - SYNC_INTERVAL_MS }, T), true)
})

function makeSync(over = {}) {
  let now = T
  const storage = over.storage || memoryStorage()
  const puts = []
  const fetches = []
  const applied = []
  const deps = {
    storage,
    getIdentity: () => 'user:1',
    isLoggedIn: () => true,
    fetchSync: async (since) => { fetches.push(since); return over.payload || { server_time: '2026-11-30 10:00:00', progress: [], read_chapters: [] } },
    putReadChapters: async (slug, add) => {
      puts.push([slug, add])
      if (over.putError) throw over.putError
      return { ok: true, ranges: over.serverRanges ?? add, count: 0 }
    },
    now: () => now,
    onApplied: info => applied.push(info),
    ...over.deps,
  }
  return { sync: createHistorySync(deps), storage, puts, fetches, applied, tick: ms => { now += ms } }
}

test('createHistorySync: markRead ghi local ngay; flush gom + nhịp 2 phút; không gửi lại phần đã đẩy', async () => {
  const { sync, storage, puts, tick } = makeSync()
  assert.equal(sync.markRead('a', '1'), true)
  assert.equal(sync.markRead('a', '1'), false, 'đã có')
  sync.markRead('a', '2')
  assert.deepEqual(json(storage, 'read_chapters_a'), ['1', '2'])
  assert.deepEqual(await sync.flush('a'), { pushed: '1-2', count: 2 })
  sync.markRead('a', '3')
  assert.deepEqual(await sync.flush('a'), { skipped: 'throttled' }, 'chưa đủ 2 phút')
  tick(PUSH_INTERVAL_MS)
  await sync.flush('a')
  assert.deepEqual(puts, [['a', '1-2'], ['a', '3']], 'lần 2 chỉ gửi phần mới')
  tick(PUSH_INTERVAL_MS)
  assert.deepEqual(await sync.flush('a'), { skipped: 'nothing' })
  assert.equal(readPushedMap(storage, 'user:1').a.r, '1-3')
})

test('createHistorySync: bản dịch phụ ghi khoá riêng, không đẩy; khách không đẩy', async () => {
  const { sync, storage, puts } = makeSync()
  sync.markRead('a', '4', { ban: 'nhom' })
  assert.deepEqual(json(storage, 'hd:readBan:nhom:a'), ['4'])
  assert.equal(storage.getItem('read_chapters_a'), null)
  assert.deepEqual(await sync.flush('a'), { skipped: 'nothing' })
  const guest = makeSync({ deps: { isLoggedIn: () => false } })
  guest.sync.markRead('b', '1')
  assert.deepEqual(await guest.sync.flush('b'), { skipped: 'guest' })
  assert.equal(guest.puts.length + puts.length, 0)
})

test('createHistorySync: 503 → ngừng đẩy trong phiên; 404 → coi như đã đẩy; lỗi mạng → thử lại sau 2 phút', async () => {
  const e503 = makeSync({ putError: Object.assign(new Error('x'), { status: 503 }) })
  e503.sync.markRead('a', '1')
  e503.sync.markRead('b', '1')
  await e503.sync.flushAll()
  assert.equal(e503.puts.length, 1, 'dừng sau 503 đầu tiên')
  assert.equal(e503.sync.isPushDisabled(), true)
  assert.deepEqual(await e503.sync.flush('b', { force: true }), { skipped: 'disabled' })

  const e404 = makeSync({ putError: { response: { status: 404 } } })
  e404.sync.markRead('gone', '1')
  await e404.sync.flush('gone')
  assert.deepEqual(e404.sync.pendingFor('gone'), [], '404 → không gửi mãi')

  const net = makeSync({ putError: new Error('offline') })
  net.sync.markRead('a', '1')
  assert.deepEqual(await net.sync.flush('a'), { error: 'network' })
  assert.deepEqual(net.sync.pendingFor('a'), [[1, 1]], 'vẫn chờ')
  assert.deepEqual(await net.sync.flush('a'), { skipped: 'throttled' })
  net.tick(PUSH_INTERVAL_MS)
  await net.sync.flush('a')
  assert.equal(net.puts.length, 2)
})

test('createHistorySync: PUT trả tập đã hợp (máy khác) → bổ sung vào máy này', async () => {
  const { sync, storage, applied } = makeSync({ serverRanges: '1-5' })
  sync.markRead('a', '2')
  await sync.flush('a')
  assert.deepEqual(json(storage, 'read_chapters_a'), ['2', '1', '3', '4', '5'])
  assert.deepEqual(applied.at(-1).readSlugs, ['a'])
})

test('createHistorySync.pull: since = server_time lần trước, ≤ 1 lần / 10 phút, force bỏ qua nhịp', async () => {
  const payload = {
    server_time: '2026-11-30 10:00:00',
    progress: [{ slug: 'a', chapter: 3, position: '3#p5', type: 'chapter', updated_at: '2026-11-30 09:59:00' }],
    read_chapters: [{ slug: 'a', ranges: '1-2' }],
  }
  const { sync, storage, fetches, applied, tick } = makeSync({ payload })
  const info = await sync.pull()
  assert.deepEqual(info.changedSlugs, ['a'])
  assert.deepEqual(fetches, [null])
  assert.deepEqual(json(storage, syncAtKey('user:1')), { server_time: '2026-11-30 10:00:00', at: T })
  assert.equal(applied.length, 1)
  assert.deepEqual(await sync.pull(), { skipped: 'fresh' })
  tick(SYNC_INTERVAL_MS)
  await sync.pull()
  assert.deepEqual(fetches, [null, '2026-11-30 10:00:00'])
  await sync.pull({ force: true })
  assert.equal(fetches.length, 3)
})

test('createHistorySync.pull: đăng xuất trong lúc chờ → bỏ kết quả', async () => {
  let logged = true
  const { sync, storage } = makeSync({
    deps: {
      isLoggedIn: () => logged,
      fetchSync: async () => { logged = false; return { server_time: 'x', progress: [{ slug: 'a', chapter: 1, updated_at: '2026-11-30 10:00:00' }] } },
    },
  })
  assert.deepEqual(await sync.pull(), { skipped: 'identity-changed' })
  assert.equal(storage.getItem('reading_history_v2'), null)
})

// ── Đăng xuất ──────────────────────────────────────────────────────────────
test('clearAccountLocalData: xoá dữ liệu đọc + hàng đợi của tài khoản, giữ cài đặt/khác tài khoản', () => {
  const s = memoryStorage({
    reading_history_v2: '[]', last_read_novel: 'a', last_read_chapter_a: '1', last_read_time_a: '1',
    read_chapters_a: '["1"]', 'hd:readBan:nhom:a': '["1"]', 'hd:ban:a': 'nhom', readerPos_a: '{}',
    'progressQueue_user:1_a': '{}', 'progressQueue_user:2_a': '{}', 'progressQueue_guest_a': '{}',
    'historySyncAt:user:1': '{}', 'historySyncAt:user:2': '{}', 'hd:rcPushed:user:1': '{}',
    [recentCacheKey('user:1')]: '[]', 'authMerged:1': '1', 'authMerged:2': '1',
    readerSettings: '{}', userToken: 't', userInfo: '{}', oneTapDismissed: '1',
  })
  const cookiesRemoved = []
  const n = clearAccountLocalData(s, {
    identity: 'user:1', userId: 1,
    cookies: { list: () => ['last_read_novel', 'last_read_chapter_a'], remove: x => cookiesRemoved.push(x) },
  })
  assert.equal(n, 13)
  assert.deepEqual([...s._map.keys()].sort(), [
    'authMerged:2', 'historySyncAt:user:2', 'oneTapDismissed', 'progressQueue_guest_a', 'progressQueue_user:2_a',
    'readerSettings', 'userInfo', 'userToken',
  ])
  assert.deepEqual(cookiesRemoved, ['last_read_novel', 'last_read_chapter_a'])
  assert.equal(pushedKey('user:1'), 'hd:rcPushed:user:1')
})

// ── authMerge: chương đã đọc ───────────────────────────────────────────────
test('selectReadChaptersToPush: tối đa 50 truyện, bỏ truyện không có chương dạng số, bỏ trùng', () => {
  const entries = [
    { slug: 'a', ids: ['1', '2', '3', '7'] },
    { slug: 'a', ids: ['9'] },
    { slug: 'b', ids: ['0001_VI.md'] },
    ...Array.from({ length: 60 }, (_, i) => ({ slug: `s${i}`, ids: ['1'] })),
  ]
  const out = selectReadChaptersToPush(entries)
  assert.equal(out.length, 50)
  assert.deepEqual(out[0], { slug: 'a', add: '1-3,7' })
  assert.equal(out.some(o => o.slug === 'b'), false)
})

test('runAuthMerge: đẩy chương đã đọc tuần tự; 503 → dừng phần chương', async () => {
  const storage = memoryStorage()
  const calls = []
  const res = await runAuthMerge(3, {
    storage,
    getLocalHistory: () => [],
    fetchProgress: async () => [],
    putProgress: async () => {},
    getLocalReadChapters: () => [{ slug: 'a', ids: ['1', '2'] }, { slug: 'b', ids: ['5'] }, { slug: 'c', ids: ['1'] }],
    putReadChapters: async (slug, add) => {
      calls.push([slug, add])
      if (slug === 'b') throw { response: { status: 503 } }
      return { ranges: add }
    },
    onReadChaptersPushed: (slug) => calls.push(['ok', slug]),
  })
  assert.deepEqual(calls, [['a', '1-2'], ['ok', 'a'], ['b', '5']])
  assert.deepEqual(res, { pushed: 0, failed: 0, readPushed: 1, readFailed: 1 })
  assert.ok(storage.getItem(mergeFlagKey(3)))
})

// ── historyView ────────────────────────────────────────────────────────────
test('serverItemToCard + readProgress: không bịa số liệu', () => {
  const local = new Map([['a', { slug: 'a', chapter: '12', title: 'Tên local', cover_url: 'l.jpg', ban: 'nhom' }]])
  const card = serverItemToCard({
    slug: 'a', chapter: 12, position: '12#p4', type: 'chapter', updated_at: '2026-11-30 10:00:00',
    chapters_read: 10, chapter_count: 120, finished: false, finished_at: null,
    title: 'a', title_is_slug: true, cover_url: '', author: 'Tác giả', novel_status: 'ongoing',
  }, local)
  assert.equal(card.chapter, '12')
  assert.equal(card.paragraph, 4)
  assert.equal(card.ban, 'nhom')
  assert.equal(card.novel.title, 'Tên local', 'server chưa có tên thật → dùng tên local')
  assert.equal(card.novel.cover_url, 'l.jpg')
  assert.equal(card.timestamp, T)
  assert.deepEqual(readProgress(card.chaptersRead, card.chapterCount), { read: 10, total: 120, percent: 8 })
  assert.equal(readProgress(10, 0), null, 'không có tổng số chương → không hiện')
  assert.equal(readProgress(10, 50, { unavailable: true }), null)
  assert.equal(readProgress(80, 50).read, 50, 'không vượt tổng')
  assert.equal(serverItemToCard({ slug: 'e', type: 'epub', chapter: null }).chapter, 'EPUB')
  assert.equal(serverItemToCard(null), null)
})

test('filterCards tìm không dấu theo tên/slug/tác giả; chapterLabel', () => {
  const cards = [
    { slug: 'tien-nghich', novel: { title: 'Tiên Nghịch', author: 'Nhĩ Căn' } },
    { slug: 'dau-pha', novel: { title: 'Đấu Phá Thương Khung', author: 'Thiên Tàm' } },
  ]
  assert.deepEqual(filterCards(cards, 'tien nghich').map(c => c.slug), ['tien-nghich'])
  assert.deepEqual(filterCards(cards, 'DAU').map(c => c.slug), ['dau-pha'])
  assert.deepEqual(filterCards(cards, 'nhi can').map(c => c.slug), ['tien-nghich'])
  assert.equal(filterCards(cards, '  ').length, 2)
  assert.equal(foldVietnamese('Đường Đi'), 'duong di')
  assert.equal(chapterLabel('12'), 'Chương 12')
  assert.equal(chapterLabel('EPUB'), 'File EPUB')
  assert.equal(chapterLabel('loi-tac-gia.md', x => x.replace('.md', '')), 'loi-tac-gia')
})

// ══ Sửa theo review 2026-11-30 ═════════════════════════════════════════════

// ── [1] Tập bẩn theo danh tính + chủ dữ liệu đọc ─────────────────────────────
test('markRead ghi tập bẩn hd:rcDirty:<identity> (chỉ khi đăng nhập, chỉ bản mặc định, chỉ chương số)', () => {
  const { sync, storage } = makeSync()
  sync.markRead('a', '3')
  sync.markRead('a', '4')
  sync.markRead('a', '0005_VI.md')
  sync.markRead('a', '9', { ban: 'nhom' })
  assert.equal(dirtyKey('user:1'), 'hd:rcDirty:user:1')
  assert.deepEqual(readDirtyMap(storage, 'user:1'), { a: '3-4' })
  assert.equal(storage.getItem('hd:readOwner'), 'user:1')
  const guest = makeSync({ deps: { isLoggedIn: () => false, getIdentity: () => 'guest' } })
  guest.sync.markRead('b', '1')
  assert.equal(guest.storage.getItem(dirtyKey('guest')), null, 'khách không có tập bẩn — gộp chỉ do authMerge')
  assert.equal(guest.storage.getItem('hd:readOwner'), 'guest')
})

test('flush/flushAll CHỈ đẩy tập bẩn của đúng danh tính: ✓ của A / của khách trên máy dùng chung không lọt sang B', async () => {
  const storage = memoryStorage()
  let who = 'user:A'
  const { sync, puts } = makeSync({ storage, deps: { getIdentity: () => who } })
  sync.markRead('a', '1')
  sync.markRead('a', '2')
  sync.markRead('shared', '7')
  // Dữ liệu khách cũ (không qua markRead khi đăng nhập) → không bao giờ bị flush đẩy.
  storage.setItem('read_chapters_guestonly', JSON.stringify(['1', '2', '3']))
  // A đăng xuất (giữ lịch sử, chưa kịp đẩy) → B đăng nhập cùng máy.
  who = 'user:B'
  assert.deepEqual(sync.pendingSlugs(), [], 'B chưa đánh dấu gì')
  assert.deepEqual(await sync.flushAll({ force: true }), [])
  assert.deepEqual(await sync.flush('a', { force: true }), { skipped: 'nothing' })
  // B đọc chương 8 của truyện chung → chỉ đẩy "8", không kèm "7" của A.
  sync.markRead('shared', '8')
  await sync.flushAll({ force: true })
  assert.deepEqual(puts, [['shared', '8']])
  assert.deepEqual(readDirtyMap(storage, 'user:B'), {}, 'đẩy xong → gỡ khỏi tập bẩn')
  assert.deepEqual(readDirtyMap(storage, 'user:A'), { a: '1-2', shared: '7' }, 'phần của A còn nguyên cho A')
  // A đăng nhập lại → đẩy đúng phần của A.
  who = 'user:A'
  await sync.flushAll({ force: true })
  assert.deepEqual(puts.slice(1).sort(), [['a', '1-2'], ['shared', '7']])
  assert.equal(puts.some(([slug]) => slug === 'guestonly'), false)
})

test('chủ dữ liệu đọc: claim không cướp của tài khoản khác; needsOwnerDecision; suy từ authMerged cũ', () => {
  const s = memoryStorage()
  assert.equal(getReadOwner(s), null)
  assert.equal(needsOwnerDecision(s, 'user:B'), false, 'máy trống')
  s.setItem('read_chapters_a', '["1"]')
  assert.equal(claimReadOwner(s, 'guest'), true)
  assert.equal(needsOwnerDecision(s, 'user:B'), false, 'dữ liệu khách → authMerge gộp như cũ')
  assert.equal(claimReadOwner(s, 'user:A'), true, 'tài khoản nhận dữ liệu khách')
  assert.equal(claimReadOwner(s, 'guest'), false)
  assert.equal(claimReadOwner(s, 'user:B'), false, 'không cướp của A')
  assert.equal(getReadOwner(s), 'user:A')
  assert.equal(needsOwnerDecision(s, 'user:B'), true)
  assert.equal(needsOwnerDecision(s, 'user:A'), false)
  // Dữ liệu cũ chưa có hd:readOwner: suy từ cờ authMerged mới nhất.
  const legacy = memoryStorage({ reading_history_v2: JSON.stringify([{ slug: 'x', chapter: '1' }]), 'authMerged:7': String(T), 'authMerged:3': String(T - 1) })
  assert.equal(getReadOwner(legacy), 'user:7')
  assert.equal(needsOwnerDecision(legacy, 'user:3'), true)
  assert.equal(needsOwnerDecision(memoryStorage({ 'authMerged:7': '1' }), 'user:3'), false, 'không còn dữ liệu đọc → không hỏi')
})

test('resolveOwnerDecision: Xoá → sạch dữ liệu đọc + hàng đợi của chủ cũ; Gộp → gỡ cờ authMerged để authMerge chạy lại', () => {
  const base = () => memoryStorage({
    'hd:readOwner': 'user:A', reading_history_v2: '[{"slug":"a","chapter":"2"}]', last_read_chapter_a: '2',
    read_chapters_a: '["1","2"]', readerPos_a: '{}', 'hd:rcDirty:user:A': '{"a":"2"}', 'progressQueue_user:A_a': '{}',
    'authMerged:A': '1', 'authMerged:B': '1', readerSettings: '{}',
  })
  const s = base()
  resolveOwnerDecision(s, { identity: 'user:B', userId: 'B', choice: 'clear' })
  assert.deepEqual([...s._map.keys()].sort(), ['authMerged:B', 'hd:readOwner', 'readerSettings'])
  assert.equal(s.getItem('hd:readOwner'), 'user:B')
  const m = base()
  resolveOwnerDecision(m, { identity: 'user:B', userId: 'B', choice: 'merge' })
  assert.equal(m.getItem('authMerged:B'), null)
  assert.equal(m.getItem('read_chapters_a'), '["1","2"]')
  assert.equal(m.getItem('hd:readOwner'), 'user:B')
  assert.equal(resolveOwnerDecision(base(), { identity: 'user:B', choice: 'later' }), false)
})

test('Owner khác + Xoá → runAuthMerge của B không đẩy ✓/lịch sử của A', async () => {
  const s = memoryStorage({ 'hd:readOwner': 'user:A', read_chapters_a: '["1","2"]', reading_history_v2: '[{"slug":"a","chapter":"2","timestamp":1}]' })
  assert.equal(needsOwnerDecision(s, 'user:B'), true)
  resolveOwnerDecision(s, { identity: 'user:B', userId: 'B', choice: 'clear' })
  const puts = []
  await runAuthMerge('B', {
    storage: s,
    getLocalHistory: () => JSON.parse(s.getItem('reading_history_v2') || '[]'),
    fetchProgress: async () => [],
    putProgress: async (slug) => puts.push(['p', slug]),
    getLocalReadChapters: () => (s.getItem('read_chapters_a') ? [{ slug: 'a', ids: JSON.parse(s.getItem('read_chapters_a')) }] : []),
    putReadChapters: async (slug, add) => { puts.push(['rc', slug, add]); return {} },
  })
  assert.deepEqual(puts, [])
})

// ── [2] pagehide: bắn song song ───────────────────────────────────────────
test('flushBurst: phát ĐỒNG THỜI ≤ 5 PUT (không chờ nhau), tổng body < giới hạn, phần còn lại để sau', async () => {
  const pending = []
  const puts = []
  const { sync, storage } = makeSync({
    deps: {
      putReadChapters: (slug, add) => {
        puts.push([slug, add])
        return new Promise(resolve => pending.push(() => resolve({ ok: true })))
      },
    },
  })
  for (let i = 0; i < 7; i++) sync.markRead(`s${i}`, '1')
  const done = sync.flushBurst({ force: true })
  assert.equal(puts.length, 5, '5 PUT phát ngay trong lời gọi, chưa cái nào xong')
  pending.forEach(f => f())
  const res = await done
  assert.equal(res.length, 5)
  assert.equal(Object.keys(readDirtyMap(storage, 'user:1')).length, 2, '2 truyện còn lại để lần sau')
  // Giới hạn byte: mỗi body ~"1" + 16 → 40 byte chỉ đủ 2 PUT.
  const b = makeSync()
  for (let i = 0; i < 4; i++) b.sync.markRead(`t${i}`, '1')
  await b.sync.flushBurst({ force: true, maxBytes: 40 })
  assert.equal(b.puts.length, 2)
})

// ── [3] Quy tắc đoạn khi lệch giờ máy ─────────────────────────────────────
test('mergeServerProgress cùng chương: server chỉ thắng ĐOẠN khi client_updated_at > paragraph_at local', () => {
  const local = [{ slug: 'a', chapter: '5', title: 'A', timestamp: T - 60_000, paragraph: 40, paragraph_at: T, ban: 'nhom' }]
  // updated_at server rất mới (máy kia gửi trễ) nhưng client_updated_at cũ hơn đoạn local → giữ 40.
  let r = mergeServerProgress(local, [{ slug: 'a', chapter: 5, position: '5#p10', updated_at: '2026-11-30 12:00:00', client_updated_at: T - 1 }])
  assert.equal(r.changed.length, 0)
  assert.equal(r.list[0].paragraph, 40)
  // client_updated_at mới hơn → nhận đoạn server, giữ ban, paragraph_at = client_updated_at.
  r = mergeServerProgress(local, [{ slug: 'a', chapter: 5, position: '5#p55', updated_at: '2026-11-30 09:00:00', client_updated_at: T + 5 }])
  assert.equal(r.changed.length, 1)
  assert.equal(r.list[0].paragraph, 55)
  assert.equal(r.list[0].paragraph_at, T + 5)
  assert.equal(r.list[0].ban, 'nhom')
  assert.equal(r.list[0].timestamp, T - 60_000, 'không đẩy mốc local lùi/tiến theo updated_at cũ')
  // Local chưa có đoạn → nhận đoạn server.
  r = mergeServerProgress([{ slug: 'a', chapter: '5', timestamp: T }], [{ slug: 'a', chapter: 5, position: '5#p3', updated_at: '2026-11-30 09:00:00' }])
  assert.equal(r.list[0].paragraph, 3)
  // Không có client_updated_at (client cũ) mà local đã có đoạn → giữ local.
  r = mergeServerProgress(local, [{ slug: 'a', chapter: 5, position: '5#p1', updated_at: '2030-01-01 00:00:00' }])
  assert.equal(r.changed.length, 0)
})

test('applySyncPayload (kéo sync / danh sách /user/history) cũng không lùi đoạn', () => {
  const s = memoryStorage({
    reading_history_v2: JSON.stringify([{ slug: 'a', chapter: '5', timestamp: T - 1000, paragraph: 40, paragraph_at: T }]),
    last_read_chapter_a: '5',
  })
  const info = applySyncPayload(s, { progress: [{ slug: 'a', chapter: 5, position: '5#p2', type: 'chapter', updated_at: '2026-11-30 11:00:00', client_updated_at: T - 30_000 }] }, { identity: 'user:1' })
  assert.deepEqual(info.changedSlugs, [])
  assert.equal(json(s, 'reading_history_v2')[0].paragraph, 40)
})

// ── [4] Bia mộ purge + has_more ───────────────────────────────────────────
test('bia mộ (hidden + position null) → xoá lịch sử, ✓, ✓ bản dịch phụ, vị trí cuộn, đã đẩy/bẩn; hidden thường chỉ bỏ khỏi lịch sử', () => {
  assert.equal(isTombstone({ hidden: true, position: null }), true)
  assert.equal(isTombstone({ hidden: true, position: '3#p1' }), false)
  assert.equal(isTombstone({ hidden: false, position: null }), false)
  const s = memoryStorage({
    reading_history_v2: JSON.stringify([{ slug: 'p', chapter: '3', timestamp: 1 }, { slug: 'h', chapter: '2', timestamp: 1 }, { slug: 'k', chapter: '1', timestamp: 1 }]),
    last_read_chapter_p: '3', last_read_chapter_h: '2', last_read_novel: 'p',
    read_chapters_p: '["1","2","3"]', read_chapters_h: '["1","2"]', 'hd:readBan:nhom:p': '["1"]', 'hd:readBan:nhom:pp': '["1"]',
    readerPos_p: '{}', readerPos_h: '{}', 'hd:ban:p': 'nhom',
    'hd:rcPushed:user:1': JSON.stringify({ p: { r: '1-3', at: 1 }, h: { r: '1-2', at: 1 } }),
    'hd:rcDirty:user:1': JSON.stringify({ p: '3', h: '2' }),
  })
  const info = applySyncPayload(s, {
    progress: [
      { slug: 'p', chapter: 3, position: null, type: 'chapter', updated_at: '2026-11-30 10:00:00', hidden: true },
      { slug: 'h', chapter: 2, position: '2#p4', type: 'chapter', updated_at: '2026-11-30 10:00:00', hidden: true },
    ],
  }, { identity: 'user:1' })
  assert.deepEqual(info.purgedSlugs, ['p'])
  assert.deepEqual(info.removedSlugs.sort(), ['h', 'p'])
  assert.deepEqual(json(s, 'reading_history_v2').map(e => e.slug), ['k'])
  for (const k of ['read_chapters_p', 'hd:readBan:nhom:p', 'readerPos_p', 'hd:ban:p', 'last_read_chapter_p', 'last_read_novel']) {
    assert.equal(s.getItem(k), null, k)
  }
  assert.equal(s.getItem('hd:readBan:nhom:pp'), '["1"]', 'truyện khác có slug trùng tiền tố còn nguyên')
  assert.equal(s.getItem('read_chapters_h'), '["1","2"]', 'ẩn thường: giữ ✓')
  assert.equal(s.getItem('readerPos_h'), '{}')
  assert.deepEqual(Object.keys(readPushedMap(s, 'user:1')), ['h'])
  assert.deepEqual(readDirtyMap(s, 'user:1'), { h: '2' })
})

test('bia mộ rồi đẩy: ✓ cũ không bị đẩy lên lại', async () => {
  const payload = { server_time: '2026-11-30 10:00:00', has_more: false, progress: [{ slug: 'p', chapter: 3, position: null, hidden: true, updated_at: '2026-11-30 10:00:00' }], read_chapters: [] }
  const { sync, storage, puts } = makeSync({ payload })
  sync.markRead('p', '1')
  sync.markRead('p', '2')
  await sync.pull({ force: true })
  assert.equal(storage.getItem('read_chapters_p'), null)
  assert.deepEqual(await sync.flushAll({ force: true }), [])
  assert.equal(puts.length, 0)
})

test('purgeSlugLocalData dùng cho nút "Xoá hẳn khỏi tài khoản"', () => {
  const s = memoryStorage({ reading_history_v2: '[{"slug":"a"}]', read_chapters_a: '["1"]', readerPos_a: '{}', 'hd:rcDirty:user:1': '{"a":"1"}' })
  purgeSlugLocalData(s, 'a', { identity: 'user:1' })
  assert.deepEqual([...s._map.keys()], ['reading_history_v2'])
  assert.equal(s.getItem('reading_history_v2'), '[]')
})

test('pull: has_more → kéo tiếp với since = server_time; chỉ lưu historySyncAt khi has_more=false', async () => {
  const pages = [
    { server_time: '2026-11-30 09:00:00', has_more: true, progress: [{ slug: 'a', chapter: 1, position: '1', updated_at: '2026-11-30 08:00:00' }], read_chapters: [] },
    { server_time: '2026-11-30 09:30:00', has_more: true, progress: [{ slug: 'b', chapter: 1, position: '1', updated_at: '2026-11-30 09:00:00' }], read_chapters: [] },
    { server_time: '2026-11-30 10:00:00', has_more: false, progress: [], read_chapters: [{ slug: 'b', ranges: '1-2' }] },
  ]
  const fetches = []
  const { sync, storage } = makeSync({
    deps: {
      fetchSync: async (since) => {
        fetches.push(since)
        // Trước vòng cuối, mốc chưa được lưu.
        if (fetches.length === 3) assert.equal(storage.getItem(syncAtKey('user:1')), null)
        return pages[fetches.length - 1]
      },
    },
  })
  const info = await sync.pull()
  assert.deepEqual(fetches, [null, '2026-11-30 09:00:00', '2026-11-30 09:30:00'])
  assert.equal(info.complete, true)
  assert.deepEqual(info.changedSlugs.sort(), ['a', 'b'])
  assert.deepEqual(info.readSlugs, ['b'])
  assert.equal(json(storage, syncAtKey('user:1')).server_time, '2026-11-30 10:00:00')
})

test('pull: quá PULL_MAX_ROUNDS vòng → không lưu mốc, lần sau đi tiếp từ con trỏ; mốc không tiến → dừng', async () => {
  let n = 0
  const fetches = []
  const { sync, storage } = makeSync({
    deps: {
      fetchSync: async (since) => {
        fetches.push(since)
        n += 1
        return { server_time: `2026-11-30 10:${String(n).padStart(2, '0')}:00`, has_more: n < 13, progress: [], read_chapters: [] }
      },
    },
  })
  const first = await sync.pull()
  assert.equal(PULL_MAX_ROUNDS, 10)
  assert.equal(first.rounds, 10)
  assert.equal(first.complete, false)
  assert.equal(storage.getItem(syncAtKey('user:1')), null, 'chưa kéo hết → chưa lưu mốc')
  const second = await sync.pull() // không bị nhịp 10 phút chặn vì còn dở
  assert.equal(second.complete, true)
  assert.equal(fetches[10], '2026-11-30 10:10:00', 'đi tiếp từ con trỏ vòng trước')
  assert.equal(json(storage, syncAtKey('user:1')).server_time, '2026-11-30 10:13:00')

  const stuck = makeSync({ deps: { fetchSync: async () => ({ server_time: '2026-11-30 10:00:00', has_more: true, progress: [] }) } })
  stuck.storage.setItem(syncAtKey('user:1'), JSON.stringify({ server_time: '2026-11-30 10:00:00', at: 0 }))
  const r = await stuck.sync.pull()
  assert.equal(r.rounds, 1, 'server_time == since → dừng ngay')
})
