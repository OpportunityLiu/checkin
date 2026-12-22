import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function loadKey(dir: string, canCreate: boolean) {
  const path = join(dir, 'master.key')
  if (!existsSync(path)) {
    if (!canCreate) throw new Error('已有任务但缺少 master.key，请恢复与数据库配套的密钥')
    try {
      writeFileSync(path, randomBytes(32), { flag: 'wx', mode: 0o600 })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
  }
  const key = readFileSync(path)
  if (key.length !== 32) throw new Error('无效的 master.key')
  return key
}
export type Vars = Record<string, string>
export function seal(vars: Vars, taskId: number, key: Buffer) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(String(taskId)))
  const data = Buffer.concat([cipher.update(JSON.stringify(vars)), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64')
}
export function unseal(value: string, taskId: number, key: Buffer): Vars {
  const bytes = Buffer.from(value, 'base64')
  const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
  cipher.setAAD(Buffer.from(String(taskId)))
  cipher.setAuthTag(bytes.subarray(12, 28))
  return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString())
}
