#!/usr/bin/env node
/**
 * Build frontend + deploy Cloudflare Workers kèm APP_COMMIT_SHA & APP_BUILD_TIME
 * đồng nhất giữa Worker (/api/version) và Static Assets (/version.json).
 *
 * Dùng trực tiếp qua `npm run deploy` (macOS, Linux, Windows, Cloudflare Workers Builds).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export function resolveDeployMeta(env = process.env, gitShaFn = null) {
  const rawSha = (
    env.APP_COMMIT_SHA ||
    env.WORKERS_CI_COMMIT_SHA ||
    env.CF_PAGES_COMMIT_SHA ||
    env.GITHUB_SHA ||
    ''
  ).trim();
  let commitSha = rawSha ? rawSha.slice(0, 8) : '';
  if (!commitSha) {
    try {
      commitSha = (gitShaFn ? gitShaFn() : execFileSync('git', ['rev-parse', '--short=8', 'HEAD'], {
        stdio: ['ignore', 'pipe', 'ignore'],
      }).toString().trim()).slice(0, 8);
    } catch {
      commitSha = 'dev';
    }
  }
  const buildTime = (env.APP_BUILD_TIME || '').trim() || new Date().toISOString();
  return { commitSha, buildTime };
}

function runCommand(cmd, args, env) {
  const isWin = process.platform === 'win32';
  const result = spawnSync(cmd, args, {
    stdio: 'inherit',
    env,
    shell: isWin,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function main() {
  const skipBuild = process.argv.includes('--skip-build');
  const { commitSha, buildTime } = resolveDeployMeta();
  const env = {
    ...process.env,
    APP_COMMIT_SHA: commitSha,
    APP_BUILD_TIME: buildTime,
  };

  console.log(`Deploy metadata: APP_COMMIT_SHA=${commitSha}, APP_BUILD_TIME=${buildTime}`);
  if (!skipBuild) {
    runCommand('npm', ['run', 'build:frontend'], env);
  }
  runCommand('npx', [
    'wrangler',
    'deploy',
    '--var', `APP_COMMIT_SHA:${commitSha}`,
    '--var', `APP_BUILD_TIME:${buildTime}`,
  ], env);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
