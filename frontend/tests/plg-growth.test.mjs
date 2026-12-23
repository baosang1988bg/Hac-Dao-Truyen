import test from 'node:test'
import assert from 'node:assert/strict'
import { sanitizeQuoteText, wrapCanvasLines, pickQuoteFontSize } from '../src/utils/quoteCard.js'
import { shouldShowPwaPrompt, isIosSafari, PWA_DISMISS_COOLDOWN_MS } from '../src/utils/pwaInstall.js'

test('quoteCard: sanitizeQuoteText chuẩn hoá khoảng trắng và cắt gọn theo ranh giới từ', () => {
  assert.equal(sanitizeQuoteText('  Một   câu   hay\n\n\nDòng hai  '), 'Một câu hay\n\nDòng hai')
  const longText = 'Thiên địa bất nhân, lấy vạn vật làm chó rơm. '.repeat(20)
  const out = sanitizeQuoteText(longText, 120)
  assert.ok(out.length <= 121)
  assert.ok(out.endsWith('…'))
})

test('quoteCard: wrapCanvasLines ngắt dòng theo chiều rộng và thêm dấu … khi vượt maxLines', () => {
  const fakeCtx = { measureText: (s) => ({ width: s.length * 10 }) }
  const lines = wrapCanvasLines(fakeCtx, 'Một hai ba bốn năm sáu bảy tám chín mười', 120, 2)
  assert.equal(lines.length, 2)
  assert.ok(lines[1].endsWith('…'))
  assert.ok(pickQuoteFontSize(50, 'story') > pickQuoteFontSize(350, 'square'))
})

test('pwaInstall: chỉ mời cài sau >= 3 chương, không hiện khi standalone hoặc đang cooldown', () => {
  const now = 1_800_000_000_000
  assert.equal(shouldShowPwaPrompt({ completedChapters: 2, isStandalone: false, hasDeferredPrompt: true, isIos: false, now }), null)
  assert.equal(shouldShowPwaPrompt({ completedChapters: 3, isStandalone: true, hasDeferredPrompt: true, isIos: false, now }), null)
  assert.equal(shouldShowPwaPrompt({ completedChapters: 3, isStandalone: false, hasDeferredPrompt: true, isIos: false, now }), 'native')
  assert.equal(shouldShowPwaPrompt({ completedChapters: 5, isStandalone: false, hasDeferredPrompt: false, isIos: true, now }), 'ios')
  assert.equal(shouldShowPwaPrompt({
    completedChapters: 5, isStandalone: false, hasDeferredPrompt: true, isIos: false,
    dismissedAt: now - 1000, now,
  }), null)
  assert.equal(shouldShowPwaPrompt({
    completedChapters: 5, isStandalone: false, hasDeferredPrompt: true, isIos: false,
    dismissedAt: now - PWA_DISMISS_COOLDOWN_MS - 1000, now,
  }), 'native')
  assert.equal(isIosSafari('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'), true)
  assert.equal(isIosSafari('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/120.0 Mobile/15E148 Safari/604.1'), false)
})
