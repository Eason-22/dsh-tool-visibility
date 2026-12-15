/**
 * 宿主线判定探针（WSL 里跑，只读）—— 证明托管 web 实例的宿主是老线（view）还是新线（registry）
 *
 * 用法（WSL 里）：
 *   node linecheck.mjs
 *
 * 原理：直接拿**宿主自己的 ToolsService 原型**喂给插件的 detectHostLine()，
 *      判据与生产代码同源（lib/host-tools.js：有 view 函数 ⇒ view 线）。
 */
const hostTools = await import('/home/fg/.npm-global/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js');
const { detectHostLine } = await import('/mnt/c/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-tool-visibility/lib/host-tools.js');
const Cls = hostTools.ToolsService;
const inst = Object.create(Cls.prototype);
console.log('宿主 tools 服务原型上的方法：view=' + typeof inst.view + ' getAll=' + typeof inst.getAll + ' get=' + typeof inst.get + ' restrict=' + typeof inst.restrict);
console.log('插件 detectHostLine(宿主 tools 服务) = ' + detectHostLine(inst));
