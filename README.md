# inference-multi-model-sequence-router-validator
验证多模型序列路由、状态隔离和回退

## 背景

一个请求依次调用多个模型，前一个模型的结果决定下一个路由。某模型版本
更新后，旧 conversation 仍包含前一版本的隐藏状态，路由器可能把请求发给
不兼容模型。本项目实现一个纯函数验证器，复现并检测这类问题。

## 重要说明

**本项目不调用任何真实模型。** `src/router.js` 中的 `routeConversation()`
是纯函数模拟：它只根据输入的 conversation、模型链、状态版本、缓存和
路由/重试事件，计算每个请求*应该*访问的模型，并输出错误模型、失效状态
和恢复动作。没有任何网络请求、API key 或模型推理。

## 输入

- `conversation`：请求序列，每项含 `id`、可选的 `hiddenState`
  （`modelVersion` + `stateVersion`）和 `partial`（部分结果）标记
- `modelChain`：有序模型链，每个模型声明 `version`、`stateVersion`、
  `acceptsStateVersions`（兼容的状态版本）和 `migratesFrom`（可迁移来源）
- `stateVersion`：当前全局状态版本
- `cache`：按会话缓存的隐藏状态（旧版本状态残留的主要来源）
- `events`：路由事件，支持 `rollback`（模型回滚）和 `retry`（重试）

## 输出

- `decisions`：每个请求的目标模型与动作
  （`route` / `migrate` / `fallback` / `rollback` / `error`）
- `errors`：错误模型及原因（如"无兼容模型""重试耗尽"）
- `invalidStates`：失效的隐藏状态（版本不兼容的旧状态）
- `recoveryActions`：恢复动作（状态迁移、回退模型、复用状态、
  缓存失效、重启会话、续跑部分结果）

## 处理的场景

- **模型回滚**：`rollback` 事件后请求路由到旧版本
- **状态迁移**：模型声明 `migratesFrom` 时，旧状态自动迁移到新版本
- **部分结果**：`partial` 标记的请求追加 `resume-partial` 恢复动作
- **链式回退**：重试时跳过已失败模型，级联到下一个兼容模型；
  全部耗尽则报错并建议失效缓存、重启会话

## 运行测试

```sh
node --test
```

测试位于 `test/router.test.js`，覆盖链式回退、版本变化（状态迁移 /
回退 / 不兼容报错）、模型回滚、部分结果和内联隐藏状态检测。
