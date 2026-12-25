# TypeScript 与 Node 内置测试

核心实现使用 Node 24 可直接执行的 TypeScript，并以 Node 内置测试运行器验证。报告、场景和多语言侧车共享大量结构化契约，静态类型检查能提前发现跨适配器字段漂移；因此仅引入 `typescript` 与 `@types/node` 作为开发期工具，不引入运行时框架、测试框架或差异算法库。

## Considered Options

- **纯 JavaScript 与 JSDoc**：依赖更少，但复杂报告契约主要靠人工核对，跨语言适配器增加后回归成本更高。
- **Jest、Vitest 等测试框架**：功能超出当前需要，且与核心自研和最小依赖原则冲突；Node 内置断言与测试运行器已覆盖公开接口测试。

## Consequences

CI 必须执行 TypeScript 静态检查和 Node 全量测试；打包只检查发布内容，不增加编译产物。桌面技术选型 ADR 顺延为 0006。
