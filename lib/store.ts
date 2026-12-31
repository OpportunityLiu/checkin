import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Outcome, Run, Schedule, Snapshot, Task, Template } from './types'
import { AppError, validateTask, validateTemplate } from './validation'
import {
  advancePlan,
  earliest,
  localDate,
  midnight,
  migrateSchedule,
  nextRetryAt,
  planSchedule,
  retryNotice,
  type Plan,
} from './schedule'
import { loadKey, seal, unseal } from './secrets'
import { defaultTimeZone, moveWallTimeFrom, timeZone } from './timezone'

const ACTIVE = "status IN ('queued','running')"
const LEASE = 20_000
const LOGIN_QUEUE_TIMEOUT = 10 * 60_000
const RETENTION = 30 * 86_400_000
function checkVersion(current: number, expected?: number) {
  if (expected !== undefined && current !== expected)
    throw new AppError('内容已在其他页面更新，请重新打开后再操作', 412)
}
const schema = `
  PRAGMA busy_timeout=5000;
  PRAGMA journal_mode=WAL;
  PRAGMA foreign_keys=ON;
  CREATE TABLE IF NOT EXISTS templates (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, url TEXT NOT NULL,
    script TEXT NOT NULL, updatedAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT, templateId INTEGER NOT NULL REFERENCES templates(id),
    name TEXT NOT NULL, enabled INTEGER NOT NULL, schedule TEXT NOT NULL, screenshot INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL, nextAt INTEGER, variableNames TEXT NOT NULL, encrypted TEXT NOT NULL,
    plan TEXT NOT NULL DEFAULT '{}', emptyVariableNames TEXT NOT NULL DEFAULT '[]'
  );
  CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, taskId INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    status TEXT NOT NULL, "trigger" TEXT NOT NULL, createdAt INTEGER NOT NULL,
    startedAt INTEGER, endedAt INTEGER, message TEXT NOT NULL DEFAULT '',
    logs TEXT NOT NULL DEFAULT '[]', screenshot INTEGER NOT NULL DEFAULT 0,
    cancelRequested INTEGER NOT NULL DEFAULT 0
  );
  CREATE UNIQUE INDEX IF NOT EXISTS active ON runs(taskId) WHERE ${ACTIVE};
  CREATE UNIQUE INDEX IF NOT EXISTS single_browser ON runs(status) WHERE status='running';
  CREATE INDEX IF NOT EXISTS history ON runs(taskId,id DESC);
  CREATE INDEX IF NOT EXISTS failed_runs ON runs(taskId) WHERE status='failed';
  CREATE TABLE IF NOT EXISTS run_reviews (
    runId INTEGER PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
    reviewedAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS login_sessions (
    runId INTEGER PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
    digest BLOB NOT NULL, ready INTEGER NOT NULL DEFAULT 0, finishing INTEGER NOT NULL DEFAULT 0
  );
  CREATE TRIGGER IF NOT EXISTS revoke_login AFTER UPDATE OF status,cancelRequested ON runs
    WHEN NEW."trigger"='login' AND (NEW.cancelRequested OR NEW.status NOT IN ('queued','running'))
    BEGIN DELETE FROM login_sessions WHERE runId=NEW.id; END;
  CREATE INDEX IF NOT EXISTS due ON tasks(nextAt);
  CREATE TABLE IF NOT EXISTS runtime (
    id INTEGER PRIMARY KEY CHECK (id=1), revision INTEGER DEFAULT 0, worker TEXT, heartbeat INTEGER
  );
  INSERT OR IGNORE INTO runtime(id) VALUES(1);
  CREATE TABLE IF NOT EXISTS run_logs (
    id INTEGER PRIMARY KEY, runId INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    at INTEGER NOT NULL, message TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS run_log_order ON run_logs(runId, id);
  CREATE TRIGGER IF NOT EXISTS run_log_revision AFTER INSERT ON run_logs
    BEGIN UPDATE runtime SET revision=revision+1 WHERE id=1; END;
`

type TaskRow = Omit<Task, 'variableNames' | 'emptyVariableNames' | 'schedule' | 'retry'> & {
  variableNames: string
  emptyVariableNames: string
  schedule: string
  retry: string | null
}
// The global log needs one line per run. Read one extra code point to detect
// truncation without loading entire result messages or legacy log arrays.
const PREVIEW_LENGTH = 256
const summaryFields = `runs.id, taskId, status, "trigger", createdAt, startedAt, endedAt,
  screenshot, cancelRequested, retryOf, retryAttempt, retryAt, '[]' AS logs`
