// read-t5-web.mjs —— 托管 web 实例（WSL，端口 5601）真机读数入口（t5）
import { readRound } from './read-t5.mjs';

await readRound({
  which: 'web',
  url: 'http://127.0.0.1:5601/?token=MHYqvz0aHQQ0TDy614XQa-g_uvuMPH9BvQQWb-gq9ks',
});
