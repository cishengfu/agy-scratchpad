import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFile, ensureStore } from '../lib/store.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 解析命令行 --target 与 --data-dir 参数。
 * @param {string[]} argv
 */
function parseArgs(argv) {
  let targetDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-scratchpad');
  let dataDir = path.join(os.homedir(), '.agy-scratchpad');

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--target' && argv[i + 1]) {
      targetDir = path.resolve(argv[++i]);
    } else if (arg === '--data-dir' && argv[i + 1]) {
      dataDir = path.resolve(argv[++i]);
    }
  }
  return { targetDir, dataDir };
}

/**
 * 复制单个文件到目标路径（自动创建父目录）。
 * @param {string} src
 * @param {string} dst
 */
function copyFileEnsure(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

/**
 * 递归复制目录。
 * @param {string} srcDir
 * @param {string} dstDir
 */
function copyDirRecursive(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath);
    } else {
      copyFileEnsure(srcPath, dstPath);
    }
  }
}

/**
 * 将哈基随笔安装到指定 Antigravity 插件目录，并幂等初始化独立随笔数据目录。
 * @param {{ targetDir?: string, dataDir?: string }} [opts]
 */
export function installPlugin(opts = {}) {
  const targetDir = opts.targetDir || path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-scratchpad');
  const dataDir = opts.dataDir || path.join(os.homedir(), '.agy-scratchpad');

  const uiHtmlPath = path.join(REPO_ROOT, 'ui', 'scratchpad.html');
  if (!fs.existsSync(uiHtmlPath)) {
    throw new Error(`未找到构建后的面板 HTML：${uiHtmlPath}（请先执行 npm run build:ui）`);
  }

  fs.mkdirSync(targetDir, { recursive: true });

  copyFileEnsure(path.join(REPO_ROOT, 'plugin.json'), path.join(targetDir, 'plugin.json'));
  copyFileEnsure(path.join(REPO_ROOT, 'README.md'), path.join(targetDir, 'README.md'));
  copyFileEnsure(path.join(REPO_ROOT, 'rules', 'AGENTS.md'), path.join(targetDir, 'rules', 'AGENTS.md'));
  copyDirRecursive(path.join(REPO_ROOT, 'lib'), path.join(targetDir, 'lib'));
  if (fs.existsSync(path.join(REPO_ROOT, 'assets'))) {
    copyDirRecursive(path.join(REPO_ROOT, 'assets'), path.join(targetDir, 'assets'));
  }
  copyFileEnsure(uiHtmlPath, path.join(targetDir, 'ui', 'scratchpad.html'));
  copyFileEnsure(
    path.join(REPO_ROOT, 'scripts', 'mcp-server.mjs'),
    path.join(targetDir, 'scripts', 'mcp-server.mjs')
  );

  const mcpServerPath = path.join(targetDir, 'scripts', 'mcp-server.mjs');
  const mcpConfig = {
    mcpServers: {
      'agy-scratchpad': {
        command: process.execPath,
        args: [mcpServerPath],
        env: {
          AGY_SCRATCHPAD_HOME: dataDir,
        },
        tools: {
          scratchpad_open: { eager: true },
          scratchpad_add: { eager: true },
          scratchpad_list: { eager: true },
          scratchpad_update: { eager: true },
        },
      },
    },
  };
  atomicWriteFile(path.join(targetDir, 'mcp_config.json'), JSON.stringify(mcpConfig, null, 2) + '\n');

  ensureStore(dataDir);

  return { targetDir, dataDir, mcpServerPath };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { targetDir, dataDir } = parseArgs(process.argv.slice(2));
  const res = installPlugin({ targetDir, dataDir });
  console.log(`已安装 agy-scratchpad（哈基随笔）到: ${res.targetDir}`);
  console.log(`随笔本数据目录已就绪（未覆盖已有随笔）: ${res.dataDir}`);
  console.log('可在 Antigravity 左侧栏「插件 -> 哈基随笔」直接打开面板。');
}
