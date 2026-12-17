// On-demand local server for the pop-out 3-way merge window. Started only by git.openMergeWindow,
// bound to 127.0.0.1 on an ephemeral port, every request checked against a random 32-byte token.
// It serves the same merge3.ts / merge-ui.ts the Orca view uses, with types stripped by Node.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export type MergeApiHandler = (workspaceId: string, method: string, params: Record<string, unknown>) => Promise<unknown>

/** Files the page may load, by URL name. Nothing else under src/ is served. */
const MODULES: Record<string, string> = {
  popout: 'popout.ts',
  'merge-ui': 'merge-ui.ts',
  merge3: 'merge3.ts',
  'ui-kit': 'ui-kit.ts',
  icons: 'icons.ts',
  'conflicts-ui': 'conflicts-ui.ts',
  i18n: 'i18n.ts'
}
const STYLES: Record<string, string> = { 'view.css': 'view.css', 'merge.css': 'merge.css' }
const METHODS = new Set(['state', 'stages', 'resolveSide', 'save', 'continue', 'abort', 'language', 'setLanguage'])
const IDLE_MS = 30 * 60 * 1000
const MAX_BODY = 32 * 1024 * 1024

export const SRC_DIR = fileURLToPath(new URL('.', import.meta.url))

type Strip = (code: string, options?: { mode?: 'strip' | 'transform' }) => string

export class MergeServer {
  private server: Server | null = null
  private port = 0
  private readonly token = randomBytes(32).toString('hex')
  private lastActivity = Date.now()
  private idleTimer: ReturnType<typeof setInterval> | null = null
  private cache = new Map<string, { mtime: number; body: string }>()
  private strip: Strip | null = null

  constructor(
    private readonly api: MergeApiHandler,
    private readonly log: (message: string) => void = () => undefined,
    private readonly srcDir: string = SRC_DIR
  ) {}

  get running(): boolean {
    return this.server !== null
  }

