/**
 * state 提交事务的跨进程互斥与时间分配。
 *
 * 锁的获取异步完成；临界区内只允许同步逻辑，模型调用和网络等待一律放在锁外。
 * 锁目录放在 <dataDir>/locks，不进入任何记忆分片扫描。
 */
import fs from 'node:fs'
import path from 'node:path'
import lockfile from 'proper-lockfile'

const LOCK_STALE_MS = 120000
const LOCK_UPDATE_MS = 10000
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function stateLockPath(dataDir, workspaceKey) {
  return path.join(dataDir, 'locks', String(workspaceKey || 'ws') + '.state.lock')
}

export function txError(code, message) {
  const err = new Error(code + ': ' + message)
  err.code = code
  return err
}

/** 在 workspace state 锁内执行同步事务；锁忙则抛 E_STATE_BUSY。 */
export async function withStateLock({ dataDir, workspaceKey }, fn, opts = {}) {
  if (typeof fn !== 'function') throw new TypeError('withStateLock 需要同步事务函数')
  const target = stateLockPath(dataDir, workspaceKey)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const waitMs = Number.isFinite(opts.waitMs) ? Math.max(0, opts.waitMs) : 2000
  const staleMs = Number.isFinite(opts.staleMs) ? opts.staleMs : LOCK_STALE_MS
  const updateMs = Number.isFinite(opts.updateMs) ? opts.updateMs : LOCK_UPDATE_MS
  const deadline = Date.now() + waitMs
  let release = null
  let compromised = false
  for (;;) {
    try {
      release = await lockfile.lock(target, {
        realpath: false,
        stale: staleMs,
        update: updateMs,
        retries: 0,
        onCompromised: () => { compromised = true },
      })
      break
    } catch (e) {
      if (!e || e.code !== 'ELOCKED') throw e
      if (Date.now() >= deadline) throw txError('E_STATE_BUSY', '工作区 state 正由另一写者提交')
      await sleep(Math.min(25 + Math.floor(Math.random() * 25), Math.max(1, deadline - Date.now())))
    }
  }
  try {
    if (compromised) throw txError('E_STATE_BUSY', 'state 锁已失效')
    const result = fn()
    if (result && typeof result.then === 'function') {
      throw new TypeError('state 锁临界区只接受同步事务函数')
    }
    return result
  } finally {
    try {
      await release()
    } catch (e) {
      /* 释放失败不把已经完成的同步提交报成失败；由调用方记录，残留锁由失效接管处理。 */
      if (typeof opts.onError === 'function') opts.onError(e)
    }
  }
}

export { LOCK_STALE_MS, LOCK_UPDATE_MS }
