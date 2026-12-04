import test from 'node:test'
import assert from 'node:assert/strict'
import { calcReaderRealm, READER_REALMS } from '../src/utils/readerRealm.js'

test('calcReaderRealm: 9 cảnh giới từ dữ liệu thật, không lỗi với giá trị âm/NaN', () => {
  assert.equal(READER_REALMS.length, 9)
  const lv1 = calcReaderRealm(0)
  assert.equal(lv1.level, 1)
  assert.equal(lv1.name, 'Luyện Khí')
  assert.equal(lv1.nextName, 'Trúc Cơ')
  assert.equal(lv1.progressPct, 0)

  const lv2 = calcReaderRealm(20)
  assert.equal(lv2.level, 2)
  assert.equal(lv2.name, 'Trúc Cơ')

  // 10 chương + 1 góp ý được duyệt (10 điểm) = 20 điểm → Trúc Cơ
  const withSuggest = calcReaderRealm(10, 1)
  assert.equal(withSuggest.level, 2)
  assert.equal(withSuggest.points, 20)

  const maxLv = calcReaderRealm(9999)
  assert.equal(maxLv.level, 9)
  assert.equal(maxLv.name, 'Độ Kiếp')
  assert.equal(maxLv.nextName, null)
  assert.equal(maxLv.progressPct, 100)

  const safe = calcReaderRealm(-5, 'bad')
  assert.equal(safe.level, 1)
  assert.equal(safe.points, 0)
})
