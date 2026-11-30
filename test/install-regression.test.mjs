import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = fileURLToPath(new URL('../', import.meta.url));
async function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scratchpad-install-r1-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  const targetDir = path.join(root, 'installed');
  const dataDir = path.join(root, 'custom-data');
  const home = path.join(root, 'fake-home');
  fs.mkdirSync(home);
  t.mock.method(os, 'homedir', () => home);
  fs.mkdirSync(source);
  for (const name of ['README.md', 'plugin.json', 'rules', 'scripts', 'lib']) {
    fs.cpSync(path.join(repo, name), path.join(source, name), { recursive: true });
  }
  fs.mkdirSync(path.join(source, 'ui'));
  fs.writeFileSync(path.join(source, 'ui', 'scratchpad.html'), '<html>offline fixture</html>');
  fs.mkdirSync(path.join(source, 'assets'));
  const logo = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 255]);
  fs.writeFileSync(path.join(source, 'assets', 'logo.png'), logo);
  const scriptPath = path.join(source, 'scripts', 'install.mjs');
  const { installPlugin } = await import(pathToFileURL(scriptPath).href);
  return { root, targetDir, dataDir, home, logo, scriptPath, installPlugin };
}

test('hot update retains other MCP servers, per-tool/env settings, custom data directory and old notes', async t => {
  const { installPlugin, targetDir, dataDir, home, logo } = await setup(t);
  installPlugin({ targetDir, dataDir });
  const configPath = path.join(targetDir, 'mcp_config.json');
  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const own = cfg.mcpServers['agy-scratchpad'];
  own.env.EXTRA = 'keep-env';
  own.tools.scratchpad_list.custom = true;
  own.tools.extra_tool = { eager: false };
  cfg.otherSetting = ['keep'];
  cfg.mcpServers['another-plugin'] = { command: '/fixture/other', env: { LOCAL: 'keep' } };
  fs.writeFileSync(configPath, JSON.stringify(cfg));
  const notePath = path.join(dataDir, 'notes', 'keep.md');
  const oldNote = '---\r\nid: "keep"\r\n---\r\noriginal note\r\n';
  fs.writeFileSync(notePath, oldNote);
  const result = installPlugin({ targetDir });
  assert.equal(result.dataDir, dataDir);
  assert.equal(fs.readFileSync(notePath, 'utf8'), oldNote);
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')), cfg);
  assert.deepEqual(fs.readFileSync(path.join(targetDir, 'assets', 'logo.png')), logo);
  assert.equal(fs.existsSync(path.join(targetDir, 'hooks.json')), false);
  assert.deepEqual(fs.readdirSync(home), []);
});

test('malformed mcp_config.json aborts the installation before modifying target or data', async t => {
  const { installPlugin, targetDir, dataDir } = await setup(t);
  fs.mkdirSync(targetDir);
  const config = path.join(targetDir, 'mcp_config.json');
  const manifest = path.join(targetDir, 'plugin.json');
  const readme = path.join(targetDir, 'README.md');
  fs.writeFileSync(manifest, '{"name":"agy-scratchpad","custom":true}');
  fs.writeFileSync(readme, 'previous install');
  const incomplete = Buffer.from('\uFEFF{"private-marker":"fixture",\r\n');
  fs.writeFileSync(config, incomplete);
  assert.throws(() => installPlugin({ targetDir, dataDir }), e => !e.message.includes('private-marker'));
  assert.deepEqual(fs.readFileSync(config), incomplete);
  assert.equal(fs.readFileSync(manifest, 'utf8'), '{"name":"agy-scratchpad","custom":true}');
  assert.equal(fs.readFileSync(readme, 'utf8'), 'previous install');
  assert.deepEqual(fs.readdirSync(targetDir).sort(), ['README.md', 'mcp_config.json', 'plugin.json']);
  assert.equal(fs.existsSync(dataDir), false);
});

