import type { Context } from 'koishi'
import { setTimeout as sleep } from 'timers/promises'
import type { BookItem, FullConfig, Job, LibraryItem, Preview, ServiceStatus, TndConfig } from './types'

export class TndError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message)
    this.name = 'TndError'
  }
}

/** 极简 TND 客户端：负责登录、鉴权、限流重试与全部接口调用。 */
export class TndApi {
  readonly base: string
  private cookie: string | null = null
  private loginPromise: Promise<boolean> | null = null
  private locked: boolean | null = null
  private resolved: string | null = null

  constructor(private ctx: Context, private config: TndConfig) {
    this.base = config.apiBase.trim().replace(/\/+$/, '')
  }

  private get origin() {
    try {
      return new URL(this.base).origin
    } catch {
      return this.base
    }
  }

  private get host() {
    try {
      return new URL(this.base).host
    } catch {
      return this.base
    }
  }

  /** v2.4.17+ 支持 TOMATO_WEB_BASE_PATH：apiBase 没写路径时，404 后自动补 /tomato 再试 */
  async baseUrl(): Promise<string> {
    if (this.resolved) return this.resolved
    let pathname = ''
    try {
      pathname = new URL(this.base).pathname
    } catch {
      throw new TndError('apiBase 不是合法 URL：' + this.base)
    }
    if (pathname && pathname !== '/') {
      this.resolved = this.base
      return this.resolved
    }
    const probe = async (suffix: string) => {
      try {
        const res = await fetch(this.base + suffix, { signal: AbortSignal.timeout(8000) })
        return res.status
      } catch {
        return 0
      }
    }
    if ((await probe('/api/status')) === 404 && (await probe('/tomato/api/status')) !== 404) {
      this.resolved = this.base + '/tomato'
      this.ctx.logger.info('TND 面板启用了 base path /tomato，已自动适配（也可直接把前缀写进 apiBase）')
      return this.resolved
    }
    this.resolved = this.base
    return this.resolved
  }

  /** 把服务端的纯文本拒绝原因翻成能照做的提示 */
  private explain(status: number, body: string, path: string) {
    const text = body.trim().slice(0, 200)
    if (status === 403 && text.includes('host is not allowed')) {
      return 'TND 拒绝当前 Host（' + this.host + '）：用域名或反代访问时必须在 TND 端设置 TOMATO_WEB_ALLOWED_HOSTS=' + this.host.replace(/:\d+$/, '')
    }
    if (status === 403 && text.includes('request origin is not allowed')) {
      return 'TND 认为请求来源不合法（Origin 与 Host 不一致），检查反向代理是否改写了 Host / X-Forwarded-Proto'
    }
    if (status === 403 && text.includes('client address is unavailable')) {
      return 'TND 拿不到客户端 IP：反代场景把代理源 IP 填进 TND 的 TOMATO_WEB_TRUSTED_PROXIES'
    }
    if (status === 404 && path.startsWith('/api/')) {
      return '接口 404：确认 apiBase 是否漏了 TOMATO_WEB_BASE_PATH 前缀（例如 ' + this.origin + '/tomato）'
    }
    if (status === 401) return 'TND 未授权：服务端已加锁，请在配置里填写 apiPassword'
    if (status === 429) return 'TND 限流中，稍后再试'
    return text ? 'TND 接口 ' + path + ' 返回 ' + status + '：' + text : 'TND 接口 ' + path + ' 返回 ' + status
  }

  private logDebug(...args: any[]) {
    if (this.config.debug) this.ctx.logger.debug('[tnd]', ...args)
  }

  get authed() {
    return !!this.cookie
  }

