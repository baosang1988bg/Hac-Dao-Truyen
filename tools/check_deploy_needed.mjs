#!/usr/bin/env node
/**
 * Quyết định workflow deploy_prod.yml có cần build & deploy Cloudflare Workers hay không.
 *
 * Dùng trong GitHub Actions (workflow_run sau CI trên nhánh prod):
 *   node tools/check_deploy_needed.mjs [--force] [--url https://hacdaotruyen.com]
 *
 * - Khi --force (hoặc workflow_dispatch): luôn deploy.
 * - Khi Worker live chưa có commit_sha hoặc lệch Static Assets: luôn deploy để đồng bộ version.
 * - Khi Worker & Assets live đã khớp đúng HEAD: bỏ qua (skip gọn, exit 0).
 * - Ngược lại, chỉ deploy nếu diff từ bản live (hoặc HEAD~1) chạm code ảnh hưởng
 *   Worker/Frontend (src/, frontend/, wrangler.jsonc, package.json, package-lock.json).
 *   Các commit chỉ đổi dữ liệu (novels/, .agents/, docs/, plans/, tools/, tests/, migrations/)
 *   sẽ được bỏ qua sạch sẽ mà không fail job.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const DEPLOYABLE_PREFIXES = ['src/', 'frontend/'];
const DEPLOYABLE_EXACT = new Set(['wrangler.jsonc', 'package.json', 'package-lock.json']);

export function isDeployablePath(filePath) {
  const normalized = String(filePath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized) return false;
  if (DEPLOYABLE_EXACT.has(normalized)) return true;
  return DEPLOYABLE_PREFIXES.some(prefix => normalized.startsWith(prefix));
}

export function decideDeploy({
  force = false,
  headSha = null,
  liveWorkerSha = null,
  liveAssetsSha = null,
  changedFiles = [],
  diffKnown = false,
}) {
  if (force) {
    return { shouldDeploy: true, reason: 'force/workflow_dispatch được yêu cầu' };
  }
  if (!liveWorkerSha) {
    return { shouldDeploy: true, reason: 'Live Worker chưa có APP_COMMIT_SHA — cần deploy để đồng bộ version' };
  }
  if (liveAssetsSha && liveWorkerSha !== liveAssetsSha) {
    return { shouldDeploy: true, reason: `Live Worker (${liveWorkerSha}) lệch Live Assets (${liveAssetsSha})` };
  }
  if (headSha && liveWorkerSha === headSha && (!liveAssetsSha || liveAssetsSha === headSha)) {
    return { shouldDeploy: false, reason: `Production đã chạy đúng commit ${headSha}` };
  }
  if (!diffKnown) {
    return { shouldDeploy: true, reason: 'Không xác định được danh sách file thay đổi — deploy để đảm bảo an toàn' };
  }
  const deployable = changedFiles.filter(isDeployablePath);
  if (deployable.length > 0) {
    return {
      shouldDeploy: true,
      reason: `Có ${deployable.length} file ảnh hưởng Worker/Frontend thay đổi (vd: ${deployable.slice(0, 3).join(', ')})`,
      deployableFiles: deployable,
    };
  }
  return {
    shouldDeploy: false,
    reason: 'Chỉ thay đổi dữ liệu/tài liệu/công cụ ngoài Worker & Frontend — bỏ qua deploy',
  };
}

function parseArgs(argv) {
  const opts = { force: false, url: 'https://hacdaotruyen.com' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--force') opts.force = true;
    else if (argv[i] === '--url' && argv[i + 1]) opts.url = argv[++i].replace(/\/+$/, '');
  }
  return opts;
}

function git(args) {
  try {
    return execFileSync('git', args, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return null;
  }
}

async function fetchJson(url, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const sep = url.includes('?') ? '&' : '?';
    const res = await fetch(`${url}${sep}t=${Date.now()}`, {
      signal: controller.signal,
      headers: { 'Cache-Control': 'no-cache, no-store', Pragma: 'no-cache' },
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function writeGithubOutput(key, value) {
  const outPath = process.env.GITHUB_OUTPUT;
  if (outPath) {
    appendFileSync(outPath, `${key}=${String(value).replace(/[\r\n]+/g, ' ')}\n`, 'utf8');
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const headSha = git(['rev-parse', '--short=8', 'HEAD']);

  let liveWorkerSha = null;
  let liveAssetsSha = null;
  if (!opts.force) {
    const [worker, assets] = await Promise.all([
      fetchJson(`${opts.url}/api/version`),
      fetchJson(`${opts.url}/version.json`),
    ]);
    liveWorkerSha = worker?.commit_sha || null;
    liveAssetsSha = assets?.commit_sha || null;
  }

  let changedFiles = [];
  let diffKnown = false;
  if (!opts.force) {
    const baseRef = liveWorkerSha && git(['cat-file', '-e', `${liveWorkerSha}^{commit}`]) !== null
      ? liveWorkerSha
      : (git(['rev-parse', '--verify', 'HEAD~1']) ? 'HEAD~1' : null);
    if (baseRef) {
      const diffOut = git(['diff', '--name-only', `${baseRef}..HEAD`]);
      if (diffOut !== null) {
        changedFiles = diffOut ? diffOut.split(/\r?\n/).filter(Boolean) : [];
        diffKnown = true;
      }
    }
  }

  const decision = decideDeploy({
    force: opts.force,
    headSha,
    liveWorkerSha,
    liveAssetsSha,
    changedFiles,
    diffKnown,
  });

  console.log(`HEAD SHA        : ${headSha || '—'}`);
  console.log(`Live Worker SHA : ${liveWorkerSha || '—'}`);
  console.log(`Live Assets SHA : ${liveAssetsSha || '—'}`);
  console.log(`Should Deploy   : ${decision.shouldDeploy}`);
  console.log(`Reason          : ${decision.reason}`);

  writeGithubOutput('should_deploy', decision.shouldDeploy ? 'true' : 'false');
  writeGithubOutput('reason', decision.reason);
  writeGithubOutput('head_sha', headSha || '');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => {
    console.error(err?.message || err);
    process.exit(1);
  });
}
