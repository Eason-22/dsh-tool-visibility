// round-t1-desktop.mjs —— 桌面端（Windows 桌面宿主，端口 53305）真机读数入口
import { runRound } from './round-t1.mjs';

await runRound({
  which: 'desktop',
  url: 'http://127.0.0.1:53305/?token=cMsnd4644HUnHXqkJqNa_OUaH0evRgO_FUeKZ2ZbswU',
  snapFile: 'C:\\Users\\Administrator\\.dsh\\storages\\dsh-tool-visibility\\display-order.json',
});
