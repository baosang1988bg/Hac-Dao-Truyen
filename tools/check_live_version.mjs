#!/usr/bin/env node
/**
 * Đối chiếu phiên bản code (git HEAD / origin/prod) với bản đang chạy trên web
 * (Worker /api/version và Static Assets /version.json).
 *
 * Dùng:
 *   npm run check:version
 *   node tools/check_live_version.mjs --url https://hacdaotruyen.com --expected <sha>
 */
import { execSync } from 'node:child_process';

function parseArgs(argv) {
  const opts = { url: 'https://hacdaotruyen.com', expected: null, retries: 5, delayMs: 3000 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--url' && argv[i + 1]) opts.url = argv[++i].replace(/\/+$/, '');
    else if (argv[i] === '--expected' && argv[i + 1]) opts.expected = argv[++i].trim();
    else if (argv[i] === '--retries' && argv[i + 1]) opts.retries = Math.max(1, parseInt(argv[++i], 10) || 1);
    else if (argv[i] === '--delay-ms' && argv[i + 1]) opts.delayMs = Math.max(0, parseInt(argv[++i], 10) || 0);
  }
  return opts;
}

function gitSha(ref) {
  try {
    return execSync(`git rev-parse --short=8 ${ref}`, { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim();
  } catch {
    return null;
  }
}

async function fetchJson(url) {
  const sep = url.includes('?') ? '&' : '?';
  const res = await fetch(`${url}${sep}t=${Date.now()}`, {
    headers: { 'Cache-Control': 'no-cache, no-store', Pragma: 'no-cache' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.json();
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function checkOnce(baseUrl) {
  const [workerRes, assetsRes] = await Promise.allSettled([
    fetchJson(`${baseUrl}/api/version`),
    fetchJson(`${baseUrl}/version.json`),
  ]);
  const worker = workerRes.status === 'fulfilled' ? workerRes.value : null;
  const assets = assetsRes.status === 'fulfilled' ? assetsRes.value : null;
  return {
    workerRes,
    assetsRes,
    worker,
    assets,
    workerSha: worker?.commit_sha || null,
    assetsSha: assets?.commit_sha || null,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const localHead = gitSha('HEAD');
  const originProd = gitSha('origin/prod');

  const maxAttempts = opts.expected ? opts.retries : 1;
  let result = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    result = await checkOnce(opts.url);
    if (!opts.expected) break;
    if (result.workerSha === opts.expected && result.assetsSha === opts.expected) break;
    if (attempt < maxAttempts) {
      console.log(
        `Attempt ${attempt}/${maxAttempts}: Worker=${result.workerSha || '—'}, Assets=${result.assetsSha || '—'} (expected ${opts.expected}) — retrying in ${opts.delayMs}ms...`
      );
      await sleep(opts.delayMs);
    }
  }

  const { workerRes, assetsRes, worker, workerSha, assetsSha } = result;

  console.log(`Target URL   : ${opts.url}`);
  console.log(`Local HEAD   : ${localHead || '—'}`);
  console.log(`origin/prod  : ${originProd || '—'}`);
  console.log(`Live Worker  : ${workerSha || '—'}${worker?.cf_version_id ? ` (CF ${String(worker.cf_version_id).slice(0, 8)})` : ''}`);
  console.log(`Live Assets  : ${assetsSha || '—'}`);
  if (workerRes.status === 'rejected') console.warn(`Worker error : ${workerRes.reason?.message}`);
  if (assetsRes.status === 'rejected') console.warn(`Assets error : ${assetsRes.reason?.message}`);

  if (opts.expected) {
    const ok = workerSha === opts.expected && assetsSha === opts.expected;
    console.log(`Expected SHA : ${opts.expected} -> ${ok ? 'MATCH' : 'MISMATCH'}`);
    process.exit(ok ? 0 : 1);
  }

  if (workerSha && assetsSha && workerSha !== assetsSha) {
    console.error('Status       : MISMATCH (Worker != Static Assets)');
    process.exit(2);
  }
  if (originProd && workerSha && assetsSha) {
    const matchProd = workerSha === originProd && assetsSha === originProd;
    console.log(`Status       : ${matchProd ? 'MATCH origin/prod' : 'OUTDATED vs origin/prod'}`);
  }
}

main().catch(err => {
  console.error(err?.message || err);
  process.exit(1);
});
