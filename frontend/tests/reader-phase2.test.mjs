import test from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeHex, contrastRatio, readableCombo, bestReadableFg, customThemeStyle,
} from '../src/utils/contrast.js'
import { sanitizeSettings, DEFAULT_SETTINGS, THEMES } from '../src/utils/readerSettingsSchema.js'
import { syncableReaderSettings, applyRemoteReaderSettings } from '../src/utils/userPrefsSync.js'

test('contrast: normalizeHex xử lý dạng 3 & 6 ký tự và từ chối chuỗi sai', () => {
  assert.equal(normalizeHex('#FFF'), '#ffffff')
  assert.equal(normalizeHex(' #0f172a '), '#0f172a')
  assert.equal(normalizeHex('red'), null)
  assert.equal(normalizeHex('#12345'), null)
})

test('contrast: contrastRatio & readableCombo chuẩn WCAG 2.1 (≥ 4.5:1)', () => {
  assert.ok(contrastRatio('#ffffff', '#000000') > 20.9)
  assert.equal(readableCombo('#ffffff', '#111827'), true)
  assert.equal(readableCombo('#ffffff', '#e7e5e4'), false)
  assert.equal(readableCombo('#000000', '#111827'), false)
  assert.equal(readableCombo('#0f172a', '#e7e5e4'), true)
})

test('contrast: bestReadableFg & customThemeStyle luôn chọn màu chữ dễ đọc', () => {
  const darkFg = bestReadableFg('#000000')
  assert.equal(readableCombo('#000000', darkFg), true)
  const lightFg = bestReadableFg('#ffffff')
  assert.equal(readableCombo('#ffffff', lightFg), true)
  const style = customThemeStyle('#ffffff', '#ffffff') // combo lỗi → tự cứu
  assert.equal(style['--reader-bg'], '#ffffff')
  assert.equal(readableCombo(style['--reader-bg'], style['--reader-text']), true)
})

test('readerSettingsSchema Phase 2: validate textAlign, paragraphSpacing, custom WCAG, infiniteScroll, doubleTapEditName', () => {
  assert.ok(THEMES.custom)
  const clean = sanitizeSettings({
    theme: 'custom',
    textAlign: 'justify',
    paragraphSpacing: 1.4,
    customBg: '#0f172a',
    customFg: '#e7e5e4',
    infiniteScroll: true,
    doubleTapEditName: true,
  })
  assert.equal(clean.theme, 'custom')
  assert.equal(clean.textAlign, 'justify')
  assert.equal(clean.paragraphSpacing, 1.4)
  assert.equal(clean.customBg, '#0f172a')
  assert.equal(clean.customFg, '#e7e5e4')
  assert.equal(clean.infiniteScroll, true)
  assert.equal(clean.doubleTapEditName, true)

  // Màu chữ tương phản thấp → tự thay bằng màu đạt WCAG
  const autoFixed = sanitizeSettings({ customBg: '#000000', customFg: '#111827' })
  assert.equal(readableCombo(autoFixed.customBg, autoFixed.customFg), true)

  // Giá trị sai kiểu → giữ mặc định
  const bad = sanitizeSettings({ textAlign: 'center', paragraphSpacing: 99, infiniteScroll: 'yes' })
  assert.equal(bad.textAlign, DEFAULT_SETTINGS.textAlign)
  assert.equal(bad.paragraphSpacing, DEFAULT_SETTINGS.paragraphSpacing)
  assert.equal(bad.infiniteScroll, false)

  // Đồng bộ qua userPrefsSync
  const synced = syncableReaderSettings(clean)
  assert.equal(synced.infiniteScroll, true)
  assert.equal(synced.textAlign, 'justify')
  const merged = applyRemoteReaderSettings(DEFAULT_SETTINGS, synced)
  assert.equal(merged.doubleTapEditName, true)
  assert.equal(merged.customBg, '#0f172a')
})
