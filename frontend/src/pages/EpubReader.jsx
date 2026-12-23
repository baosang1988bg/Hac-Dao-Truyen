import PropTypes from 'prop-types'
import { Suspense, useEffect, useRef, useState, useCallback, useMemo } from 'react'
import { useParams, Link } from 'react-router-dom'
import {
  ArrowLeft, ChevronLeft, ChevronRight, Settings, BookOpen, List, X, RefreshCw,
  Volume2, Pause, Play, Square, SkipBack, SkipForward,
} from 'lucide-react'
import api from '../api'
import userApi, { isLoggedIn } from '../userApi'
import ReaderSettingsPanel from '../components/ReaderSettingsPanel'
import PagedBookSpread from '../components/PagedBookSpread'
import InlineGlossaryModal from '../components/InlineGlossaryModal'
import ReplacementsManagerModal from '../components/ReplacementsManagerModal'
import { lazyWithReload } from '../utils/lazyWithReload'

const QuoteCardModal = lazyWithReload(() => import('../components/QuoteCardModal'))
import { trackEvent } from '../utils/analytics'
import useReaderSettings, { THEMES } from '../hooks/useReaderSettings'
import useBackOverlay from '../hooks/useBackOverlay'
import useRealReadTracking from '../hooks/useRealReadTracking'
import useTextToSpeech from '../hooks/useTextToSpeech'
import { clearBootTheme } from '../utils/bootTheme'
import { ensureReaderFonts } from '../utils/readerFonts'
import { formatReaderCopy } from '../utils/copyAttribution'
import { polishVietnameseJustify, isCjkOnlyLine } from '../utils/typography'
import { openRangeEpub, RangeEpubUnsupportedError } from '../utils/rangeEpub'
import {
  EPUB_DOWNLOAD_TIMEOUT_MS,
  EPUB_RANGE_TIMEOUT_MS,
  createTimeoutError,
  createTimeoutSignal,
  formatNetworkError,
  isTimeoutError,
  withPromiseTimeout,
} from '../utils/requestTimeout'
import { customThemeStyle } from '../utils/contrast'
import { fetchPublicReplacements } from '../engagementApi'
import {
  getReplacements, saveReplacement, removeReplacement, applyReplacements,
  mergeReplacementRules, mergeImportedRules, writeReplacements,
} from '../utils/readerReplacements'
import { schedulePrefsPush, subscribePrefsSync } from '../utils/prefsSyncClient'
import '../styles/library-epub.css'
import '../styles/novel-reader.css'

const API_BASE = import.meta.env.VITE_API_URL || ''

// Ghi nhớ text gốc của từng TextNode trong iframe EPUB để khi sửa/xoá quy tắc
// có thể áp lại từ đầu mà không bị thay đè chồng chéo.
const origTextMap = new WeakMap()

function applyRulesToDocument(doc, rules) {
  if (!doc?.body || typeof doc.createTreeWalker !== 'function') return
  const walker = doc.createTreeWalker(doc.body, 4 /* NodeFilter.SHOW_TEXT */)
  let node = walker.nextNode()
  while (node) {
    if (!origTextMap.has(node)) origTextMap.set(node, node.nodeValue || '')
    const base = origTextMap.get(node)
    const next = rules.length ? applyReplacements(base, rules) : base
    if (node.nodeValue !== next) node.nodeValue = next
    node = walker.nextNode()
  }
}

function extractEpubParagraphs(rendition) {
  const contentsList = rendition?.getContents?.() || []
  const texts = []
  for (const c of contentsList) {
    const doc = c?.document
    if (!doc?.body) continue
    const nodes = doc.querySelectorAll('h1, h2, h3, p')
    if (nodes.length) {
      for (const el of nodes) {
        const t = (el.textContent || '').replace(/\s+/g, ' ').trim()
        if (t) texts.push(t)
      }
    } else {
      const raw = (doc.body.textContent || '').split(/\n+/).map(s => s.trim()).filter(Boolean)
      texts.push(...raw)
    }
  }
  return texts
}

/**
 * EpubReader — Đọc EPUB trực tiếp trên trình duyệt (kèm TTS & Sửa Name ngang hàng Reader).
 * Sử dụng epub.js (https://github.com/futurepress/epub.js)
 * EPUB được stream từ Cloudflare R2 qua /api/novels/:slug/epub
 */
