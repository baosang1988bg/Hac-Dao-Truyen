import test from 'node:test'
import assert from 'node:assert/strict'
import {
  isTrackingAllowed, isAllowedHost, isAutomatedClient, sanitizeParams, pageTypeOf, parseNovelHref, isAdminPath,
  classifyViewport, classifyChapterExit, extractReferrerHost, isSuspicious404Path,
  createChapterTracker, createHumanVerifier, createSessionEngagementTracker, bumpCompletedCount, trackEvent,
  COMPLETE_MIN_ACTIVE_MS, HUMAN_MIN_STAY_MS,
} from '../src/utils/analytics.js'

test('isTrackingAllowed: DNT / GPC / opt-out / bot / non-prod host đều chặn đo', () => {
  assert.equal(isTrackingAllowed({}), true)
  assert.equal(isTrackingAllowed({ doNotTrack: '1' }), false)
  assert.equal(isTrackingAllowed({ doNotTrack: 'unspecified' }), true)
  assert.equal(isTrackingAllowed({ globalPrivacyControl: true }), false)
  assert.equal(isTrackingAllowed({ optOut: true }), false)
  assert.equal(isTrackingAllowed({ hostname: 'hacdaotruyen.com' }), true)
  assert.equal(isTrackingAllowed({ hostname: 'www.hacdaotruyen.com' }), true)
  assert.equal(isTrackingAllowed({ hostname: 'localhost' }), false)
  assert.equal(isTrackingAllowed({ hostname: '127.0.0.1' }), false)
  assert.equal(isTrackingAllowed({ hostname: 'nguyenbaosang1998.workers.dev' }), false)
  assert.equal(isTrackingAllowed({ hostname: '127.0.0.1', debugMode: true }), true)
  assert.equal(isTrackingAllowed({ hostname: 'hacdaotruyen.com', webdriver: true }), false)
  assert.equal(isTrackingAllowed({ hostname: 'hacdaotruyen.com', userAgent: 'Mozilla/5.0 HeadlessChrome/120' }), false)
  assert.equal(isTrackingAllowed({ hostname: 'hacdaotruyen.com', userAgent: 'Googlebot/2.1' }), false)
  assert.equal(isTrackingAllowed({ hostname: 'hacdaotruyen.com', webdriver: true, debugMode: true }), true)
  // DNT/opt-out vẫn chặn ngay cả khi debugMode=true
  assert.equal(isTrackingAllowed({ hostname: '127.0.0.1', debugMode: true, doNotTrack: '1' }), false)
})

test('isAllowedHost và isAutomatedClient nhận diện chính xác', () => {
  assert.equal(isAllowedHost('HACDAOTRUYEN.COM'), true)
  assert.equal(isAllowedHost(''), false)
  assert.equal(isAllowedHost('preview.workers.dev'), false)
  assert.equal(isAutomatedClient({ webdriver: true }), true)
  assert.equal(isAutomatedClient({ userAgent: 'Mozilla/5.0 (compatible; GPTBot/1.0)' }), true)
  assert.equal(isAutomatedClient({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1' }), false)
})

test('sanitizeParams: bỏ rỗng/NaN/object, boolean → yes/no, cắt chuỗi 100 ký tự', () => {
  const out = sanitizeParams({
    a: undefined, b: null, c: NaN, d: { x: 1 }, e: true, f: false, g: 'x'.repeat(150), h: 3,
  })
  assert.deepEqual(Object.keys(out), ['e', 'f', 'g', 'h'])
  assert.equal(out.e, 'yes')
  assert.equal(out.f, 'no')
  assert.equal(out.g.length, 100)
  const many = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`p${i}`, i]))
  assert.equal(Object.keys(sanitizeParams(many)).length, 25)
})

test('pageTypeOf gộp URL theo loại trang (gồm cả lịch sử, tác giả, chờ dịch, bảo mật)', () => {
  assert.equal(pageTypeOf('/'), 'home')
  assert.equal(pageTypeOf('/novel/abc'), 'novel')
  assert.equal(pageTypeOf('/novel/abc/read/12'), 'reader')
  assert.equal(pageTypeOf('/novel/abc/epub-reader'), 'epub_reader')
  assert.equal(pageTypeOf('/library?x=1'), 'library')
  assert.equal(pageTypeOf('/lich-su'), 'history')
  assert.equal(pageTypeOf('/cap-nhat'), 'updates')
  assert.equal(pageTypeOf('/the-loai/tien-hiep'), 'genre')
  assert.equal(pageTypeOf('/tac-gia/thien-tam-tho-dau'), 'author')
  assert.equal(pageTypeOf('/cho-dich'), 'waiting_queue')
  assert.equal(pageTypeOf('/chinh-sach-bao-mat'), 'privacy')
  assert.equal(pageTypeOf('/ban-quyen'), 'copyright')
  assert.equal(pageTypeOf('/phan-hoi'), 'feedback')
  assert.equal(pageTypeOf('/khac'), 'other')
})

