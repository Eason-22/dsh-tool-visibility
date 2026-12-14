// read-t5-desktop.mjs —— 桌面端真机读数入口（t5）
import { readRound } from './read-t5.mjs';

await readRound({
  which: 'desktop',
  url: 'http://127.0.0.1:53305/?token=cMsnd4644HUnHXqkJqNa_OUaH0evRgO_FUeKZ2ZbswU',
});
