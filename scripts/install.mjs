import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFile, ensureStore, readUtf8File } from '../lib/store.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  let targetDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-scratchpad');
  let dataDir;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!['--target', '--data-dir'].includes(arg) || !argv[i + 1]?.trim() || argv[i + 1].startsWith('--')) {
      throw new Error('请提供完整的 --target 或 --data-dir 参数。');
    }
    const value = path.resolve(argv[++i]);
    if (arg === '--target') targetDir = value;
    else dataDir = value;
  }
  return { targetDir, dataDir };
}

function assertNoChildSymlink(rootDir, relativePath) {
  let current = rootDir;
  for (const part of relativePath.split(/[\\/]/).filter(Boolean)) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isSymbolicLink()) {
      throw new Error(`目标目录内包含符号链接（${relativePath}），已停止安装。`);
    }
  }
}

function collectPackageFiles(relative) {
  const src = path.join(REPO_ROOT, relative);
  const stat = fs.lstatSync(src);
  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    return fs.readdirSync(src).flatMap((name) => collectPackageFiles(path.join(relative, name)));
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`插件源文件异常：${relative}`);
  }
  return [relative];
}

function within(parent, child) {
  const rel = path.relative(parent, child);
  return !rel || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function physicalDirectory(dir) {
  let parent = dir;
  try {
    while (!fs.lstatSync(parent, { throwIfNoEntry: false })) {
      const ancestor = path.dirname(parent);
      if (ancestor === parent) throw new Error();
      parent = ancestor;
    }
    return path.join(fs.realpathSync.native(parent), path.relative(parent, dir));
  } catch {
    throw new Error('无法确认安装或数据目录的实际位置。');
  }
}

function conflictsWithSource(target, source) {
  return within(target, source) ||
    ['lib', 'assets', 'scripts', 'ui', 'rules'].some(name => within(path.join(source, name), target));
}

function expectObject(value, message = '安装配置格式无效。') {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(message);
  return value;
}

function readConfigFile(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return {};
  if (!stat.isFile()) throw new Error('已有安装配置路径不是普通文件。');
  try {
    return expectObject(JSON.parse(readUtf8File(file)));
  } catch {
    throw new Error('已有安装配置无法完整读取，原文件已保留。');
  }
}

/**
 * 解析当前 Node 运行时（兼容普通 node 与 Antigravity 内置 agy-node）。
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [execPath]
 */
export function resolveNodeRuntime(env = process.env, execPath = process.execPath) {
  if (env?.ELECTRON_RUN_AS_NODE !== '1') {
    return { mcpCommand: execPath, mcpEnvExtra: {} };
  }
  return {
    mcpCommand: execPath,
    mcpEnvExtra: { ELECTRON_RUN_AS_NODE: '1' },
  };
}

/**
 * 将哈基随笔安装到指定 Antigravity 插件目录，并幂等初始化独立随笔数据目录。
 * @param {{ targetDir?: string, dataDir?: string }} [opts]
 */
export function installPlugin(opts = {}) {
  const targetDir = path.resolve(
    opts.targetDir || path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-scratchpad')
  );
  const physicalTarget = physicalDirectory(targetDir);
  if (conflictsWithSource(targetDir, REPO_ROOT) ||
      conflictsWithSource(physicalTarget, physicalDirectory(REPO_ROOT))) {
    throw new Error('插件目录与源码目录存在冲突。');
  }

  const targetStat = fs.lstatSync(targetDir, { throwIfNoEntry: false });
  if (targetStat && !targetStat.isDirectory() && !targetStat.isSymbolicLink()) {
    throw new Error('目标安装路径已存在且不是目录。');
  }
  if (fs.existsSync(targetDir) && fs.readdirSync(targetDir).length > 0) {
    if (readConfigFile(path.join(targetDir, 'plugin.json')).name !== 'agy-scratchpad') {
      throw new Error('请选择空目录或已有的哈基随笔插件目录。');
    }
    if (fs.lstatSync(path.join(targetDir, 'hooks.json'), { throwIfNoEntry: false })) {
      throw new Error('目标目录存在 hooks.json，请核实插件目录归属。');
    }
  }

  const builtHtml = path.join(REPO_ROOT, 'ui', 'scratchpad.html');
  if (!fs.statSync(builtHtml, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('缺少面板 HTML，请先执行 npm run build:ui。');
  }

  const entries = ['plugin.json', 'README.md', 'rules/AGENTS.md', 'lib', 'ui/scratchpad.html', 'scripts/mcp-server.mjs'];
  if (fs.statSync(path.join(REPO_ROOT, 'assets'), { throwIfNoEntry: false })?.isDirectory()) {
    entries.push('assets');
  }
  const files = entries.flatMap(collectPackageFiles);
  for (const file of files) {
    assertNoChildSymlink(targetDir, file);
  }
  assertNoChildSymlink(targetDir, 'mcp_config.json');

  const mcpServerPath = path.join(targetDir, 'scripts', 'mcp-server.mjs');
  const configFile = path.join(targetDir, 'mcp_config.json');
  const config = readConfigFile(configFile);
  const servers = expectObject(config.mcpServers);
  const own = expectObject(servers['agy-scratchpad']);
  const env = expectObject(own.env);
  const previousHome = env.AGY_SCRATCHPAD_HOME;
  if (
    !opts.dataDir &&
    previousHome !== undefined &&
    previousHome !== '' &&
    (typeof previousHome !== 'string' ||
      !path.isAbsolute(previousHome) ||
      (process.platform === 'win32' && path.parse(previousHome).root.length <= 1))
  ) {
    throw new Error('已有随笔数据目录无效，请使用 --data-dir 指定完整绝对路径。');
  }

  const dataDir = path.resolve(opts.dataDir || previousHome || path.join(os.homedir(), '.agy-scratchpad'));
  const physicalData = physicalDirectory(dataDir);
  if (within(dataDir, targetDir) || within(targetDir, dataDir) || dataDir === path.parse(dataDir).root ||
      within(physicalData, physicalTarget) || within(physicalTarget, physicalData) ||
      physicalData === path.parse(physicalData).root) {
    throw new Error('随笔数据目录与插件目录或磁盘根目录冲突。');
  }

  const runtime = resolveNodeRuntime();
  const tools = { ...expectObject(own.tools) };
  for (const tool of ['scratchpad_open', 'scratchpad_add', 'scratchpad_list', 'scratchpad_update']) {
    tools[tool] = { ...expectObject(tools[tool]), eager: false };
  }
  const nextEnv = { ...env, AGY_SCRATCHPAD_HOME: dataDir, ...runtime.mcpEnvExtra };
  if (!runtime.mcpEnvExtra.ELECTRON_RUN_AS_NODE) {
    delete nextEnv.ELECTRON_RUN_AS_NODE;
  }
  config.mcpServers = {
    ...servers,
    'agy-scratchpad': {
      ...own,
      command: runtime.mcpCommand,
      args: [mcpServerPath],
      env: nextEnv,
      tools,
    },
  };

  ensureStore(dataDir);
  for (const file of files) {
    atomicWriteFile(path.join(targetDir, file), fs.readFileSync(path.join(REPO_ROOT, file)));
  }
  atomicWriteFile(configFile, JSON.stringify(config, null, 2) + '\n');

  return { targetDir, dataDir, mcpServerPath };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const res = installPlugin(parseArgs(process.argv.slice(2)));
    console.log(`已安装哈基随笔（agy-scratchpad）到: ${res.targetDir}`);
    console.log(`随笔数据目录已就绪（未覆盖现有随笔）: ${res.dataDir}`);
  } catch (err) {
    console.error(`[agy-scratchpad:install] ${err?.message || err}`);
    process.exitCode = 1;
  }
}
