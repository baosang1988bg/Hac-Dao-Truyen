import test from 'node:test'
import assert from 'node:assert/strict'

import api, { publicApi } from '../src/api.js'
import {
  API_TIMEOUT_MS,
  CATALOG_TIMEOUT_MS,
  EPUB_DOWNLOAD_TIMEOUT_MS,
  EPUB_RANGE_TIMEOUT_MS,
  createTimeoutError,
  fetchWithTimeout,
  formatNetworkError,
  isTimeoutError,
  withPromiseTimeout,
} from '../src/utils/requestTimeout.js'
import { openRangeEpub, RangeEpubUnsupportedError } from '../src/utils/rangeEpub.js'

test('axios api và publicApi có timeout mặc định dương', () => {
  assert.equal(api.defaults.timeout, API_TIMEOUT_MS)
  assert.equal(publicApi.defaults.timeout, API_TIMEOUT_MS)
  assert.ok(API_TIMEOUT_MS >= 10_000 && API_TIMEOUT_MS <= 30_000)
  assert.ok(CATALOG_TIMEOUT_MS > API_TIMEOUT_MS)
  assert.ok(EPUB_DOWNLOAD_TIMEOUT_MS >= EPUB_RANGE_TIMEOUT_MS)
})

test('isTimeoutError nhận diện đúng các loại lỗi hết giờ', () => {
  assert.equal(isTimeoutError(createTimeoutError(5000)), true)
  assert.equal(isTimeoutError({ code: 'ECONNABORTED', message: 'timeout of 15000ms exceeded' }), true)
  assert.equal(isTimeoutError({ code: 'ETIMEDOUT' }), true)
  assert.equal(isTimeoutError({ name: 'TimeoutError', message: 'signal timed out' }), true)
  assert.equal(isTimeoutError(new Error('Request timed out')), true)
  assert.equal(isTimeoutError(new Error('Network Error')), false)
  assert.equal(isTimeoutError({ response: { status: 404 } }), false)
  assert.equal(isTimeoutError(null), false)
})

test('formatNetworkError trả thông báo rõ ràng theo từng loại lỗi', () => {
  const timeoutMsg = formatNetworkError(createTimeoutError(15000), 'Fallback')
  assert.match(timeoutMsg, /hết thời gian chờ/i)

  const rateLimitMsg = formatNetworkError({ response: { status: 429 } }, 'Fallback')
  assert.match(rateLimitMsg, /nhanh/i)

  assert.equal(formatNetworkError(new Error('boom'), 'Fallback tùy chỉnh'), 'Fallback tùy chỉnh')
})

test('fetchWithTimeout trả kết quả bình thường khi phản hồi kịp hạn', async () => {
  let receivedSignal = null
  const res = await fetchWithTimeout(
    '/api/novels',
    { method: 'GET' },
    {
      timeoutMs: 200,
      fetchFn: async (_url, opts) => {
        receivedSignal = opts.signal
        return { ok: true, status: 200 }
      },
    },
  )
  assert.equal(res.status, 200)
  assert.ok(receivedSignal && typeof receivedSignal.aborted === 'boolean')
  assert.equal(receivedSignal.aborted, false)
})

test('fetchWithTimeout ngắt request treo và ném TimeoutError chuẩn', async () => {
  const hangingFetch = (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason || new Error('aborted')), { once: true })
  })

  await assert.rejects(
    fetchWithTimeout('/api/slow', {}, { timeoutMs: 30, fetchFn: hangingFetch }),
    (err) => isTimeoutError(err) && err.code === 'ECONNABORTED' && err.timeoutMs === 30,
  )
})

test('fetchWithTimeout giữ nguyên AbortError khi caller chủ động hủy (unmount)', async () => {
  const caller = new AbortController()
  const hangingFetch = (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      const e = new Error('The operation was aborted')
      e.name = 'AbortError'
      reject(e)
    }, { once: true })
  })

  const p = fetchWithTimeout('/api/slow', { signal: caller.signal }, { timeoutMs: 500, fetchFn: hangingFetch })
  setTimeout(() => caller.abort(), 15)

  await assert.rejects(p, (err) => err.name === 'AbortError' && !isTimeoutError(err))
})

test('withPromiseTimeout giới hạn promise treo và giải phóng đúng khi resolve nhanh', async () => {
  const fast = await withPromiseTimeout(Promise.resolve('ok'), 200)
  assert.equal(fast, 'ok')

  const never = new Promise(() => {})
  await assert.rejects(
    withPromiseTimeout(never, 25, 'Hết giờ test'),
    (err) => isTimeoutError(err) && err.message === 'Hết giờ test',
  )
})

test('openRangeEpub ném TimeoutError (không rơi nhầm sang RangeEpubUnsupportedError) khi lát byte bị treo', async () => {
  const hangingFetch = (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason || new Error('aborted')), { once: true })
  })

  await assert.rejects(
    openRangeEpub('/api/novels/test/epub', { fetchFn: hangingFetch, timeoutMs: 30 }),
    (err) => isTimeoutError(err) && !(err instanceof RangeEpubUnsupportedError),
  )
})
