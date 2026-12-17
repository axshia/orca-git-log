// Pure parsers for git output. No Node imports: the view uses parseUnifiedDiff too.
import type {
  ChangedFile,
  Commit,
  CommitRef,
  DiffHunk,
  DiffLine,
  FileStatus,
  ParsedDiff
} from './types'

export const FIELD = '\x1f'
export const RECORD = '\x1e'

/** `git log --format=` for parseLog: fields joined by US, records ended by RS. */
export const LOG_FORMAT = [
  '%H',
  '%h',
  '%P',
  '%aN',
  '%aE',
  '%at',
  '%cN',
  '%cE',
  '%ct',
  '%D',
  '%s'
].join('%x1f') + '%x1e'

/** Parses one `%D` value written with `--decorate=full`. */
export function parseDecorations(raw: string): { refs: CommitRef[]; isHead: boolean } {
  const refs: CommitRef[] = []
  let isHead = false
  const text = raw.trim()
  if (!text) return { refs, isHead }
  for (const part of text.split(', ')) {
    let item = part.trim()
    if (!item) continue
    if (item === 'HEAD') {
      isHead = true
      refs.push({ kind: 'head', name: 'HEAD', full: 'HEAD' })
      continue
    }
    if (item.startsWith('HEAD -> ')) {
      isHead = true
      item = item.slice('HEAD -> '.length)
    }
    if (item.startsWith('tag: ')) {
      const full = item.slice('tag: '.length)
      refs.push({ kind: 'tag', name: full.replace(/^refs\/tags\//, ''), full })
      continue
    }
    if (item.startsWith('refs/heads/')) {
      refs.push({ kind: 'local', name: item.slice('refs/heads/'.length), full: item })
      continue
    }
    if (item.startsWith('refs/remotes/')) {
      const name = item.slice('refs/remotes/'.length)
      const slash = name.indexOf('/')
      const remote = slash > 0 ? name.slice(0, slash) : name
      const branch = slash > 0 ? name.slice(slash + 1) : ''
      refs.push({ kind: 'remote', name, full: item, remote, branch })
      continue
    }
    // refs/stash, notes, or anything else: keep it as a plain label.
    refs.push({ kind: 'local', name: item.replace(/^refs\//, ''), full: item })
  }
  return { refs, isHead }
}

/** Parses `git log --format=LOG_FORMAT --decorate=full` output. */
export function parseLog(out: string): Commit[] {
  const commits: Commit[] = []
  for (const rawRecord of out.split(RECORD)) {
    const record = rawRecord.replace(/^\n+/, '')
    if (!record.trim()) continue
    const f = record.split(FIELD)
    if (f.length < 11) continue
    const { refs, isHead } = parseDecorations(f[9])
    commits.push({
      hash: f[0],
      short: f[1],
      parents: f[2] ? f[2].split(' ').filter(Boolean) : [],
      authorName: f[3],
      authorEmail: f[4],
      authorTime: Number(f[5]) || 0,
      committerName: f[6],
      committerEmail: f[7],
      committerTime: Number(f[8]) || 0,
      refs,
      isHead,
      // The subject is last, so a stray separator inside it stays in the text.
      subject: f.slice(10).join(FIELD).replace(/\n+$/, '')
    })
  }
  return commits
}

const STATUS_LETTERS = new Set(['M', 'A', 'D', 'R', 'C', 'T', 'U', 'X'])

/** Parses `git diff-tree -r -z -M --name-status` output. */
export function parseNameStatusZ(out: string): ChangedFile[] {
  const files: ChangedFile[] = []
  const parts = out.split('\0')
  let i = 0
  while (i < parts.length) {
    const code = parts[i]
    if (!code) {
      i++
      continue
    }
    const letter = code[0]
    if (!STATUS_LETTERS.has(letter)) {
      // A commit id line (diff-tree without --no-commit-id): skip it.
      i++
      continue
    }
    const score = code.length > 1 ? Number(code.slice(1)) : undefined
    if (letter === 'R' || letter === 'C') {
      const oldPath = parts[i + 1] ?? ''
      const path = parts[i + 2] ?? ''
      files.push({
        status: letter as FileStatus,
        path,
        oldPath,
        score: Number.isFinite(score) ? score : undefined,
        additions: null,
        deletions: null,
        binary: false
      })
      i += 3
    } else {
      files.push({
        status: letter as FileStatus,
        path: parts[i + 1] ?? '',
        additions: null,
        deletions: null,
        binary: false
      })
      i += 2
    }
  }
  return files
}

export type NumstatEntry = {
  path: string
  oldPath?: string
  additions: number | null
  deletions: number | null
  binary: boolean
}

/** Parses `git diff-tree -r -z -M --numstat` output. */
export function parseNumstatZ(out: string): NumstatEntry[] {
  const entries: NumstatEntry[] = []
  const parts = out.split('\0')
  let i = 0
  while (i < parts.length) {
    const head = parts[i]
    if (!head) {
      i++
      continue
    }
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(head)
    if (!m) {
      i++
      continue
    }
    const binary = m[1] === '-' && m[2] === '-'
    const additions = m[1] === '-' ? null : Number(m[1])
    const deletions = m[2] === '-' ? null : Number(m[2])
    if (m[3] === '') {
      // Rename or copy: the old and new paths follow as their own fields.
      entries.push({
        oldPath: parts[i + 1] ?? '',
        path: parts[i + 2] ?? '',
        additions,
        deletions,
        binary
      })
      i += 3
    } else {
      entries.push({ path: m[3], additions, deletions, binary })
      i += 1
    }
  }
  return entries
}

/** Joins name-status and numstat output (both from the same diff) by path. */
export function mergeFileStats(files: ChangedFile[], stats: NumstatEntry[]): ChangedFile[] {
  const byPath = new Map<string, NumstatEntry>()
  for (const s of stats) byPath.set(s.path, s)
  return files.map((f) => {
    const s = byPath.get(f.path)
    if (!s) return f
    return { ...f, additions: s.additions, deletions: s.deletions, binary: s.binary }
  })
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/

/** Parses one file's unified diff (`git diff` output) into hunks with line numbers. */
export function parseUnifiedDiff(text: string): ParsedDiff {
  const headers: string[] = []
  const hunks: DiffHunk[] = []
  let binary = false
  let hunk: DiffHunk | null = null
  let oldNo = 0
  let newNo = 0
  const lines = text.split('\n')
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  for (const line of lines) {
    const m = HUNK_RE.exec(line)
    if (m) {
      hunk = {
        header: line,
        oldStart: Number(m[1]),
        oldLines: m[2] === undefined ? 1 : Number(m[2]),
        newStart: Number(m[3]),
        newLines: m[4] === undefined ? 1 : Number(m[4]),
        lines: []
      }
      hunks.push(hunk)
      oldNo = hunk.oldStart
      newNo = hunk.newStart
      continue
    }
    if (!hunk) {
      if (/^Binary files .* differ$/.test(line) || line.startsWith('GIT binary patch')) binary = true
      headers.push(line)
      continue
    }
    let entry: DiffLine
    const c = line[0]
    if (c === '+') {
      entry = { type: 'add', text: line.slice(1), oldNo: null, newNo: newNo++ }
    } else if (c === '-') {
      entry = { type: 'del', text: line.slice(1), oldNo: oldNo++, newNo: null }
    } else if (c === '\\') {
      entry = { type: 'meta', text: line, oldNo: null, newNo: null }
    } else if (line.startsWith('diff --git ')) {
      // A second file: stop the hunk and keep the rest as headers.
      hunk = null
      headers.push(line)
      continue
    } else {
      entry = { type: 'ctx', text: line.slice(1), oldNo: oldNo++, newNo: newNo++ }
    }
    hunk.lines.push(entry)
  }
  return { headers, hunks, binary }
}

/** Parses `git for-each-ref` lines written with FIELD separators. */
export function splitFields(line: string): string[] {
  return line.split(FIELD)
}
