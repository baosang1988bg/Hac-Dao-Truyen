import PropTypes from 'prop-types'
import { THEMES, READER_FONTS } from '../hooks/useReaderSettings'
import {
  CUSTOM_BG_SWATCHES, CUSTOM_FG_SWATCHES, contrastRatio, readableCombo,
  bestReadableFg, customThemeStyle,
} from '../utils/contrast'

// Literata/Noto Serif tải từ Google Fonts (index.html, subset vietnamese) —
// hiển thị dấu tiếng Việt chuẩn hơn các font hệ thống.
const FONTS = [
  ...READER_FONTS,
  ['Times New Roman, serif', 'Times New Roman'],
  ['Arial, sans-serif', 'Arial'],
  ['Georgia, serif', 'Georgia'],
  ['Palatino, serif', 'Palatino'],
  ['Inter, sans-serif', 'Inter'],
  ['serif', 'Có chân (Serif)'],
  ['sans-serif', 'Không chân (Sans)'],
]

export default function ReaderSettingsPanel({
  settings,
  onChange,
  ttsVoices,
  customReplacementsCount = 0,
  onOpenReplacementsManager,
  showReaderExtras = false,
  showReadModeToggle = false,
}) {
  const themeId = THEMES[settings.theme] ? settings.theme : 'sepia'
  const previewLineHeight = Math.max(settings.lineHeight, 1.5)
  const showTts = Array.isArray(ttsVoices)
  const sortedVoices = showTts
    ? [...ttsVoices].sort((a, b) => {
        const aVi = (a.lang || '').toLowerCase().startsWith('vi') ? 0 : 1
        const bVi = (b.lang || '').toLowerCase().startsWith('vi') ? 0 : 1
        return aVi - bVi || a.name.localeCompare(b.name)
      })
    : []
  const hasVietnameseVoice = sortedVoices.some(v => (v.lang || '').toLowerCase().startsWith('vi'))
  const customBg = settings.customBg || '#f8f1e3'
  const customFg = settings.customFg || '#3d2c1e'
  const currentRatio = contrastRatio(customBg, customFg)
  const previewStyle = {
    fontSize: `${settings.fontSize}px`,
    fontFamily: settings.fontFamily,
    lineHeight: previewLineHeight,
    textAlign: settings.textAlign || 'left',
    ...(themeId === 'custom' ? customThemeStyle(customBg, customFg) : {}),
  }

  const handleSelectCustomBg = (bgHex) => {
    onChange('customBg', bgHex)
    if (!readableCombo(bgHex, customFg)) {
      onChange('customFg', bestReadableFg(bgHex))
    }
  }

  return (
    <div className="reader-settings-panel">
      <div className={`reader-settings-preview reader--${themeId}`} style={previewStyle}>
        Hắc phong gào thét, trăng lạnh treo cao. Hắn khoác áo bào đen, một mình bước vào màn đêm.
      </div>
      <fieldset>
        <legend>Chủ đề</legend>
        <div className="reader-settings-themes">
          {Object.entries(THEMES).map(([id, label]) => (
            <button key={id} type="button" className={`reader--${id}`} aria-label={`Chủ đề ${label}`}
              aria-pressed={settings.theme === id} onClick={() => onChange('theme', id)}>
              {label}
            </button>
          ))}
        </div>
      </fieldset>

      {themeId === 'custom' && (
        <fieldset className="reader-wcag-picker">
          <legend>Màu tuỳ chỉnh (kiểm tra tương phản WCAG ≥ 4.5:1)</legend>
          <div className="reader-wcag-picker__group">
            <span className="reader-wcag-picker__label">Màu nền</span>
            <div className="reader-wcag-swatches">
              {CUSTOM_BG_SWATCHES.map(sw => (
                <button
                  key={sw.hex}
                  type="button"
                  className={`reader-wcag-swatch${customBg.toLowerCase() === sw.hex ? ' is-selected' : ''}`}
                  style={{ background: sw.hex }}
                  aria-label={`Màu nền ${sw.label}`}
                  aria-pressed={customBg.toLowerCase() === sw.hex}
                  title={sw.label}
                  onClick={() => handleSelectCustomBg(sw.hex)}
                />
              ))}
            </div>
          </div>
          <div className="reader-wcag-picker__group">
            <span className="reader-wcag-picker__label">Màu chữ</span>
            <div className="reader-wcag-swatches">
              {CUSTOM_FG_SWATCHES.map(sw => {
                const ok = readableCombo(customBg, sw.hex)
                return (
                  <button
                    key={sw.hex}
                    type="button"
                    disabled={!ok}
                    className={`reader-wcag-swatch${customFg.toLowerCase() === sw.hex ? ' is-selected' : ''}${ok ? '' : ' is-blocked'}`}
                    style={{ background: sw.hex }}
                    aria-label={ok ? `Màu chữ ${sw.label}` : `Màu chữ ${sw.label} (tương phản quá thấp)`}
                    aria-pressed={customFg.toLowerCase() === sw.hex}
                    title={ok ? sw.label : `${sw.label} — tương phản quá thấp (< 4.5:1)`}
                    onClick={() => ok && onChange('customFg', sw.hex)}
                  />
                )
              })}
            </div>
          </div>
          <div className="reader-wcag-picker__ratio">
            Độ tương phản: <strong>{currentRatio.toFixed(1)}:1</strong> {currentRatio >= 4.5 ? '✓ Đạt chuẩn dễ đọc' : '⚠ Thấp'}
          </div>
        </fieldset>
      )}

      <label>
        Font chữ
        <select aria-label="Font chữ" value={settings.fontFamily} onChange={event => onChange('fontFamily', event.target.value)}>
          {!FONTS.some(([value]) => value === settings.fontFamily) && <option value={settings.fontFamily}>{settings.fontFamily}</option>}
          {FONTS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>

      <fieldset>
        <legend>Căn lề văn bản</legend>
        <div className="reader-settings-align" role="group" aria-label="Căn lề">
          {[
            ['left', 'Căn trái'],
            ['justify', 'Căn đều hai bên'],
          ].map(([val, label]) => (
            <button
              key={val}
              type="button"
              className="reader-align-btn"
              aria-pressed={(settings.textAlign || 'left') === val}
              onClick={() => onChange('textAlign', val)}
            >
              {label}
            </button>
          ))}
        </div>
      </fieldset>

      {[
        ['fontSize', 'Cỡ chữ', 12, 36, 1, 'px'],
        ['contentWidth', 'Độ rộng', 400, 1200, 50, 'px'],
        ['lineHeight', 'Giãn dòng', 1.5, 3, 0.1, ''],
        ['paragraphSpacing', 'Khoảng cách đoạn', 0.6, 2.0, 0.2, 'em'],
      ].map(([key, label, min, max, step, unit]) => {
        const val = Number(settings[key] ?? min)
        return (
          <label key={key}>
            {label}: {val}{unit}
            <input type="range" aria-label={label} min={Math.min(min, val)} max={Math.max(max, val)}
              step={step} value={val} onChange={event => onChange(key, Number(event.target.value))} />
          </label>
        )
      })}

      {(showReaderExtras || showReadModeToggle) && (
        <fieldset>
          <legend>Chế độ đọc</legend>
          <div className="reader-settings-align" role="group" aria-label="Chế độ đọc">
            <button
              type="button"
              aria-pressed={(settings.readMode || 'scroll') === 'scroll'}
              onClick={() => onChange('readMode', 'scroll')}
            >
              Cuộn dọc
            </button>
            <button
              type="button"
              aria-pressed={settings.readMode === 'paged'}
              onClick={() => onChange('readMode', 'paged')}
            >
              Lật trang sách
            </button>
          </div>
          {settings.readMode === 'paged' ? (
            <p className="reader-settings-tts-note" style={{ marginTop: '0.4rem' }}>
              Bố cục 2 trang sách bìa cứng trên màn hình rộng, lật trang bằng phím ←/→, chạm mép hoặc vuốt ngang.
            </p>
          ) : showReaderExtras ? (
            <label className="reader-settings-check" style={{ marginTop: '0.4rem' }}>
              <input
                type="checkbox"
                checked={settings.infiniteScroll === true}
                onChange={event => onChange('infiniteScroll', event.target.checked)}
              />
              Đọc liền mạch (tự nối chương kế khi cuộn cuối)
            </label>
          ) : null}
          {showReaderExtras && (
            <label className="reader-settings-check">
              <input
                type="checkbox"
                checked={settings.doubleTapEditName === true}
                onChange={event => onChange('doubleTapEditName', event.target.checked)}
              />
              Nhấp đúp từ để mở nhanh hộp Sửa name
            </label>
          )}
        </fieldset>
      )}

      {showTts && (
        <fieldset>
          <legend>Giọng đọc (Text-to-Speech)</legend>
          {sortedVoices.length === 0 ? (
            <p className="reader-settings-tts-note">
              Trình duyệt này chưa có giọng đọc nào khả dụng — thử trên Chrome/Edge hoặc cài thêm giọng đọc ở hệ điều hành.
            </p>
          ) : (
            <>
              <label>
                Giọng đọc
                <select
                  aria-label="Giọng đọc"
                  value={settings.ttsVoice}
                  onChange={event => onChange('ttsVoice', event.target.value)}
                >
                  <option value="">Mặc định hệ thống</option>
                  {sortedVoices.map(v => (
                    <option key={v.name} value={v.name}>
                      {v.name} {(v.lang || '').toLowerCase().startsWith('vi') ? '— Tiếng Việt' : `(${v.lang})`}
                    </option>
                  ))}
                </select>
              </label>
              {!hasVietnameseVoice && (
                <p className="reader-settings-tts-note">
                  Không tìm thấy giọng đọc tiếng Việt trên trình duyệt/thiết bị này — sẽ dùng giọng mặc định
                  (có thể phát âm không chuẩn tiếng Việt).
                </p>
              )}
            </>
          )}
          <label>
            Tốc độ đọc: {settings.ttsRate}x
            <input
              type="range" aria-label="Tốc độ đọc"
              min={0.5} max={2} step={0.1}
              value={settings.ttsRate}
              onChange={event => onChange('ttsRate', Number(event.target.value))}
            />
          </label>
          <label className="reader-settings-check">
            <input
              type="checkbox"
              checked={settings.ttsAutoNext !== false}
              onChange={event => onChange('ttsAutoNext', event.target.checked)}
            />
            Hết chương tự đọc tiếp chương sau
          </label>
          <label className="reader-settings-check">
            <input
              type="checkbox"
              checked={settings.ttsAutoScroll !== false}
              onChange={event => onChange('ttsAutoScroll', event.target.checked)}
            />
            Tự cuộn theo đoạn đang đọc
          </label>
        </fieldset>
      )}
      {typeof onOpenReplacementsManager === 'function' && (
        <div style={{ paddingTop: '0.75rem', marginTop: '0.5rem', borderTop: '1px solid rgba(128,128,128,0.2)' }}>
          <button
            type="button"
            onClick={onOpenReplacementsManager}
            className="reader-settings-replacements-btn"
            style={{
              display: 'flex', width: '100%', justifyContent: 'space-between',
              alignItems: 'center', padding: '0.5rem 0.75rem', borderRadius: '0.375rem',
              border: '1px solid rgba(217,119,6,0.3)', cursor: 'pointer', background: 'transparent'
            }}
          >
            <span>✏️ Từ đã sửa thủ công</span>
            <span style={{ fontSize: '0.75rem', fontWeight: 'bold', padding: '0.125rem 0.5rem', borderRadius: '9999px', background: 'rgba(217,119,6,0.2)' }}>
              {customReplacementsCount}
            </span>
          </button>
        </div>
      )}
    </div>
  )
}

ReaderSettingsPanel.propTypes = {
  settings: PropTypes.shape({
    fontSize: PropTypes.number.isRequired,
    fontFamily: PropTypes.string.isRequired,
    theme: PropTypes.string.isRequired,
    contentWidth: PropTypes.number.isRequired,
    lineHeight: PropTypes.number.isRequired,
    textAlign: PropTypes.string,
    paragraphSpacing: PropTypes.number,
    customBg: PropTypes.string,
    customFg: PropTypes.string,
    readMode: PropTypes.oneOf(['scroll', 'paged']),
    infiniteScroll: PropTypes.bool,
    doubleTapEditName: PropTypes.bool,
    ttsVoice: PropTypes.string,
    ttsRate: PropTypes.number,
    ttsAutoNext: PropTypes.bool,
    ttsAutoScroll: PropTypes.bool,
  }).isRequired,
  onChange: PropTypes.func.isRequired,
  ttsVoices: PropTypes.array,
  customReplacementsCount: PropTypes.number,
  onOpenReplacementsManager: PropTypes.func,
  showReaderExtras: PropTypes.bool,
  showReadModeToggle: PropTypes.bool,
}