export default function EpubReader() {
  const { slug } = useParams()
  const viewerRef = useRef(null)
  const streamScrollRef = useRef(null)
  const bookRef   = useRef(null)
  const renditionRef = useRef(null)
  const streamBookRef = useRef(null)

  const [novel, setNovel]         = useState(null)
  const [toc, setToc]             = useState([])
  const [currentHref, setCurrentHref] = useState('')
  const [streamMode, setStreamMode] = useState(false)
  const [streamChapter, setStreamChapter] = useState(null) // { index, href, title, paragraphs }
  const [streamLoading, setStreamLoading] = useState(false)
  const [streamError, setStreamError] = useState(null) // { index, message }
  const [loading, setLoading]     = useState(true)
  const [error, setError]         = useState(null)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [showToc, setShowToc]     = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  const [progress, setProgress]   = useState(0) // 0-100%

  const closeToc = useCallback(() => setShowToc(false), [])
  const closeSettings = useCallback(() => setShowSettings(false), [])
  useBackOverlay(showToc, closeToc, 'epub-toc')
  useBackOverlay(showSettings, closeSettings, 'epub-settings')

  // ── Sửa Name (đồng bộ cùng hệ thống với Reader.jsx) ───────────────────────
  const [replacements, setReplacements] = useState(() => getReplacements(slug))
  const [publicRules, setPublicRules] = useState({ slug: null, rules: [] })
  const [selectedText, setSelectedText] = useState('')
  const [showSelectionBtn, setShowSelectionBtn] = useState(false)
  const [isInlineGlossaryOpen, setIsInlineGlossaryOpen] = useState(false)
  const [isQuoteCardOpen, setIsQuoteCardOpen] = useState(false)
  const [isReplacementsManagerOpen, setIsReplacementsManagerOpen] = useState(false)

  useEffect(() => { setReplacements(getReplacements(slug)) }, [slug])
  useEffect(() => {
    let alive = true
    fetchPublicReplacements(slug)
      .then(rules => { if (alive) setPublicRules({ slug, rules: Array.isArray(rules) ? rules : [] }) })
      .catch(() => {})
    return () => { alive = false }
  }, [slug])
  useEffect(() => subscribePrefsSync((evt) => {
    if (evt?.type === 'replacements' && Array.isArray(evt.slugs) && evt.slugs.includes(slug)) {
      setReplacements(getReplacements(slug))
    }
  }), [slug])

  const effectiveRules = useMemo(
    () => mergeReplacementRules(publicRules.slug === slug ? publicRules.rules : [], replacements),
    [publicRules, slug, replacements],
  )
  const effectiveRulesRef = useRef(effectiveRules)
  effectiveRulesRef.current = effectiveRules

  // Áp lại quy tắc sửa name vào nội dung đang mở ngay khi người dùng thêm/xoá quy tắc
  useEffect(() => {
    const list = renditionRef.current?.getContents?.() || []
    for (const c of list) {
      if (c?.document) applyRulesToDocument(c.document, effectiveRules)
    }
  }, [effectiveRules])

  // GA4: mốc tiến độ EPUB (25/50/75/100%)
  const epubMilestonesRef = useRef({ slug: null, baseline: null, sent: new Set() })
  useEffect(() => {
    const st = epubMilestonesRef.current
    if (st.slug !== slug) Object.assign(st, { slug, baseline: null, sent: new Set() })
    if (!progress) return
    if (st.baseline === null) { st.baseline = progress; return }
    for (const m of [25, 50, 75, 100]) {
      if (progress >= m && st.baseline < m && !st.sent.has(m)) {
        st.sent.add(m)
        trackEvent('epub_progress', { novel_slug: slug, percent: m })
      }
    }
  }, [progress, slug])
  const touchStartX = useRef(null)
  const lastSyncedCfiRef = useRef(null)

  const { settings, onChange } = useReaderSettings()
  const { fontSize, fontFamily, contentWidth, lineHeight, textAlign, paragraphSpacing, customBg, customFg } = settings
  const theme = THEMES[settings.theme] ? settings.theme : 'sepia'
  const isPagedStream = streamMode && settings.readMode === 'paged'
  const isPagedStreamRef = useRef(isPagedStream)
  isPagedStreamRef.current = isPagedStream

  // ── TTS (Text-to-Speech) cho EPUB ─────────────────────────────────────────
  const ttsAutoTurnRef = useRef(false)
  const ttsHandlersRef = useRef({})
  const tts = useTextToSpeech({
    onEnd: () => ttsHandlersRef.current.onEnd?.(),
    media: {
      onNextTrack: () => {
        if (streamBookRef.current && streamChapterRef.current) {
          const n = streamChapterRef.current.index + 1
          if (n < streamBookRef.current.spine.length) loadStreamChapterRef.current(n)
          return
        }
        renditionRef.current?.next()
      },
      onPrevTrack: () => {
        if (streamBookRef.current && streamChapterRef.current) {
          const p = streamChapterRef.current.index - 1
          if (p >= 0) loadStreamChapterRef.current(p)
          return
        }
        renditionRef.current?.prev()
      },
    },
  })
  const { stop: ttsStop, playParagraphs: ttsPlayParagraphs, pause: ttsPause, resume: ttsResume, setVoiceOptions } = tts

  useEffect(() => {
    setVoiceOptions({ voiceName: settings.ttsVoice, rate: settings.ttsRate })
  }, [setVoiceOptions, settings.ttsVoice, settings.ttsRate])

  const streamChapterRef = useRef(null)
  streamChapterRef.current = streamChapter

  const loadStreamChapter = useCallback(async (idx, { autoTts = false, throwOnError = false } = {}) => {
    const book = streamBookRef.current
    if (!book) return null
    const safeIdx = Math.max(0, Math.min(book.spine.length - 1, Number(idx) || 0))
    setStreamLoading(true)
    setStreamError(null)
    try {
      const ch = await book.loadChapter(safeIdx)
      setStreamChapter(ch)
      setCurrentHref(ch.href)
      setShowSelectionBtn(false)
      if (!autoTts) ttsStop()
      const pct = book.spine.length > 0 ? Math.round(((safeIdx + 1) / book.spine.length) * 100) : 0
      setProgress(pct)
      const posVal = `spine:${safeIdx}`
      try {
        localStorage.setItem(`epub_spine_${slug}`, String(safeIdx))
        localStorage.setItem('last_read_novel', slug)
        localStorage.setItem(`last_read_chapter_${slug}`, 'EPUB')
        localStorage.setItem(`last_read_time_${slug}`, String(Date.now()))
      } catch { /* bỏ qua */ }
      if (isLoggedIn() && lastSyncedCfiRef.current !== posVal) {
        lastSyncedCfiRef.current = posVal
        userApi.put(`/user/progress/${slug}`, { type: 'epub', position: posVal }).catch(() => {})
      }
      if (streamScrollRef.current) streamScrollRef.current.scrollTop = 0
      return ch
    } catch (err) {
      if (throwOnError) throw err
      if (err?.name !== 'AbortError') {
        const message = formatNetworkError(err, 'Không tải được chương EPUB này. Vui lòng thử lại.', {
          timeoutMessage: 'Tải chương EPUB quá lâu (hết thời gian chờ). Bấm Thử lại nhé.',
        })
        trackEvent('epub_load_error', { novel_slug: slug, description: String(err?.message || err), timeout: isTimeoutError(err) ? 1 : 0 })
        setStreamError({ index: safeIdx, message })
      }
      return null
    } finally {
      setStreamLoading(false)
    }
  }, [slug, ttsStop])

  const loadStreamChapterRef = useRef(loadStreamChapter)
  loadStreamChapterRef.current = loadStreamChapter

  const startTts = useCallback(() => {
    let texts = []
    if (streamBookRef.current && streamChapterRef.current) {
      texts = streamChapterRef.current.paragraphs
        .map(p => (isCjkOnlyLine(p) ? '' : applyReplacements(p, effectiveRulesRef.current)))
        .filter(Boolean)
    } else {
      texts = extractEpubParagraphs(renditionRef.current)
    }
    if (!texts.length) return
    trackEvent('tts_start', { novel_slug: slug, tts_rate: settings.ttsRate, has_custom_voice: Boolean(settings.ttsVoice), source: 'epub' })
    ttsPlayParagraphs(texts, { voiceName: settings.ttsVoice, rate: settings.ttsRate, startParagraph: 0 })
  }, [slug, settings.ttsVoice, settings.ttsRate, ttsPlayParagraphs])

  const toggleTts = useCallback(() => {
    if (tts.isPlaying && !tts.isPaused) ttsPause()
    else if (tts.isPaused) ttsResume()
    else startTts()
  }, [tts.isPlaying, tts.isPaused, ttsPause, ttsResume, startTts])

  ttsHandlersRef.current = {
    onEnd: () => {
      if (settings.ttsAutoNext === false) return
      if (streamBookRef.current && streamChapterRef.current) {
        const nextIdx = streamChapterRef.current.index + 1
        if (nextIdx >= streamBookRef.current.spine.length) return
        loadStreamChapterRef.current(nextIdx, { autoTts: true }).then((nextCh) => {
          if (!nextCh) return
          const nextTexts = nextCh.paragraphs
            .map(p => applyReplacements(p, effectiveRulesRef.current))
            .filter(Boolean)
          if (nextTexts.length) {
            ttsPlayParagraphs(nextTexts, { voiceName: settings.ttsVoice, rate: settings.ttsRate, startParagraph: 0 })
          }
        }).catch(() => {})
        return
      }
      if (!renditionRef.current) return
      ttsAutoTurnRef.current = true
      Promise.resolve(renditionRef.current.next()).then(() => {
        setTimeout(() => {
          ttsAutoTurnRef.current = false
          const nextTexts = extractEpubParagraphs(renditionRef.current)
          if (nextTexts.length) {
            ttsPlayParagraphs(nextTexts, { voiceName: settings.ttsVoice, rate: settings.ttsRate, startParagraph: 0 })
          }
        }, 550)
      }).catch(() => { ttsAutoTurnRef.current = false })
    },
  }

  const applyTheme = useCallback((rendition) => {
    if (!rendition || !viewerRef.current) return
    const colors = getComputedStyle(viewerRef.current)
    const bgVal = theme === 'custom' ? customThemeStyle(customBg, customFg)['--reader-bg'] : colors.getPropertyValue('--reader-bg').trim()
    const textVal = theme === 'custom' ? customThemeStyle(customBg, customFg)['--reader-text'] : colors.getPropertyValue('--reader-text').trim()
    rendition.themes.register(theme, {
      body: {
        background: `${bgVal} !important`,
        color: `${textVal} !important`,
      },
      'p, li, div': {
        'font-size': `${fontSize}px !important`,
        'line-height': `${lineHeight} !important`,
        'font-family': `${fontFamily} !important`,
        'text-align': `${textAlign || 'left'} !important`,
      },
      p: {
        'margin-bottom': `${paragraphSpacing ?? 1.0}em !important`,
      },
      'h1, h2, h3': { 'font-size': `${fontSize + 4}px !important`, 'font-family': `${fontFamily} !important` },
    })
    rendition.themes.select(theme)
  }, [theme, fontSize, fontFamily, lineHeight, textAlign, paragraphSpacing, customBg, customFg])

  const applyThemeRef = useRef(applyTheme)
  useEffect(() => { applyThemeRef.current = applyTheme }, [applyTheme])

  useEffect(() => {
    clearBootTheme()
    ensureReaderFonts()
  }, [])

  useEffect(() => {
    api.get(`/novels/${slug}`).then(r => setNovel(r.data)).catch(() => {})
  }, [slug])

  useRealReadTracking({
    slug,
    chapterKey: 'epub',
    chapterNumber: 0,
    enabled: !loading && !error,
    requireScroll: false,
    source: 'epub',
  })

  // Init epub.js
  useEffect(() => {
    if (!viewerRef.current) return
    let destroyed = false
    let removeKeyboard = () => {}
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    lastSyncedCfiRef.current = null

    const initEpub = async () => {
      const epubUrl = `${API_BASE}/api/novels/${slug}/epub`
      // 1. Ưu tiên chế độ stream từng chương qua HTTP Range (mở file 10–30 MB trong < 1s).
      try {
        const rangeBook = await openRangeEpub(epubUrl, { signal: controller.signal })
        if (destroyed) return
        streamBookRef.current = rangeBook
        setStreamMode(true)
        setToc(rangeBook.toc)

        let startIdx = Math.max(0, parseInt(localStorage.getItem(`epub_spine_${slug}`) || '0', 10) || 0)
        if (isLoggedIn()) {
          try {
            const { data } = await userApi.get('/user/progress')
            const remote = data.find(p => p.slug === slug && p.type === 'epub' && p.position)
            if (remote && !destroyed && /^spine:\d+$/.test(remote.position)) {
              const timestamp = remote.updated_at.replace(' ', 'T')
              const remoteMs = Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(timestamp) ? timestamp : timestamp + 'Z')
              const localMs = Number(localStorage.getItem(`last_read_time_${slug}`)) || 0
              if (Number.isFinite(remoteMs) && remoteMs > localMs) {
                startIdx = parseInt(remote.position.slice(6), 10) || 0
                lastSyncedCfiRef.current = remote.position
              }
            }
          } catch { /* bỏ qua khi offline */ }
        }
        if (destroyed) return
        await loadStreamChapterRef.current(startIdx, { throwOnError: true })
        if (destroyed) return
        setLoading(false)
        trackEvent('epub_open', { novel_slug: slug, resumed: startIdx > 0, mode: rangeBook.streamed ? 'range_stream' : 'range_mem' })

        const onKey = (e) => {
          if (isPagedStreamRef.current) return
          const tag = e.target?.tagName
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
          if (e.key === 'ArrowRight') {
            const cur = streamChapterRef.current?.index ?? 0
            if (cur + 1 < rangeBook.spine.length) loadStreamChapterRef.current(cur + 1)
          }
          if (e.key === 'ArrowLeft') {
            const cur = streamChapterRef.current?.index ?? 0
            if (cur > 0) loadStreamChapterRef.current(cur - 1)
          }
        }
        document.addEventListener('keydown', onKey)
        removeKeyboard = () => document.removeEventListener('keydown', onKey)
        return
      } catch (rangeErr) {
        if (destroyed) return
        if (!(rangeErr instanceof RangeEpubUnsupportedError)) {
          // Lỗi HTTP thật (404/429/mạng/timeout) → không thử kéo lại nguyên file vô ích.
          const msg = String(rangeErr.message || rangeErr)
          const friendly = isTimeoutError(rangeErr)
            ? 'Tải EPUB quá lâu (hết thời gian chờ). Kiểm tra kết nối mạng rồi bấm Thử lại.'
            : /\b429\b/.test(msg)
              ? 'Bạn mở chương EPUB hơi nhanh — chờ vài giây rồi thử lại nhé.'
              : msg
          trackEvent('epub_load_error', { novel_slug: slug, description: msg, timeout: isTimeoutError(rangeErr) ? 1 : 0 })
          setError(friendly || 'Không thể tải EPUB')
          setLoading(false)
          return
        }
        // Fallback mượt về epub.js khi trình duyệt/file không hỗ trợ chế độ Range.
        streamBookRef.current = null
        setStreamMode(false)
      }

      try {
        const ePub = (await import('epubjs')).default
        const dl = createTimeoutSignal(EPUB_DOWNLOAD_TIMEOUT_MS, controller.signal)
        let buffer
        try {
          const res = await fetch(epubUrl, { signal: dl.signal })
          if (!res.ok) throw new Error(`EPUB chưa có trên R2 (${res.status})`)
          buffer = await res.arrayBuffer()
        } catch (fetchErr) {
          if (dl.isTimedOut()) {
            throw createTimeoutError(
              EPUB_DOWNLOAD_TIMEOUT_MS,
              'Tải file EPUB quá lâu (hết thời gian chờ). Kiểm tra kết nối mạng rồi bấm Thử lại.',
            )
          }
          throw fetchErr
        } finally {
          dl.cleanup()
        }
        if (destroyed) return

        const book = ePub(buffer)
        bookRef.current = book

        const rendition = book.renderTo(viewerRef.current, {
          width: '100%',
          height: '100%',
          spread: 'none',
          flow: 'paginated',
        })
        renditionRef.current = rendition
        applyThemeRef.current(rendition)

        // Áp quy tắc sửa name mỗi khi một phần chương EPUB được render
        rendition.hooks.content.register((contents) => {
          if (contents?.document && effectiveRulesRef.current.length) {
            applyRulesToDocument(contents.document, effectiveRulesRef.current)
          }
        })

        // Chọn chữ trong iframe EPUB → hiện nút "✏️ Sửa từ"
        rendition.on('selected', (_cfiRange, contents) => {
          if (destroyed) return
          const t = String(contents?.window?.getSelection?.() || '').trim()
          if (t.length >= 1 && t.length <= 80) {
            setSelectedText(t)
            setShowSelectionBtn(true)
          } else {
            setShowSelectionBtn(false)
          }
        })

        // Restore last position
        let savedCfi = localStorage.getItem(`epub_cfi_${slug}`)
        if (isLoggedIn()) {
          try {
            const { data } = await userApi.get('/user/progress')
            const remote = data.find(p => p.slug === slug && p.type === 'epub' && p.position)
            if (remote && !destroyed) {
              const timestamp = remote.updated_at.replace(' ', 'T')
              const remoteMs = Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(timestamp) ? timestamp : timestamp + 'Z')
              const localMs = Number(localStorage.getItem(`last_read_time_${slug}`)) || 0
              if (Number.isFinite(remoteMs) && remoteMs > localMs) {
                savedCfi = remote.position
                lastSyncedCfiRef.current = remote.position
              }
            }
          } catch { /* offline hoặc lỗi mạng */ }
        }
        if (destroyed) return

        rendition.on('relocated', (loc) => {
          if (destroyed) return
          setShowSelectionBtn(false)
          if (!ttsAutoTurnRef.current) ttsStop()
          if (loc?.start?.cfi) {
            const cfi = loc.start.cfi
            localStorage.setItem(`epub_cfi_${slug}`, cfi)
            localStorage.setItem('last_read_novel', slug)
            localStorage.setItem(`last_read_chapter_${slug}`, 'EPUB')
            localStorage.setItem(`last_read_time_${slug}`, String(Date.now()))
            setCurrentHref(loc.start.href || '')
            if (isLoggedIn() && lastSyncedCfiRef.current !== cfi) {
              lastSyncedCfiRef.current = cfi
              userApi.put(`/user/progress/${slug}`, { type: 'epub', position: cfi }).catch(() => {})
            }
          }
          try {
            if (book.locations?.length?.() > 0 && loc?.start?.cfi) {
              const pct = book.locations.percentageFromCfi(loc.start.cfi)
              if (Number.isFinite(pct) && pct >= 0) setProgress(Math.round(pct * 100))
            }
          } catch { /* bỏ qua */ }
        })

        const locKey = `epub_locations_${slug}`
        ;(async () => {
          try {
            const cached = localStorage.getItem(locKey)
            if (cached) {
              await book.locations.load(cached)
            } else {
              await book.locations.generate(1000)
              try { localStorage.setItem(locKey, book.locations.save()) } catch { /* quota đầy */ }
            }
            if (destroyed) return
            const currentCfi = renditionRef.current?.currentLocation?.()?.start?.cfi
            if (currentCfi) {
              const pct = book.locations.percentageFromCfi(currentCfi)
              if (Number.isFinite(pct) && pct >= 0 && !destroyed) setProgress(Math.round(pct * 100))
            }
          } catch { /* bỏ qua */ }
        })()

        try {
          await withPromiseTimeout(
            rendition.display(savedCfi || undefined),
            EPUB_RANGE_TIMEOUT_MS,
            'Hiển thị trang EPUB quá lâu (hết thời gian chờ).',
          )
        } catch (displayErr) {
          if (isTimeoutError(displayErr)) throw displayErr
          console.warn('CFI khôi phục không hợp lệ, mở lại từ đầu sách:', displayErr)
          try { localStorage.removeItem(`epub_cfi_${slug}`) } catch { /* ignore */ }
          lastSyncedCfiRef.current = null
          if (!destroyed) {
            await withPromiseTimeout(
              rendition.display(),
              EPUB_RANGE_TIMEOUT_MS,
              'Hiển thị trang EPUB quá lâu (hết thời gian chờ).',
            )
          }
        }

        trackEvent('epub_open', { novel_slug: slug, resumed: Boolean(savedCfi) })

        await withPromiseTimeout(
          book.loaded.navigation,
          EPUB_RANGE_TIMEOUT_MS,
          'Tải mục lục EPUB quá lâu (hết thời gian chờ).',
        )
        if (destroyed) return
        setToc(book.navigation.toc)
        setLoading(false)

        const onKey = (e) => {
          const tag = e.target?.tagName
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
          if (e.key === 'ArrowRight' || e.key === ' ') rendition.next()
          if (e.key === 'ArrowLeft') rendition.prev()
        }
        document.addEventListener('keydown', onKey)
        removeKeyboard = () => document.removeEventListener('keydown', onKey)
      } catch (err) {
        if (!destroyed) {
          const msg = formatNetworkError(err, err?.message || 'Không thể tải EPUB', {
            timeoutMessage: 'Tải EPUB quá lâu (hết thời gian chờ). Kiểm tra kết nối mạng rồi bấm Thử lại.',
          })
          trackEvent('epub_load_error', { novel_slug: slug, description: String(err?.message || err), timeout: isTimeoutError(err) ? 1 : 0 })
          setError(msg)
          setLoading(false)
        }
      }
    }

    initEpub()
    return () => {
      destroyed = true
      ttsStop()
      controller.abort()
      removeKeyboard()
      streamBookRef.current = null
      bookRef.current?.destroy()
      bookRef.current = null
      renditionRef.current = null
    }
  }, [slug, ttsStop, reloadNonce])

  useEffect(() => {
    if (renditionRef.current) applyTheme(renditionRef.current)
  }, [applyTheme])

  useEffect(() => {
    renditionRef.current?.resize()
  }, [contentWidth])

  const handleApplyReplacement = useCallback(({ from, to, scope, whole }) => {
    if (scope === 'all') {
      const updated = saveReplacement(slug, { from, to, whole })
      setReplacements(updated)
      schedulePrefsPush()
    } else {
      if (streamBookRef.current) {
        setStreamChapter(prevCh => (prevCh ? {
          ...prevCh,
          paragraphs: prevCh.paragraphs.map(p => applyReplacements(p, [{ from, to, whole: whole === true }])),
        } : prevCh))
      }
      const list = renditionRef.current?.getContents?.() || []
      for (const c of list) {
        if (c?.document) applyRulesToDocument(c.document, [...effectiveRules, { from, to, whole: whole === true }])
      }
    }
    setShowSelectionBtn(false)
  }, [slug, effectiveRules])

  const handleDeleteReplacement = useCallback((id) => {
    const updated = removeReplacement(slug, id)
    setReplacements(updated)
    schedulePrefsPush()
  }, [slug])

  const handleImportReplacements = useCallback((rules) => {
    const res = mergeImportedRules(getReplacements(slug), rules)
    if (res.added || res.updated) {
      writeReplacements(slug, res.list)
      setReplacements(res.list)
      schedulePrefsPush()
    }
    return res
  }, [slug])

  const next = () => {
    if (streamBookRef.current && streamChapterRef.current) {
      const idx = streamChapterRef.current.index + 1
      if (idx < streamBookRef.current.spine.length) loadStreamChapter(idx)
      return
    }
    renditionRef.current?.next()
  }
  const prev = () => {
    if (streamBookRef.current && streamChapterRef.current) {
      const idx = streamChapterRef.current.index - 1
      if (idx >= 0) loadStreamChapter(idx)
      return
    }
    renditionRef.current?.prev()
  }
  const goTo = (href) => {
    if (streamBookRef.current) {
      loadStreamChapter(streamBookRef.current.findSpineIndex(href))
      setShowToc(false)
      return
    }
    renditionRef.current?.display(href)
    setShowToc(false)
  }

  const handleStreamSelection = () => {
    if (typeof window === 'undefined') return
    const t = String(window.getSelection?.() || '').trim()
    if (t.length >= 1 && t.length <= 420) {
      setSelectedText(t)
      setShowSelectionBtn(true)
    } else {
      setShowSelectionBtn(false)
    }
  }

  const handleStreamCopy = (e) => {
    if (typeof window === 'undefined' || !e.clipboardData) return
    const raw = String(window.getSelection?.() || '')
    if (!raw) return
    const formatted = formatReaderCopy(raw, {
      novelTitle: novel?.title || slug,
      chapterLabel: streamChapter?.title || '',
    })
    if (formatted !== raw) {
      e.preventDefault()
      e.clipboardData.setData('text/plain', formatted)
    }
  }

  const bgColor = 'var(--reader-bg)'
  const textColor = 'var(--reader-text)'
  const panelBg = 'var(--reader-panel)'
  const rootStyle = {
    display: 'flex',
    flexDirection: 'column',
    height: '100dvh',
    background: bgColor,
    color: textColor,
    transition: 'background 0.3s, color 0.3s',
    ...(theme === 'custom' ? customThemeStyle(customBg, customFg) : {}),
  }

  return (
    <div className={`reader-root reader--${theme}`} style={rootStyle}>

      {/* ── Top bar ── */}
      <div className="epub-reader__topbar" style={{
        display: 'flex', alignItems: 'center', gap: '8px',
        padding: '10px 16px', borderBottom: `1px solid ${theme === 'dark' ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.1)'}`,
        background: panelBg, backdropFilter: 'blur(12px)', flexShrink: 0, zIndex: 10,
      }}>
        <Link to={`/novel/${slug}`} aria-label="Quay lại trang truyện" className="epub-reader__icon-btn" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px', minWidth: 'var(--tap-target-min, 44px)', minHeight: 'var(--tap-target-min, 44px)', borderRadius: '8px', color: textColor, opacity: 0.7, textDecoration: 'none', fontSize: '0.875rem' }}>
          <ArrowLeft size={18} /> <span className="epub-reader__back-label">Quay lại</span>
        </Link>

        <div style={{ flex: 1, textAlign: 'center', fontWeight: 600, fontSize: '0.9rem', overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>
          {novel?.title || slug}
        </div>

        {tts.supported && !loading && !error && (
          <button
            type="button"
            aria-label={tts.isPlaying && !tts.isPaused ? 'Tạm dừng nghe' : 'Nghe trang này'}
            className="epub-reader__icon-btn"
            onClick={toggleTts}
            style={iconBtnStyle(textColor)}
          >
            {tts.isPlaying && !tts.isPaused ? <Pause size={18} /> : <Volume2 size={18} />}
          </button>
        )}
        <button type="button" aria-label="Mục lục" aria-expanded={showToc} className="epub-reader__icon-btn" onClick={() => { setShowToc(t => !t); setShowSettings(false) }} style={iconBtnStyle(textColor)}>
          <List size={18} />
        </button>
        <button type="button" aria-label="Cài đặt giao diện" aria-expanded={showSettings} className="epub-reader__icon-btn" onClick={() => { setShowSettings(s => !s); setShowToc(false) }} style={iconBtnStyle(textColor)}>
          <Settings size={18} />
        </button>
      </div>

      {/* ── Main area ── */}
      <div style={{ flex: 1, display: 'flex', position: 'relative', overflow: 'hidden' }}>

        {/* Prev button (ẩn khi đang ở chế độ sách 2 trang vì PagedBookSpread có sẵn vùng chạm mép + nút lật trang) */}
        {!isPagedStream && (
          <button type="button" aria-label="Trang trước" className="epub-reader__nav" onClick={prev} style={navBtnStyle('left', textColor)}>
            <ChevronLeft size={24} />
          </button>
        )}

        {/* EPUB Viewer */}
        <div style={{ flex: 1, minWidth: 0, position: 'relative' }}>
          {loading && (
            <div className="epub-reader__loading" role="status" style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '16px', opacity: 0.7 }}>
              <div className="spin" style={{ width: 40, height: 40, border: '3px solid currentColor', borderTopColor: 'transparent', borderRadius: '50%' }} />
              <span style={{ fontSize: '0.9rem' }}>Đang tải EPUB...</span>
            </div>
          )}
          {error && (
            <div role="alert" style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '12px', padding: '2rem', textAlign: 'center', zIndex: 5 }}>
              <BookOpen size={48} style={{ opacity: 0.4 }} />
              <div style={{ color: '#f87171', fontWeight: 600 }}>Không tải được EPUB</div>
              <div style={{ fontSize: '0.85rem', opacity: 0.75, maxWidth: '420px' }}>{error}</div>
              <div style={{ display: 'flex', gap: '10px', marginTop: '4px', flexWrap: 'wrap', justifyContent: 'center' }}>
                <button type="button" className="btn btn-primary" onClick={() => setReloadNonce(n => n + 1)}>
                  <RefreshCw size={15} aria-hidden="true" /> Thử lại
                </button>
                <Link to={`/novel/${slug}`} className="btn btn-secondary">Về mục lục</Link>
              </div>
              {/\(404\)|chưa có trên R2/i.test(String(error)) && (
                <div style={{ fontSize: '0.8rem', opacity: 0.5, marginTop: '8px' }}>
                  Hãy chạy <code>migrate_to_cloudflare.py</code> với cờ <code>--epub</code> để upload EPUB lên R2
                </div>
              )}
            </div>
          )}
          {streamError && !error && (
            <div
              role="alert"
              style={{
                position: 'absolute',
                top: 12,
                left: '50%',
                transform: 'translateX(-50%)',
                zIndex: 12,
                display: 'flex',
                alignItems: 'center',
                gap: '10px',
                padding: '10px 14px',
                borderRadius: '10px',
                background: 'rgba(127, 29, 29, 0.94)',
                color: '#fecaca',
                fontSize: '0.84rem',
                boxShadow: '0 6px 24px rgba(0,0,0,0.35)',
                maxWidth: 'calc(100% - 24px)',
              }}
            >
              <span>{streamError.message}</span>
              <button
                type="button"
                className="btn btn-primary"
                style={{ padding: '4px 10px', fontSize: '0.78rem', flexShrink: 0 }}
                onClick={() => loadStreamChapter(streamError.index)}
              >
                <RefreshCw size={13} aria-hidden="true" /> Thử lại
              </button>
              <button
                type="button"
                aria-label="Đóng thông báo lỗi"
                onClick={() => setStreamError(null)}
                style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', padding: 2 }}
              >
                <X size={15} />
              </button>
            </div>
          )}
          {isPagedStream ? (
            <div style={{ width: '100%', maxWidth: '1240px', height: '100%', margin: '0 auto', overflowY: 'auto', padding: '4px 16px', boxSizing: 'border-box' }}>
              <PagedBookSpread
                slug={slug}
                coverUrl={novel?.cover_url || ''}
                novelTitle={novel?.title || slug}
                chapterLabel={streamChapter?.title || ''}
                contentKey={`epub:${streamChapter?.index ?? 0}`}
                hasPrevChapter={(streamChapter?.index ?? 0) > 0}
                hasNextChapter={Boolean(streamBookRef.current && streamChapter && streamChapter.index + 1 < streamBookRef.current.spine.length)}
                onPrevChapter={prev}
                onNextChapter={next}
                onMouseUp={handleStreamSelection}
                onTouchEnd={handleStreamSelection}
                onCopy={handleStreamCopy}
                activeParagraph={tts.paragraph}
                viewportHeightOffset={215}
                disabled={showSettings || showToc || isInlineGlossaryOpen || isReplacementsManagerOpen || isQuoteCardOpen}
                typographyStyle={{
                  fontSize: `${fontSize}px`,
                  fontFamily,
                  lineHeight,
                  '--reader-align': textAlign || 'left',
                  '--reader-p-gap': `${paragraphSpacing ?? 1.0}em`,
                }}
              >
                <div className="epub-stream-body" style={{ opacity: streamLoading ? 0.55 : 1 }}>
                  {streamChapter?.title && <h1 className="reader-h1">{streamChapter.title}</h1>}
                  {(streamChapter?.paragraphs || []).map((p, idx) => {
                    if (isCjkOnlyLine(p)) {
                      return (
                        <p key={`${streamChapter?.index ?? 0}-${idx}`} className="reader-p reader-p--cjk-sub" data-noread="1" lang="zh-Hans">
                          {p}
                        </p>
                      )
                    }
                    const text = applyReplacements(p, effectiveRules)
                    const displayed = polishVietnameseJustify(text)
                    return (
                      <p
                        key={`${streamChapter?.index ?? 0}-${idx}`}
                        className={`reader-p${tts.paragraph === idx ? ' reader-tts-active' : ''}`}
                      >
                        {displayed}
                      </p>
                    )
                  })}
                </div>
              </PagedBookSpread>
            </div>
          ) : streamMode ? (
            <div
              ref={streamScrollRef}
              className="epub-stream-viewport"
              style={{
                width: '100%',
                height: '100%',
                overflowY: 'auto',
                padding: '24px 20px 72px',
                boxSizing: 'border-box',
              }}
              onMouseUp={handleStreamSelection}
              onTouchEnd={e => {
                handleStreamSelection()
                if (touchStartX.current === null) return
                const dx = e.changedTouches[0].clientX - touchStartX.current
                touchStartX.current = null
                if (Math.abs(dx) < 56) return
                const sel = window.getSelection && String(window.getSelection()).trim()
                if (sel) return
                if (dx < 0) next(); else prev()
              }}
              onTouchStart={e => { touchStartX.current = e.touches[0].clientX }}
              onCopy={handleStreamCopy}
            >
              <article
                className="reader-content epub-stream-body"
                style={{
                  maxWidth: `${contentWidth}px`,
                  margin: '0 auto',
                  fontSize: `${fontSize}px`,
                  fontFamily,
                  lineHeight,
                  textAlign: textAlign || 'left',
                  '--reader-align': textAlign || 'left',
                  '--reader-p-gap': `${paragraphSpacing ?? 1.0}em`,
                  opacity: streamLoading ? 0.55 : 1,
                  transition: 'opacity 150ms ease',
                }}
              >
                {streamChapter?.title && (
                  <h1 className="reader-h1" style={{ marginBottom: '1.2em' }}>{streamChapter.title}</h1>
                )}
                {(streamChapter?.paragraphs || []).map((p, idx) => {
                  if (isCjkOnlyLine(p)) {
                    return (
                      <p key={`${streamChapter?.index ?? 0}-${idx}`} className="reader-p reader-p--cjk-sub" data-noread="1" lang="zh-Hans">
                        {p}
                      </p>
                    )
                  }
                  const text = applyReplacements(p, effectiveRules)
                  const displayed = textAlign === 'justify' ? polishVietnameseJustify(text) : text
                  return (
                    <p
                      key={`${streamChapter?.index ?? 0}-${idx}`}
                      className={`reader-p${tts.paragraph === idx ? ' reader-tts-active' : ''}`}
                    >
                      {displayed}
                    </p>
                  )
                })}
              </article>
            </div>
          ) : (
            <div
              ref={viewerRef}
              style={{ width: '100%', height: '100%', maxWidth: `${contentWidth}px`, margin: '0 auto' }}
              onTouchStart={e => { touchStartX.current = e.touches[0].clientX }}
              onTouchEnd={e => {
                if (touchStartX.current === null) return
                const dx = e.changedTouches[0].clientX - touchStartX.current
                touchStartX.current = null
                if (Math.abs(dx) < 40) return
                if (dx < 0) next(); else prev()
              }}
            />
          )}

          {/* Nút "✏️ Sửa từ" & "🖼️ Trích dẫn" khi người đọc bôi đen văn bản trong EPUB */}
          {showSelectionBtn && selectedText && (
            <div style={{ position: 'absolute', bottom: '1rem', left: '50%', transform: 'translateX(-50%)', zIndex: 18, display: 'inline-flex', gap: '6px' }}>
              {selectedText.length <= 80 && (
                <button
                  type="button"
                  className="reader-selection-btn"
                  onClick={() => { setShowSelectionBtn(false); setIsInlineGlossaryOpen(true) }}
                >
                  ✏️ Sửa “{selectedText.slice(0, 20)}{selectedText.length > 20 ? '…' : ''}”
                </button>
              )}
              {selectedText.length >= 10 && (
                <button
                  type="button"
                  className="reader-selection-btn reader-selection-btn--secondary"
                  onClick={() => { setShowSelectionBtn(false); setIsQuoteCardOpen(true) }}
                >
                  🖼️ Trích dẫn
                </button>
              )}
            </div>
          )}
        </div>

        {/* Next button */}
        {!isPagedStream && (
          <button type="button" aria-label="Trang sau" className="epub-reader__nav" onClick={next} style={navBtnStyle('right', textColor)}>
            <ChevronRight size={24} />
          </button>
        )}

        {/* ── TOC Panel ── */}
        {showToc && (
          <div className="epub-reader__panel" role="dialog" aria-label="Mục lục" style={{ position: 'absolute', top: 0, right: 0, bottom: 0, width: 'min(300px, 85vw)', background: panelBg, backdropFilter: 'blur(16px)', borderLeft: `1px solid ${theme === 'dark' ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.1)'}`, overflowY: 'auto', zIndex: 20, boxShadow: '-8px 0 24px rgba(0,0,0,0.3)' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '14px 16px', borderBottom: `1px solid ${theme === 'dark' ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.1)'}` }}>
              <span style={{ fontWeight: 700, fontSize: '0.9rem' }}>Mục lục</span>
              <button type="button" aria-label="Đóng mục lục" className="epub-reader__icon-btn" onClick={() => setShowToc(false)} style={iconBtnStyle(textColor)}><X size={18} /></button>
            </div>
            {toc.map((item, i) => (
              <TocItem key={i} item={item} currentHref={currentHref} onGoTo={goTo} textColor={textColor} theme={theme} />
            ))}
          </div>
        )}

        {/* ── Settings Panel (đồng bộ TTS + Sửa Name + WCAG) ── */}
        {showSettings && (
          <div className="epub-reader__panel" role="dialog" aria-label="Tùy chỉnh" style={{ position: 'absolute', top: 0, right: 0, bottom: 0, width: 'min(300px, 88vw)', background: panelBg, backdropFilter: 'blur(16px)', borderLeft: `1px solid ${theme === 'dark' ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.1)'}`, overflowY: 'auto', zIndex: 20, boxShadow: '-8px 0 24px rgba(0,0,0,0.3)' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '14px 16px', borderBottom: `1px solid ${theme === 'dark' ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.1)'}` }}>
              <span style={{ fontWeight: 700, fontSize: '0.9rem' }}>Tùy chỉnh</span>
              <button type="button" aria-label="Đóng tùy chỉnh" className="epub-reader__icon-btn" onClick={() => setShowSettings(false)} style={iconBtnStyle(textColor)}><X size={18} /></button>
            </div>
            <div style={{ padding: '12px' }}>
              <ReaderSettingsPanel
                settings={settings}
                onChange={onChange}
                ttsVoices={tts.supported ? tts.voices : undefined}
                customReplacementsCount={replacements.length}
                onOpenReplacementsManager={() => { setShowSettings(false); setIsReplacementsManagerOpen(true) }}
                showReadModeToggle={streamMode}
              />
            </div>
          </div>
        )}
      </div>

      {/* Thanh điều khiển TTS nổi cho EPUB */}
      {tts.isPlaying && (
        <div className="reader-tts-bar" role="group" aria-label="Điều khiển nghe truyện EPUB" style={{ bottom: '3.2rem' }}>
          <button type="button" className="reader-tts-bar__btn" onClick={tts.prevParagraph} aria-label="Đọc đoạn trước">
            <SkipBack size={20} aria-hidden="true" />
          </button>
          <button type="button" className="reader-tts-bar__btn" onClick={toggleTts} aria-label={tts.isPaused ? 'Tiếp tục đọc' : 'Tạm dừng đọc'}>
            {tts.isPaused ? <Play size={20} aria-hidden="true" /> : <Pause size={20} aria-hidden="true" />}
          </button>
          <button type="button" className="reader-tts-bar__btn" onClick={tts.nextParagraph} aria-label="Đọc đoạn sau">
            <SkipForward size={20} aria-hidden="true" />
          </button>
          <button type="button" className="reader-tts-bar__btn" onClick={ttsStop} aria-label="Dừng nghe">
            <Square size={18} aria-hidden="true" />
          </button>
        </div>
      )}

      {/* ── Progress bar ── */}
      {!loading && !error && (
        <div className="epub-reader__footer" style={{ flexShrink: 0, padding: '6px 16px 8px', background: panelBg, borderTop: `1px solid ${theme === 'dark' ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.08)'}` }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <div style={{ flex: 1, height: '3px', background: theme === 'dark' ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.1)', borderRadius: '2px', overflow: 'hidden' }}>
              <div className="epub-reader__bar-fill" style={{ height: '100%', width: `${progress}%`, background: 'var(--accent-gradient)', borderRadius: '2px' }} />
            </div>
            <span style={{ fontSize: 'var(--font-xs, 0.75rem)', color: textColor, opacity: 0.5, minWidth: '36px', textAlign: 'right' }}>{progress}%</span>
          </div>
        </div>
      )}

      <InlineGlossaryModal
        isOpen={isInlineGlossaryOpen}
        onClose={() => setIsInlineGlossaryOpen(false)}
        initialFrom={selectedText}
        onApply={handleApplyReplacement}
        slug={slug}
      />

      <ReplacementsManagerModal
        isOpen={isReplacementsManagerOpen}
        onClose={() => setIsReplacementsManagerOpen(false)}
        replacements={replacements}
        onDelete={handleDeleteReplacement}
        slug={slug}
        onImport={handleImportReplacements}
      />

      {isQuoteCardOpen && (
        <Suspense fallback={null}>
          <QuoteCardModal
            quote={selectedText}
            novelTitle={novel?.title || slug}
            author={novel?.author || ''}
            chapterLabel={streamChapter?.title || ''}
            slug={slug}
            onClose={() => setIsQuoteCardOpen(false)}
          />
        </Suspense>
      )}
    </div>
  )
}

