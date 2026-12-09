/**
 * rangeEpub.js — Đọc EPUB theo từng chương qua HTTP Range (206 Partial Content)
 * kết hợp DecompressionStream('deflate-raw') của trình duyệt — KHÔNG cần tải
 * nguyên file EPUB 10–30 MB vào RAM (học ý tưởng stream từng chương từ LaziBook).
 *
 * - File 25 MB chỉ cần ~64–150 KB để mở Mục lục + Chương 1 (< 1 giây).
 * - Phần phân tích ZIP/OPF/TOC/HTML thuần không phụ thuộc DOM → test bằng node --test.
 * - Nếu trình duyệt thiếu DecompressionStream hoặc file dùng nén lạ/ZIP64 → ném
 *   RangeEpubUnsupportedError để EpubReader tự fallback về epub.js mượt mà.
 */

import { EPUB_RANGE_TIMEOUT_MS, createTimeoutError, createTimeoutSignal } from './requestTimeout.js'

const EOCD_SIG = 0x06054b50
const CD_SIG = 0x02014b50
const LFH_SIG = 0x04034b50
const INITIAL_TAIL_BYTES = 65536
const MAX_CACHED_ENTRIES = 24

export class RangeEpubUnsupportedError extends Error {
  constructor(message = 'HTTP Range EPUB không khả dụng') {
    super(message)
    this.name = 'RangeEpubUnsupportedError'
  }
}

const textDecoder = new TextDecoder('utf-8')

function readUint16LE(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8)
}

function readUint32LE(bytes, offset) {
  return (
    bytes[offset]
    | (bytes[offset + 1] << 8)
    | (bytes[offset + 2] << 16)
    | (bytes[offset + 3] << 24)
  ) >>> 0
}

/** Chuẩn hoá đường dẫn tương đối bên trong ZIP/EPUB (xử lý ../ và ./). */
export function resolveZipPath(baseDir, href) {
  const cleanHref = String(href || '').split('#')[0].split('?')[0]
  let decoded = cleanHref
  try { decoded = decodeURIComponent(cleanHref) } catch { /* giữ nguyên */ }
  const combined = baseDir ? `${baseDir}/${decoded}` : decoded
  const parts = combined.replace(/\\/g, '/').split('/')
  const out = []
  for (const p of parts) {
    if (!p || p === '.') continue
    if (p === '..') out.pop()
    else out.push(p)
  }
  return out.join('/')
}

export function dirOfPath(path) {
  const idx = String(path || '').lastIndexOf('/')
  return idx >= 0 ? path.slice(0, idx) : ''
}

/** Tìm bản ghi End of Central Directory (EOCD) từ cuối lát byte ZIP. */
export function findEocd(bytes) {
  if (!bytes || bytes.length < 22) return null
  const minPos = Math.max(0, bytes.length - 65557)
  for (let i = bytes.length - 22; i >= minPos; i -= 1) {
    if (readUint32LE(bytes, i) !== EOCD_SIG) continue
    const commentLen = readUint16LE(bytes, i + 20)
    if (i + 22 + commentLen !== bytes.length) continue
    const entryCount = readUint16LE(bytes, i + 10)
    const cdSize = readUint32LE(bytes, i + 12)
    const cdOffset = readUint32LE(bytes, i + 16)
    if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      throw new RangeEpubUnsupportedError('ZIP64 không hỗ trợ chế độ Range')
    }
    return { entryCount, cdSize, cdOffset }
  }
  return null
}

/** Đọc bảng mục lục file (Central Directory) của ZIP → Map<path, Entry>. */
export function parseCentralDirectory(cdBytes) {
  const entries = new Map()
  let pos = 0
  const len = cdBytes.length
  while (pos + 46 <= len) {
    if (readUint32LE(cdBytes, pos) !== CD_SIG) break
    const method = readUint16LE(cdBytes, pos + 10)
    const compressedSize = readUint32LE(cdBytes, pos + 20)
    const uncompressedSize = readUint32LE(cdBytes, pos + 24)
    const nameLen = readUint16LE(cdBytes, pos + 28)
    const extraLen = readUint16LE(cdBytes, pos + 30)
    const commentLen = readUint16LE(cdBytes, pos + 32)
    const localHeaderOffset = readUint32LE(cdBytes, pos + 42)
    const nameEnd = pos + 46 + nameLen
    if (nameEnd > len) break
    const name = textDecoder.decode(cdBytes.subarray(pos + 46, nameEnd))
    entries.set(name, {
      name,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    })
    pos = nameEnd + extraLen + commentLen
  }
  return entries
}

