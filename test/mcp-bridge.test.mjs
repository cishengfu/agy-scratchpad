import assert from 'node:assert/strict';
import test from 'node:test';
import { App, applyDocumentTheme, applyHostStyleVariables } from '../ui/src/mcp-bridge.js';

function createMockHostEnv(t) {
  const listeners = new Set();
  const posted = [];
  const attrs = new Map();
  const cssVars = new Map();
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;

  const mockParent = {
    postMessage(msg, targetOrigin) {
      posted.push({ msg, targetOrigin });
      mockParent.onPost?.(msg);
    },
    onPost: null,
  };

  globalThis.window = {
    parent: mockParent,
    innerWidth: 800,
    addEventListener(type, fn) {
      if (type === 'message') listeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === 'message') listeners.delete(fn);
    },
  };
  globalThis.document = {
    documentElement: {
      setAttribute(k, v) {
        attrs.set(k, v);
      },
      getAttribute(k) {
        return attrs.get(k);
      },
      style: {
        colorScheme: '',
        setProperty(k, v) {
          cssVars.set(k, v);
        },
      },
    },
  };

  t.after(() => {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  });

  function sendFromHost(data, source = mockParent) {
    for (const fn of [...listeners]) {
      fn({ data, source });
    }
  }

  return { mockParent, posted, attrs, cssVars, sendFromHost };
}

test('mcp-bridge: 原生 JSON-RPC 2.0 握手、工具调用、事件通知、ping/teardown 与主题联动', async (t) => {
  const env = createMockHostEnv(t);
  const app = new App({ name: 'agy-scratchpad', version: '0.2.4' }, {}, { autoResize: false });

  const received = { input: null, result: null, ctx: null, teardownCalled: false };
  app.ontoolinput = (p) => { received.input = p; };
  app.ontoolresult = (p) => { received.result = p; };
  app.onhostcontextchanged = (p) => { received.ctx = p; };
  app.onteardown = async () => {
    received.teardownCalled = true;
    return { saved: true };
  };

  env.mockParent.onPost = (msg) => {
    if (msg.method === 'ui/initialize') {
      queueMicrotask(() => {
        env.sendFromHost({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2026-01-26',
            hostInfo: { name: 'antigravity-host', version: '2.0.0' },
            hostCapabilities: { message: { text: {} } },
            hostContext: { theme: 'dark', styles: { variables: { '--color-background-primary': '#111' } } },
          },
        });
      });
    } else if (msg.method === 'tools/call') {
      queueMicrotask(() => {
        env.sendFromHost({
          jsonrpc: '2.0',
          id: msg.id,
          result: { structuredContent: { ok: true, echo: msg.params.name } },
        });
      });
    } else if (msg.method === 'ui/message') {
      queueMicrotask(() => {
        env.sendFromHost({ jsonrpc: '2.0', id: msg.id, result: {} });
      });
    }
  };

  await app.connect();
  assert.equal(app.getHostVersion().name, 'antigravity-host');
  assert.equal(app.getHostContext().theme, 'dark');
  assert.equal(Boolean(app.getHostCapabilities().message), true);
  assert.ok(env.posted.some((p) => p.msg.method === 'ui/notifications/initialized'));

  // 主题与 CSS 变量同步
  applyDocumentTheme(app.getHostContext().theme);
  applyHostStyleVariables(app.getHostContext().styles.variables);
  assert.equal(env.attrs.get('data-theme'), 'dark');
  assert.equal(globalThis.document.documentElement.style.colorScheme, 'dark');
  assert.equal(env.cssVars.get('--color-background-primary'), '#111');

  // 工具调用与消息发送
  const toolRes = await app.callServerTool({ name: 'scratchpad_ui_list', arguments: {} });
  assert.deepEqual(toolRes, { structuredContent: { ok: true, echo: 'scratchpad_ui_list' } });
  await app.sendMessage({ role: 'user', content: [{ type: 'text', text: 'hi' }] });

  // 忽略非宿主来源消息
  env.sendFromHost({ jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: { arguments: { query: 'evil' } } }, {});
  assert.equal(received.input, null);

  // 宿主下发通知
  env.sendFromHost({ jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: { arguments: { query: 'ok' } } });
  env.sendFromHost({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: { counts: { all: 1 } } } });
  env.sendFromHost({ jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { theme: 'light' } });
  assert.deepEqual(received.input, { arguments: { query: 'ok' } });
  assert.deepEqual(received.result, { structuredContent: { counts: { all: 1 } } });
  assert.equal(app.getHostContext().theme, 'light');

  // 宿主发起 ping 与 teardown 请求
  env.sendFromHost({ jsonrpc: '2.0', id: 'host-ping', method: 'ping', params: {} });
  env.sendFromHost({ jsonrpc: '2.0', id: 'host-td', method: 'ui/resource-teardown', params: {} });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(received.teardownCalled, true);
  assert.ok(env.posted.some((p) => p.msg.id === 'host-ping' && p.msg.result && !p.msg.error));
  assert.ok(env.posted.some((p) => p.msg.id === 'host-td' && p.msg.result?.saved === true));

  app.close();
});
