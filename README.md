# dsh-harness-rsi

DeepSeek Harness（DSH）的一个外置 bundle 插件：把 **Harness² 式的递归 harness 自改进环**
搬进 DSH 会话里，让「改进一套 harness」变成六个可调用的工具。

对给定任务跑 **Propose → Probe → Compose** 环：提出候选 harness → 每个候选起一个探测会话实测 →
行为对比（diff + 可复现证据）→ **人工确认后**才写入项目本地经验库；再用 A/B 在真实任务集上验证
采纳是否带来净收益。**候选 ≠ 采纳**：没有人工那一步，改进环不会往经验库里写任何东西。

## 布局

```text
plugin/          插件本体（DSH bundle：@local/dsh-harness-rsi）
  index.js       bundle 入口，注册 6 个工具
  src/           22 个纯 JS 模块（无第三方依赖、无构建步骤）
  test/          21 个 node:test 用例，全部 0 模型调用
  cordis.patch.yml  bundle 挂载与默认配置（预算、自动采纳关闭、评分 judge 关闭）
  README.md      工具面 / 配置 / 语义 / 安全面 的完整说明
tasks-real/      单测夹具（真实维护任务 rt01 的声明 + base 树），与 plugin/ 同级
LICENSE          MIT
```

面向使用者的说明都在 **[plugin/README.md](plugin/README.md)**：六个工具的入参与行为、经验库语义、
配置键、任务声明制与 base 树选择、运行状态语义、安全面（白名单 / 评分词过滤 / 大小上限 / 快照回滚 /
预算硬停）、回滚与卸载。

## 安装

```text
# 已上架 DSH 市场后：搜索 "harness-rsi" 安装

# 命令行（插件在子目录）
dsh plugin --profile <profile> add github:orphiczhou/dsh-harness-rsi#path:/plugin

# 本地开发
git clone https://github.com/orphiczhou/dsh-harness-rsi
dsh plugin --profile <profile> link <clone>/plugin
```

需要 DSH（Desktop 或 CLI profile 均可）与 Node ≥ 20。插件是外置 bundle，只使用 node 内置模块，
不 import `@deepseek-ai/*`。

## 自测

```powershell
cd plugin
npm test        # node --test "test/*.test.js" —— 纯单测，不产生模型调用
```

## 使用前提与注意

- 改进环会**真的起子会话并调用模型**（默认预算 `modelCalls: 8` / `tokens: 300000` / `wallMs: 900000`，
  超限硬停并保留证据）。先按需调低预算再挂机。
- `autoAdopt` 默认 `false`：写经验库的唯一入口是 `rsi_accept`（人工采纳，带快照与失败回滚）。
- 本仓库是研究性 POC，接口与经验库格式可能继续变动；按 MIT 提供，不含任何保证。

## License

MIT，见 [LICENSE](LICENSE)。
