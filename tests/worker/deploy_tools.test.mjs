import test from 'node:test';
import assert from 'node:assert/strict';

import { isDeployablePath, decideDeploy } from '../../tools/check_deploy_needed.mjs';
import { resolveDeployMeta } from '../../tools/deploy_worker.mjs';

test('isDeployablePath nhận diện đúng file ảnh hưởng Worker/Frontend', () => {
  assert.equal(isDeployablePath('src/index.js'), true);
  assert.equal(isDeployablePath('frontend/src/App.jsx'), true);
  assert.equal(isDeployablePath('frontend\\public\\_headers'), true);
  assert.equal(isDeployablePath('wrangler.jsonc'), true);
  assert.equal(isDeployablePath('package.json'), true);
  assert.equal(isDeployablePath('package-lock.json'), true);

  assert.equal(isDeployablePath('novels/lanh-chua/novel.json'), false);
  assert.equal(isDeployablePath('.agents/WORKLOG.md'), false);
  assert.equal(isDeployablePath('tools/auto_check_novel.py'), false);
  assert.equal(isDeployablePath('migrations/021_comments_v2.sql'), false);
  assert.equal(isDeployablePath('docs/RUNBOOK.md'), false);
  assert.equal(isDeployablePath(''), false);
});

test('decideDeploy: force luôn deploy', () => {
  const res = decideDeploy({
    force: true,
    headSha: '7a35e81f',
    liveWorkerSha: '7a35e81f',
    liveAssetsSha: '7a35e81f',
    changedFiles: ['.agents/WORKLOG.md'],
    diffKnown: true,
  });
  assert.equal(res.shouldDeploy, true);
});

test('decideDeploy: Live Worker thiếu commit_sha luôn deploy để đồng bộ version', () => {
  const res = decideDeploy({
    headSha: '7a35e81f',
    liveWorkerSha: null,
    liveAssetsSha: '7a35e81f',
    changedFiles: [],
    diffKnown: true,
  });
  assert.equal(res.shouldDeploy, true);
  assert.match(res.reason, /APP_COMMIT_SHA/);
});

test('decideDeploy: Worker lệch Assets luôn deploy', () => {
  const res = decideDeploy({
    headSha: '9319a893',
    liveWorkerSha: '7a35e81f',
    liveAssetsSha: '9319a893',
    changedFiles: [],
    diffKnown: true,
  });
  assert.equal(res.shouldDeploy, true);
});

test('decideDeploy: production đã chạy đúng HEAD → bỏ qua', () => {
  const res = decideDeploy({
    headSha: '9319a893',
    liveWorkerSha: '9319a893',
    liveAssetsSha: '9319a893',
    changedFiles: ['src/index.js'],
    diffKnown: true,
  });
  assert.equal(res.shouldDeploy, false);
});

test('decideDeploy: chỉ đổi dữ liệu/docs/tools → bỏ qua deploy', () => {
  const res = decideDeploy({
    headSha: 'bbbb2222',
    liveWorkerSha: 'aaaa1111',
    liveAssetsSha: 'aaaa1111',
    changedFiles: [
      'novels/lanh-chua/novel.json',
      '.agents/WORKLOG.md',
      'tools/.cloud_sync_budget.json',
      'tests/test_auto_check_novel.py',
    ],
    diffKnown: true,
  });
  assert.equal(res.shouldDeploy, false);
});

test('decideDeploy: có file trong src/ hoặc frontend/ thay đổi → deploy', () => {
  const res = decideDeploy({
    headSha: 'bbbb2222',
    liveWorkerSha: 'aaaa1111',
    liveAssetsSha: 'aaaa1111',
    changedFiles: ['.agents/WORKLOG.md', 'src/index.js'],
    diffKnown: true,
  });
  assert.equal(res.shouldDeploy, true);
  assert.deepEqual(res.deployableFiles, ['src/index.js']);
});

test('decideDeploy: không xác định được diff → deploy để an toàn', () => {
  const res = decideDeploy({
    headSha: 'bbbb2222',
    liveWorkerSha: 'aaaa1111',
    liveAssetsSha: 'aaaa1111',
    changedFiles: [],
    diffKnown: false,
  });
  assert.equal(res.shouldDeploy, true);
});

test('resolveDeployMeta ưu tiên APP_COMMIT_SHA, WORKERS_CI_COMMIT_SHA, GITHUB_SHA rồi git', () => {
  assert.equal(
    resolveDeployMeta({ APP_COMMIT_SHA: '1234567890abcdef', APP_BUILD_TIME: '2026-12-05T00:00:00Z' }).commitSha,
    '12345678',
  );
  assert.equal(
    resolveDeployMeta({ WORKERS_CI_COMMIT_SHA: 'abcdef1234567890' }).commitSha,
    'abcdef12',
  );
  assert.equal(
    resolveDeployMeta({ GITHUB_SHA: 'fedcba9876543210' }).commitSha,
    'fedcba98',
  );
  assert.equal(
    resolveDeployMeta({}, () => 'deadbeef').commitSha,
    'deadbeef',
  );
});
