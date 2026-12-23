/**
 * frontend/src/utils/quoteCard.js
 * Tạo ảnh Quote Card (HTML5 Canvas, 100% phía client, 0 lượt đọc D1)
 * để độc giả chia sẻ trích đoạn hay lên Story / Facebook Group / Threads / TikTok.
 */

export const QUOTE_MAX_CHARS = 420

export const QUOTE_THEMES = {
  dark: {
    id: 'dark',
    label: 'Mực Đêm',
    bgTop: '#0b0f19',
    bgBottom: '#1c1218',
    border: 'rgba(248, 113, 113, 0.28)',
    quoteMark: 'rgba(248, 113, 113, 0.28)',
    text: '#f5f0e6',
    muted: '#cbd5e1',
    accent: '#f87171',
    badgeBg: 'rgba(248, 113, 113, 0.14)',
  },
  paper: {
    id: 'paper',
    label: 'Giấy Cổ',
    bgTop: '#f8f2e4',
    bgBottom: '#eadfc7',
    border: 'rgba(120, 82, 48, 0.28)',
    quoteMark: 'rgba(185, 28, 28, 0.18)',
    text: '#231f1a',
    muted: '#575046',
    accent: '#b91c1c',
    badgeBg: 'rgba(185, 28, 28, 0.09)',
  },
  jade: {
    id: 'jade',
    label: 'Ngọc Bích',
    bgTop: '#071a17',
    bgBottom: '#0f2e28',
    border: 'rgba(52, 211, 153, 0.28)',
    quoteMark: 'rgba(52, 211, 153, 0.24)',
    text: '#ecfdf5',
    muted: '#a7f3d0',
    accent: '#34d399',
    badgeBg: 'rgba(52, 211, 153, 0.14)',
  },
}

export const QUOTE_RATIOS = {
  square: { id: 'square', label: 'Vuông 1:1', width: 1080, height: 1080, maxLines: 10 },
  story: { id: 'story', label: 'Story 9:16', width: 1080, height: 1920, maxLines: 16 },
}

/** Làm sạch trích đoạn, rút gọn theo ranh giới từ nếu vượt quá maxChars. */
export function sanitizeQuoteText(raw, maxChars = QUOTE_MAX_CHARS) {
  const cleaned = String(raw || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (cleaned.length <= maxChars) return cleaned
  const sliced = cleaned.slice(0, maxChars).trimEnd()
  const lastSpace = sliced.lastIndexOf(' ')
  const cut = lastSpace > maxChars * 0.65 ? sliced.slice(0, lastSpace) : sliced
  return `${cut.replace(/[.,;:!?—-]+$/, '')}…`
}

/** Ngắt dòng thông minh theo chiều rộng Canvas (giữ xuống đoạn `\n`). */
export function wrapCanvasLines(ctx, text, maxWidth, maxLines = 12) {
  const paragraphs = String(text || '').split('\n')
  const lines = []
  let truncated = false

  for (let pIdx = 0; pIdx < paragraphs.length; pIdx++) {
    const para = paragraphs[pIdx].trim()
    if (!para) {
      if (lines.length && lines[lines.length - 1] !== '') lines.push('')
      continue
    }
    const words = para.split(/\s+/)
    let current = ''
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word
      if (ctx.measureText(candidate).width <= maxWidth) {
        current = candidate
      } else {
        if (current) lines.push(current)
        current = word
        if (lines.length >= maxLines) {
          truncated = true
          break
        }
      }
    }
    if (truncated) break
    if (current) {
      lines.push(current)
      if (lines.length >= maxLines && pIdx < paragraphs.length - 1) {
        truncated = true
        break
      }
    }
  }

  const trimmed = lines.slice(0, maxLines)
  if (truncated && trimmed.length) {
    let last = trimmed[trimmed.length - 1].replace(/[.,;:!?…\s]+$/, '')
    while (last.length > 8 && ctx.measureText(`${last}…`).width > maxWidth) {
      last = last.slice(0, -1).trimEnd()
    }
    trimmed[trimmed.length - 1] = `${last}…`
  }
  return trimmed
}

/** Chọn cỡ chữ hài hoà theo độ dài trích đoạn và tỷ lệ khung hình. */
export function pickQuoteFontSize(charCount, ratioId = 'square') {
  const isStory = ratioId === 'story'
  if (charCount <= 90) return isStory ? 60 : 54
  if (charCount <= 180) return isStory ? 50 : 44
  if (charCount <= 300) return isStory ? 44 : 38
  return isStory ? 38 : 34
}

