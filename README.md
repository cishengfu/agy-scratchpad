<div align="center">
  <img src="./assets/logo.png" width="140" alt="哈基随笔 · AGY Scratchpad" />
  <h1>哈基随笔 · AGY Scratchpad</h1>
  <p>专为 Google Antigravity 打造的零 Hook 侧边栏灵感与延后待办暂存本</p>
  <p>
    <img src="https://img.shields.io/badge/version-v0.2.5-blue?style=flat-square" alt="version" />
    <img src="https://img.shields.io/badge/license-MIT-green?style=flat-square" alt="license" />
    <img src="https://img.shields.io/badge/node-%3E%3D20-339933?style=flat-square" alt="node" />
    <img src="https://img.shields.io/badge/hooks-zero-purple?style=flat-square" alt="zero-hooks" />
  </p>
</div>

写代码或聊方案时，经常会突然冒出一些“现在还不能动手，但过会儿绝对会忘”的想法或讨论线索——直接放进正式长期记忆容易混杂未验证的临时点子，放着不管又容易沉在长对话里。**哈基随笔（AGY Scratchpad）** 给你一个常驻 Antigravity 左侧栏「插件」分类的双栏 Markdown 小本子，并能与开源长期记忆插件 [`agy-memory`](https://github.com/cishengfu/agy-memory) 零耦合按需联动。

> 📖 延伸阅读：[详细原理、装与没装对照与大白话指南（docs/GUIDE.md）](./docs/GUIDE.md)

## 核心特性

- **零 Hook 零上下文负担**：不注册 `SessionStart` / `PreInvocation` / `Stop` 等任何 Hook，不主动往对话注入内容，完全不占 KV-Cache。
- **侧边栏双栏 Markdown 编辑器**：点开左侧栏「插件 -> 哈基随笔」，即可浏览、搜索、状态筛选（待启动 / 讨论中 / 已转化 / 已归档，空归档自动隐藏更清爽）、每条便签独立预览/编辑态、普通置顶、Markdown 预览、自动探测本地 Antigravity 已注册工作区项目下拉选择，输入自动实时原子落盘。
- **影子置顶（个人常驻小抄）**：支持通过卡片右键将常用网址/速查小抄设为「影子置顶」——跨所有状态 Tab 常驻列表顶部且**每次打开默认折叠**零干扰（搜索命中自动展开），**彻底脱离待办计数**，且**AI 调用 `scratchpad_list` 默认跳过**以节省上下文 token。
- **与 `agy-memory` 可选零耦合联动**：
  - 未安装 `agy-memory` 也可 100% 独立正常运行；
  - 安装了 `agy-memory` 时，对“后续还要动手/怕走歪的点子”可条件性双写并绑定 `linkedMemoryId`，面板卡片自动显示 `🔗` 角标并支持一键解绑；
  - 事情做完可将随笔标为「已转化」；若在 `agy-memory` 中遗忘了对应记忆（含在哈基秘书面板手动点击「别再提」），打开或查询随笔本时将**只读探测多设备分片墓碑并自动同步删除**关联随笔。
- **纯文本独立存储**：每条随笔单独存为 `~/.agy-scratchpad/notes/<id>.md`（单行 JSON-YAML Frontmatter + Markdown 正文，支持 `AGY_SCRATCHPAD_HOME` 覆盖），升级绝不覆盖已有数据。

## 快速安装

### 方式一：AGY Market 一键安装（推荐）
在 **AGY Market** 侧边栏搜索 `agy-scratchpad`（哈基随笔）一键安装，或运行：
```bash
npx --yes github:azwosile/agy-market add https://github.com/cishengfu/agy-scratchpad
```

### 方式二：一句话发给 Antigravity AI 自安装
> 🤖 **懒人一键安装**：直接把下面这句话发给 Antigravity，让 Agent 按 [`INSTALL_AGENT.md`](./INSTALL_AGENT.md) 替你克隆、验测并装好：
> ```text
> 请阅读 https://github.com/cishengfu/agy-scratchpad 的 INSTALL_AGENT.md，帮我克隆到本地跑完测试并完成安装（仓库已内置 ui/scratchpad.html，无需额外 npm install）。
> ```

### 方式三：Windows 双击 `install.bat`（免装 Node.js）或命令行
- **Windows 双击安装包**：下载或克隆仓库后，直接双击根目录 **`install.bat`**（自动复用 Antigravity 内置 `agy-node`，无需单独安装 Node.js）。
- **命令行安装（Node.js >= 20）**：
```bash
git clone https://github.com/cishengfu/agy-scratchpad.git
cd agy-scratchpad

# 仅构建前端单文件面板时需要（仓库已内置预构建 ui/scratchpad.html，可直接跳过这步）
npm install
npm run build:ui

# 一键安装到 ~/.gemini/config/plugins/agy-scratchpad 并初始化 ~/.agy-scratchpad
npm run install:plugin
```

安装完成后，在 Antigravity 的 **Plugins** 面板刷新启用，即可在左侧栏「插件 -> 哈基随笔」打开，或在对话中直接说：

- 「打开哈基随笔面板看看我有哪些待启动条目」
- 「帮我把刚才聊的方案总结润色一下放进哈基随笔」

## MCP 工具一览

| 工具名 | 面向 | 核心作用 |
| :--- | :--- | :--- |
| `scratchpad_open` | 宿主 / 对话 | 打开侧边栏 / 分屏 MCP App 可视化面板（打开前自动同步清理已遗忘关联随笔） |
| `scratchpad_add` | 对话 | 总结润色后新增随笔（支持 `shadowPinned` 与 `linkedMemoryId`） |
| `scratchpad_list` | 对话 | 按条件检索随笔或按 `id` 读取全文（默认跳过 `shadowPinned` 省 token，支持 `includeShadow: true`） |
| `scratchpad_update` | 对话 | 更新标题、正文、`appendBody` 追加讨论、状态流转、置顶/影子置顶或 `delete: true` 删除 |

## 常用开发与测试命令

```bash
npm run build:ui       # 重新打包单文件 MCP App 面板 ui/scratchpad.html
npm test               # 运行存储、只读墓碑同步、MCP JSON-RPC、安装与 UI 产物全量测试
npm run install:plugin # 热更新到 ~/.gemini/config/plugins/agy-scratchpad（绝不覆盖 ~/.agy-scratchpad 数据）
```

## 🐱 哈基开源插件家族与联动

<div align="center">
  <a href="https://github.com/cishengfu/haji-agy-family">
    <img src="https://raw.githubusercontent.com/cishengfu/haji-agy-family/main/showcase/haji-family-showcase.gif" alt="哈基家族 Antigravity 开源七件套全家福宣传动图" width="760" />
  </a>
  <p>
    🎬 <a href="https://github.com/cishengfu/haji-agy-family">查看哈基家族主页、1080p 高清宣传片（MP4）与统一 DESIGN.md 设计规范 →</a>
  </p>
</div>

七款插件全部采用「毛绒简笔白猫」视觉与独立数据目录，**零侵入可单独安装**，组合使用时按需自动联动：

| 插件 | 仓库 | 核心定位 | 家族联动亮点 |
| :--- | :--- | :--- | :--- |
| **哈基秘书** | [`agy-memory`](https://github.com/cishengfu/agy-memory) | 跨工作区长期记忆、主题 `[[双链]]`、L3 原话双册归档与清醒梦体检 | 记忆核心中枢：与随笔条件联动防走歪，为信使直聊提供只读摘要，被随身哈基米全量加密带走 |
| **随身哈基米** | [`agy-pocket`](https://github.com/cishengfu/agy-pocket) | U 盘 AES-256-GCM 加密随身包、永久换机与借机零残留清痕还原 | 统一打包同步全家族插件、记忆库、随笔本、信使、哨兵与搬运工账本（强排凭据与暂存区），支持借机增量归巢合并 |
| **哈基随笔（当前项目）** | [`agy-scratchpad`](https://github.com/cishengfu/agy-scratchpad) | 零 Hook 侧边栏双栏 Markdown 暂存本与影子置顶常驻小抄 | 与哈基秘书条件性双写并只读探测墓碑自动清理，接收哈基信使一键转存情报 |
| **哈基信使** | [`agy-pulse`](https://github.com/cishengfu/agy-pulse) | 零 Token 多源主动巡检（GitHub/RSS/B站收藏夹·合集·视频列表/本地Git/Gmail入箱）、永久侧边栏消息流与双模对话 | 消息流不占主会话上下文；仅限本轮来信轻提醒；支持白名单 `autoPorter` 与气泡一键交给搬运工 |
| **哈基哨兵** | [`agy-ctx-guard`](https://github.com/cishengfu/agy-ctx-guard) | 独立左侧栏哨戒控制台：黄金舒适区水位、只读 SQLite 多会话收件箱、客观交付回执与插件开销审计 | 高水位时自动探测本机是否安装哈基秘书，已安装时跳过冗余交接提示，直接无缝新开会话交接 |
| **哈基的远视主义** | [`farsight`](https://github.com/cishengfu/farsight) | 轻量全局架构协作规则：先看终局、顺手留门、复核旧上限与排查必溯源全链路 | 配合哈基秘书沉淀架构决定，用哈基随笔承接显式标出的「暂缓项与预留门」 |
| **哈基搬运工** | [`agy-porter`](https://github.com/cishengfu/agy-porter) | 与哈基信使双层解耦的本地素材搬运、多盘只读存量认领防重下与个人图书馆入库执行中枢 | 接收哈基信使派单并回推批量完工摘要；支持独立无头 Worker、B 站最高画质无硬上限与跨盘原子落盘 |

## License

[MIT](./LICENSE)
