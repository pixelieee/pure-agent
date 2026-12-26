# Pure Agent

**模型，原样呈现。** 一个纯粹由模型驱动的编程 agent。

pure 的 harness 只做模型自己做不到的事：看见代码、动手执行、守住边界。其余的，全交给模型。

[pure-agent.dev](https://pure-agent.dev/zh/) · [English](README.md)

## 完整的系统提示词

pure 不教模型做事。在你的第一条消息之前，它只说下面这几行，然后是你自己的指令文件和技能：

```text
You are a coding agent. You work through tools.
Working directory: /home/you/project
Platform: POSIX; shell: bash
Be concise.
A <notice source="..."> block in a user message is context from this environment (the user's hooks, changed instruction files), not something the user typed.
```

pure 可能发给模型的其他每一行，都逐字列在 [what pure sends](packages/code/docs/what-pure-sends.md)（英文）里。
工具截断或跳过了输出，会告诉模型。没有遥测。

## 安装

Node.js 20 或更高版本：

```sh
npm install -g https://github.com/pixelieee/pure-agent/releases/latest/download/pure.tgz
```

从最新的 [Release](https://github.com/pixelieee/pure-agent/releases) 安装 `pure` 命令：一个文件，依赖都在里面。想从源码构建，见[快速开始](packages/code/docs/quickstart.md#build-from-source)（英文）。

## 30 秒上手

```sh
export OPENAI_API_KEY="<your key>"            # 或 ANTHROPIC_API_KEY
cd your-project
pure
```

输入你想做的事，按回车。pure 在每次编辑和运行命令之前都会先问你；`?` 列出按键，`/` 列出命令。在 shell 里跑一个任务：

```sh
pure "explain what src/index.ts exports"
```

细节见[快速开始](packages/code/docs/quickstart.md)（英文）。

## 包

`pure` 构建在 `@pure-agent/core` 和 `@pure-agent/ai` 之上。要构建自己的 agent，请用 `pure-harness`（还没有发布到 npm）：一次导入，两者都有。

| 包 | 说明 |
|---|---|
| [`pure-harness`](packages/harness) | 构建你自己的 agent：`core` 和 `ai` 对外承诺的接口，附示例 |
| [`@pure-agent/ai`](packages/ai) | 和模型对话：消息类型、`Provider` 接口、Anthropic 与 OpenAI Responses / Chat Completions 适配器、模型目录 |
| [`@pure-agent/core`](packages/core) | agent 本身：循环、只追加的日志、工具、权限关卡、`Executor` 端口及其本地适配器 |
| [`@pure-agent/tui`](packages/tui) | 无依赖的终端 UI 工具包：按键解码、文本宽度、主题、差量渲染、编辑器、Markdown、选择器 |
| [`@pure-agent/code`](packages/code) | `pure` 命令 |
| [`@pure-agent/team`](packages/team) | 多个 agent 协作：组长与成员、并行、流水线、竞速、审查循环 |
| [`@pure-agent/mcp`](packages/mcp) | MCP 客户端：stdio 与 streamable HTTP 服务器，其工具作为延迟加载的工具提供 |
| [`@pure-agent/bench`](packages/bench) | `pure-bench`：在你自己的用例、SWE-bench 和 Harbor 格式的任务上运行 agent |

## 文档

文档目前只有英文。

- [pure 文档](packages/code/docs/index.md)：快速开始、TUI、按键、命令、模型服务、配置、会话、权限、JSON 与 RPC、终端。
- 各个包的 README 介绍其 API。
- [ARCHITECTURE.md](ARCHITECTURE.md)：代码如何组织，依赖朝哪个方向。
- [AGENTS.md](AGENTS.md)：开发规则，写给人和编程 agent。
- [CONTRIBUTING.md](CONTRIBUTING.md)：如何提出、审查和合并改动。
- [SECURITY.md](SECURITY.md)：如何报告安全漏洞。
- [RELEASING.md](RELEASING.md)：如何发布版本。

## 开发

```sh
npm ci --ignore-scripts
npm test                 # 构建，然后运行全部单元测试；不联网，不需要 key
```

运行单个测试、依赖规则和代码风格见 [AGENTS.md](AGENTS.md)。

## 许可证

[MIT](LICENSE)