  /** 登录；并发调用共享同一个 Promise，避免重复打登录接口。 */
  async login(): Promise<boolean> {
    if (this.cookie) return true
    if (!this.config.apiPassword) {
      // 服务端未加锁时不需要 Cookie
      this.cookie = ''
      return true
    }
    if (this.loginPromise) return this.loginPromise
    this.loginPromise = (async () => {
      try {
        const base = await this.baseUrl()
        const res = await fetch(`${base}/api/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: this.config.apiPassword }),
          signal: AbortSignal.timeout(15000),
        })
        if (res.status !== 200) {
          const body = await res.text().catch(() => '')
          this.loginError = this.explain(res.status, body, '/api/login')
          this.ctx.logger.error('TND 登录失败: %d %s', res.status, this.loginError || '')
          return false
        }
        const setCookies = res.headers.getSetCookie?.() || []
        const single = res.headers.get('set-cookie')
        this.cookie = setCookies.length
          ? setCookies.map((c) => c.split(';')[0]).join('; ')
          : single
            ? single.split(';')[0]
            : ''
        this.ctx.logger.debug('TND 登录成功，cookie=%s', this.cookie ? '有' : '无')
        return true
      } catch (e: any) {
        this.ctx.logger.error('TND 登录异常: %s', e.message)
        return false
      } finally {
        this.loginPromise = null
      }
    })()
    return this.loginPromise
  }

  private loginError?: string

  private headers(extra?: HeadersInit): Record<string, string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (this.cookie) headers.Cookie = this.cookie
    // v2.4.17+ 仍接受请求头密码（脚本兼容），Cookie 失效时不必等重新登录
    if (this.config.apiPassword) headers['x-tomato-password'] = this.config.apiPassword
    return { ...headers, ...(extra as Record<string, string> || {}) }
  }

  /** 带重试的请求：401 重新登录一次，429 按 Retry-After 等待。 */
  async request(path: string, init: RequestInit = {}, retry = 2): Promise<Response> {
    if (this.cookie === null) await this.login()
    if (process.env.TRACE_API) console.log('[api]', init.method || 'GET', path, 'cookie=' + JSON.stringify(this.cookie))
    const res = await fetch((await this.baseUrl()) + path, {
      ...init,
      headers: this.headers(init.headers),
      signal: init.signal ?? AbortSignal.timeout(30000),
    })
    if (res.status === 401 && retry > 0) {
      if (!this.config.apiPassword) {
        this.ctx.logger.warn('TND 返回 401：服务端可能已加锁，请在配置里填写 apiPassword')
        this.cookie = null
        if (!(await this.login())) throw new TndError(this.loginError || 'TND 未授权：服务端已加锁，请配置 apiPassword', 401)
        return this.request(path, init, retry - 1)
      }
      this.ctx.logger.warn('TND Cookie 失效，重新登录')
      this.cookie = null
      if (!(await this.login())) throw new TndError(this.loginError || 'TND 登录失败（401）', 401)
      return this.request(path, init, retry - 1)
    }
    if (res.status === 429 && (retry > 0 || retry === 0)) {
      const wait = Math.min(parseInt(res.headers.get('Retry-After') || '15', 10) || 15, 60)
      this.ctx.logger.warn('TND 限流，等待 %ds', wait)
      await sleep(wait * 1000)
      return this.request(path, init, Math.max(retry - 1, 0))
    }
    return res
  }

  private async fail(res: Response, path: string) {
    const body = await res.text().catch(() => '')
    return new TndError(this.explain(res.status, body, path), res.status)
  }

  private async json<T>(path: string, init?: RequestInit, retry = 2): Promise<T> {
    const res = await this.request(path, init, retry)
    if (!res.ok) throw await this.fail(res, path)
    return (await res.json()) as T
  }

  async status(): Promise<ServiceStatus> {
    return this.json<ServiceStatus>('/api/status')
  }

  async fullConfig(): Promise<FullConfig> {
    return this.json<FullConfig>('/api/config/full')
  }

  async search(keyword: string): Promise<BookItem[]> {
    const data = await this.json<{ items?: any[] }>(`/api/search?q=${encodeURIComponent(keyword)}`)
    return (data.items || []).map((item) => ({
      book_id: String(item.book_id),
      title: String(item.book_name || item.title || ''),
      author: item.author ? String(item.author) : undefined,
    }))
  }

  async preview(bookId: string): Promise<Preview> {
    return this.json<Preview>(`/api/preview/${encodeURIComponent(bookId)}`)
  }

  async createJob(bookId: string, range?: { start: number; end: number }): Promise<Job> {
    const payload: Record<string, unknown> = { book_id: bookId }
    if (range) {
      payload.range_start = range.start
      payload.range_end = range.end
    }
    const job = await this.json<Job>('/api/jobs', {
      method: 'POST',
      body: JSON.stringify(payload),
    })
    if (!job?.id) throw new TndError('创建任务失败：服务端未返回任务 ID')
    return job
  }

  async listJobs(): Promise<Job[]> {
    const data = await this.json<{ items?: Job[] }>('/api/jobs')
    return data.items || []
  }

  async findJob(id: number): Promise<Job | undefined> {
    return (await this.listJobs()).find((job) => job.id === id)
  }

  async chooseBookName(id: number, value: string) {
    await this._post(`/api/jobs/${id}/book_name`, { value })
  }

  async chooseFormat(id: number, value: string) {
    await this._post(`/api/jobs/${id}/format`, { value })
  }

  async cancelJob(id: number) {
    await this._post(`/api/jobs/${id}/cancel`, {})
  }

  async deleteJob(id: number) {
    await this.request(`/api/jobs/${id}`, { method: 'DELETE' })
  }

  private async _post(path: string, body: unknown) {
    const res = await this.request(path, { method: 'POST', body: JSON.stringify(body) })
    if (!res.ok) throw await this.fail(res, path)
  }

  async library(path = '', start = false): Promise<LibraryItem[]> {
    const qs = new URLSearchParams()
    if (path) qs.set('path', path)
    qs.set('start', start ? 'true' : 'false')
    const data = await this.json<{ items?: LibraryItem[]; running?: boolean }>(`/api/library?${qs}`)
    return data.items || []
  }

  get publicBase() {
    return this.resolved || this.base
  }

  downloadUrl(rel: string) {
    return `${this.publicBase}/download/${encodePathSegments(rel)}`
  }

  zipUrl(rel: string) {
    return `${this.publicBase}/download-zip/${encodePathSegments(rel)}`
  }

  /** 服务端是否允许匿名下载（未加锁）；结果缓存 5 分钟。 */
  async canAnonymous(): Promise<boolean> {
    if (this.locked === false) return true
    try {
      const status = await this.status()
      this.locked = !!status.locked
      return !this.locked
    } catch {
      return !this.config.apiPassword
    }
  }

  /** 原始下载请求（保留鉴权信息）。 */
  async download(rel: string, zipped = false): Promise<Response> {
    const path = `${zipped ? '/download-zip' : '/download'}/${encodePathSegments(rel)}`
    const res = await this.request(path, {
      headers: { 'Content-Type': undefined as any },
      signal: AbortSignal.timeout(180000),
    })
    if (!res.ok) throw await this.fail(res, path)
    return res
  }
}

export function encodePathSegments(rel: string) {
  return rel.split('/').map((seg) => encodeURIComponent(seg)).join('/')
}
