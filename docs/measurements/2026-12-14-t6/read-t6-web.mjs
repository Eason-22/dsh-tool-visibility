// read-t6-web.mjs —— 托管 web（WSL 5601）真机读数入口（t6，**只读**）
import { readRound } from './read-t6.mjs';

await readRound({
  which: 'web',
  url: 'http://127.0.0.1:5601/?token=g9ooqiev8IvPXHSChKkHBJ63MjzINM4lAEAdWZO51Z0',
});
