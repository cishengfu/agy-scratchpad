<div align="center">
  <img src="./assets/logo.png" width="128" alt="哈基随笔 · AGY Scratchpad" />
  <h1>哈基随笔 · AGY Scratchpad</h1>
  <p>专为 Google Antigravity 打造的零 Hook 侧边栏灵感与延后待办暂存本</p>
</div>

写代码或聊方案时，经常会突然冒出一些“现在还不能动手，但过会儿绝对会忘”的想法或讨论线索——直接放进正式长期记忆容易混杂未验证的临时点子，放着不管又容易沉在长对话里。**哈基随笔（AGY Scratchpad）** 给你一个常驻 Antigravity 左侧栏「插件」分类的双栏 Markdown 小本子，并能与开源长期记忆插件 [`agy-memory`](https://github.com/cishengfu/agy-memory) 零耦合按需联动。

## 核心特性

- **零 Hook 零上下文负担**：不注册 `SessionStart` / `PreInvocation` / `Stop` 等任何 Hook，不主动往对话注入内容，完全不占 KV-Cache。
- **侧边栏双栏 Markdown 编辑器**：点开左侧栏「插件 -> 哈基随笔」，即可浏览、搜索、状态筛选（待启动 / 讨论中 / 已转化 / 已归档）、普通置顶、Markdown 预览、自动探测本地 Antigravity 已注册工作区项目下拉选择，输入自动实时原子落盘。
- **影子置顶（个人常驻小抄）**：支持通过卡片右键将常用网址/速查小抄设为「影子置顶」——跨所有状态 Tab 常驻列表顶部且**每次打开默认折叠**零干扰（搜索命中自动展开），**彻底脱离待办计数**，且**AI 调用 `scratchpad_list` 默认跳过**以节省上下文 token。
- **与 `agy-memory` 可选零耦合联动**：
  - 未安装 `agy-memory` 也可 100% 独立正常运行；
  - 安装了 `agy-memory` 时，对“后续还要动手/怕走歪的点子”可条件性双写并绑定 `linkedMemoryId`，面板卡片自动显示 `🔗` 角标并支持一键解绑；
  - 事情做完可将随笔标为「已转化」；若在 `agy-memory` 中遗忘了对应记忆（含在哈基秘书面板手动点击「别再提」），打开或查询随笔本时将**只读探测多设备分片墓碑并自动同步删除**关联随笔。
- **纯文本独立存储**：每条随笔单独存为 `~/.agy-scratchpad/notes/<id>.md`（单行 JSON-YAML Frontmatter + Markdown 正文，支持 `AGY_SCRATCHPAD_HOME` 覆盖），升级绝不覆盖已有数据。

## 快速安装（Node.js >= 20）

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

## Antigravity 开源插件家族与联动

- [`agy-ctx-guard`](https://github.com/cishengfu/agy-ctx-guard)：哈基的上下文哨兵 · 上下文保护与无缝续接守卫（自动检测并协同 `agy-memory` 提示收口）
- [`farsight`](https://github.com/cishengfu/farsight)：哈基的远视主义 · 小步快跑但先看终局的架构协作约束
- [`agy-memory`](https://github.com/cishengfu/agy-memory)：哈基秘书 · 跨工作区长期记忆、跨区主题双链与清醒梦体检（与本项目支持条件性双写及遗忘同步清理）
- [`agy-pocket`](https://github.com/cishengfu/agy-pocket)：随身哈基米 · U 盘端到端加密便携随身包与借机清痕还原（支持打包同步本随笔库等家族资产）
- [`agy-scratchpad`](https://github.com/cishengfu/agy-scratchpad)：哈基随笔 · 零 Hook 侧边栏灵感暂存本与影子置顶小抄（**本项目**，与 `agy-memory` 联动防走歪，支持接收 `agy-pulse` 情报转存）
- [`agy-pulse`](https://github.com/cishengfu/agy-pulse)：哈基信使 · 零 Token 主动情报巡检、永久侧边栏消息流与双模对话（直聊可只读参考本随笔非影子条目摘要，并支持转存情报到随笔本）

## License

[MIT](./LICENSE)
