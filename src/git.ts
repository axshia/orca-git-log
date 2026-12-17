// Git execution for the worker. Every call goes through execFile with an argument array: no
// shell, and user-supplied revisions come after `--end-of-options`, paths after `--`.
import { execFile } from 'node:child_process'
import {
  FIELD,
  LOG_FORMAT,
  mergeFileStats,
  parseDecorations,
  parseLog,
  parseNameStatusZ,
  parseNumstatZ
} from './parse'
import type { CommitDetail, CommitQuery, CommitsResult, RefInfo, RefsResult } from './types'

export * from './parse'

export const DEFAULT_LIMIT = 250
export const MAX_LIMIT = 1000
export const MAX_DIFF_CHARS = 300_000
export const MAX_FILES = 3000

export class GitError extends Error {
  code: string
  constructor(message: string, code = 'action_failed') {
    super(message)
    this.code = code
  }
}

export type RunOptions = { allowFail?: boolean; maxBuffer?: number; signal?: AbortSignal }

/** Runs git in `cwd`. Rejects with GitError unless `allowFail`, which resolves null instead. */
export function runGit(cwd: string, args: string[], options: RunOptions = {}): Promise<string | null> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'core.quotepath=off', '-c', 'color.ui=false', '-c', 'log.showSignature=false', ...args],
      {
        cwd,
        encoding: 'utf8',
        maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
        signal: options.signal,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_PAGER: 'cat' },
        windowsHide: true
      },
      (error, stdout, stderr) => {
        if (error) {
          if (options.allowFail) resolve(null)
          else reject(new GitError(String(stderr || error.message).trim().split('\n')[0] || 'git failed'))
          return
        }
        resolve(stdout)
      }
    )
  })
}

async function git(cwd: string, args: string[], options: RunOptions = {}): Promise<string> {
  return (await runGit(cwd, args, options)) ?? ''
}

/** Repository top level for a folder, or null when it is not inside a Git work tree. */
export async function repoRoot(path: string): Promise<string | null> {
  const out = await runGit(path, ['rev-parse', '--show-toplevel'], { allowFail: true })
  return out ? out.trim() : null
}

/** Refuses a revision that could be read as an option. */
export function safeRev(rev: string): string {
  const r = rev.trim()
  if (!r || r.startsWith('-') || /[\0\n\r]/.test(r)) throw new GitError(`Invalid revision: ${rev}`, 'invalid_params')
  return r
}

/** Refuses a path that is empty or carries control characters. */
export function safePath(path: string): string {
  if (!path || /[\0\n\r]/.test(path)) throw new GitError(`Invalid path: ${path}`, 'invalid_params')
  return path
}

const REGEX_SPECIAL = /[.*+?^${}()|[\]\\/]/g

/** A pattern that matches `text` literally under both basic and extended regex: `[.]`, `[+]`. */
export function literalPattern(text: string): string {
  return text.replace(REGEX_SPECIAL, (c) => (c === '\\' ? '[\\\\]' : c === '^' ? '\\^' : c === ']' ? '[]]' : `[${c}]`))
}

/** The `git log` arguments for a query, without format, skip and limit. */
export function logArgs(query: CommitQuery): string[] {
  const args: string[] = []
  args.push(query.sortOrder === 'date' ? '--date-order' : '--topo-order')
  const search = query.search?.trim()
  const fixed = Boolean(search) && !query.regex
  if (search) {
    args.push(`--grep=${search}`)
    args.push(query.regex ? '--extended-regexp' : '--fixed-strings')
    if (!query.caseSensitive) args.push('--regexp-ignore-case')
  }
  if (query.author?.trim()) {
    const author = query.author.trim()
    args.push(`--author=${fixed ? author : literalPattern(author)}`)
  }
  if (query.since?.trim()) args.push(`--since=${query.since.trim()}`)
  if (query.until?.trim()) args.push(`--until=${query.until.trim()}`)
  const refs = (query.refs ?? []).filter((r) => r.trim())
  // Pseudo-revisions are options, so they go before --end-of-options; user revisions after it.
  if (!refs.length) args.push('--branches', '--remotes', '--tags')
  args.push('--end-of-options')
  if (refs.length) args.push(...refs.map(safeRev))
  else args.push('HEAD')
  const paths = (query.paths ?? []).map((p) => p.trim()).filter(Boolean)
  args.push('--')
  if (paths.length) args.push(...paths.map(safePath))
  return args
}

async function hasHead(root: string): Promise<boolean> {
  return (await runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], { allowFail: true })) !== null
}

