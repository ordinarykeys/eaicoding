(() => {
  const protocolVersion = '2026-01-26';
  const frame = document.getElementById('mcp-app-view');
  const resourceId = window.location.pathname.split('/')[1];
  const tauriInternals = window.__TAURI_INTERNALS__;
  if (!frame || typeof tauriInternals?.invoke !== 'function' || !resourceId) {
    document.body.textContent = 'MCP App 宿主初始化失败';
    return;
  }

  const context = tauriInternals.invoke('mcp_app_init', { id: resourceId });
  const activeRequests = new Set();
  let initialized = false;

  function post(message) {
    frame.contentWindow?.postMessage(message, '*');
  }

  function respond(id, result) {
    if (id !== undefined) post({ jsonrpc: '2.0', id, result });
  }

  function reject(id, code, message) {
    if (id !== undefined) post({ jsonrpc: '2.0', id, error: { code, message } });
  }

  function validRequestId(id) {
    return typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
  }

  async function handleRequest(message) {
    if (!validRequestId(message.id)) return;
    if (!initialized && message.method !== 'ui/initialize' && message.method !== 'ping') {
      reject(message.id, -32000, 'MCP App 尚未完成初始化');
      return;
    }

    if (message.method === 'ui/initialize') {
      const version = message.params?.protocolVersion;
      if (version !== protocolVersion) {
        reject(message.id, -32602, `不支持 MCP Apps 协议版本：${String(version)}`);
        return;
      }
      respond(message.id, {
        protocolVersion,
        hostInfo: { name: 'EAiCoding', version: '0.3.2' },
        hostCapabilities: { serverTools: {} },
        hostContext: { displayMode: 'inline', platform: 'desktop' },
      });
      return;
    }

    if (message.method === 'ping') {
      respond(message.id, {});
      return;
    }

    if (message.method === 'tools/list') {
      try {
        const data = await context;
        respond(message.id, { tools: data.tools });
      } catch (error) {
        reject(message.id, -32000, error instanceof Error ? error.message : String(error));
      }
      return;
    }

    if (message.method === 'tools/call') {
      const name = message.params?.name;
      const args = message.params?.arguments ?? {};
      if (typeof name !== 'string' || !args || typeof args !== 'object' || Array.isArray(args)) {
        reject(message.id, -32602, 'MCP App 工具调用参数无效');
        return;
      }
      if (activeRequests.has(message.id)) {
        reject(message.id, -32600, 'MCP App 请求 ID 重复');
        return;
      }

      activeRequests.add(message.id);
      try {
        const result = await tauriInternals.invoke('mcp_app_call', {
          id: resourceId,
          name,
          args,
        });
        respond(message.id, result);
      } catch (error) {
        reject(message.id, -32000, error instanceof Error ? error.message : String(error));
      } finally {
        activeRequests.delete(message.id);
      }
      return;
    }

    if (message.method === 'ui/request-display-mode') {
      respond(message.id, { mode: 'inline' });
      return;
    }

    if (message.method === 'ui/resource-teardown') {
      respond(message.id, {});
      return;
    }

    reject(message.id, -32601, `宿主未实现方法：${message.method}`);
  }

  window.addEventListener('message', event => {
    if (event.source !== frame.contentWindow || event.origin !== 'null') return;
    const message = event.data;
    if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return;

    if (message.method === 'ui/notifications/initialized') {
      if (initialized) return;
      initialized = true;
      void context.then(data => {
        post({ jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: data.toolInput });
        post({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: data.toolResult });
      }).catch(error => {
        post({
          jsonrpc: '2.0',
          method: 'ui/notifications/tool-result',
          params: {
            isError: true,
            content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
          },
        });
      });
      return;
    }

    if (Object.prototype.hasOwnProperty.call(message, 'id')) {
      void handleRequest(message);
    }
  });
})();