test('classifyViewport, classifyChapterExit, extractReferrerHost, isSuspicious404Path', () => {
  assert.equal(classifyViewport(390), 'mobile')
  assert.equal(classifyViewport(768), 'tablet')
  assert.equal(classifyViewport(1440), 'desktop')
  assert.equal(classifyViewport(0), 'unknown')

  assert.equal(classifyChapterExit({ maxPercent: 10, readTimeSec: 2 }), 'bounce_under_5s')
  assert.equal(classifyChapterExit({ maxPercent: 15, readTimeSec: 20 }), 'early_exit')
  assert.equal(classifyChapterExit({ maxPercent: 85, readTimeSec: 10 }), 'fast_skim')
  assert.equal(classifyChapterExit({ maxPercent: 60, readTimeSec: 45 }), 'partial_read')

  assert.equal(extractReferrerHost('https://www.google.com/search?q=truyen', 'https://hacdaotruyen.com'), 'www.google.com')
  assert.equal(extractReferrerHost('https://hacdaotruyen.com/novel/a', 'https://hacdaotruyen.com'), undefined)
  assert.equal(extractReferrerHost('', 'https://hacdaotruyen.com'), undefined)

  assert.equal(isSuspicious404Path('/wp-admin/install.php'), true)
  assert.equal(isSuspicious404Path('/.env'), true)
  assert.equal(isSuspicious404Path('/novel/truyen-khong-ton-tai'), false)
})

test('parseNovelHref nhận diện truyện / chương / EPUB', () => {
  assert.deepEqual(parseNovelHref('/novel/xich-tam'), { content_type: 'novel', novel_slug: 'xich-tam', chapter_number: undefined })
  assert.deepEqual(parseNovelHref('/novel/xich-tam/read/42'), { content_type: 'chapter', novel_slug: 'xich-tam', chapter_number: 42 })
  assert.equal(parseNovelHref('/novel/xich-tam/read/note_1').chapter_number, undefined)
  assert.equal(parseNovelHref('/novel/xich-tam/epub-reader').content_type, 'epub')
  assert.equal(parseNovelHref('/account'), null)
})

test('isAdminPath', () => {
  assert.equal(isAdminPath('/basaadmin'), true)
  assert.equal(isAdminPath('/basaadmin/login'), true)
  assert.equal(isAdminPath('/basaadmin/novels'), true)
  assert.equal(isAdminPath('/admin/novels'), true)
  assert.equal(isAdminPath('/login'), true)
  assert.equal(isAdminPath('/novel/x'), false)
})

test('trackEvent an toàn ngoài trình duyệt (không ném lỗi, trả false)', () => {
  assert.equal(trackEvent('x', { a: 1 }), false)
})

function fakeClock() {
  let t = 0
  return { now: () => t, advance: (ms) => { t += ms } }
}

test('chapter tracker: start, mốc 25/50/75 mỗi mốc 1 lần', () => {
  const clock = fakeClock()
  const events = []
  const tr = createChapterTracker({ base: { novel_slug: 's' }, emit: (n, p) => events.push([n, p]), now: clock.now })
  tr.progress(0.3) // trước start → bỏ qua
  assert.equal(events.length, 0)
  tr.start()
  tr.start() // idempotent
  tr.progress(0.3)
  tr.progress(0.2) // lùi lại không bắn lại
  tr.progress(0.8)
  const names = events.map(([n, p]) => (p.percent ? `${n}:${p.percent}` : n))
  assert.deepEqual(names, ['chapter_start', 'chapter_progress:25', 'chapter_progress:50', 'chapter_progress:75'])
})

test('chapter tracker: lướt nhanh tới cuối KHÔNG tính hoàn thành; đủ thời gian thì tính 1 lần', () => {
  const clock = fakeClock()
  const events = []
  let completes = 0
  const tr = createChapterTracker({ emit: (n, p) => events.push([n, p]), now: clock.now, onComplete: () => { completes += 1 } })
  tr.start()
  clock.advance(3000)
  tr.progress(1)
  assert.equal(events.filter(([n]) => n === 'chapter_complete').length, 0)
  clock.advance(COMPLETE_MIN_ACTIVE_MS)
  tr.tick()
  tr.tick()
  const done = events.filter(([n]) => n === 'chapter_complete')
  assert.equal(done.length, 1)
  assert.equal(done[0][1].read_time_sec, 18)
  assert.equal(completes, 1)
  assert.equal(tr.end().completed, true)
})

