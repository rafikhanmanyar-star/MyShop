import {readFileSync} from 'node:fs';
import {hosted} from '../hybrid/hosted.js';
import {check} from '../hybrid/store.js';
const config=JSON.parse(readFileSync(process.env.MYSHOP_HOST_CONFIG!,'utf8'));
for(const port of [config.storePort,config.bridgePort])check(Number.isInteger(port)&&port>0&&port<65536,'private listener');
const host=hosted(config);
const server=host.app.listen(config.storePort,'127.0.0.1');
host.bridge.listen(config.bridgePort,'127.0.0.1');
function stop(){
  server.close(()=>host.bridge.close(()=>void host.close().finally(()=>process.exit(0))));
}
process.once('SIGTERM',stop);
process.once('SIGINT',stop);
