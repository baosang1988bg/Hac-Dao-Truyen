import { execSync } from 'node:child_process'
import process from 'node:process'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

function resolveBuildMeta() {
  const envSha = (process.env.APP_COMMIT_SHA || process.env.WORKERS_CI_COMMIT_SHA || process.env.GITHUB_SHA || '').trim()
  let commitSha = envSha ? envSha.slice(0, 8) : ''
  if (!commitSha) {
    try {
      commitSha = execSync('git rev-parse --short=8 HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
        .toString()
        .trim()
    } catch {
      commitSha = 'dev'
    }
  }
  const buildTime = (process.env.APP_BUILD_TIME || '').trim() || new Date().toISOString()
  return { commit_sha: commitSha, build_time: buildTime }
}

const buildMeta = resolveBuildMeta()

// Xuất version.json vào dist/ để đối chiếu Static Assets đang phục vụ trên Cloudflare
function emitVersionJsonPlugin(meta) {
  return {
    name: 'emit-version-json',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'version.json',
        source: JSON.stringify(meta, null, 2) + '\n',
      })
    },
  }
}

// Tách vendor thành chunk ổn định (đổi code app không làm đổi hash vendor →
// trình duyệt/service worker giữ cache lâu hơn).
const MARKDOWN_PKGS = /[\\/]node_modules[\\/](react-markdown|remark-[^\\/]+|rehype-[^\\/]+|micromark[^\\/]*|unified|mdast-[^\\/]+|hast-[^\\/]+|unist-[^\\/]+|vfile[^\\/]*|bail|trough|is-plain-obj|devlop|decode-named-character-reference|character-entities[^\\/]*|property-information|space-separated-tokens|comma-separated-tokens|html-url-attributes|zwitch|longest-streak|markdown-table|ccount|estree-util-[^\\/]+|style-to-js|style-to-object|inline-style-parser|trim-lines|unified|extend)[\\/]/
const REACT_PKGS = /[\\/]node_modules[\\/](react|react-dom|react-router|react-router-dom|@remix-run[\\/]router|scheduler)[\\/]/

function manualChunks(id) {
  if (!id.includes('node_modules')) return undefined
  if (REACT_PKGS.test(id)) return 'vendor-react'
  if (/[\\/]node_modules[\\/]axios[\\/]/.test(id)) return 'vendor-axios'
  if (MARKDOWN_PKGS.test(id)) return 'vendor-markdown'
  if (/[\\/]node_modules[\\/]lucide-react[\\/]/.test(id)) return 'vendor-icons'
  return undefined
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), emitVersionJsonPlugin(buildMeta)],
  define: {
    __APP_COMMIT_SHA__: JSON.stringify(buildMeta.commit_sha),
    __APP_BUILD_TIME__: JSON.stringify(buildMeta.build_time),
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      output: { manualChunks },
    },
  },
  // Khi dev local, proxy /api → FastAPI backend
  server: {
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4444',
        changeOrigin: true,
      },
    },
  },
})
