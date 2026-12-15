import fs from 'node:fs'
import { withStateLock } from '../../lib/state-tx.js'

const [home, key, log, mode] = process.argv.slice(2)
await withStateLock({ dataDir: home, workspaceKey: key }, () => {
  fs.appendFileSync(log, 'child-enter\n')
  if (mode === 'block') {
    // 同步临界区保持 160ms；父进程若没有互斥会在这之前进入。
    const wait = new Int32Array(new SharedArrayBuffer(4))
    Atomics.wait(wait, 0, 0, 160)
    fs.appendFileSync(log, 'child-leave\n')
  } else {
    process.kill(process.pid, 'SIGKILL')
  }
}, mode === 'crash' ? { waitMs: 2000, staleMs: 2000, updateMs: 50 } : { waitMs: 2000 })