test('chapter tracker: thời gian tab ẩn không được tính', () => {
  const clock = fakeClock()
  const events = []
  const tr = createChapterTracker({ emit: (n, p) => events.push([n, p]), now: clock.now })
  tr.start()
  clock.advance(5000)
  tr.setVisible(false)
  clock.advance(60_000) // bỏ tab đi làm việc khác
  tr.progress(0.95)
  assert.equal(events.some(([n]) => n === 'chapter_complete'), false)
  tr.setVisible(true)
  clock.advance(10_000)
  const summary = tr.end()
  assert.equal(summary.readTimeSec, 15)
  assert.equal(summary.completed, true)
  assert.equal(summary.maxPercent, 95)
})

test('bumpCompletedCount trả mốc đúng lúc đạt', () => {
  const store = new Map()
  const storage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) }
  const results = Array.from({ length: 5 }, () => bumpCompletedCount(storage))
  assert.deepEqual(results.map(r => r.milestone), [1, null, 3, null, 5])
  assert.equal(results[4].count, 5)
})

function fakeStorage() {
  const map = new Map()
  return { getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)) }
}

test('createHumanVerifier: đòi hỏi tương tác thật + ở lại tab hiển thị ≥ 3s, chỉ bắn 1 lần/phiên', () => {
  const clock = fakeClock()
  const events = []
  let verifiedCb = 0
  const storage = fakeStorage()
  const v = createHumanVerifier({
    emit: (n, p) => events.push([n, p]),
    onVerified: () => { verifiedCb += 1 },
    now: clock.now,
    storage,
    getContext: () => ({ entry_page_type: 'home', viewport_bucket: 'mobile' }),
  })
  v.start(true)
  // Ở lại 10s nhưng KHÔNG tương tác → chưa xác thực
  clock.advance(10_000)
  v.tick()
  assert.equal(events.length, 0)
  assert.equal(v.isVerified(), false)

  // Tương tác thật → xác thực ngay, chỉ bắn 1 lần
  assert.equal(v.recordInteraction('touch'), true)
  assert.equal(v.recordInteraction('scroll'), false)
  assert.equal(events.length, 1)
  assert.equal(events[0][0], 'human_verified')
  assert.equal(events[0][1].trigger, 'touch')
  assert.equal(events[0][1].time_to_engage_sec, 10)
  assert.equal(events[0][1].entry_page_type, 'home')
  assert.equal(verifiedCb, 1)

  // F5 trong cùng phiên (dùng lại storage) → không bắn lại
  const v2 = createHumanVerifier({ emit: (n, p) => events.push([n, p]), now: clock.now, storage })
  v2.start(true)
  clock.advance(5000)
  v2.recordInteraction('pointer')
  assert.equal(events.length, 1)
  assert.equal(v2.isVerified(), true)
})

test('createHumanVerifier: tương tác sớm phải đợi đủ minStayMs và không tính thời gian tab ẩn', () => {
  const clock = fakeClock()
  const events = []
  const v = createHumanVerifier({ emit: (n, p) => events.push([n, p]), now: clock.now })
  v.start(true)
  clock.advance(1000)
  assert.equal(v.recordInteraction('pointer'), false)
  v.setVisible(false)
  clock.advance(20_000) // tab ẩn không được tính
  v.tick()
  assert.equal(events.length, 0)
  v.setVisible(true)
  clock.advance(HUMAN_MIN_STAY_MS - 1000)
  assert.equal(v.tick(), true)
  assert.equal(events.length, 1)
  assert.equal(events[0][1].trigger, 'pointer')
  assert.equal(events[0][1].time_to_engage_sec, 3)
})

test('createSessionEngagementTracker: bắn mốc 15/60/180/600s đúng 1 lần và tạm dừng khi ẩn tab', () => {
  const clock = fakeClock()
  const events = []
  const storage = fakeStorage()
  const tr = createSessionEngagementTracker({
    emit: (n, p) => events.push([n, p]),
    now: clock.now,
    storage,
    getContext: () => ({ page_type: 'reader', pages_viewed: 2 }),
  })
  tr.start(true)
  clock.advance(14_000)
  tr.tick()
  assert.equal(events.length, 0)

  clock.advance(2_000) // 16s
  tr.tick()
  assert.deepEqual(events.map(([, p]) => p.engaged_sec), [15])

  tr.setVisible(false)
  clock.advance(120_000) // tab ẩn không cộng
  tr.tick()
  assert.equal(events.length, 1)

  tr.setVisible(true)
  clock.advance(600_000) // vượt cả 60, 180, 600
  tr.tick()
  assert.deepEqual(events.map(([, p]) => p.engaged_sec), [15, 60, 180, 600])
  assert.equal(tr.isDone(), true)

  // Khởi tạo lại trong cùng phiên → không bắn lại mốc đã gửi
  const tr2 = createSessionEngagementTracker({ emit: (n, p) => events.push([n, p]), now: clock.now, storage })
  tr2.start(true)
  clock.advance(700_000)
  tr2.tick()
  assert.equal(events.length, 4)
})