/** Giải nén 1 entry ZIP (STORE = 0, DEFLATE = 8) bằng DecompressionStream gốc. */
export async function decompressZipPayload(compressedBytes, method) {
  if (method === 0) return compressedBytes
  if (method !== 8) {
    throw new RangeEpubUnsupportedError(`Phương thức nén ZIP không hỗ trợ (${method})`)
  }
  if (typeof DecompressionStream !== 'function') {
    throw new RangeEpubUnsupportedError('Trình duyệt không hỗ trợ DecompressionStream')
  }
  const ds = new DecompressionStream('deflate-raw')
  const writer = ds.writable.getWriter()
  writer.write(compressedBytes)
  writer.close()
  const reader = ds.readable.getReader()
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    total += value.byteLength
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.byteLength
  }
  return out
}

/** Rút giá trị thuộc tính trong thẻ XML (đủ dùng cho container.xml, OPF, NCX). */
function getAttr(tagStr, attrName) {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i')
  const m = tagStr.match(re)
  return m ? decodeXmlEntities(m[1] ?? m[2] ?? '') : ''
}

export function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      const code = parseInt(h, 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
}

export function parseContainerXml(xml) {
  const m = String(xml || '').match(/<rootfile\b[^>]*>/i)
  return m ? getAttr(m[0], 'full-path') : ''
}

/** Phân tích file content.opf → { title, author, opfDir, spine, navHref, ncxHref }. */
export function parseOpfXml(xml, opfPath) {
  const opfDir = dirOfPath(opfPath)
  const titleMatch = String(xml || '').match(/<dc:title\b[^>]*>([\s\S]*?)<\/dc:title>/i)
  const creatorMatch = String(xml || '').match(/<dc:creator\b[^>]*>([\s\S]*?)<\/dc:creator>/i)
  const title = titleMatch ? decodeXmlEntities(titleMatch[1].replace(/<[^>]+>/g, '').trim()) : ''
  const author = creatorMatch ? decodeXmlEntities(creatorMatch[1].replace(/<[^>]+>/g, '').trim()) : ''

  const manifest = new Map()
  let navHref = ''
  let ncxHref = ''
  for (const m of String(xml || '').matchAll(/<item\b[^>]*>/gi)) {
    const tag = m[0]
    const id = getAttr(tag, 'id')
    const href = getAttr(tag, 'href')
    const mediaType = getAttr(tag, 'media-type')
    const props = getAttr(tag, 'properties')
    if (!id || !href) continue
    const fullPath = resolveZipPath(opfDir, href)
    manifest.set(id, { id, href, fullPath, mediaType, props })
    if (/\bnav\b/i.test(props)) navHref = fullPath
    if (mediaType === 'application/x-dtbncx+xml') ncxHref = fullPath
  }

  const spineTag = String(xml || '').match(/<spine\b[^>]*>/i)
  if (!ncxHref && spineTag) {
    const tocId = getAttr(spineTag[0], 'toc')
    if (tocId && manifest.has(tocId)) ncxHref = manifest.get(tocId).fullPath
  }

  const spine = []
  for (const m of String(xml || '').matchAll(/<itemref\b[^>]*>/gi)) {
    const idref = getAttr(m[0], 'idref')
    const linear = getAttr(m[0], 'linear')
    if (linear === 'no') continue
    const item = manifest.get(idref)
    if (item) spine.push({ id: idref, href: item.fullPath, mediaType: item.mediaType })
  }

  return { title, author, opfDir, spine, navHref, ncxHref, manifest }
}

