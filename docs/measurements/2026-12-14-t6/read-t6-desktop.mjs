// read-t6-desktop.mjs —— 桌面端真机读数入口（t6，**只读**）
import { readRound } from './read-t6.mjs';

await readRound({
  which: 'desktop',
  url: 'http://127.0.0.1:53305/?token=cMsnd4644HUnHXqkJqNa_OUaH0evRgO_FUeKZ2ZbswU',
});
