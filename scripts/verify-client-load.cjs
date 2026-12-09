// 离线验证 client.js：模拟 ModuleLoader，看它注册了什么、会不会抛错
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// ★ 2026-12-09：从当前文件位置推导，不写死本机绝对路径
//   （原来写死 C:/Users/Administrator/...，CI 在 Linux 上跑必然 ENOENT）
const SRC = path.join(__dirname, '..', 'lib', 'client.js');
const code = fs.readFileSync(SRC, 'utf8');

let captured = null;
const sandbox = {
  window: {
    __ModuleLoader__: {
      load(mod) { captured = mod; return mod; },
    },
  },
  console,
  setTimeout, clearTimeout, Date, JSON, Math, Object, Array, String, Number, Boolean, RegExp, Error,
  // 宿主在 classic script 里提供 require shim（官方 autorestart 第 3057 行、workbuddy 第 7-9 行
  // 都是直接 require('react')），这里给一个最小替身，只为让 factory 跑完、看它注册了什么。
  require(id) {
    const stub = (props) => ({ __stub: id, props });
    stub.createElement = (type, props, ...kids) => ({ type, props, kids });
    stub.Fragment = '__fragment__';
    stub.useState = (v) => [v, () => {}];
    stub.useEffect = () => {};
    stub.useMemo = (fn) => fn();
    stub.useRef = (v) => ({ current: v });
    stub.useCallback = (fn) => fn;
    if (id === 'react') return stub;
    return stub;
  },
  document: { createElement: () => ({ style: {}, setAttribute() {}, appendChild() {} }) },
};
sandbox.globalThis = sandbox;
sandbox.window.window = sandbox.window;

try {
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'client.js', timeout: 8000 });
  console.log('执行: 没抛错 ✓');
} catch (e) {
  console.log('执行: 抛错 ✗ ->', e.message);
  process.exit(1);
}

console.log('ModuleLoader.load 被调用:', captured ? '是 ✓' : '否 ✗');
if (captured) {
  console.log('模块 id:', captured.id);
  const f = captured.factory;
  console.log('factory 类型:', typeof f);

  // 模拟宿主注入：只给最少的东西，看它注册什么
  const registered = [];
  const ctx = {
    slots: {
      inject(name, fn) { registered.push({ via: 'inject', name }); try { fn(); } catch (e) { registered.push({ err: 'inject回调抛错: ' + e.message }); } },
      register(def) { registered.push({ via: 'register', name: def.name, id: def.id, order: def.order }); return () => {}; },
    },
    get() { return undefined; },
    effect(fn) { try { fn(); } catch (e) { registered.push({ err: 'effect抛错: ' + e.message }); } },
    on() {}, logger: console,
  };
  // ★ 正确调用：factory 的第一个参数是宿主注入的 require（官方 autorestart 同签名）
  const fakeRequire = (id) => {
    const stub = (props) => ({ __stub: id, props });
    stub.createElement = (type, props, ...kids) => ({ type, props, kids });
    stub.Fragment = '__fragment__';
    stub.useState = (v) => [v, () => {}];
    stub.useEffect = () => {};
    stub.useMemo = (fn) => fn();
    stub.useRef = (v) => ({ current: v });
    stub.useCallback = (fn) => fn;
    return stub;
  };
  let mod = null;
  try {
    mod = typeof f === 'function' ? f(fakeRequire) : null;
    console.log('factory(require) 执行: 没抛错 ✓');
  } catch (e) {
    console.log('factory(require) 执行: 抛错 ✗ ->', e.message);
    process.exit(1);
  }
  console.log('返回的模块键:', mod && Object.keys(mod).join(', '));
  console.log('inject 声明:', JSON.stringify(mod && mod.inject));

  // 再调 apply(ctx) 看它注册什么
  try {
    mod.apply(ctx);
    console.log('apply(ctx) 执行: 没抛错 ✓');
  } catch (e) {
    console.log('apply(ctx) 执行: 抛错 ✗ ->', e.message);
  }
  console.log('注册结果:', JSON.stringify(registered, null, 1));
}
