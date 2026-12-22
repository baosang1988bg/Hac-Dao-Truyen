import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildUserStatsRows,
  formatCultivationStatus,
  formatLoginMethod,
} from '../src/utils/adminUserStats.js'

test('buildUserStatsRows maps cultivating, secluded and new_disciples cleanly', () => {
  const rows = buildUserStatsRows({
    total_users: 10,
    cultivating_today: 3,
    secluded_today: 7,
    cultivating_month: 6,
    secluded_month: 4,
    cultivating_total: 4,
    secluded_total: 6,
    new_today: 1,
    new_month: 5,
  })
  assert.equal(rows.length, 3)
  assert.deepEqual(
    rows.map(r => [r.key, r.today, r.month, r.total]),
    [
      ['cultivating', 3, 6, 4],
      ['secluded', 7, 4, 6],
      ['new_disciples', 1, 5, 10],
    ],
  )
})

test('buildUserStatsRows handles empty/null summary safely', () => {
  const rows = buildUserStatsRows(null)
  assert.deepEqual(
    rows.map(r => [r.today, r.month, r.total]),
    [
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
    ],
  )
})

test('formatLoginMethod & formatCultivationStatus return expected labels', () => {
  assert.equal(formatLoginMethod('google'), 'Google')
  assert.equal(formatLoginMethod('both'), 'Google + Mật khẩu')
  assert.equal(formatLoginMethod('password'), 'Mật khẩu')
  assert.equal(formatCultivationStatus('cultivating').label, 'Đang tu hành')
  assert.equal(formatCultivationStatus('secluded').label, 'Bế quan')
})
