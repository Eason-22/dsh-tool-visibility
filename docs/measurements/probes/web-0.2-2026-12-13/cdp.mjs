// 最小 CDP 驱动（真实 Chromium：360ChromeX + --remote-debugging-port）
import fs from 'node:fs';

export async function connect(port = 9333) {
  const list = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  let target = list.find((t) => t.type === 'page');
  if (!target) {
    await fetch('http://127.0.0.1:' + port + '/json/new?about:blank', { method: 'PUT' });
    const l2 = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
    target = l2.find((t) => t.type === 'page');
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) rej(new Error(JSON.stringify(msg.error))); else res(msg.result);
    }
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    id += 1; pending.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params }));
  });
  await send('Page.enable');
  await send('Runtime.enable');
  const api = {
    send,
    async goto(url, waitMs = 8000) {
      await send('Page.navigate', { url });
      await new Promise((r) => setTimeout(r, waitMs));
    },
    async eval(expr) {
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 800));
      return r.result?.value;
    },
    async bodyText() { return api.eval('document.body ? document.body.innerText : ""'); },
    async clickSelector(expr, label = 'click') {
      const rect = await api.eval('(() => { const el = ' + expr + '; if (!el) return null; el.scrollIntoView({block:"center"}); const r = el.getBoundingClientRect(); return {x: r.x + r.width/2, y: r.y + r.height/2, w: r.width, h: r.height, text: (el.innerText||el.textContent||"").slice(0,80)}; })()');
      if (!rect) throw new Error('no element for ' + expr);
      if (rect.w === 0 || rect.h === 0) throw new Error('zero-size element ' + JSON.stringify(rect));
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y, buttons: 0 });
      await new Promise((r) => setTimeout(r, 120));
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1, buttons: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1, buttons: 0 });
      return rect;
    },
    async shot(path) {
      const r = await send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path, Buffer.from(r.data, 'base64'));
      return path;
    },
    close: () => ws.close(),
  };
  return api;
}
