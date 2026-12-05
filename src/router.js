// 多模型序列路由验证器。
// 纯函数模拟：不调用任何真实模型，仅根据 conversation、模型链、
// 状态版本、缓存与路由/重试事件，计算每个请求应访问的模型。

export const ACTIONS = Object.freeze({
  ROUTE: 'route',
  MIGRATE: 'migrate',
  FALLBACK: 'fallback',
  ROLLBACK: 'rollback',
  ERROR: 'error',
});

function acceptsState(model, stateVersion) {
  return (model.acceptsStateVersions ?? []).includes(stateVersion);
}

function canMigrateFrom(model, stateVersion) {
  return (model.migratesFrom ?? []).includes(stateVersion);
}

// 在模型链中寻找与给定状态版本兼容的回退模型。
function findFallback(chain, stateVersion, exclude) {
  return chain.find((m) => !exclude.has(m.name) && acceptsState(m, stateVersion));
}

function applyRollbackEvents(chain, events) {
  const rolledBack = new Map();
  for (const event of events) {
    if (event.type === 'rollback') {
      rolledBack.set(event.model, event.toVersion);
    }
  }
  if (rolledBack.size === 0) return { chain, rolledBack };
  const nextChain = chain.map((m) =>
    rolledBack.has(m.name) ? { ...m, version: rolledBack.get(m.name) } : m,
  );
  return { chain: nextChain, rolledBack };
}

/**
 * 计算 conversation 中每个请求应访问的模型。
 *
 * @param {object} input
 * @param {Array<{id:string, hiddenState?:{modelVersion:string,stateVersion:string}, partial?:boolean}>} input.conversation
 * @param {Array<{name:string, version:string, stateVersion:string, acceptsStateVersions?:string[], migratesFrom?:string[]}>} input.modelChain
 * @param {string} input.stateVersion 当前全局状态版本
 * @param {Object<string, {modelVersion:string, stateVersion:string}>} input.cache 会话隐藏状态缓存
 * @param {Array<object>} input.events 路由/重试/回滚事件
 */
export function routeConversation(input) {
  const {
    conversation = [],
    modelChain = [],
    stateVersion,
    cache = {},
    events = [],
    conversationId = 'default',
  } = input;

  const { chain, rolledBack } = applyRollbackEvents(modelChain, events);
  const retries = new Map();
  for (const event of events) {
    if (event.type === 'retry') retries.set(event.requestId, event);
  }

  const decisions = [];
  const errors = [];
  const invalidStates = [];
  const recoveryActions = [];

  const cached = cache[conversationId] ?? null;
  // 旧 conversation 携带的隐藏状态（缓存优先，其次消息内联状态）。
  let pendingState = cached;

  for (let index = 0; index < conversation.length; index += 1) {
    const request = conversation[index];
    const baseModel = chain[Math.min(index, chain.length - 1)];
    const invalid = [];
    const recovery = [];
    let model = baseModel;
    let action = ACTIONS.ROUTE;
    let reason = null;

    const state = request.hiddenState ?? pendingState;

    if (rolledBack.has(baseModel.name)) {
      action = ACTIONS.ROLLBACK;
      recovery.push({
        type: 'rollback',
        model: baseModel.name,
        toVersion: rolledBack.get(baseModel.name),
      });
    }

    if (state && !acceptsState(model, state.stateVersion)) {
      invalid.push({
        requestId: request.id,
        stateVersion: state.stateVersion,
        modelVersion: state.modelVersion,
        reason: `模型 ${model.name}@${model.version} 不接受状态版本 ${state.stateVersion}`,
      });

      if (canMigrateFrom(model, state.stateVersion)) {
        if (action !== ACTIONS.ROLLBACK) action = ACTIONS.MIGRATE;
        recovery.push({
          type: 'migrate-state',
          from: state.stateVersion,
          to: model.stateVersion ?? stateVersion,
        });
        pendingState = {
          modelVersion: model.version,
          stateVersion: model.stateVersion ?? stateVersion,
        };
      } else {
        const tried = new Set([model.name]);
        const fallback = findFallback(chain, state.stateVersion, tried);
        if (fallback) {
          model = fallback;
          action = ACTIONS.FALLBACK;
          recovery.push({
            type: 'fallback-model',
            from: baseModel.name,
            to: fallback.name,
          });
          recovery.push({ type: 'reuse-state', stateVersion: state.stateVersion });
        } else {
          action = ACTIONS.ERROR;
          reason = `无兼容模型可处理状态版本 ${state.stateVersion}`;
          recovery.push({ type: 'invalidate-cache', conversationId });
          recovery.push({ type: 'restart-conversation', conversationId });
          pendingState = null;
        }
      }
    } else if (state) {
      pendingState = {
        modelVersion: model.version,
        stateVersion: state.stateVersion,
      };
    }

    // 重试事件：在已有决策基础上叠加链式回退。
    const retry = retries.get(request.id);
    if (retry && action !== ACTIONS.ERROR) {
      const tried = new Set([model.name, ...(retry.tried ?? [])]);
      const fallback = findFallback(
        chain,
        pendingState?.stateVersion ?? stateVersion,
        tried,
      );
      if (fallback) {
        recovery.push({ type: 'fallback-model', from: model.name, to: fallback.name });
        model = fallback;
        action = ACTIONS.FALLBACK;
      } else {
        action = ACTIONS.ERROR;
        reason = `重试耗尽：请求 ${request.id} 没有可用的回退模型`;
        recovery.push({ type: 'invalidate-cache', conversationId });
      }
    }

    // 部分结果：前一请求只产出了部分结果，需要恢复动作。
    if (request.partial && action !== ACTIONS.ERROR) {
      recovery.push({ type: 'resume-partial', requestId: request.id });
    }

    if (action === ACTIONS.ERROR) {
      errors.push({ requestId: request.id, model: model.name, reason });
    }
    invalidStates.push(...invalid);
    recoveryActions.push(...recovery.map((r) => ({ requestId: request.id, ...r })));

    decisions.push({
      requestId: request.id,
      model: { name: model.name, version: model.version },
      action,
      reason,
      invalidStates: invalid,
      recovery,
    });
  }

  return { decisions, errors, invalidStates, recoveryActions };
}