/** Vẽ hoàn chỉnh Quote Card lên thẻ <canvas>. */
export function renderQuoteCard(canvas, {
  quote,
  novelTitle = '',
  author = '',
  chapterLabel = '',
  themeId = 'dark',
  ratioId = 'square',
}) {
  if (!canvas || typeof canvas.getContext !== 'function') return false
  const theme = QUOTE_THEMES[themeId] || QUOTE_THEMES.dark
  const ratio = QUOTE_RATIOS[ratioId] || QUOTE_RATIOS.square
  const { width, height, maxLines } = ratio
  canvas.width = width
  canvas.height = height

  const ctx = canvas.getContext('2d')
  if (!ctx) return false

  // 1. Nền gradient sang trọng
  const grad = ctx.createLinearGradient(0, 0, width, height)
  grad.addColorStop(0, theme.bgTop)
  grad.addColorStop(1, theme.bgBottom)
  ctx.fillStyle = grad
  ctx.fillRect(0, 0, width, height)

  // 2. Khung viền mảnh cổ điển
  const pad = 56
  ctx.strokeStyle = theme.border
  ctx.lineWidth = 2
  ctx.strokeRect(pad, pad, width - pad * 2, height - pad * 2)

  // 3. Nhãn thương hiệu trên cùng
  ctx.fillStyle = theme.accent
  ctx.font = '600 24px Inter, system-ui, -apple-system, sans-serif'
  ctx.textAlign = 'left'
  ctx.fillText('HẮC ĐẠO TRUYỆN', pad + 44, pad + 72)

  // 4. Dấu ngoặc kép trang trí
  ctx.fillStyle = theme.quoteMark
  ctx.font = '700 180px Georgia, "Noto Serif", serif'
  ctx.fillText('“', pad + 32, ratioId === 'story' ? 370 : 275)

  // 5. Trích đoạn chính (căn giữa theo chiều dọc vùng thân)
  const cleanQuote = sanitizeQuoteText(quote)
  const fontSize = pickQuoteFontSize(cleanQuote.length, ratioId)
  const lineHeight = Math.round(fontSize * 1.52)
  const textMaxW = width - (pad + 56) * 2
  ctx.font = `500 ${fontSize}px Literata, "Noto Serif", Georgia, serif`
  ctx.fillStyle = theme.text
  ctx.textAlign = 'left'

  const lines = wrapCanvasLines(ctx, cleanQuote, textMaxW, maxLines)
  const blockH = lines.length * lineHeight
  const contentTop = ratioId === 'story' ? 390 : 255
  const contentBottom = height - (ratioId === 'story' ? 360 : 265)
  let y = Math.max(contentTop, Math.round(contentTop + (contentBottom - contentTop - blockH) / 2))
  for (const line of lines) {
    if (line) ctx.fillText(line, pad + 56, y)
    y += lineHeight
  }

  // 6. Chân thẻ: đường kẻ accent + tên truyện + tác giả / chương + tên miền
  const footerY = height - pad - 140
  ctx.fillStyle = theme.accent
  ctx.fillRect(pad + 56, footerY - 36, 72, 4)

  const titleText = String(novelTitle || 'Hắc Đạo Truyện').trim()
  ctx.fillStyle = theme.text
  ctx.font = '700 32px Outfit, Inter, system-ui, sans-serif'
  const titleLines = wrapCanvasLines(ctx, titleText, textMaxW, 2)
  let ty = footerY + 12
  for (const tl of titleLines) {
    ctx.fillText(tl, pad + 56, ty)
    ty += 40
  }

  const metaParts = [author ? `Tác giả: ${author}` : '', chapterLabel].filter(Boolean)
  if (metaParts.length) {
    ctx.fillStyle = theme.muted
    ctx.font = '500 24px Inter, system-ui, sans-serif'
    ctx.fillText(metaParts.join(' · ').slice(0, 72), pad + 56, ty + 8)
  }

  // 7. Watermark domain góc phải dưới
  ctx.fillStyle = theme.accent
  ctx.font = '600 22px Inter, system-ui, sans-serif'
  ctx.textAlign = 'right'
  ctx.fillText('hacdaotruyen.com', width - pad - 44, height - pad - 36)
  ctx.textAlign = 'left'
  return true
}