  async start(): Promise<{ port: number }> {
    if (this.server) return { port: this.port }
    const mod = (await import('node:module')) as unknown as { stripTypeScriptTypes?: Strip }
    this.strip = mod.stripTypeScriptTypes ?? null
    const server = createServer((req, res) => {
      this.handle(req, res).catch((error) => {
        this.log(`merge server: ${String(error)}`)
        if (!res.headersSent) this.send(res, 500, 'text/plain', 'Internal error')
      })
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const address = server.address()
    this.port = typeof address === 'object' && address ? address.port : 0
    this.server = server
    this.lastActivity = Date.now()
    this.idleTimer = setInterval(() => {
      if (Date.now() - this.lastActivity > IDLE_MS) void this.close()
    }, 60_000)
    this.idleTimer.unref?.()
    return { port: this.port }
  }

  async close(): Promise<void> {
    if (this.idleTimer) clearInterval(this.idleTimer)
    this.idleTimer = null
    const server = this.server
    this.server = null
    if (!server) return
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  /** The page URL for one file of one workspace. */
  url(workspaceId: string, path?: string, lang?: string): string {
    const q = new URLSearchParams({ token: this.token, workspaceId })
    if (path) q.set('path', path)
    if (lang === 'ja' || lang === 'en') q.set('lang', lang)
    return `http://127.0.0.1:${this.port}/?${q.toString()}`
  }

  private origin(): string {
    return `http://127.0.0.1:${this.port}`
  }

  private tokenOk(given: string | null | undefined): boolean {
    if (!given) return false
    const a = Buffer.from(given)
    const b = Buffer.from(this.token)
    return a.length === b.length && timingSafeEqual(a, b)
  }

  private send(res: ServerResponse, status: number, type: string, body: string): void {
    res.writeHead(status, {
      'Content-Type': `${type}; charset=utf-8`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'same-origin',
      ...(type === 'text/html'
        ? {
            'Content-Security-Policy':
              "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
          }
        : {})
    })
    res.end(body)
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.lastActivity = Date.now()
    // Reject DNS rebinding: only our own host name and port.
    if (req.headers.host !== `127.0.0.1:${this.port}`) return this.send(res, 403, 'text/plain', 'Forbidden')
    const url = new URL(req.url ?? '/', this.origin())

    if (req.method === 'GET' && url.pathname === '/') {
      if (!this.tokenOk(url.searchParams.get('token'))) return this.send(res, 403, 'text/plain', 'Forbidden')
      return this.send(res, 200, 'text/html', this.page(url.searchParams.get('workspaceId') ?? '', url.searchParams.get('path') ?? '', url.searchParams.get('lang') === 'en' ? 'en' : 'ja'))
    }

    const asset = /^\/s\/([0-9a-f]{64})\/([a-z0-9.-]+)$/.exec(url.pathname)
    if (req.method === 'GET' && asset) {
      if (!this.tokenOk(asset[1])) return this.send(res, 403, 'text/plain', 'Forbidden')
      const name = asset[2]
      if (MODULES[name]) return this.send(res, 200, 'text/javascript', this.module(MODULES[name]))
      if (STYLES[name]) return this.send(res, 200, 'text/css', readFileSync(join(this.srcDir, STYLES[name]), 'utf8'))
      return this.send(res, 404, 'text/plain', 'Not found')
    }

    if (req.method === 'POST' && url.pathname === '/api') {
      if (!this.tokenOk(String(req.headers['x-merge-token'] ?? ''))) return this.send(res, 403, 'application/json', '{"ok":false,"error":"forbidden"}')
      // Browsers always send Origin on POST: only our own page may call.
      if (req.headers.origin !== this.origin()) return this.send(res, 403, 'application/json', '{"ok":false,"error":"forbidden"}')
      if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return this.send(res, 415, 'application/json', '{"ok":false}')
      const body = await readBody(req)
      let payload: { method?: string; workspaceId?: string; params?: Record<string, unknown> }
      try {
        payload = JSON.parse(body)
      } catch {
        return this.send(res, 400, 'application/json', '{"ok":false,"error":"bad json"}')
      }
      const method = String(payload.method ?? '')
      if (!METHODS.has(method)) return this.send(res, 400, 'application/json', '{"ok":false,"error":"unknown method"}')
      try {
        const result = await this.api(String(payload.workspaceId ?? ''), method, payload.params ?? {})
        return this.send(res, 200, 'application/json', JSON.stringify({ ok: true, result }))
      } catch (error) {
        const e = error as Error & { code?: string }
        return this.send(res, 200, 'application/json', JSON.stringify({ ok: false, error: e.message, code: e.code ?? 'action_failed' }))
      }
    }
    return this.send(res, 404, 'text/plain', 'Not found')
  }

  private module(file: string): string {
    const path = join(this.srcDir, file)
    const mtime = statSync(path).mtimeMs
    const cached = this.cache.get(file)
    if (cached && cached.mtime === mtime) return cached.body
    const source = readFileSync(path, 'utf8')
    if (!this.strip) throw new Error('This Node cannot strip TypeScript types')
    // Node prints an ExperimentalWarning on the first call, which Orca logs as an error: silence
    // just that warning, just for this call.
    const emit = process.emitWarning
    process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
      if (String(typeof warning === 'string' ? warning : warning?.message).includes('stripTypeScriptTypes')) return
      return (emit as (...a: unknown[]) => void).call(process, warning, ...rest)
    }) as typeof process.emitWarning
    let body: string
    try {
      body = this.strip(source, { mode: 'strip' })
    } finally {
      process.emitWarning = emit
    }
    // Browsers need full URLs for relative imports: './merge3' -> './merge3' stays relative to
    // /s/<token>/, which the server maps back to src/merge3.ts.
    body = body.replace(/from\s+(['"])\.\/([a-z0-9-]+)(?:\.ts)?\1/g, (_m, q, name) => `from ${q}./${name}${q}`)
    this.cache.set(file, { mtime, body })
    return body
  }

  private page(workspaceId: string, path: string, lang: 'ja' | 'en'): string {
    const base = `/s/${this.token}`
    const config = JSON.stringify({ token: this.token, workspaceId, path, lang }).replace(/</g, '\\u003c')
    return `<!doctype html>
<html class="dark" lang="${lang}">
<head>
<meta charset="utf-8" />
<title>${lang === 'en' ? 'Merge Revisions' : '3-way マージ'} — Git Log</title>
<link rel="icon" href="data:," />
<meta name="color-scheme" content="dark light" />
<link rel="stylesheet" href="${base}/view.css" />
<link rel="stylesheet" href="${base}/merge.css" />
</head>
<body class="popout">
<div id="popout-root" class="popout-root" data-config='${config.replace(/'/g, '&#39;')}'></div>
<script type="module" src="${base}/popout"></script>
</body>
</html>`
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error('Request too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

const APP_BROWSERS = [
  ['Google Chrome', '/Applications/Google Chrome.app'],
  ['Brave Browser', '/Applications/Brave Browser.app'],
  ['Microsoft Edge', '/Applications/Microsoft Edge.app'],
  ['Chromium', '/Applications/Chromium.app']
] as const

/** Opens `url` as a chromeless app window when a Chromium browser is installed, else in the default browser. */
export function openWindow(url: string): Promise<{ browser: string }> {
  const app = process.platform === 'darwin' ? APP_BROWSERS.find(([, path]) => existsSync(path)) : undefined
  const [cmd, args, browser] = app
    ? ['open', ['-na', app[0], '--args', `--app=${url}`, '--window-size=1480,920', '--new-window'], app[0]]
    : process.platform === 'darwin'
      ? ['open', [url], 'default browser']
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '', url], 'default browser']
        : ['xdg-open', [url], 'default browser']
  return new Promise((resolve, reject) => {
    execFile(cmd, args as string[], { timeout: 15_000, windowsHide: true }, (error) => (error ? reject(error) : resolve({ browser })))
  })
}