test('Junction 别名仍遵守源码和数据目录的重叠规则，独立发行子目录可以安装', async t => {
  const { installPlugin, root, targetDir, dataDir, scriptPath } = await setup(t);
  const source = path.dirname(path.dirname(scriptPath));
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  const alias = path.join(root, 'alias');
  fs.symlinkSync(source, alias, kind);
  assert.throws(() => installPlugin({ targetDir: alias, dataDir }), /源码目录存在冲突/);
  assert.throws(() => installPlugin({ targetDir: path.join(alias, 'lib', 'future'), dataDir }), /源码目录存在冲突/);
  assert.ok(!fs.existsSync(path.join(source, 'lib', 'future')));
  assert.ok(!fs.existsSync(dataDir));
  fs.mkdirSync(targetDir);
  const targetAlias = path.join(root, 'target-alias');
  fs.symlinkSync(targetDir, targetAlias, kind);
  assert.throws(() => installPlugin({ targetDir, dataDir: path.join(targetAlias, 'future') }), /数据目录与插件目录/);
  assert.throws(() => installPlugin({ targetDir: path.join(targetAlias, 'future'), dataDir: targetDir }), /数据目录与插件目录/);
  assert.deepEqual(fs.readdirSync(targetDir), []);
  const published = path.join(alias, 'dist', 'package');
  assert.equal(installPlugin({ targetDir: published, dataDir }).targetDir, published);
  assert.ok(fs.statSync(path.join(source, 'dist', 'package', 'plugin.json')).isFile());
});

test('installer rejects unrelated/Hook-bearing target and inner symlinks, allows Junction root, and prints clear CLI errors', async t => {
  const { installPlugin, root, targetDir, dataDir, scriptPath } = await setup(t);
  fs.mkdirSync(targetDir);
  const plugin = path.join(targetDir, 'plugin.json');
  fs.writeFileSync(plugin, '{"name":"other-plugin"}');
  assert.throws(() => installPlugin({ targetDir, dataDir }), /哈基随笔/);

  // 验证 CLI 直接报错（非哑巴提示）
  const cliErr = spawnSync(process.execPath, [scriptPath, '--target', targetDir, '--data-dir', dataDir], {
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.notEqual(cliErr.status, 0);
  assert.match(cliErr.stderr, /\[agy-scratchpad:install\].*哈基随笔/);

  assert.equal(fs.readFileSync(plugin, 'utf8'), '{"name":"other-plugin"}');
  fs.writeFileSync(plugin, '{"name":"agy-scratchpad"}');
  const hook = path.join(targetDir, 'hooks.json');
  fs.writeFileSync(hook, '{"owner":"keep"}');
  assert.throws(() => installPlugin({ targetDir, dataDir }), /hooks\.json/);
  assert.equal(fs.readFileSync(hook, 'utf8'), '{"owner":"keep"}');
  fs.unlinkSync(hook);

  // targetDir 内部子目录如果是 symlink/junction 仍拒绝（防越界写邻居目录）
  const neighbor = path.join(root, 'neighbor');
  fs.mkdirSync(neighbor);
  fs.writeFileSync(path.join(neighbor, 'marker'), 'unchanged');
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(neighbor, path.join(targetDir, 'lib'), kind);
  assert.throws(() => installPlugin({ targetDir, dataDir }), /符号链接/);
  assert.deepEqual(fs.readdirSync(neighbor), ['marker']);
  assert.equal(fs.readFileSync(path.join(neighbor, 'marker'), 'utf8'), 'unchanged');
  assert.equal(fs.existsSync(dataDir), false);

  // targetDir 自身作为 Junction（模拟云盘/搬迁目录）允许正常安装
  const realTarget = path.join(root, 'real-target');
  fs.mkdirSync(realTarget);
  const linkedTarget = path.join(root, 'junction-target');
  fs.symlinkSync(realTarget, linkedTarget, kind);
  const res = installPlugin({ targetDir: linkedTarget, dataDir });
  assert.equal(fs.existsSync(path.join(res.targetDir, 'plugin.json')), true);
});
