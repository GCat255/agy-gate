import test from 'node:test';
import assert from 'node:assert/strict';
import {
  agyFastSummary,
  buildMenuRows,
  configSummary,
  updatesSummary,
} from '../src/occ/app.mjs';
import { drawScreen } from '../src/occ/render.mjs';

test('buildMenuRows renders a compact 6-row menu for stopped and running states', () => {
  const stoppedRows = buildMenuRows(
    {
      state: 'stopped',
      instances: [],
      port: 3000,
      routerMode: 'router',
      agyLocal: '0.2.0',
      agyFast: { installed: true, enabled: true, healthy: true, version: '0.3.3' },
      latest: { openchamber: null, opencode: null },
      latestState: 'ok',
      syncInfo: { state: 'up-to-date', behind: 0 },
      syncState: 'up-to-date',
      quotaAuth: { connected: true, email: 'u@example.com' },
      quotaHealth: { status: 'ready-stopped' },
    },
    { routerAvailable: true },
  );

  assert.equal(stoppedRows.length, 6);
  assert.deepEqual(
    stoppedRows.map((r) => r.id),
    ['start', 'router', 'agy-fast', 'updates', 'config', 'quit'],
  );
  assert.equal(stoppedRows[0].label, '启动服务');
  assert.match(stoppedRows[0].right, /已停止/);
  assert.equal(stoppedRows[1].right, '分流网关');
  assert.equal(stoppedRows[2].label, 'Agy Fast');
  assert.equal(stoppedRows[2].right, '已开启 · v0.3.3');
  assert.equal(stoppedRows[2].enabled, true);
  assert.equal(stoppedRows[3].right, '已是最新');
  assert.equal(stoppedRows[4].right, '授权与扩展就绪');

  const runningRows = buildMenuRows(
    {
      state: 'running',
      instances: [{ pid: 4321, port: 3000 }],
      port: 3000,
      routerMode: 'native',
      agyLocal: null,
      agyFast: { installed: true, enabled: false, healthy: false, version: '0.3.3' },
      latest: { openchamber: '1.2.0', opencode: '2.1.0' },
      latestState: 'ok',
      obLocal: '1.1.0',
      ocLocal: '2.1.0',
      syncInfo: { state: 'behind', behind: 2 },
      syncState: 'behind',
      quotaAuth: { connected: false, email: null },
      quotaHealth: null,
    },
    { routerAvailable: true },
  );

  assert.equal(runningRows.length, 6);
  assert.deepEqual(
    runningRows.map((r) => r.id),
    ['service', 'router', 'agy-fast', 'updates', 'config', 'quit'],
  );
  assert.equal(runningRows[0].label, '服务控制');
  assert.match(runningRows[0].right, /PID 4321/);
  assert.equal(runningRows[1].right, '原生 OpenCode');
  assert.equal(runningRows[2].right, '已关闭 · v0.3.3');
  assert.equal(runningRows[2].enabled, true);
  assert.equal(runningRows[3].right, '有更新：openchamber 1.1.0→1.2.0 · 仓库 +2');
  assert.equal(runningRows[4].right, '用量未授权');
});

test('agyFastSummary, updatesSummary, and configSummary handle missing and error states', () => {
  assert.equal(agyFastSummary({ agyFast: null }), '检查中…');
  assert.equal(agyFastSummary({ agyFast: { installed: false }, agyLocal: '0.2.0' }), '未安装 · Enter 安装');
  assert.equal(agyFastSummary({ agyFast: { installed: false }, agyLocal: null }), '未安装（缺 agy）');
  assert.equal(
    updatesSummary({ latestState: 'offline', syncState: 'offline', syncInfo: { state: 'offline' } }),
    '离线',
  );
  assert.equal(
    configSummary({ quotaAuth: { connected: true }, quotaHealth: { status: 'op-error' } }, true),
    '✗ 用量查询异常',
  );
});

test('drawScreen clears to end of line on TTY so submenus do not leave stale characters', () => {
  const origIsTTY = process.stdout.isTTY;
  const origWrite = process.stdout.write;
  let captured = '';
  try {
    process.stdout.isTTY = true;
    process.stdout.write = (chunk) => {
      captured += String(chunk);
      return true;
    };
    drawScreen(
      {
        state: 'running',
        instances: [{ pid: 1 }],
        port: 3000,
        selected: 0,
        pick: {
          title: '服务控制',
          index: 0,
          items: [
            { id: 'restart', label: '重启服务', right: '', enabled: true },
            { id: 'stop', label: '停止服务', right: '', enabled: true },
          ],
        },
        renderedLines: 0,
      },
      [],
      { spinLabel: '', spinFrame: 0, spinStartedAt: 0 },
    );
    assert.match(captured, /服务控制[^\n]*\x1b\[K/);
  } finally {
    process.stdout.isTTY = origIsTTY;
    process.stdout.write = origWrite;
  }
});