/** One page of commits for the log. Fetches limit + 1 to know whether more follow. */
export async function listCommits(root: string, query: CommitQuery): Promise<CommitsResult> {
  const skip = Math.max(0, Math.floor(query.skip ?? 0))
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(query.limit ?? DEFAULT_LIMIT)))
  let args = logArgs(query)
  if (!(query.refs ?? []).length && !(await hasHead(root))) {
    // An unborn HEAD (new repository): leave HEAD out or git fails.
    args = args.filter((a) => a !== 'HEAD')
    const refsOut = await git(root, ['for-each-ref', '--count=1', '--format=%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags'])
    if (!refsOut.trim()) return { commits: [], hasMore: false, skip }
  }
  const out = await git(root, [
    'log',
    `--format=${LOG_FORMAT}`,
    '--decorate=full',
    '--parents',
    `--skip=${skip}`,
    `--max-count=${limit + 1}`,
    ...args
  ])
  const commits = parseLog(out)
  const hasMore = commits.length > limit
  if (hasMore) commits.length = limit

  let hashMatch: string | null = null
  const search = query.search?.trim() ?? ''
  if (skip === 0 && /^[0-9a-f]{4,64}$/i.test(search)) {
    const full = await runGit(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${search}^{commit}`], { allowFail: true })
    if (full?.trim()) {
      hashMatch = full.trim()
      if (!commits.some((c) => c.hash === hashMatch)) {
        const one = await git(root, ['log', `--format=${LOG_FORMAT}`, '--decorate=full', '--max-count=1', '--end-of-options', hashMatch, '--'])
        commits.unshift(...parseLog(one))
      }
    }
  }
  return { commits, hasMore, skip, hashMatch }
}

/** Position of `hash` in the full list for `query`, or -1. */
export async function findCommitIndex(root: string, query: CommitQuery, hash: string): Promise<number> {
  const target = safeRev(hash)
  const out = await git(root, ['log', '--format=%H', ...logArgs(query)], { maxBuffer: 256 * 1024 * 1024 })
  let index = 0
  let start = 0
  while (start < out.length) {
    const end = out.indexOf('\n', start)
    const line = out.slice(start, end < 0 ? out.length : end)
    if (line === target || (target.length < 40 && line.startsWith(target))) return index
    index++
    if (end < 0) break
    start = end + 1
  }
  return -1
}

/** Branches, remotes, tags, HEAD and the user's identity. */
export async function readRefs(root: string): Promise<RefsResult> {
  const format = ['%(refname)', '%(objectname)', '%(*objectname)', '%(creatordate:unix)', '%(upstream:short)'].join('%1f')
  const [refsOut, branchOut, headOut, nameOut, emailOut] = await Promise.all([
    git(root, ['for-each-ref', `--format=${format.replace(/%1f/g, '%00')}`, 'refs/heads', 'refs/remotes', 'refs/tags']).catch(() =>
      // Older git: no %00 in --format; fall back to a tab.
      git(root, ['for-each-ref', `--format=${format.replace(/%1f/g, '%09')}`, 'refs/heads', 'refs/remotes', 'refs/tags'])
    ),
    runGit(root, ['symbolic-ref', '-q', '--short', 'HEAD'], { allowFail: true }),
    runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], { allowFail: true }),
    runGit(root, ['config', 'user.name'], { allowFail: true }),
    runGit(root, ['config', 'user.email'], { allowFail: true })
  ])
  const locals: RefInfo[] = []
  const remotes: RefInfo[] = []
  const tags: RefInfo[] = []
  for (const line of refsOut.split('\n')) {
    if (!line.trim()) continue
    const sep = line.includes('\0') ? '\0' : '\t'
    const [full, hash, peeled, time, upstream] = line.split(sep)
    const info: RefInfo = { full, name: full, hash, target: peeled || hash, time: Number(time) || 0 }
    if (upstream) info.upstream = upstream
    if (full.startsWith('refs/heads/')) {
      info.name = full.slice('refs/heads/'.length)
      locals.push(info)
    } else if (full.startsWith('refs/remotes/')) {
      info.name = full.slice('refs/remotes/'.length)
      if (info.name.endsWith('/HEAD')) continue
      info.remote = info.name.split('/')[0]
      remotes.push(info)
    } else if (full.startsWith('refs/tags/')) {
      info.name = full.slice('refs/tags/'.length)
      tags.push(info)
    }
  }
  tags.sort((a, b) => b.time - a.time || a.name.localeCompare(b.name))
  return {
    root,
    currentBranch: branchOut?.trim() || null,
    head: headOut?.trim() || null,
    locals,
    remotes,
    tags,
    me: { name: nameOut?.trim() ?? '', email: emailOut?.trim() ?? '' }
  }
}

/** Distinct authors from recent history, most frequent first. */
export async function listAuthors(root: string, max = 400): Promise<{ name: string; email: string; count: number }[]> {
  const head = await hasHead(root)
  const out = await runGit(
    root,
    ['log', '--max-count=5000', '--format=%aN%x1f%aE', '--branches', '--remotes', '--tags', '--end-of-options', ...(head ? ['HEAD'] : []), '--'],
    { allowFail: true }
  )
  const counts = new Map<string, { name: string; email: string; count: number }>()
  for (const line of (out ?? '').split('\n')) {
    if (!line) continue
    const [name, email] = line.split(FIELD)
    const key = `${name}\0${email}`
    const entry = counts.get(key)
    if (entry) entry.count++
    else counts.set(key, { name, email, count: 1 })
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)).slice(0, max)
}

let emptyTreeCache = new Map<string, string>()

async function emptyTree(root: string): Promise<string> {
  const cached = emptyTreeCache.get(root)
  if (cached) return cached
  const out = await runGit(root, ['hash-object', '-t', 'tree', '/dev/null'], { allowFail: true })
  const hash = out?.trim() || '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
  emptyTreeCache.set(root, hash)
  return hash
}

/** Full message, metadata and changed files (against the first parent) of one commit. */
export async function commitDetail(root: string, hash: string): Promise<CommitDetail> {
  const rev = safeRev(hash)
  const format = ['%H', '%h', '%P', '%aN', '%aE', '%at', '%cN', '%cE', '%ct', '%D', '%B'].join('%x1f')
  const out = await git(root, ['show', '-s', `--format=${format}`, '--decorate=full', '--end-of-options', `${rev}^{commit}`])
  const f = out.split(FIELD)
  if (f.length < 11) throw new GitError(`Unknown commit: ${hash}`, 'invalid_params')
  const parents = f[2] ? f[2].split(' ').filter(Boolean) : []
  const message = f.slice(10).join(FIELD).replace(/\s+$/, '')
  const newline = message.indexOf('\n')
  const subject = newline < 0 ? message : message.slice(0, newline)
  const body = newline < 0 ? '' : message.slice(newline + 1).replace(/^\n+/, '')
  const { refs, isHead } = parseDecorations(f[9])

  const base = parents[0] ?? (await emptyTree(root))
  const [statusOut, numOut] = await Promise.all([
    git(root, ['diff-tree', '-r', '-z', '-M', '--name-status', '--end-of-options', base, f[0]]),
    git(root, ['diff-tree', '-r', '-z', '-M', '--numstat', '--end-of-options', base, f[0]])
  ])
  let files = mergeFileStats(parseNameStatusZ(statusOut), parseNumstatZ(numOut))
  let additions = 0
  let deletions = 0
  for (const file of files) {
    additions += file.additions ?? 0
    deletions += file.deletions ?? 0
  }
  const filesTruncated = files.length > MAX_FILES
  if (filesTruncated) files = files.slice(0, MAX_FILES)
  return {
    hash: f[0],
    short: f[1],
    parents,
    authorName: f[3],
    authorEmail: f[4],
    authorTime: Number(f[5]) || 0,
    committerName: f[6],
    committerEmail: f[7],
    committerTime: Number(f[8]) || 0,
    refs,
    isHead,
    subject,
    body,
    message,
    files,
    filesTruncated,
    additions,
    deletions
  }
}

/** Unified diff of one file in a commit against its first parent, capped at MAX_DIFF_CHARS. */
export async function fileDiff(
  root: string,
  hash: string,
  path: string,
  oldPath?: string,
  context = 3
): Promise<{ diff: string; truncated: boolean; size: number }> {
  const rev = safeRev(hash)
  const parentsOut = await git(root, ['rev-list', '--parents', '-n', '1', '--end-of-options', `${rev}^{commit}`])
  const [commit, parent] = parentsOut.trim().split(' ')
  const base = parent ?? (await emptyTree(root))
  const paths = [safePath(path)]
  if (oldPath && oldPath !== path) paths.unshift(safePath(oldPath))
  const ctx = Math.max(0, Math.min(1000, Math.floor(context)))
  const out = await git(root, ['diff', '--no-color', '--no-ext-diff', '-M', `-U${ctx}`, '--end-of-options', base, commit, '--', ...paths])
  const truncated = out.length > MAX_DIFF_CHARS
  let diff = out
  if (truncated) {
    const cut = out.lastIndexOf('\n', MAX_DIFF_CHARS)
    diff = out.slice(0, cut > 0 ? cut + 1 : MAX_DIFF_CHARS)
  }
  return { diff, truncated, size: out.length }
}

/** Resets per-process caches (tests). */
export function resetCaches(): void {
  emptyTreeCache = new Map()
}