function TocItem({ item, currentHref, onGoTo, textColor, theme, depth = 0 }) {
  const isActive = currentHref && item.href && currentHref.includes(item.href.split('#')[0])
  return (
    <>
      <button
        type="button"
        aria-current={isActive ? 'location' : undefined}
        onClick={() => onGoTo(item.href)}
        style={{
          display: 'block', width: '100%', textAlign: 'left',
          minHeight: 'var(--tap-target-min, 44px)', padding: `9px ${16 + depth * 16}px`, border: 'none', cursor: 'pointer',
          background: isActive ? 'rgba(201,147,46,0.2)' : 'transparent',
          color: isActive ? 'var(--accent)' : textColor,
          fontSize: '0.875rem', borderLeft: isActive ? '3px solid var(--accent)' : '3px solid transparent',
          transition: 'all 0.15s',
        }}
      >
        {item.label}
      </button>
      {item.subitems?.map((sub, i) => (
        <TocItem key={i} item={sub} currentHref={currentHref} onGoTo={onGoTo} textColor={textColor} theme={theme} depth={depth + 1} />
      ))}
    </>
  )
}
TocItem.propTypes = {
  item: PropTypes.object,
  currentHref: PropTypes.string,
  onGoTo: PropTypes.func,
  textColor: PropTypes.string,
  theme: PropTypes.string,
  depth: PropTypes.number,
}

function iconBtnStyle(textColor, size = '44px') {
  return {
    background: 'transparent', border: 'none', cursor: 'pointer', color: textColor,
    opacity: 0.7, display: 'flex', alignItems: 'center', justifyContent: 'center',
    width: size, height: size, borderRadius: '8px', transition: 'opacity 0.15s, background 0.15s',
    padding: 0,
  }
}

function navBtnStyle(side, textColor) {
  return {
    position: 'absolute', [side]: 0, top: '50%',
    zIndex: 5, background: 'transparent', border: 'none', cursor: 'pointer',
    color: textColor, opacity: 0.3, padding: '16px 8px',
    minWidth: 'var(--tap-target-min, 44px)', minHeight: 'var(--tap-target-min, 44px)',
    transition: 'opacity 0.2s',
    display: 'flex', alignItems: 'center',
  }
}
