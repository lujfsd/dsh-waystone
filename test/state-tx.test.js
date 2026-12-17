import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import lockfile from 'proper-lockfile'
import { withStateLock, stateLockPath } from '../lib/state-tx.js'
import { nowIsoAfter, repairJsonlTail, appendRecord, loadScope, scopeDirsForKey, nowIso } from '../lib/store.js'

test('state 锁：同 key 互斥、不同 key 可并行、锁忙返回 E_STATE_BUSY', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'waystone-lock-'))
  fs.mkdirSync(path.join(home, 'locks'), { recursive: true })
  const release = await lockfile.lock(stateLockPath(home, 'a'), { realpath: false, retries: 0 })
  await assert.rejects(
    withStateLock({ dataDir: home, workspaceKey: 'a' }, () => 2, { waitMs: 10 }),
    (e) => e.code === 'E_STATE_BUSY',
  )
  const other = await withStateLock({ dataDir: home, workspaceKey: 'b' }, () => 3, { waitMs: 50 })
  assert.equal(other, 3)
  await release()
  assert.equal(await withStateLock({ dataDir: home, workspaceKey: 'a' }, () => 1, { waitMs: 100 }), 1)
  // 异步事务函数属于误用；拒绝后正常释放锁。
  await assert.rejects(
    withStateLock({ dataDir: home, workspaceKey: 'a' }, async () => 1, { waitMs: 50 }),
    /同步事务/,
  )
  const after = await withStateLock({ dataDir: home, workspaceKey: 'a' }, () => 4, { waitMs: 50 })
  assert.equal(after, 4)
  fs.rmSync(home, { recursive: true, force: true })
})

test('nowIsoAfter 在历史最大 ts 之后分配；残缺 JSONL 尾可恢复，完整行不动', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'waystone-tail-'))
  const d1 = scopeDirsForKey(dir, 'w')
  const full = { v: 1, id: 'as_100001', kind: 'conclusion', body: '完整' }
  fs.mkdirSync(path.join(d1.workspaceDir, 'assertions'), { recursive: true })
  const file = path.join(d1.workspaceDir, 'assertions', 'a.jsonl')
  fs.writeFileSync(file, JSON.stringify(full) + '\n{"v":1,"id":"as_broken"')
  assert.equal(repairJsonlTail(file), true)
  assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(full) + '\n')
  const rec = { v: 1, id: 'as_100002', kind: 'conclusion', body: '恢复后追加' }
  appendRecord(d1.workspaceDir, 's', rec)
  assert.equal(loadScope(d1.workspaceDir).records.length, 2)
  const recovered = fs.readdirSync(path.join(d1.workspaceDir, 'assertions')).filter((x) => x.startsWith('.recovered-'))
  assert.equal(recovered.length, 1)

  const future = Date.parse('2099-01-01T00:00:00.000+08:00')
  const next = nowIsoAfter(future)
  assert.ok(Date.parse(next) > future)
  assert.ok(Date.parse(nowIso()) > Date.parse(next))
  fs.rmSync(dir, { recursive: true, force: true })
})

test('跨进程：同步临界区被串行执行，子进程崩溃后锁可接管', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'waystone-lock-p-'))
  const here = path.dirname(fileURLToPath(import.meta.url))
  const worker = path.join(here, 'fixtures', 'state-lock-worker.mjs')
  const log = path.join(home, 'order.log')
  const child = spawn(process.execPath, [worker, home, 'w', log, 'block'], { stdio: ['ignore', 'ignore', 'inherit'] })
  const sawStart = await waitFile(log, /child-enter/)
  assert.equal(sawStart, true)
  const enteredAt = Date.now()
  let timerFiredDuringWait = false
  setTimeout(() => { timerFiredDuringWait = true }, 30)
  await withStateLock({ dataDir: home, workspaceKey: 'w' }, () => {
    fs.appendFileSync(log, 'parent-enter\n')
  }, { waitMs: 3000 })
  const elapsed = Date.now() - enteredAt
  assert.ok(elapsed >= 100, '父进程应等子进程释放锁，实际等待 ' + elapsed + 'ms')
  assert.equal(timerFiredDuringWait, true, '等锁期间事件循环应继续处理定时器')
  const lines = fs.readFileSync(log, 'utf8').trim().split(/\r?\n/)
  assert.ok(lines.indexOf('parent-enter') > lines.indexOf('child-leave'))

  const log2 = path.join(home, 'order2.log')
  const crash = spawn(process.execPath, [worker, home, 'w', log2, 'crash'], { stdio: ['ignore', 'ignore', 'inherit'] })
  const crashExit = new Promise((resolve) => crash.once('exit', resolve))
  await waitFile(log2, /child-enter/)
  // 先在 spawn 后挂 exit：Linux 上 SIGKILL 走 signalCode（exitCode 仍是 null），退出可能早于 waitFile 返回。
  await crashExit
  await new Promise((resolve) => setTimeout(resolve, 2200))
  const recovered = await withStateLock({ dataDir: home, workspaceKey: 'w' }, () => 'recovered', { waitMs: 1000, staleMs: 2000, updateMs: 50 })
  assert.equal(recovered, 'recovered')
  fs.rmSync(home, { recursive: true, force: true })
})

async function waitFile(file, re, ms = 3000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    try {
      if (re.test(fs.readFileSync(file, 'utf8'))) return true
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return false
}
