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
  const opts = { url: 'https://hacdaotruyen.com', expected: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--url' && argv[i + 1]) opts.url = argv[++i].replace(/\/+$/, '');
    else if (argv[i] === '--expected' && argv[i + 1]) opts.expected = argv[++i].trim();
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
  const res = await fetch(url, { headers: { 'Cache-Control': 'no-cache' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.json();
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const localHead = gitSha('HEAD');
  const originProd = gitSha('origin/prod');

  const [workerRes, assetsRes] = await Promise.allSettled([
    fetchJson(`${opts.url}/api/version`),
    fetchJson(`${opts.url}/version.json`),
  ]);

  const worker = workerRes.status === 'fulfilled' ? workerRes.value : null;
  const assets = assetsRes.status === 'fulfilled' ? assetsRes.value : null;

  const workerSha = worker?.commit_sha || null;
  const assetsSha = assets?.commit_sha || null;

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