function runSelect(summary: boolean | 'preview') {
  const message =
    summary === 'preview'
      ? `substr(message,1,${PREVIEW_LENGTH + 1})`
      : `CASE WHEN "trigger"='login' THEN message ELSE '' END`
  const fields = summary ? `${summaryFields}, ${message} AS message` : 'runs.*'
  return `SELECT ${fields},
    run_reviews.reviewedAt,
    sessions.ready AND NOT sessions.finishing AS loginReady,
    coalesce((SELECT max(id) FROM run_logs WHERE runId=runs.id),0) AS logVersion
    FROM runs LEFT JOIN login_sessions AS sessions ON sessions.runId=runs.id
    LEFT JOIN run_reviews ON run_reviews.runId=runs.id`
}
type RunRow = Omit<Run, 'logs' | 'loginReady'> & { logs: string; loginReady: number | null }
function tokenDigest(token: string) {
  return createHash('sha256').update(token).digest()
}
function toTask(t: TaskRow): Task {
  return {
    ...t,
    enabled: !!t.enabled,
    screenshot: !!t.screenshot,
    schedule: JSON.parse(t.schedule),
    retry: t.retry ? JSON.parse(t.retry) : null,
    variableNames: JSON.parse(t.variableNames),
    emptyVariableNames: JSON.parse(t.emptyVariableNames),
  }
}
function toRun({ loginReady, ...r }: RunRow): Run {
  return {
    ...r,
    ...(r.trigger === 'login' ? { loginReady: !!loginReady } : {}),
    screenshot: !!r.screenshot,
    cancelRequested: !!r.cancelRequested,
    logs: JSON.parse(r.logs),
  }
}
const taskCols = `id,templateId,name,enabled,schedule,screenshot,updatedAt,nextAt,variableNames,emptyVariableNames,
  (SELECT count(*) FROM runs LEFT JOIN run_reviews ON run_reviews.runId=runs.id
   WHERE taskId=tasks.id AND status='failed' AND run_reviews.runId IS NULL) AS unreadFailures,
  (SELECT json_object('at',retryAt,'attempt',retryAttempt+1,'runId',id)
   FROM runs WHERE taskId=tasks.id AND retryAt IS NOT NULL) AS retry`