/** Phân tích toc.ncx (EPUB 2) hoặc nav.xhtml (EPUB 3) → danh sách mục lục phẳng. */
export function parseTocXml(xml, tocPath, kind = 'ncx') {
  const tocDir = dirOfPath(tocPath)
  const items = []
  if (kind === 'nav') {
    const navBlock = String(xml || '').match(/<nav\b[^>]*epub:type\s*=\s*["']toc["'][^>]*>([\s\S]*?)<\/nav>/i)
      || String(xml || '').match(/<nav\b[^>]*>([\s\S]*?)<\/nav>/i)
    const src = navBlock ? navBlock[1] : String(xml || '')
    for (const m of src.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
      const href = getAttr(`<a ${m[1]}>`, 'href')
      const label = decodeXmlEntities(m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
      if (href && label) items.push({ label, href: resolveZipPath(tocDir, href) })
    }
    return items
  }
  for (const m of String(xml || '').matchAll(/<navPoint\b[^>]*>([\s\S]*?)<\/navPoint>/gi)) {
    const block = m[1]
    const labelMatch = block.match(/<text\b[^>]*>([\s\S]*?)<\/text>/i)
    const contentMatch = block.match(/<content\b[^>]*>/i)
    const label = labelMatch ? decodeXmlEntities(labelMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()) : ''
    const src = contentMatch ? getAttr(contentMatch[0], 'src') : ''
    if (src && label) items.push({ label, href: resolveZipPath(tocDir, src) })
  }
  return items
}

/**
 * Chuyển XHTML chương EPUB thành danh sách đoạn văn sạch + tiêu đề chương
 * (an toàn XSS 100% — không inject HTML thô vào DOM).
 */
export function extractEpubChapterBlocks(xhtml) {
  const bodyMatch = String(xhtml || '').match(/<body\b[^>]*>([\s\S]*?)<\/body>/i)
  const raw = (bodyMatch ? bodyMatch[1] : String(xhtml || ''))
    .replace(/<(script|style|noscript|svg|iframe|object|embed)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')

  let heading = ''
  const paragraphs = []

  // Trích tiêu đề đầu tiên (h1..h3)
  const hMatch = raw.match(/<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1>/i)
  if (hMatch) {
    heading = decodeXmlEntities(hMatch[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
  }

  // Chuyển <br>, </p>, </div>, </li>, </h1..6> thành ngắt đoạn rõ ràng
  const normalized = raw
    .replace(/<h[1-3]\b[^>]*>[\s\S]*?<\/h[1-3]>/i, '') // tránh lặp tiêu đề đầu chương
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|blockquote|h[1-6]|tr|section|article)>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')

  for (const part of normalized.split(/\n{2,}|\r?\n/)) {
    const clean = decodeXmlEntities(part).replace(/[ \t\f\v]+/g, ' ').trim()
    if (clean) paragraphs.push(clean)
  }

  return { heading, paragraphs }
}

/** Đọc Content-Range: bytes start-end/total → { start, end, total } */
export function parseContentRangeHeader(header) {
  const m = String(header || '').match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i)
  if (!m) return null
  const total = m[3] === '*' ? null : Number(m[3])
  return { start: Number(m[1]), end: Number(m[2]), total }
}

/**
 * Mở 1 file EPUB từ xa bằng HTTP Range requests — chỉ tải bảng mục lục ZIP
 * + OPF + TOC ban đầu; chương nào đọc mới tải đúng lát byte của chương đó.
 */
export async function openRangeEpub(
  url,
  { fetchFn = globalThis.fetch, signal, timeoutMs = EPUB_RANGE_TIMEOUT_MS } = {},
) {
  if (typeof DecompressionStream !== 'function') {
    throw new RangeEpubUnsupportedError('Trình duyệt không hỗ trợ DecompressionStream')
  }
  if (typeof fetchFn !== 'function') {
    throw new RangeEpubUnsupportedError('Thiếu fetch')
  }

  // Gọi fetch + đọc toàn bộ ArrayBuffer dưới cùng 1 đồng hồ timeout để chặn
  // cả trường hợp kẹt kết nối lẫn kẹt giữa chừng khi đọc body.
  async function fetchRangeBytes(rangeHeader, { allowFull200 = false } = {}) {
    const { signal: reqSignal, isTimedOut, cleanup } = createTimeoutSignal(timeoutMs, signal)
    try {
      const res = await fetchFn(url, {
        method: 'GET',
        headers: { Range: rangeHeader },
        signal: reqSignal,
      })
      if (allowFull200) {
        if (!res.ok && res.status !== 206) {
          throw new Error(`Không tải được EPUB (${res.status})`)
        }
      } else if (res.status !== 206) {
        throw new RangeEpubUnsupportedError(`Server không trả 206 cho lát byte (${res.status})`)
      }
      const bytes = new Uint8Array(await res.arrayBuffer())
      return { res, bytes }
    } catch (err) {
      if (isTimedOut()) {
        throw createTimeoutError(timeoutMs, 'Tải chương EPUB quá lâu (hết thời gian chờ). Vui lòng thử lại.')
      }
      throw err
    } finally {
      cleanup()
    }
  }

  // Mảng đầy đủ (chỉ dùng nếu server trả 200 với file nhỏ ≤ 4 MB thay vì 206).
  let fullBytes = null
  let totalSize = 0
  let tailBytes = null
  let tailStart = 0

  // 1. Xin 64 KB cuối file bằng suffix Range → lấy EOCD + biết tổng kích thước trong 1 round-trip.
  const { res: tailRes, bytes: buf } = await fetchRangeBytes(`bytes=-${INITIAL_TAIL_BYTES}`, { allowFull200: true })
  if (tailRes.status === 206) {
    const cr = parseContentRangeHeader(tailRes.headers.get('Content-Range'))
    if (!cr || !Number.isFinite(cr.total) || cr.total <= 0) {
      throw new RangeEpubUnsupportedError('Thiếu Content-Range hợp lệ')
    }
    totalSize = cr.total
    tailStart = cr.start
    tailBytes = buf
  } else {
    // Server trả 200 (vd file nhỏ hoặc proxy không hỗ trợ Range) → dùng thẳng bộ nhớ nếu đã nhận.
    totalSize = buf.byteLength
    fullBytes = buf
    tailBytes = buf
    tailStart = 0
  }

  async function fetchSlice(start, end) {
    const clampedEnd = Math.min(totalSize - 1, end)
    if (fullBytes) return fullBytes.subarray(start, clampedEnd + 1)
    if (tailBytes && start >= tailStart && clampedEnd < tailStart + tailBytes.length) {
      return tailBytes.subarray(start - tailStart, clampedEnd - tailStart + 1)
    }
    const { bytes } = await fetchRangeBytes(`bytes=${start}-${clampedEnd}`)
    return bytes
  }

  const eocd = findEocd(tailBytes)
  if (!eocd) throw new RangeEpubUnsupportedError('Không tìm thấy chữ ký ZIP EOCD')

  const cdBytes = await fetchSlice(eocd.cdOffset, eocd.cdOffset + eocd.cdSize - 1)
  const entries = parseCentralDirectory(cdBytes)
  if (entries.size === 0) throw new RangeEpubUnsupportedError('ZIP rỗng')

  const cache = new Map()
  const inflight = new Map()

  async function readEntryText(path) {
    const entry = entries.get(path)
    if (!entry) return null
    if (cache.has(path)) return cache.get(path)
    if (inflight.has(path)) return inflight.get(path)

    const promise = (async () => {
      // Đọc Local File Header (30 byte) + tên file + extra dự phòng 256 byte + payload nén trong 1 request.
      const estEnd = entry.localHeaderOffset + 30 + entry.name.length + 256 + entry.compressedSize - 1
      let raw = await fetchSlice(entry.localHeaderOffset, estEnd)
      if (raw.length < 30 || readUint32LE(raw, 0) !== LFH_SIG) {
        throw new RangeEpubUnsupportedError(`Local file header lỗi: ${path}`)
      }
      const lfhNameLen = readUint16LE(raw, 26)
      const lfhExtraLen = readUint16LE(raw, 28)
      const dataStart = 30 + lfhNameLen + lfhExtraLen
      const dataEnd = dataStart + entry.compressedSize
      if (dataEnd > raw.length) {
        // Extra field lớn hơn 256 byte dự phòng → kéo chính xác phần payload.
        raw = await fetchSlice(
          entry.localHeaderOffset + dataStart,
          entry.localHeaderOffset + dataEnd - 1,
        )
        const inflated = await decompressZipPayload(raw, entry.method)
        const txt = textDecoder.decode(inflated)
        storeCache(path, txt)
        return txt
      }
      const payload = raw.subarray(dataStart, dataEnd)
      const inflated = await decompressZipPayload(payload, entry.method)
      const txt = textDecoder.decode(inflated)
      storeCache(path, txt)
      return txt
    })().finally(() => { inflight.delete(path) })

    inflight.set(path, promise)
    return promise
  }

  function storeCache(key, value) {
    if (cache.size >= MAX_CACHED_ENTRIES) {
      const oldest = cache.keys().next().value
      cache.delete(oldest)
    }
    cache.set(key, value)
  }

  // 2. Đọc container.xml → content.opf → mục lục (nav/ncx).
  const containerXml = await readEntryText('META-INF/container.xml')
  const opfPath = parseContainerXml(containerXml)
  if (!opfPath) throw new RangeEpubUnsupportedError('Thiếu META-INF/container.xml hoặc rootfile')

  const opfXml = await readEntryText(opfPath)
  if (!opfXml) throw new RangeEpubUnsupportedError(`Thiếu OPF: ${opfPath}`)
  const opf = parseOpfXml(opfXml, opfPath)
  if (!opf.spine.length) throw new RangeEpubUnsupportedError('Spine EPUB rỗng')

  let toc = []
  if (opf.navHref) {
    const navXml = await readEntryText(opf.navHref)
    if (navXml) toc = parseTocXml(navXml, opf.navHref, 'nav')
  }
  if (!toc.length && opf.ncxHref) {
    const ncxXml = await readEntryText(opf.ncxHref)
    if (ncxXml) toc = parseTocXml(ncxXml, opf.ncxHref, 'ncx')
  }
  if (!toc.length) {
    toc = opf.spine.map((s, i) => ({ label: `Phần ${i + 1}`, href: s.href }))
  }

  const spineIndexByHref = new Map()
  opf.spine.forEach((s, idx) => spineIndexByHref.set(s.href, idx))

  // Bản đồ tiêu đề theo spine href từ TOC
  const labelByHref = new Map()
  for (const item of toc) {
    if (!labelByHref.has(item.href)) labelByHref.set(item.href, item.label)
  }

  async function loadChapter(index) {
    const idx = Math.max(0, Math.min(opf.spine.length - 1, Number(index) || 0))
    const item = opf.spine[idx]
    const xhtml = await readEntryText(item.href)
    const { heading, paragraphs } = extractEpubChapterBlocks(xhtml || '')
    const title = heading || labelByHref.get(item.href) || `Phần ${idx + 1}`
    // Prefetch chương kế tiếp ở nền (không chặn hiển thị).
    if (idx + 1 < opf.spine.length) {
      readEntryText(opf.spine[idx + 1].href).catch(() => {})
    }
    return { index: idx, href: item.href, title, paragraphs }
  }

  return {
    title: opf.title,
    author: opf.author,
    totalSize,
    streamed: !fullBytes,
    spine: opf.spine,
    toc,
    findSpineIndex: (href) => {
      const clean = String(href || '').split('#')[0]
      if (spineIndexByHref.has(clean)) return spineIndexByHref.get(clean)
      const idx = opf.spine.findIndex(s => s.href.endsWith(clean) || clean.endsWith(s.href))
      return idx >= 0 ? idx : 0
    },
    loadChapter,
  }
}
