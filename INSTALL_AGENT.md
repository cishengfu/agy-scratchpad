# 哈基随笔（AGY Scratchpad）· Agent 自动安装指引

> 本文档专供 Antigravity / AI 编程助手在帮助用户安装 **`agy-scratchpad`** 时阅读执行。

## 首选：AGY Market 一键安装
如果用户已安装 AGY Market，可直接推荐或执行：
```bash
npx --yes github:azwosile/agy-market add https://github.com/cishengfu/agy-scratchpad
```

## 方式二：克隆仓库并用内置 `agy-node` / `node` 安装
1. 克隆仓库到本地：
   ```bash
   git clone https://github.com/cishengfu/agy-scratchpad.git
   cd agy-scratchpad
   ```
2. 执行安装脚本（仓库已内置预打包 `ui/scratchpad.html`，**无需执行 `npm install`**）：
   - **Windows**：
     ```cmd
     install.bat --no-pause
     ```
     或先跑测试再安装：
     ```powershell
     if (Get-Command agy-node -ErrorAction SilentlyContinue) { agy-node --test test/all.test.mjs; agy-node scripts/install.mjs } else { node --test test/all.test.mjs; node scripts/install.mjs }
     ```
   - **macOS / Linux**：
     ```bash
     if command -v agy-node >/dev/null 2>&1; then
       agy-node --test test/all.test.mjs && agy-node scripts/install.mjs
     else
       node --test test/all.test.mjs && node scripts/install.mjs
     fi
     ```

## 安装验收与收尾提示
1. 确认 `~/.gemini/config/plugins/agy-scratchpad/plugin.json`、`mcp_config.json` 与 `ui/scratchpad.html` 已就绪，且**未生成 `hooks.json`**（零 Hook 插件）。
2. 确认 `~/.agy-scratchpad/` 数据目录已初始化，且**绝未覆盖**用户已有随笔。
3. 告知用户在 Antigravity 的 **Customizations / Plugins** 刷新启用 **`哈基随笔 · AGY Scratchpad`**，即可从左侧栏「插件 -> 哈基随笔」打开。

## 常见排障
- **目录冲突**：源码目录、安装目录与数据目录必须相互独立。
- **残留 `hooks.json`**：若此前误放了 `hooks.json` 在目标目录，请先移除后再安装。
