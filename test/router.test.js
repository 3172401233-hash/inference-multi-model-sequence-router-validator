import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routeConversation, ACTIONS } from '../src/router.js';

const chain = [
  {
    name: 'router-a',
    version: '2.0',
    stateVersion: 's2',
    acceptsStateVersions: ['s2'],
    migratesFrom: ['s1'],
  },
  {
    name: 'worker-b',
    version: '3.1',
    stateVersion: 's2',
    acceptsStateVersions: ['s2'],
  },
  {
    name: 'legacy-c',
    version: '1.4',
    stateVersion: 's1',
    acceptsStateVersions: ['s1'],
  },
];

test('正常链式路由：每个请求依次访问链上对应模型', () => {
  const result = routeConversation({
    conversation: [{ id: 'r1' }, { id: 'r2' }, { id: 'r3' }],
    modelChain: chain,
    stateVersion: 's2',
    cache: {},
    events: [],
  });
  assert.deepEqual(
    result.decisions.map((d) => d.model.name),
    ['router-a', 'worker-b', 'legacy-c'],
  );
  assert.ok(result.decisions.every((d) => d.action === ACTIONS.ROUTE));
  assert.equal(result.errors.length, 0);
});

test('版本变化：缓存旧状态可迁移时执行状态迁移', () => {
  const result = routeConversation({
    conversation: [{ id: 'r1' }],
    modelChain: chain,
    stateVersion: 's2',
    cache: { default: { modelVersion: '1.0', stateVersion: 's1' } },
    events: [],
  });
  const [decision] = result.decisions;
  assert.equal(decision.action, ACTIONS.MIGRATE);
  assert.equal(decision.model.name, 'router-a');
  assert.equal(result.invalidStates.length, 1);
  assert.equal(result.invalidStates[0].stateVersion, 's1');
  assert.ok(
    result.recoveryActions.some((r) => r.type === 'migrate-state' && r.to === 's2'),
  );
});

test('版本变化：状态不可迁移时回退到兼容旧状态的模型', () => {
  const incompatibleChain = [
    { name: 'router-a', version: '2.0', stateVersion: 's2', acceptsStateVersions: ['s2'] },
    { name: 'legacy-c', version: '1.4', stateVersion: 's1', acceptsStateVersions: ['s1'] },
  ];
  const result = routeConversation({
    conversation: [{ id: 'r1' }],
    modelChain: incompatibleChain,
    stateVersion: 's2',
    cache: { default: { modelVersion: '1.0', stateVersion: 's1' } },
    events: [],
  });
  const [decision] = result.decisions;
  assert.equal(decision.action, ACTIONS.FALLBACK);
  assert.equal(decision.model.name, 'legacy-c');
  assert.ok(result.recoveryActions.some((r) => r.type === 'reuse-state'));
});

test('版本变化：无兼容模型时报错误模型、失效状态和恢复动作', () => {
  const strictChain = [
    { name: 'router-a', version: '2.0', stateVersion: 's2', acceptsStateVersions: ['s2'] },
  ];
  const result = routeConversation({
    conversation: [{ id: 'r1' }],
    modelChain: strictChain,
    stateVersion: 's2',
    cache: { default: { modelVersion: '1.0', stateVersion: 's1' } },
    events: [],
  });
  assert.equal(result.decisions[0].action, ACTIONS.ERROR);
  assert.equal(result.errors[0].model, 'router-a');
  assert.equal(result.invalidStates[0].stateVersion, 's1');
  assert.ok(result.recoveryActions.some((r) => r.type === 'invalidate-cache'));
  assert.ok(result.recoveryActions.some((r) => r.type === 'restart-conversation'));
});

test('链式回退：重试事件触发回退，回退再失败则级联到下一个兼容模型', () => {
  const result = routeConversation({
    conversation: [{ id: 'r1' }],
    modelChain: chain,
    stateVersion: 's2',
    cache: { default: { modelVersion: '2.0', stateVersion: 's2' } },
    events: [{ type: 'retry', requestId: 'r1', tried: ['router-a'] }],
  });
  const [decision] = result.decisions;
  assert.equal(decision.action, ACTIONS.FALLBACK);
  assert.equal(decision.model.name, 'worker-b');
});

test('链式回退：所有候选都失败时重试耗尽并报错', () => {
  const narrowChain = [
    { name: 'router-a', version: '2.0', stateVersion: 's2', acceptsStateVersions: ['s2'] },
    { name: 'legacy-c', version: '1.4', stateVersion: 's1', acceptsStateVersions: ['s1'] },
  ];
  const result = routeConversation({
    conversation: [{ id: 'r1' }],
    modelChain: narrowChain,
    stateVersion: 's2',
    cache: { default: { modelVersion: '2.0', stateVersion: 's2' } },
    events: [{ type: 'retry', requestId: 'r1', tried: ['router-a'] }],
  });
  assert.equal(result.decisions[0].action, ACTIONS.ERROR);
  assert.match(result.errors[0].reason, /重试耗尽/);
  assert.ok(result.recoveryActions.some((r) => r.type === 'invalidate-cache'));
});

test('模型回滚：回滚事件后请求路由到旧版本', () => {
  const result = routeConversation({
    conversation: [{ id: 'r1' }],
    modelChain: chain,
    stateVersion: 's2',
    cache: {},
    events: [{ type: 'rollback', model: 'router-a', toVersion: '1.9' }],
  });
  const [decision] = result.decisions;
  assert.equal(decision.action, ACTIONS.ROLLBACK);
  assert.equal(decision.model.version, '1.9');
  assert.ok(
    result.recoveryActions.some((r) => r.type === 'rollback' && r.toVersion === '1.9'),
  );
});

test('部分结果：携带 partial 标记的请求追加重续恢复动作', () => {
  const result = routeConversation({
    conversation: [{ id: 'r1' }, { id: 'r2', partial: true }],
    modelChain: chain,
    stateVersion: 's2',
    cache: {},
    events: [],
  });
  const second = result.decisions[1];
  assert.ok(second.recovery.some((r) => r.type === 'resume-partial' && r.requestId === 'r2'));
});

test('消息内联隐藏状态：旧版本状态随 conversation 传递时同样被检测', () => {
  const result = routeConversation({
    conversation: [
      { id: 'r1', hiddenState: { modelVersion: '1.0', stateVersion: 's1' } },
    ],
    modelChain: chain,
    stateVersion: 's2',
    cache: {},
    events: [],
  });
  assert.equal(result.decisions[0].action, ACTIONS.MIGRATE);
  assert.equal(result.invalidStates.length, 1);
});
