import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createNote,
  deleteNote,
  discoverAntigravityProjects,
  ensureStore,
  getNote,
  getNotesRevision,
  listNotes,
  mergeWorkspaces,
  parseNoteMarkdown,
  serializeNote,
  updateNote,
} from '../lib/store.mjs';
import { readMemoryForgetStateMap, syncForgottenLinkedNotes } from '../lib/memory-link.mjs';
import { installPlugin, resolveNodeRuntime } from '../scripts/install.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_SERVER_PATH = path.join(REPO_ROOT, 'scripts', 'mcp-server.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDirSafe(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

test('store: CRUD、appendBody、BOM 容错与特殊字符往返', () => {
  const tmp = makeTempDir('agy-scratchpad-store-');
  try {
    ensureStore(tmp);

    const created = createNote(tmp, {
      title: '测试 "双引号" 与冒号: 标题',
      body: '## 背景\n第一段线索\n\n- 要点 1',
      status: 'pending',
      workspace: 'project-alpha',
      tags: ['灵感', '待启动', '灵感'],
      pinned: false,
      source: 'ai',
    });

    assert.match(created.id, /^note-\d{8}-[a-f0-9]{6}$/);
    assert.deepEqual(created.tags, ['灵感', '待启动']);

    const fetched = getNote(tmp, created.id);
    assert.equal(fetched.title, '测试 "双引号" 与冒号: 标题');
    assert.equal(fetched.body, '## 背景\n第一段线索\n\n- 要点 1');
    assert.equal(fetched.source, 'ai');

    // 模拟 UTF-8 BOM + CRLF 手工编辑容错
    const rawWithBom = '\uFEFF' + serializeNote(fetched).replace(/\n/g, '\r\n');
    const parsedBom = parseNoteMarkdown(rawWithBom, fetched.id);
    assert.equal(parsedBom.title, fetched.title);
    assert.equal(parsedBom.body, fetched.body);

    const appended = updateNote(tmp, created.id, {
      appendBody: '### 补充\n追加的讨论',
      status: 'discussing',
      pinned: true,
    });
    assert.equal(appended.status, 'discussing');
    assert.equal(appended.pinned, true);
    assert.match(appended.body, /要点 1\n\n### 补充\n追加的讨论$/);

    const created2 = createNote(tmp, {
      title: '第二条未置顶笔记',
      body: '其他内容',
      status: 'done',
      workspace: 'other-ws',
      pinned: false,
    });

    const all = listNotes(tmp, {});
    assert.equal(all.counts.all, 2);
    assert.equal(all.counts.discussing, 1);
    assert.equal(all.counts.done, 1);
    assert.equal(all.notes[0].id, created.id, '置顶笔记应排第一');
    assert.deepEqual(all.workspaces, ['other-ws', 'project-alpha']);

    const byQuery = listNotes(tmp, { query: '追加 讨论' });
    assert.equal(byQuery.notes.length, 1);
    assert.equal(byQuery.notes[0].id, created.id);

    const byStatus = listNotes(tmp, { status: 'done' });
    assert.equal(byStatus.notes.length, 1);
    assert.equal(byStatus.notes[0].id, created2.id);

    assert.throws(() => getNote(tmp, '../evil'), /无效的随笔 ID/);
    assert.equal(deleteNote(tmp, created2.id), true);
    assert.equal(deleteNote(tmp, created2.id), false);
    assert.equal(listNotes(tmp, {}).counts.all, 1);

    // 影子置顶：互斥、保留原状态、脱离待办计数、支持 includeShadow 过滤
    const shadowNote = createNote(tmp, {
      title: '常用速查小抄',
      body: 'https://example.com/guide',
      status: 'discussing',
      pinned: true,
      shadowPinned: true,
      workspace: 'project-alpha',
    });
    assert.equal(shadowNote.shadowPinned, true);
    assert.equal(shadowNote.pinned, false, 'shadowPinned 与 pinned 互斥');
    assert.equal(shadowNote.status, 'discussing', '应保留原状态以便无损取消');

    const withShadow = listNotes(tmp, { includeShadow: true });
    assert.equal(withShadow.counts.all, 1, '影子置顶不计入常规 all');
    assert.equal(withShadow.counts.discussing, 1, '影子置顶不计入常规状态计数');
    assert.equal(withShadow.counts.shadow, 1, '影子置顶单独计入 counts.shadow');
    assert.equal(withShadow.notes.length, 2);
    assert.equal(withShadow.notes[1].id, shadowNote.id, '影子置顶应排在常规随笔之后');

    const withoutShadow = listNotes(tmp, { includeShadow: false });
    assert.equal(withoutShadow.notes.length, 1);
    assert.equal(withoutShadow.notes[0].id, created.id);

    const byStatusShadowExcluded = listNotes(tmp, { status: 'discussing', includeShadow: true });
    assert.equal(byStatusShadowExcluded.notes.length, 1);
    assert.equal(byStatusShadowExcluded.notes[0].id, created.id, '状态过滤不应误收影子随笔');

    const switchedToPinned = updateNote(tmp, shadowNote.id, { pinned: true });
    assert.equal(switchedToPinned.pinned, true);
    assert.equal(switchedToPinned.shadowPinned, false, '改为普通置顶应自动取消影子置顶');
    assert.equal(switchedToPinned.status, 'discussing');

    const backToShadow = updateNote(tmp, shadowNote.id, { shadowPinned: true });
    assert.equal(backToShadow.shadowPinned, true);
    assert.equal(backToShadow.pinned, false);

    const restored = updateNote(tmp, shadowNote.id, { shadowPinned: false });
    assert.equal(restored.shadowPinned, false);
    assert.equal(restored.status, 'discussing', '取消影子置顶应无损恢复原状态');
    assert.equal(listNotes(tmp, {}).counts.all, 2);
    assert.equal(listNotes(tmp, {}).counts.shadow, 0);

    // linkedMemoryId：持久化、精确/前缀过滤、关键词搜索与解绑
    const linked = createNote(tmp, {
      title: '联动随笔',
      body: '防止思路走歪',
      linkedMemoryId: 'mem-20261129-abc123',
    });
    assert.equal(getNote(tmp, linked.id).linkedMemoryId, 'mem-20261129-abc123');
    assert.equal(listNotes(tmp, { linkedMemoryId: 'mem-20261129-abc123' }).notes.length, 1);
    assert.equal(listNotes(tmp, { linkedMemoryId: 'mem-20261129-abc' }).notes.length, 1);
    assert.equal(listNotes(tmp, { query: 'abc123' }).notes.length, 1);

    const unlinked = updateNote(tmp, linked.id, { linkedMemoryId: '' });
    assert.equal(unlinked.linkedMemoryId, '');
    assert.equal(listNotes(tmp, { linkedMemoryId: 'mem-20261129-abc123' }).notes.length, 0);
  } finally {
    removeDirSafe(tmp);
  }
});

test('memory-link: 只读探测哈基秘书遗忘墓碑并防误删', () => {
  const tmpScratch = makeTempDir('agy-scratchpad-link-');
  const tmpMem = makeTempDir('agy-memory-link-');
  try {
    fs.mkdirSync(path.join(tmpMem, 'memories'), { recursive: true });

    // 老式 memories.jsonl + 多设备分片墓碑重放
    fs.writeFileSync(
      path.join(tmpMem, 'memories.jsonl'),
      [
        JSON.stringify({ id: 'mem-keep', summary: '保留记忆', forgotten: false }),
        JSON.stringify({ id: 'mem-forget', summary: '将被遗忘', forgotten: false }),
        JSON.stringify({ id: 'mem-unforget', summary: '先忘后恢复', forgotten: false }),
      ].join('\n') + '\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpMem, 'memories', 'd-dev1.jsonl'),
      [
        JSON.stringify({ type: 'forget', targetId: 'mem-forget', ts: '2026-11-29T09:00:00+08:00' }),
        JSON.stringify({ type: 'forget', targetId: 'mem-unforget', ts: '2026-11-29T09:01:00+08:00' }),
        JSON.stringify({ type: 'unforget', targetId: 'mem-unforget', ts: '2026-11-29T09:02:00+08:00' }),
      ].join('\n') + '\n',
      'utf8'
    );

    const nKeep = createNote(tmpScratch, { title: '保留关联', linkedMemoryId: 'mem-keep' });
    const nForget = createNote(tmpScratch, { title: '应随遗忘删除', linkedMemoryId: 'mem-forget' });
    const nUnforget = createNote(tmpScratch, { title: '恢复后应保留', linkedMemoryId: 'mem-unforget' });
    const nMissingMem = createNote(tmpScratch, { title: '账本找不到不误删', linkedMemoryId: 'mem-not-found' });
    const nPlain = createNote(tmpScratch, { title: '普通手写随笔' });

    const stateMap = readMemoryForgetStateMap(tmpMem);
    assert.equal(stateMap.get('mem-forget')?.forgotten, true);
    assert.equal(stateMap.get('mem-unforget')?.forgotten, false);

    // 不存在的哈基秘书目录绝不误删
    const missingRes = syncForgottenLinkedNotes(tmpScratch, path.join(tmpMem, 'nonexistent'));
    assert.equal(missingRes.pruned.length, 0);
    assert.ok(getNote(tmpScratch, nForget.id));

    const syncRes = syncForgottenLinkedNotes(tmpScratch, tmpMem);
    assert.equal(syncRes.pruned.length, 1);
    assert.equal(syncRes.pruned[0].id, nForget.id);
    assert.equal(getNote(tmpScratch, nForget.id), null);
    assert.ok(getNote(tmpScratch, nKeep.id));
    assert.ok(getNote(tmpScratch, nUnforget.id));
    assert.ok(getNote(tmpScratch, nMissingMem.id));
    assert.ok(getNote(tmpScratch, nPlain.id));
  } finally {
    removeDirSafe(tmpScratch);
    removeDirSafe(tmpMem);
  }
});

test('projects: 自动探测 Antigravity 项目并跳过 sidecar 与损坏 JSON', () => {
  const tmpProjects = makeTempDir('agy-scratchpad-projects-');
  try {
    assert.deepEqual(discoverAntigravityProjects(path.join(tmpProjects, 'missing')), []);

    fs.writeFileSync(
      path.join(tmpProjects, 'p1.json'),
      JSON.stringify({ id: 'p1', name: 'project-beta' }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpProjects, 'p2.json'),
      JSON.stringify({
        id: 'p2',
        name: '',
        projectResources: {
          resources: [{ folderUri: 'file:///c%3A/Users/test/project-gamma' }],
        },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpProjects, 'sidecar.json'),
      JSON.stringify({ id: 's1', name: 'swarm/swarm_board', sidecar: { sidecarId: 'swarm/swarm_board' } }),
      'utf8'
    );
    fs.writeFileSync(path.join(tmpProjects, 'broken.json'), '{bad json', 'utf8');

    const detected = discoverAntigravityProjects(tmpProjects);
    assert.deepEqual(detected, ['project-beta', 'project-gamma']);
    assert.deepEqual(mergeWorkspaces(['project-alpha', 'project-gamma'], detected), [
      'project-alpha',
      'project-beta',
      'project-gamma',
    ]);
  } finally {
    removeDirSafe(tmpProjects);
  }
});

test('mcp-server: JSON-RPC 端到端协议、侧边栏入口、UI 资源与工具调用', async () => {
  const tmpData = makeTempDir('agy-scratchpad-mcp-');
  const tmpProjects = makeTempDir('agy-scratchpad-mcp-proj-');
  const tmpMem = makeTempDir('agy-scratchpad-mcp-mem-');
  fs.mkdirSync(path.join(tmpMem, 'memories'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpMem, 'memories.jsonl'),
    JSON.stringify({ id: 'mem-20261129-link01', summary: '联动记忆', forgotten: false }) + '\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(tmpProjects, 'gamma.json'),
    JSON.stringify({ id: 'n1', name: 'project-gamma' }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(tmpProjects, 'sidecar.json'),
    JSON.stringify({ id: 's1', name: 'gemini-neko-cockpit/neko-cockpit', sidecar: { sidecarId: 'neko' } }),
    'utf8'
  );

  const child = spawn(process.execPath, [MCP_SERVER_PATH], {
    env: {
      ...process.env,
      AGY_SCRATCHPAD_HOME: tmpData,
      AGY_PROJECTS_DIR: tmpProjects,
      AGY_MEMORY_HOME: tmpMem,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  let seq = 1;

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve } = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    }
  });

  const rpc = (method, params = {}) => {
    const id = seq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC 超时: ${method}`));
      }, 5000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  };

  try {
    const initRes = await rpc('initialize', { protocolVersion: '2024-11-05' });
    const pluginMeta = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf8'));
    assert.equal(initRes.result.serverInfo.name, 'agy-scratchpad');
    assert.equal(initRes.result.serverInfo.version, pluginMeta.version);
    assert.ok(initRes.result.capabilities.resources);

    const listRes = await rpc('tools/list');
    const tools = listRes.result.tools;
    const openTool = tools.find((t) => t.name === 'scratchpad_open');
    assert.ok(openTool);
    assert.equal(openTool._meta.ui.resourceUri, 'ui://agy-scratchpad/app.html');
    assert.deepEqual(openTool._meta['com.google.antigravity/ui'].entrypoints, [
      { type: 'aux_pane', title: '哈基随笔 · 暂存本' },
      { type: 'global', title: '哈基随笔' },
    ]);

    for (const uiToolName of ['scratchpad_ui_list', 'scratchpad_ui_save', 'scratchpad_ui_delete']) {
      const t = tools.find((item) => item.name === uiToolName);
      assert.ok(t, `应注册 ${uiToolName}`);
      assert.deepEqual(t._meta.ui.visibility, ['app']);
    }

    const resRead = await rpc('resources/read', { uri: 'ui://agy-scratchpad/app.html' });
    assert.equal(resRead.result.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.match(resRead.result.contents[0].text, /<!doctype html>/i);

    const addRes = await rpc('tools/call', {
      name: 'scratchpad_add',
      arguments: {
        title: 'AI 整理随笔测试',
        body: '等改名完事后再合并进去',
        workspace: 'project-alpha',
        tags: ['测试'],
      },
    });
    assert.match(addRes.result.content[0].text, /已记入哈基随笔/);

    const openRes = await rpc('tools/call', { name: 'scratchpad_open', arguments: {} });
    assert.equal(openRes.result.structuredContent.initialStatus, 'pending');
    assert.equal(openRes.result.structuredContent.counts.all, 1);
    const warm = openRes.result._meta['agy-scratchpad/initialSnapshot'];
    assert.deepEqual(warm.workspaces, ['project-alpha', 'project-gamma']);
    const createdId = warm.notes[0].id;

    const openAllRes = await rpc('tools/call', { name: 'scratchpad_open', arguments: { status: 'all' } });
    assert.equal(openAllRes.result.structuredContent.initialStatus, 'all');

    const uiListRes = await rpc('tools/call', { name: 'scratchpad_ui_list', arguments: {} });
    assert.deepEqual(uiListRes.result.structuredContent.workspaces, ['project-alpha', 'project-gamma']);

    const updateRes = await rpc('tools/call', {
      name: 'scratchpad_update',
      arguments: {
        id: createdId,
        appendBody: '追加第二轮想法',
        status: 'discussing',
      },
    });
    assert.match(updateRes.result.content[0].text, /讨论中/);

    const openByNoteIdRes = await rpc('tools/call', {
      name: 'scratchpad_open',
      arguments: { noteId: createdId },
    });
    assert.equal(openByNoteIdRes.result.structuredContent.initialStatus, 'discussing');

    const uiSaveRes = await rpc('tools/call', {
      name: 'scratchpad_ui_save',
      arguments: {
        title: '面板新建随笔',
        body: '手写内容',
      },
    });
    const uiId = uiSaveRes.result.structuredContent.note.id;
    assert.equal(uiSaveRes.result.structuredContent.counts.all, 2);

    const uiDelRes = await rpc('tools/call', {
      name: 'scratchpad_ui_delete',
      arguments: { id: uiId },
    });
    assert.equal(uiDelRes.result.structuredContent.deleted, true);
    assert.equal(uiDelRes.result.structuredContent.counts.all, 1);

    // 影子置顶：AI 默认列表跳过、includeShadow=true 召回、按 ID 可直读、面板快照含影子计数
    const shadowAddRes = await rpc('tools/call', {
      name: 'scratchpad_add',
      arguments: {
        title: '常驻小抄',
        body: 'https://example.com/guide',
        shadowPinned: true,
      },
    });
    assert.match(shadowAddRes.result.content[0].text, /影子置顶/);

    const aiDefaultList = await rpc('tools/call', {
      name: 'scratchpad_list',
      arguments: {},
    });
    assert.doesNotMatch(aiDefaultList.result.content[0].text, /常驻小抄/, 'AI 默认列表应跳过影子置顶');

    const aiShadowList = await rpc('tools/call', {
      name: 'scratchpad_list',
      arguments: { includeShadow: true },
    });
    assert.match(aiShadowList.result.content[0].text, /\[影子置顶\].*常驻小抄/);

    const openWithShadow = await rpc('tools/call', {
      name: 'scratchpad_open',
      arguments: { status: 'pending' },
    });
    assert.equal(openWithShadow.result.structuredContent.counts.all, 1);
    assert.equal(openWithShadow.result.structuredContent.counts.shadow, 1);
    assert.ok(!JSON.stringify(openWithShadow.result.structuredContent).includes('常驻小抄'));
    const shadowInSnap = openWithShadow.result._meta['agy-scratchpad/initialSnapshot'].notes.find(
      (n) => n.shadowPinned
    );
    assert.ok(shadowInSnap, '面板初始化快照应包含影子随笔以供跨 Tab 折叠条展示');

    const byIdBlocked = await rpc('tools/call', {
      name: 'scratchpad_list',
      arguments: { id: shadowInSnap.id },
    });
    assert.equal(byIdBlocked.result.isError, true, '单 ID 查询未显式传 includeShadow 时必须拦截影子随笔');
    assert.doesNotMatch(byIdBlocked.result.content[0].text, /常驻小抄|example\.com/);

    const byIdRes = await rpc('tools/call', {
      name: 'scratchpad_list',
      arguments: { id: shadowInSnap.id, includeShadow: true },
    });
    assert.match(byIdRes.result.content[0].text, /影子置顶（不计待办）/);

    const unshadowRes = await rpc('tools/call', {
      name: 'scratchpad_update',
      arguments: { id: shadowInSnap.id, shadowPinned: false },
    });
    assert.match(unshadowRes.result.content[0].text, /待启动/);

    // 联动测试：写入 linkedMemoryId -> 按 linkedMemoryId 过滤 -> 哈基秘书写入 forget 墓碑 -> 面板自动同步删除
    const linkedAddRes = await rpc('tools/call', {
      name: 'scratchpad_add',
      arguments: {
        title: '联动待办防走歪',
        body: '关联 mem-20261129-link01',
        linkedMemoryId: 'mem-20261129-link01',
      },
    });
    assert.match(linkedAddRes.result.content[0].text, /关联记忆：mem-20261129-link01/);

    const linkedListRes = await rpc('tools/call', {
      name: 'scratchpad_list',
      arguments: { linkedMemoryId: 'mem-20261129-link01' },
    });
    assert.match(linkedListRes.result.content[0].text, /\[🔗mem-20261129-link01\].*联动待办防走歪/);

    fs.writeFileSync(
      path.join(tmpMem, 'memories', 'd-panel.jsonl'),
      JSON.stringify({ type: 'forget', targetId: 'mem-20261129-link01', ts: '2026-11-29T10:00:00+08:00' }) + '\n',
      'utf8'
    );

    const openAfterForget = await rpc('tools/call', {
      name: 'scratchpad_open',
      arguments: {},
    });
    assert.match(openAfterForget.result.content[0].text, /已同步清理 1 条/);
    assert.equal(
      openAfterForget.result._meta['agy-scratchpad/initialSnapshot'].notes.some(
        (n) => n.linkedMemoryId === 'mem-20261129-link01'
      ),
      false,
      '哈基秘书遗忘后打开面板应自动删除关联随笔'
    );
  } finally {
    rl.close();
    child.kill();
    removeDirSafe(tmpData);
    removeDirSafe(tmpProjects);
    removeDirSafe(tmpMem);
  }
});

test('install: 安装文件结构、零 Hook 与不覆盖已有随笔', (t) => {
  const tmpPlugin = makeTempDir('agy-scratchpad-plugin-');
  const tmpData = makeTempDir('agy-scratchpad-data-');
  try {
    const existing = createNote(tmpData, { title: '已有笔记', body: '别覆盖我' });

    const res = installPlugin({ targetDir: tmpPlugin, dataDir: tmpData });
    assert.ok(fs.existsSync(path.join(res.targetDir, 'plugin.json')));
    const logo = path.join(REPO_ROOT, 'assets', 'logo.png');
    const installedLogo = path.join(res.targetDir, 'assets', 'logo.png');
    if (fs.existsSync(logo)) assert.deepEqual(fs.readFileSync(installedLogo), fs.readFileSync(logo));
    else {
      assert.equal(fs.existsSync(installedLogo), false);
      t.diagnostic('附件缺少 assets/logo.png；本项验证安装器按实际发行文件复制。');
    }
    assert.ok(fs.existsSync(path.join(res.targetDir, 'ui', 'scratchpad.html')));
    assert.ok(fs.existsSync(path.join(res.targetDir, 'scripts', 'mcp-server.mjs')));
    assert.equal(fs.existsSync(path.join(res.targetDir, 'hooks.json')), false, '零 Hook 插件不应生成 hooks.json');

    const mcpConfig = JSON.parse(fs.readFileSync(path.join(res.targetDir, 'mcp_config.json'), 'utf8'));
    assert.equal(mcpConfig.mcpServers['agy-scratchpad'].env.AGY_SCRATCHPAD_HOME, tmpData);
    assert.equal(mcpConfig.mcpServers['agy-scratchpad'].tools.scratchpad_open.eager, false);
    assert.equal(mcpConfig.mcpServers['agy-scratchpad'].tools.scratchpad_add.eager, false);

    // 二次安装不得覆盖已有数据
    installPlugin({ targetDir: tmpPlugin, dataDir: tmpData });
    const after = getNote(tmpData, existing.id);
    assert.equal(after.body, '别覆盖我');
  } finally {
    removeDirSafe(tmpPlugin);
    removeDirSafe(tmpData);
  }
});

test('ui: 构建后的单文件面板满足 100 KB 体积上限、无 zod 虚胖并包含预期交互元素', () => {
  const htmlPath = path.join(REPO_ROOT, 'ui', 'scratchpad.html');
  assert.ok(fs.existsSync(htmlPath), '应存在构建后的 ui/scratchpad.html');
  const html = fs.readFileSync(htmlPath, 'utf8');
  const byteLen = Buffer.byteLength(html, 'utf8');
  assert.ok(byteLen > 10 * 1024 && byteLen <= 100 * 1024, `ui/scratchpad.html 体积应 <= 100 KB，实测 ${(byteLen / 1024).toFixed(1)} KB`);
  assert.equal(html.includes('ZodError'), false, '打包产物不得再捆绑 zod');

  assert.equal(html.includes('id="btn-pin"'), false, '右侧顶栏不应再包含置顶按钮 id="btn-pin"');
  assert.ok(html.includes('card-pin-btn'), '左侧卡片应包含右下角小置顶按钮样式与元素');
  assert.ok(html.includes('context-menu'), '应包含左侧卡片右键菜单样式与逻辑');
  assert.ok(html.includes('workspace-dropdown'), '应包含所属项目下拉抽屉');
  assert.ok(html.includes('.title-input{') || html.includes('.title-input {'), '应包含标题输入框明确边框样式');
  assert.ok(html.includes('shadow-drawer'), '应包含影子置顶折叠抽屉');
  assert.ok(html.includes('btn-shadow-toggle'), '应包含影子置顶折叠切换按钮');
  assert.ok(html.includes('btn-unshadow'), '应包含取消影子置顶按钮');
  assert.ok(html.includes('context-menu-desc'), '应包含右键菜单影子置顶说明文案');
  assert.ok(html.includes('shadow-pill'), '应包含编辑器顶部影子置顶提示胶囊');
  assert.ok(html.includes('badge-link'), '应包含卡片联动角标样式与逻辑');
  assert.ok(html.includes('badge-superseded'), '应包含卡片关联记忆更新轻提示徽章样式与逻辑');
  assert.ok(html.includes('superseded-pill'), '应包含编辑器关联记忆更新轻提示胶囊样式与逻辑');
  assert.ok(html.includes('archive-load-more'), '应包含归档按需分页加载按钮样式与逻辑');
  assert.ok(html.includes('link-pill'), '应包含编辑器联动胶囊样式');
  assert.ok(html.includes('btn-unlink-memory'), '应包含一键解除记忆关联按钮');
  assert.match(html, /statusFilter\s*:\s*['"]pending['"]/, '默认状态筛选应为待启动 pending');
  assert.ok(
    html.includes('影子置顶') || html.includes('\\u5F71\\u5B50\\u7F6E\\u9876'),
    '应包含影子置顶界面文本'
  );
  assert.ok(html.includes('ifNoneMatch'), '面板应包含增量指纹轮询参数 ifNoneMatch');
  assert.ok(html.includes('visibilitychange'), '面板应包含切回自动刷新 visibilitychange 监听');
});

test('auto-sync: getNotesRevision 指纹变更与 scratchpad_ui_list 增量同步', async () => {
  const tmpData = makeTempDir('agy-scratchpad-rev-');
  const tmpProjects = makeTempDir('agy-scratchpad-rev-proj-');
  const tmpMem = makeTempDir('agy-scratchpad-rev-mem-');
  ensureStore(tmpData);

  const emptyRev1 = getNotesRevision(tmpData);
  const emptyRev2 = getNotesRevision(tmpData);
  assert.equal(emptyRev1, emptyRev2);
  assert.match(emptyRev1, /^[a-f0-9]{16}$/);

  const note1 = createNote(tmpData, { title: '第一条随笔', body: '初始内容' });
  const revAfterCreate = getNotesRevision(tmpData);
  assert.notEqual(revAfterCreate, emptyRev1);

  updateNote(tmpData, note1.id, { body: '修改后更长的内容以改变文件大小和时间戳' });
  const revAfterUpdate = getNotesRevision(tmpData);
  assert.notEqual(revAfterUpdate, revAfterCreate);

  const child = spawn(process.execPath, [MCP_SERVER_PATH], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      AGY_SCRATCHPAD_HOME: tmpData,
      AGY_PROJECTS_DIR: tmpProjects,
      AGY_MEMORY_HOME: tmpMem,
    },
  });

  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  let nextId = 1;
  rl.on('line', (line) => {
    try {
      const msg = JSON.parse(line);
      if (msg.id && pending.has(msg.id)) {
        const resolve = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    } catch {
      // ignore
    }
  });
  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC 超时: ${method}`));
      }, 5000);
      pending.set(id, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    await rpc('initialize', { protocolVersion: '2024-11-05' });

    const firstList = await rpc('tools/call', {
      name: 'scratchpad_ui_list',
      arguments: {},
    });
    const firstSnap = firstList.result.structuredContent;
    assert.equal(firstSnap.notes.length, 1);
    assert.ok(firstSnap.revision);

    // 携带匹配指纹 -> 直接返回 unchanged，零正文重传
    const sameList = await rpc('tools/call', {
      name: 'scratchpad_ui_list',
      arguments: { ifNoneMatch: firstSnap.revision },
    });
    assert.deepEqual(sameList.result.structuredContent, {
      unchanged: true,
      revision: firstSnap.revision,
    });

    // AI 写入新随笔后，旧指纹立即失效并返回完整列表
    await rpc('tools/call', {
      name: 'scratchpad_add',
      arguments: { title: 'AI 新记入随笔', body: '立刻同步测试', status: 'pending' },
    });
    const afterAdd = await rpc('tools/call', {
      name: 'scratchpad_ui_list',
      arguments: { ifNoneMatch: firstSnap.revision },
    });
    const nextSnap = afterAdd.result.structuredContent;
    assert.equal(nextSnap.unchanged, undefined);
    assert.equal(nextSnap.notes.length, 2);
    assert.notEqual(nextSnap.revision, firstSnap.revision);
    assert.ok(nextSnap.notes.some((n) => n.title === 'AI 新记入随笔'));

    deleteNote(tmpData, note1.id);
    assert.notEqual(getNotesRevision(tmpData), nextSnap.revision);
  } finally {
    rl.close();
    child.kill();
    removeDirSafe(tmpData);
    removeDirSafe(tmpProjects);
    removeDirSafe(tmpMem);
  }
});

test('install: resolveNodeRuntime 在 agy-node 模式下透传 ELECTRON_RUN_AS_NODE=1', () => {
  const normal = resolveNodeRuntime({}, '/usr/bin/node');
  assert.deepEqual(normal, { mcpCommand: '/usr/bin/node', mcpEnvExtra: {} });

  const agyMode = resolveNodeRuntime({ ELECTRON_RUN_AS_NODE: '1' }, 'C:\\Fake\\Antigravity.exe');
  assert.equal(agyMode.mcpCommand, 'C:\\Fake\\Antigravity.exe');
  assert.deepEqual(agyMode.mcpEnvExtra, { ELECTRON_RUN_AS_NODE: '1' });
});
