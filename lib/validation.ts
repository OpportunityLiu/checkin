import { z } from 'zod'
import { Script } from 'node:vm'
import { MAX_POINTS, type TaskInput, type TemplateInput } from './types'

export class AppError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message)
  }
}

const name = z.string().trim().min(1).max(80)
const template = z
  .object({
    name,
    url: z.string().trim().max(2048),
    script: z.string().min(1).max(100_000),
  })
  .strict()
const minutes = z.number().int().min(0).max(1439)
const point = z
  .object({
    time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
    sigma: minutes,
    tau: minutes,
    before: minutes,
    after: minutes,
  })
  .strict()
const task = z
  .object({
    name,
    templateId: z.number().int().positive(),
    enabled: z.boolean(),
    screenshot: z.boolean(),
    schedule: z.object({ points: z.array(point).min(1).max(MAX_POINTS) }).strict(),
    variables: z.record(z.string(), z.string().max(16_384)),
  })
  .strict()

export function validateTemplate(data: unknown): TemplateInput {
  const input = template.safeParse(data)
  if (!input.success) throw new AppError('请检查模板名称、网址和脚本长度（最多 10 万字符）')
  let url: URL
  try {
    url = new URL(input.data.url)
  } catch {
    throw new AppError('请输入完整的入口网址')
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new AppError('仅支持不含账号密码的 HTTP 或 HTTPS 地址')
  }
  if (!input.data.script.trim()) throw new AppError('请填写脚本')
  // Compile the function body only. Never run user scripts inside the web process.
  try {
    new Script('(async (page,vars,log)=>{\n' + input.data.script + '\n})')
  } catch {
    throw new AppError('脚本语法错误，请检查 JavaScript 函数体')
  }
  return input.data
}

export function validateTask(data: unknown): TaskInput {
  const input = task.safeParse(data)
  if (!input.success) {
    if (input.error.issues.some((issue) => issue.path[0] === 'schedule'))
      throw new AppError('请至少配置一组时间，基准时间格式为 HH:mm，分布参数为 0 至 1439 的整数分钟')
    throw new AppError('请检查任务名称、模板和变量长度')
  }
  const { schedule: s, variables } = input.data
  if (
    Object.keys(variables).length > 50 ||
    Object.keys(variables).some(
      (k) =>
        !/^[a-zA-Z_$][a-zA-Z0-9_$]{0,63}$/.test(k) || ['__proto__', 'prototype', 'constructor'].includes(k),
    )
  )
    throw new AppError('最多 50 个变量，请使用有效的英文标识符（最长 64 字符）')
  if (new Set(s.points.map((p) => p.time)).size !== s.points.length)
    throw new AppError('同一任务的基准时间不能重复')
  s.points.sort((a, b) => a.time.localeCompare(b.time))
  return input.data
}
