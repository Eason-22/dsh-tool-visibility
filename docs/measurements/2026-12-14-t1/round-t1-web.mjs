// round-t1-web.mjs —— 托管 web 实例（WSL，端口 5601）真机读数入口
import { runRound } from './round-t1.mjs';

await runRound({
  which: 'web',
  url: 'http://127.0.0.1:5601/?token=P7C88gP1AVprzG1BaJKUXGnxqNteBEeHkwpGp5My11M',
  snapFile: '\\\\wsl.localhost\\Ubuntu-22.04\\home\\fg\\.dsh\\storages\\dsh-tool-visibility\\display-order.json',
});