export class Store {
  readonly db: DatabaseSync
  readonly key: Buffer
  constructor(readonly dir = resolve(process.env.CHECKIN_DATA_DIR || 'data')) {
    for (const path of [dir, join(dir, 'profiles'), join(dir, 'artifacts')])
      mkdirSync(path, { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(join(dir, 'checkin.db'))
    try {
      this.db.exec(schema)
      this.key = this.transaction(() => {
        const first = this.row<{ id: number; encrypted: string }>('SELECT id, encrypted FROM tasks LIMIT 1')
        const key = loadKey(dir, !first)
        if (first) {
          try {
            unseal(first.encrypted, first.id, key)
          } catch {
            throw new Error('无法解密已有任务，请检查 master.key 与数据库是否匹配')
          }
        }
        this.upgradeSchema()
        this.syncTimeZone()
        return key
      })
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  private upgradeSchema() {
    const version = this.row<{ user_version: number }>('PRAGMA user_version')!.user_version
    if (version > 5) throw new Error('数据文件版本较新，请升级 Checkin')
    if (version === 5) return
    // Only new failures create pending retries. Never replay pre-upgrade history.
    this.db.exec(`
      ALTER TABLE runs ADD COLUMN retryOf INTEGER REFERENCES runs(id) ON DELETE SET NULL;
      ALTER TABLE runs ADD COLUMN retryAttempt INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE runs ADD COLUMN retryAt INTEGER;
      CREATE UNIQUE INDEX pending_retry ON runs(taskId) WHERE retryAt IS NOT NULL;
      CREATE INDEX retry_source ON runs(retryOf) WHERE retryOf IS NOT NULL;
    `)
    if (version < 4)
      this.db.exec(`ALTER TABLE runtime ADD COLUMN timeZone TEXT NOT NULL DEFAULT '${defaultTimeZone}'`)
    // Earlier versions rejected empty values, so every existing variable is filled.
    if (version === 1 || version === 2)
      this.db.exec("ALTER TABLE tasks ADD COLUMN emptyVariableNames TEXT NOT NULL DEFAULT '[]'")
    if (version === 1) {
      this.db.exec(`ALTER TABLE tasks ADD COLUMN plan TEXT NOT NULL DEFAULT '{}';
                    ALTER TABLE tasks ADD COLUMN previousSchedule TEXT;`)
      const now = Date.now()
      // v1 has no plan. Convert only existing instants, then draw missing ones in the new zone.
      const convert = timeZone === defaultTimeZone ? undefined : moveWallTimeFrom(defaultTimeZone)
      for (const row of this.rows<TaskRow>('SELECT ' + taskCols + ' FROM tasks')) {
        const { schedule, enabled, plan } = migrateSchedule(
          JSON.parse(row.schedule),
          !!row.enabled,
          row.nextAt,
          now,
          convert,
        )
        this.write(
          'UPDATE tasks SET previousSchedule=schedule,schedule=?,enabled=?,plan=?,nextAt=?,updatedAt=? WHERE id=?',
          JSON.stringify(schedule),
          +enabled,
          JSON.stringify(plan),
          enabled ? earliest(plan) : null,
          Math.max(now, row.updatedAt + 1),
          row.id,
        )
        if (!enabled) {
          this.write(
            `UPDATE runs SET status='cancelled',endedAt=?,message='升级后旧调度已暂停'
             WHERE taskId=? AND status='queued' AND "trigger"='schedule'`,
            now,
            row.id,
          )
        }
      }
      this.write('UPDATE runtime SET timeZone=?,revision=revision+1 WHERE id=1', timeZone)
    }
    this.db.exec('PRAGMA user_version=5')
  }

  private syncTimeZone() {
    const runtime = this.readRuntime()
    if (runtime.timeZone === timeZone) return
    if (runtime.workerOnline) throw new Error('运行中的 Worker 使用其他时区，请统一 Web 与 Worker 的 TZ')

    const convert = moveWallTimeFrom(runtime.timeZone)
    const now = Date.now()
    for (const row of this.rows<{ id: number; schedule: string; enabled: number; plan: string }>(
      'SELECT id,schedule,enabled,plan FROM tasks',
    )) {
      const schedule: Schedule = JSON.parse(row.schedule)
      const saved: Plan = JSON.parse(row.plan)
      for (const key of Object.keys(saved)) saved[key] = convert(saved[key])
      // Treat the zone change like resuming a paused schedule. An occurrence
      // moved into the past must not trigger a catch-up run on startup.
      const plan = planSchedule(schedule, now, { schedule, enabled: false, plan: saved })
      this.write(
        'UPDATE tasks SET plan=?,nextAt=? WHERE id=?',
        JSON.stringify(plan),
        row.enabled ? earliest(plan) : null,
        row.id,
      )
    }
    // Keep elapsed retry times only if both ends are still today and the
    // new regular schedule has not taken priority.
    const today = localDate(now)
    this.write(
      `UPDATE runs SET retryAt=NULL WHERE retryAt IS NOT NULL AND
        (createdAt<? OR retryAt>=? OR retryAt>=(SELECT nextAt FROM tasks WHERE id=runs.taskId))`,
      midnight(today),
      midnight(today + 1),
    )
    this.write('UPDATE runtime SET timeZone=?,revision=revision+1 WHERE id=1', timeZone)
  }

  private row<T>(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).get(...args) as T | undefined
  }
  private rows<T>(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).all(...args) as T[]
  }
  private write(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).run(...args)
  }
  private change() {
    this.db.exec('UPDATE runtime SET revision=revision+1')
  }
  private transaction<T>(work: () => T) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const answer = work()
      this.db.exec('COMMIT')
      return answer
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
  private readRuntime() {
    const state = this.row<{
      revision: number
      heartbeat: number | null
      worker: string | null
      timeZone: string
    }>('SELECT * FROM runtime')!
    return { ...state, workerOnline: !!state.heartbeat && Date.now() - state.heartbeat < LEASE }
  }
  runtime() {
    const state = this.readRuntime()
    if (state.timeZone !== timeZone) throw new AppError('请统一 Web 与 Worker 的 TZ 并重启服务', 503)
    return state
  }
  snapshot(summary = false): Snapshot {
    const templates = this.rows<Template>('SELECT * FROM templates ORDER BY id DESC')
    const tasks = this.rows<TaskRow>('SELECT ' + taskCols + ' FROM tasks ORDER BY id DESC').map(toTask)
    const runs = this.rows<RunRow>(
      runSelect(summary) + ' WHERE id IN (SELECT MAX(id) FROM runs GROUP BY taskId) ORDER BY id DESC',
    ).map((row) => this.readRun(toRun(row), summary))
    const { workerOnline, timeZone } = this.runtime()
    return { templates, tasks, runs, workerOnline, timeZone }
  }
  template(id: number) {
    const data = this.row<Template>('SELECT * FROM templates WHERE id=?', id)
    if (!data) throw new AppError('模板不存在', 404)
    return data
  }
  task(id: number) {
    const data = this.row<TaskRow>('SELECT ' + taskCols + ' FROM tasks WHERE id=?', id)
    if (!data) throw new AppError('任务不存在', 404)
    return toTask(data)
  }
  // Keep the original JSON logs readable without rewriting any existing runs.
  // New entries are appended individually, never re-encoding the whole history.
  *logEntries(run: Run) {
    yield* run.logs
    const last = run.logVersion ?? 0
    let cursor = 0
    while (cursor < last) {
      const batch = this.rows<{ id: number; at: number; message: string }>(
        'SELECT id,at,message FROM run_logs WHERE runId=? AND id>? AND id<=? ORDER BY id LIMIT 128',
        run.id,
        cursor,
        last,
      )
      if (!batch.length) break
      for (const { id, at, message } of batch) {
        cursor = id
        yield { at, message }
      }
    }
  }
  private readRun(run: Run, summary: boolean) {
    if (!summary && run.logVersion) run.logs = Array.from(this.logEntries(run))
    return run
  }
  runHeader(id: number, summary = false) {
    const data = this.row<RunRow>(runSelect(summary) + ' WHERE id=?', id)
    if (!data) throw new AppError('执行记录不存在', 404)
    return toRun(data)
  }
  run(id: number) {
    return this.readRun(this.runHeader(id), false)
  }
  runSummaries() {
    return this.rows<RunRow>(
      runSelect('preview') + ' WHERE endedAt IS NULL OR endedAt>=? ORDER BY id DESC',
      Date.now() - RETENTION,
    ).map((row) => {
      const chars = Array.from(row.message)
      const preview =
        chars.length > PREVIEW_LENGTH ? chars.slice(0, PREVIEW_LENGTH - 1).join('') + '…' : row.message
      return toRun({ ...row, message: preview.replace(/\s+/g, ' ').trim() })
    })
  }
  history(taskId: number, summary = false) {
    this.task(taskId)
    return this.rows<RunRow>(runSelect(summary) + ' WHERE taskId=? ORDER BY id DESC', taskId).map((row) =>
      this.readRun(toRun(row), summary),
    )
  }
  review(taskId: number, runIds: unknown) {
    if (!Array.isArray(runIds) || runIds.some((id) => !Number.isSafeInteger(id) || id < 1))
      throw new AppError('无效的执行记录编号')
    this.transaction(() => {
      this.task(taskId)
      // Only mark failures shown to the reader. More can arrive while the page is open.
      const changed = this.write(
        `INSERT INTO run_reviews(runId,reviewedAt)
         SELECT id,? FROM runs WHERE taskId=? AND status='failed' AND id IN (SELECT value FROM json_each(?))
         ON CONFLICT(runId) DO NOTHING`,
        Date.now(),
        taskId,
        JSON.stringify(runIds),
      )
      if (changed.changes) this.change()
    })
  }
  private idle(taskId: number) {
    if (this.row('SELECT 1 FROM runs WHERE taskId=? AND ' + ACTIVE, taskId))
      throw new AppError('任务正在排队或执行，请先取消或等待完成', 409)
  }
  saveTemplate(raw: unknown, id?: number, expected?: number) {
    const { name, url, script } = validateTemplate(raw)
    return this.transaction(() => {
      if (id) {
        const old = this.template(id)
        checkVersion(old.updatedAt, expected)
        for (const item of this.rows<{ id: number }>('SELECT id FROM tasks WHERE templateId=?', id))
          this.idle(item.id)
        this.write(
          'UPDATE templates SET name=?,url=?,script=?,updatedAt=? WHERE id=?',
          name,
          url,
          script,
          Math.max(Date.now(), old.updatedAt + 1),
          id,
        )
      } else {
        id = Number(
          this.write(
            'INSERT INTO templates(name,url,script,updatedAt) VALUES(?,?,?,?)',
            name,
            url,
            script,
            Date.now(),
          ).lastInsertRowid,
        )
      }
      this.change()
      return this.template(id)
    })
  }
  deleteTemplate(id: number, expected?: number) {
    this.transaction(() => {
      checkVersion(this.template(id).updatedAt, expected)
      if (this.row('SELECT id FROM tasks WHERE templateId=?', id))
        throw new AppError('仍有关联任务，不能删除模板', 409)
      this.write('DELETE FROM templates WHERE id=?', id)
      this.change()
    })
  }

  private variables(taskId: number) {
    const record = this.row<{ encrypted: string }>('SELECT encrypted FROM tasks WHERE id=?', taskId)
    if (!record) throw new AppError('任务不存在', 404)
    return unseal(record.encrypted, taskId, this.key)
  }
  saveTask(raw: unknown, id?: number, expected?: number) {
    const item = validateTask(raw)
    const { templateId, name, enabled, schedule, screenshot, variables } = item
    return this.transaction(() => {
      // A separately started Worker may have switched zones since this Web process started.
      this.runtime()
      this.template(templateId)
      const old = id ? this.task(id) : null
      if (old) checkVersion(old.updatedAt, expected)
      const now = Math.max(Date.now(), (old?.updatedAt ?? 0) + 1)
      if (old && templateId !== old.templateId) throw new AppError('不能更换已有任务的模板，请创建新任务')
      const saved: Plan = old
        ? JSON.parse(this.row<{ plan: string }>('SELECT plan FROM tasks WHERE id=?', old.id)!.plan)
        : {}
      const prior = old ? { schedule: old.schedule, enabled: old.enabled, plan: saved } : undefined
      const plan = planSchedule(schedule, now, prior)
      const next = enabled ? earliest(plan) : null
      const serialized = JSON.stringify(schedule)
      if (old) {
        this.idle(old.id)
        if (old.retry && (next == null || next <= old.retry.at)) {
          this.stopRetry(old.retry.runId, enabled ? '下一次定时将优先执行' : '调度已暂停')
        }
        const existing = this.variables(old.id)
        for (const k of Object.keys(variables))
          if (!variables[k] && Object.hasOwn(existing, k)) variables[k] = existing[k]
      }
      const keys = Object.keys(variables)
      const names = JSON.stringify(keys)
      const emptyNames = JSON.stringify(keys.filter((key) => variables[key] === ''))
      if (!id)
        id = Number(
          this.write(
            `INSERT INTO tasks(templateId,name,enabled,schedule,screenshot,updatedAt,nextAt,variableNames,encrypted)
        VALUES(?,?,?,?,?,?,?,?,'')`,
            templateId,
            name,
            +enabled,
            serialized,
            +screenshot,
            now,
            next,
            names,
          ).lastInsertRowid,
        )
      this.write(
        'UPDATE tasks SET name=?,enabled=?,schedule=?,screenshot=?,updatedAt=?,nextAt=?,plan=?,variableNames=?,emptyVariableNames=?,encrypted=? WHERE id=?',
        name,
        +enabled,
        serialized,
        +screenshot,
        now,
        next,
        JSON.stringify(plan),
        names,
        emptyNames,
        seal(variables, id, this.key),
        id,
      )
      this.change()
      return this.task(id)
    })
  }
  profile(taskId: number) {
    return join(this.dir, 'profiles', String(taskId))
  }
  private detachedProfiles(taskId: number) {
    // A shutdown between rename and removal can leave old data for the next cleanup.
    const folder = join(this.dir, 'profiles')
    const pattern = new RegExp('^' + taskId + '[.]deleting-[a-f0-9]{24}$')
    return readdirSync(folder)
      .filter((name) => pattern.test(name))
      .map((name) => join(folder, name))
  }
  async clearProfile(id: number, expected: number) {
    // Detach while holding the same write lock as queue(). A new run can create
    // its own profile while Chromium's old cache is being removed.
    const detached = this.transaction(() => {
      checkVersion(this.task(id).updatedAt, expected)
      this.idle(id)
      const pending = this.detachedProfiles(id)
      const path = this.profile(id)
      const target = path + '.deleting-' + randomBytes(12).toString('hex')
      try {
        renameSync(path, target)
        pending.push(target)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      return pending
    })
    try {
      for (const path of detached) await rm(path, { recursive: true, force: true, maxRetries: 3 })
    } catch {
      throw new AppError('旧浏览器资料已停用，但文件未删完。请检查数据目录权限后再次清除。', 500)
    }
  }
  artifact(runId: number) {
    return join(this.dir, 'artifacts', runId + '.png')
  }
  deleteTask(id: number, expected?: number) {
    const images = this.transaction(() => {
      checkVersion(this.task(id).updatedAt, expected)
      this.idle(id)
      const images = this.rows<{ id: number }>('SELECT id FROM runs WHERE taskId=? AND screenshot=1', id)
      this.write('DELETE FROM tasks WHERE id=?', id)
      this.change()
      return images
    })
    rmSync(this.profile(id), { recursive: true, force: true })
    for (const path of this.detachedProfiles(id)) rmSync(path, { recursive: true, force: true })
    for (const i of images) rmSync(this.artifact(i.id), { force: true })
  }
  private stopRetry(runId: number, reason: string) {
    const changed = this.write('UPDATE runs SET retryAt=NULL WHERE id=? AND retryAt IS NOT NULL', runId)
    if (changed.changes)
      this.write(
        'INSERT INTO run_logs(runId,at,message) VALUES(?,?,?)',
        runId,
        Date.now(),
        '取消重试 · ' + reason,
      )
  }
  private queue(
    taskId: number,
    trigger: Run['trigger'],
    ts: number,
    retry?: { id: number; retryAttempt: number },
  ) {
    const result = this.write(
      `INSERT OR IGNORE INTO runs(taskId,status,"trigger",createdAt,retryOf,retryAttempt)
       VALUES(?,'queued',?,?,?,?)`,
      taskId,
      trigger,
      ts,
      retry?.id ?? null,
      retry ? retry.retryAttempt + 1 : 0,
    )
    if (!result.changes) return null
    this.change()
    return this.run(Number(result.lastInsertRowid))
  }
  manual(taskId: number) {
    return this.transaction(() => {
      const task = this.task(taskId)
      this.idle(taskId)
      if (task.retry) this.stopRetry(task.retry.runId, '已改为手动运行')
      return this.queue(taskId, 'manual', Date.now())!
    })
  }
  login(taskId: number) {
    return this.transaction(() => {
      this.task(taskId)
      this.idle(taskId)
      const run = this.queue(taskId, 'login', Date.now())!
      const token = randomBytes(32).toString('hex')
      this.write('INSERT INTO login_sessions(runId,digest) VALUES(?,?)', run.id, tokenDigest(token))
      return { run, token }
    })
  }
  setLoginReady(id: number) {
    this.transaction(() => {
      const changed = this.write(
        `UPDATE login_sessions SET ready=1 WHERE runId=? AND ready=0
         AND runId IN (SELECT id FROM runs WHERE "trigger"='login' AND status='running' AND NOT cancelRequested)`,
        id,
      )
      if (changed.changes) this.change()
    })
  }
  loginAuthorized(id: number, token: unknown) {
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return false
    if (!this.runtime().workerOnline) return false
    const session = this.row<{ digest: Uint8Array }>(
      `SELECT digest FROM login_sessions JOIN runs ON runs.id=runId WHERE runId=? AND ready AND NOT finishing
       AND "trigger"='login' AND status='running' AND NOT cancelRequested`,
      id,
    )
    return !!session && timingSafeEqual(session.digest, tokenDigest(token))
  }
  finishLogin(id: number, token: unknown) {
    return this.transaction(() => {
      if (!this.loginAuthorized(id, token)) throw new AppError('操作窗口不可用或授权已失效', 403)
      this.write('UPDATE login_sessions SET finishing=1 WHERE runId=?', id)
      this.change()
      return this.run(id)
    })
  }
  loginFinishing(id: number) {
    return !!this.row('SELECT 1 FROM login_sessions WHERE runId=? AND finishing', id)
  }
  cancel(id: number) {
    return this.transaction(() => {
      // Don't load an active job's potentially large output while holding a write lock.
      const run = this.runHeader(id, true)
      if (run.status === 'queued') {
        this.write(
          "UPDATE runs SET cancelRequested=1,status='cancelled',endedAt=?,message='已取消排队' WHERE id=?",
          Date.now(),
          id,
        )
      } else if (run.status === 'running') this.write('UPDATE runs SET cancelRequested=1 WHERE id=?', id)
      else if (run.status === 'failed' && run.retryAt != null) this.stopRetry(id, '用户已取消')
      else throw new AppError('任务已结束', 409)
      this.change()
      return this.runHeader(id)
    })
  }
  acquire(owner: string) {
    this.transaction(() => {
      if (this.runtime().workerOnline) throw new Error('已存在运行中的 Worker')
      const now = Date.now()
      this.write(
        "UPDATE runs SET status='unconfirmed',endedAt=?,message='执行进程中断，结果待确认，未自动重试' WHERE status='running'",
        now,
      )
      this.write('UPDATE runtime SET worker=?, heartbeat=?', owner, now)
      this.change()
    })
  }
  release(owner: string) {
    this.write('UPDATE runtime SET worker=NULL,heartbeat=NULL,revision=revision+1 WHERE worker=?', owner)
  }
  heartbeat(owner: string) {
    if (!this.write('UPDATE runtime SET heartbeat=? WHERE worker=?', Date.now(), owner).changes)
      throw new Error('Worker 租约失效')
  }
  private expireQueued(now: number, startOfDay: number) {
    const expired = this.write(
      `UPDATE runs SET status='cancelled',endedAt=?,message='已跳过跨日的定时任务'
       WHERE status='queued' AND trigger IN ('schedule','retry') AND createdAt<?`,
      now,
      startOfDay,
    )
    if (expired.changes) this.change()
  }
  scheduleDue(now = Date.now()) {
    this.transaction(() => {
      const today = localDate(now)
      const startOfDay = midnight(today)
      this.expireQueued(now, startOfDay)
      const expired = this.write(
        'UPDATE runs SET retryAt=NULL WHERE retryAt IS NOT NULL AND createdAt<?',
        startOfDay,
      )
      if (expired.changes) this.change()
      const due = this.rows<{ id: number; nextAt: number; schedule: string; plan: string }>(
        'SELECT id,nextAt,schedule,plan FROM tasks WHERE enabled=1 AND nextAt<=? ORDER BY nextAt,id',
        now,
      )
      for (const t of due) {
        const s: Schedule = JSON.parse(t.schedule)
        if (localDate(t.nextAt) === today) {
          // Wait for an overlapping retry to finish. A failed retry yields
          // to the new regular group, even if it ended between worker ticks.
          const covered = this.row(
            `SELECT id FROM runs WHERE taskId=? AND createdAt<=? AND (endedAt IS NULL OR endedAt>=?)
               AND ("trigger"='manual' OR ("trigger"='retry' AND createdAt>=?
                    AND endedAt IS NOT NULL AND status!='failed')) LIMIT 1`,
            t.id,
            t.nextAt,
            t.nextAt,
            startOfDay,
          )
          if (!covered) {
            // Keep the second occurrence pending while this task's first one
            // waits in the shared queue or owns the browser.
            if (this.row('SELECT id FROM runs WHERE taskId=? AND ' + ACTIVE, t.id)) continue
            this.queue(t.id, 'schedule', now)
            // On a late wake-up a regular occurrence and a retry may both be due.
            this.write('UPDATE runs SET retryAt=NULL WHERE taskId=? AND retryAt IS NOT NULL', t.id)
          }
        }
        const plan = advancePlan(s, JSON.parse(t.plan), now)
        this.write('UPDATE tasks SET nextAt=?, plan=? WHERE id=?', earliest(plan), JSON.stringify(plan), t.id)
        this.change()
      }
      // A pending retry lives on the failed run until it can enter the normal
      // FIFO. Waiting holds neither the browser nor the per-task active slot.
      const retries = this.rows<{ id: number; taskId: number; retryAttempt: number }>(
        `SELECT runs.id,taskId,retryAttempt FROM runs JOIN tasks ON tasks.id=runs.taskId
         WHERE retryAt<=? AND tasks.enabled=1
           AND NOT EXISTS (SELECT 1 FROM runs busy WHERE busy.taskId=tasks.id AND ${ACTIVE})
         ORDER BY retryAt,runs.id`,
        now,
      )
      for (const retry of retries) {
        if (this.queue(retry.taskId, 'retry', now, retry))
          this.write('UPDATE runs SET retryAt=NULL WHERE id=?', retry.id)
      }
    })
  }
  claim(owner: string, now = Date.now()) {
    return this.transaction(() => {
      if (this.runtime().worker !== owner) throw new Error('Worker 租约失效')
      const staleLogins = this.write(
        `UPDATE runs SET status='cancelled',endedAt=?,message='手动操作排队超时，请重新打开'
         WHERE status='queued' AND "trigger"='login' AND createdAt<=?`,
        now,
        now - LOGIN_QUEUE_TIMEOUT,
      )
      if (staleLogins.changes) this.change()
      if (this.row("SELECT id FROM runs WHERE status='running'")) return
      this.expireQueued(now, midnight(localDate(now)))
      const item = this.row<{ id: number }>("SELECT id FROM runs WHERE status='queued' ORDER BY id LIMIT 1")
      if (!item) return
      this.write("UPDATE runs SET status='running',startedAt=? WHERE id=?", Date.now(), item.id)
      this.change()
      return this.run(item.id)
    })
  }
  // Only the Worker calls this after the first authenticated evaluation.
  operationVariables(runId: number) {
    const run = this.runHeader(runId, true)
    if (run.trigger !== 'login' || !run.loginReady || run.status !== 'running' || run.cancelRequested)
      throw new AppError('调试会话已结束', 403)
    return this.variables(run.taskId)
  }
  input(run: Run): {
    template: Template
    variables: Record<string, string>
    profileDir: string
    screenshotPath?: string
  } {
    const task = this.task(run.taskId)
    const template = this.template(task.templateId)
    const variables = this.variables(task.id)
    let profileDir = this.profile(task.id)
    // Templates that bootstrap an account can opt into a separate browser
    // profile on credential changes. Never put variable values in a path.
    const binding = template.script.match(
      /^\s*(?:\/\/\s*@checkin fetch-first\s*\n)?\/\/\s*@checkin profile-by[ \t]+([\w$ \t]+)(?:\r?\n|$)/,
    )
    if (binding) {
      const fields = binding[1]
        .trim()
        .split(/\s+/)
        .sort()
        .map((k) => [k, variables[k]])
      const id = createHmac('sha256', this.key)
        .update(JSON.stringify(['checkin:profile', task.id, new URL(template.url).origin, fields]))
        .digest('hex')
      profileDir = join(profileDir, id)
    }
    // An interactive browser needs the same profile, but no script or task secrets.
    if (run.trigger === 'login') {
      return { template: { ...template, script: '' }, variables: {}, profileDir }
    }
    return {
      template,
      variables,
      profileDir,
      screenshotPath: task.screenshot ? this.artifact(run.id) : undefined,
    }
  }
  log(id: number, message: string) {
    this.write(
      "INSERT INTO run_logs(runId,at,message) SELECT id,?,? FROM runs WHERE id=? AND status='running'",
      Date.now(),
      message,
      id,
    )
  }
  finish(id: number, status: Outcome, message: string) {
    this.transaction(() => {
      const run = this.runHeader(id, true)
      if (run.status !== 'running') return
      if (run.cancelRequested) {
        status = 'cancelled'
        message = run.trigger === 'login' ? '已停止手动操作' : '已停止执行，请确认站点是否已完成操作'
      }
      const now = Date.now()
      const retryAt =
        status === 'failed' && (run.trigger === 'schedule' || run.trigger === 'retry')
          ? nextRetryAt(run.createdAt, now, run.retryAttempt, this.task(run.taskId).nextAt)
          : null
      if (retryAt != null) this.log(id, retryNotice(run.retryAttempt + 1, retryAt))
      this.write(
        'UPDATE runs SET status=?,message=?,endedAt=?,screenshot=?,retryAt=? WHERE id=?',
        status,
        message,
        now,
        +(run.trigger !== 'login' && existsSync(this.artifact(id))),
        retryAt,
        id,
      )
      this.change()
    })
  }
  clean(now = Date.now()) {
    const stale = this.rows<{ id: number }>('SELECT id FROM runs WHERE endedAt<?', now - RETENTION)
    for (const row of stale) rmSync(this.artifact(row.id), { force: true })
    if (stale.length) {
      this.write('DELETE FROM runs WHERE endedAt<?', now - RETENTION)
      this.change()
    }
  }
}
