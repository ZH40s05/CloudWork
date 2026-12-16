import {readFileSync} from 'node:fs'
if(process.env.CW_CONTAINER!=='1') throw Error('运行包的管理地址显示在启动终端')
console.log(readFileSync('/tmp/cloudwork-admin','utf8'))
