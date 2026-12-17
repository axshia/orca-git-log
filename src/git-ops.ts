// Mutating Git operations for the worker: branches, tags, reset, merge, rebase, cherry-pick,
// revert, fetch/pull/push, operation state and conflict resolution.
// Every call is execFile with an argument array; git never waits for a prompt or an editor.
import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

export const LOCAL_TIMEOUT = 30_000
export const NETWORK_TIMEOUT = 90_000

export type ExecResult = { code: number; stdout: string; stderr: string; timedOut: boolean }

const ENV = {
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'never',
  GIT_EDITOR: 'true',
  GIT_SEQUENCE_EDITOR: 'true',
  GIT_MERGE_AUTOEDIT: 'no',
  GIT_ASKPASS: '',
  SSH_ASKPASS: '',
  GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes',
  GIT_PAGER: 'cat',
  // Plain English messages for the few places that read stderr; output stays UTF-8 bytes.
  LC_MESSAGES: 'C',
  LANGUAGE: ''
}

/** Runs git and resolves with its exit code and output; never rejects. */
export function execGit(cwd: string, args: string[], options: { timeout?: number; encoding?: 'utf8' | 'buffer' } = {}): Promise<ExecResult> {
  return new Promise((done) => {
    execFile(
      'git',
      ['-c', 'core.quotepath=off', '-c', 'color.ui=false', '-c', 'core.editor=true', '-c', 'advice.detachedHead=false', ...args],
      {
        cwd,
        encoding: 'utf8',
        maxBuffer: 128 * 1024 * 1024,
        timeout: options.timeout ?? LOCAL_TIMEOUT,
        killSignal: 'SIGTERM',
        env: { ...process.env, ...ENV },
        windowsHide: true
      },
      (error, stdout, stderr) => {
        const err = error as (Error & { code?: number | string; killed?: boolean; signal?: string }) | null
        const code = err ? (typeof err.code === 'number' ? err.code : -1) : 0
        done({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? (err ? err.message : '')), timedOut: Boolean(err?.killed && err.signal === 'SIGTERM') })
      }
    )
  })
}

export class OpError extends Error {
  code: string
  constructor(message: string, code = 'invalid_params') {
    super(message)
    this.code = code
  }
}

// ------------------------------------------------------------------------------------ names

/** A revision a user picked (hash, ref): never an option. */
export function rev(value: string): string {
  const v = String(value ?? '').trim()
  if (!v || v.startsWith('-') || /[\0\n\r\s]/.test(v)) throw new OpError(`Invalid revision: ${value}`)
  return v
}

/** A new branch name, checked with `git check-ref-format --branch`. */
export async function branchName(cwd: string, name: string): Promise<string> {
  const n = String(name ?? '').trim()
  if (!n || n.startsWith('-') || n === 'HEAD') throw new OpError(`Invalid branch name: ${name}`)
  const r = await execGit(cwd, ['check-ref-format', '--branch', n])
  if (r.code !== 0) throw new OpError(`Invalid branch name: ${name}`)
  return n
}

/** A new tag name, checked with `git check-ref-format refs/tags/<name>`. */
export async function tagName(cwd: string, name: string): Promise<string> {
  const n = String(name ?? '').trim()
  if (!n || n.startsWith('-')) throw new OpError(`Invalid tag name: ${name}`)
  const r = await execGit(cwd, ['check-ref-format', `refs/tags/${n}`])
  if (r.code !== 0) throw new OpError(`Invalid tag name: ${name}`)
  return n
}

function remoteName(name: string): string {
  const n = String(name ?? '').trim()
  if (!n || n.startsWith('-') || /[\0\n\r\s:]/.test(n)) throw new OpError(`Invalid remote: ${name}`)
  return n
}

/** Path inside the repository, relative to its root. */
export function repoPath(root: string, path: string): string {
  const p = String(path ?? '')
  if (!p || /[\0\n\r]/.test(p)) throw new OpError(`Invalid path: ${path}`)
  const abs = resolve(root, p)
  const rel = relative(root, abs)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new OpError(`Path is outside the repository: ${path}`)
  return rel.split('\\').join('/')
}

// ------------------------------------------------------------------------------------ state

export type Operation = 'merge' | 'rebase' | 'cherry-pick' | 'revert'
export type ConflictCode = 'UU' | 'AA' | 'DD' | 'AU' | 'UA' | 'DU' | 'UD'

export const CONFLICT_LABELS: Record<ConflictCode, string> = {
  UU: 'Both modified',
  AA: 'Both added',
  DD: 'Both deleted',
  AU: 'Added by us',
  UA: 'Added by them',
  DU: 'Deleted by us',
  UD: 'Deleted by them'
}

export type SideInfo = { stage: 2 | 3; label: string; ref: string }

export type OperationState = {
  operation: Operation | null
  /** Checked-out branch (for a rebase: the branch being rebased). */
  branch: string | null
  /** What comes in: the merged branch, the rebase target, the picked commit. */
  incoming: string | null
  incomingHash: string | null
  message: string
  step: { current: number; total: number } | null
  conflicts: { path: string; code: ConflictCode; label: string }[]
  staged: number
  /** Which index stage each side of the merge window shows. Left is always "Yours". */
  sides: { left: SideInfo; right: SideInfo }
}

const UNMERGED = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'])

export function parseStatusZ(out: string): { conflicts: { path: string; code: ConflictCode }[]; staged: number; changed: number } {
  const parts = out.split('\0')
  const conflicts: { path: string; code: ConflictCode }[] = []
  let staged = 0
  let changed = 0
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]
    if (entry.length < 4) continue
    const xy = entry.slice(0, 2)
    const path = entry.slice(3)
    if (xy[0] === 'R' || xy[0] === 'C') i++ // the source path follows
    if (UNMERGED.has(xy)) {
      conflicts.push({ path, code: xy as ConflictCode })
      continue
    }
    if (xy === '??' || xy === '!!') continue
    changed++
    if (xy[0] !== ' ') staged++
  }
  return { conflicts, staged, changed }
}

async function gitDir(root: string): Promise<string> {
  const r = await execGit(root, ['rev-parse', '--absolute-git-dir'])
  if (r.code !== 0) throw new OpError('Not a Git repository', 'unavailable')
  return r.stdout.trim()
}

function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8').trim()
  } catch {
    return ''
  }
}

async function shortName(root: string, hash: string): Promise<string> {
  if (!hash) return ''
  const r = await execGit(root, ['for-each-ref', '--points-at', hash, '--format=%(refname:short)', 'refs/heads', 'refs/remotes', 'refs/tags'])
  const first = r.stdout.split('\n').map((l) => l.trim()).filter((l) => l && !l.endsWith('/HEAD'))[0]
  return first || hash.slice(0, 8)
}

async function subjectOf(root: string, hash: string): Promise<string> {
  const r = await execGit(root, ['log', '-1', '--format=%s', '--end-of-options', hash, '--'])
  return r.stdout.trim()
}

async function verify(root: string, name: string): Promise<string | null> {
  const r = await execGit(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', name])
  return r.code === 0 ? r.stdout.trim() : null
}

/** What git is in the middle of, its conflicted paths, and how to label the two sides. */
export async function operationState(root: string): Promise<OperationState> {
  const dir = await gitDir(root)
  const [statusOut, branchOut] = await Promise.all([
    execGit(root, ['status', '--porcelain=v1', '-z', '--untracked-files=no']),
    execGit(root, ['symbolic-ref', '-q', '--short', 'HEAD'])
  ])
  const status = parseStatusZ(statusOut.stdout)
  let branch = branchOut.code === 0 ? branchOut.stdout.trim() : null
  let operation: Operation | null = null
  let incoming: string | null = null
  let incomingHash: string | null = null
  let message = ''
  let step: OperationState['step'] = null
  let sides: OperationState['sides'] = {
    left: { stage: 2, label: `Yours (${branch ?? 'HEAD'})`, ref: branch ?? 'HEAD' },
    right: { stage: 3, label: 'Theirs', ref: '' }
  }

  const rebaseMerge = join(dir, 'rebase-merge')
  const rebaseApply = join(dir, 'rebase-apply')
  if (existsSync(rebaseMerge) || existsSync(rebaseApply)) {
    operation = 'rebase'
    const d = existsSync(rebaseMerge) ? rebaseMerge : rebaseApply
    const headName = readText(join(d, 'head-name')).replace(/^refs\/heads\//, '')
    branch = headName && headName !== 'detached HEAD' ? headName : branch
    const onto = readText(join(d, 'onto'))
    incomingHash = onto || null
    incoming = await shortName(root, onto)
    const cur = Number(readText(join(d, d === rebaseMerge ? 'msgnum' : 'next')))
    const total = Number(readText(join(d, d === rebaseMerge ? 'end' : 'last')))
    if (cur && total) step = { current: cur, total }
    const replayed = (await verify(root, 'REBASE_HEAD')) ?? readText(join(d, 'stopped-sha'))
    message = readText(join(d, 'message')) || (replayed ? await subjectOf(root, replayed) : '')
    // During a rebase git swaps the stages: :2: (ours) is the target being rebased onto and
    // :3: (theirs) is your commit being replayed. Left stays "Yours", so it shows stage 3.
    const short = replayed ? replayed.slice(0, 8) : ''
    sides = {
      left: { stage: 3, label: `Yours (${branch ?? 'rebased'}${short ? ' @ ' + short : ''})`, ref: replayed || '' },
      right: { stage: 2, label: `Theirs (${incoming} — rebasing onto)`, ref: onto }
    }
  } else if (existsSync(join(dir, 'MERGE_HEAD'))) {
    operation = 'merge'
    message = readText(join(dir, 'MERGE_MSG'))
    incomingHash = readText(join(dir, 'MERGE_HEAD')).split('\n')[0] || null
    const named = /^Merge (?:remote-tracking )?(?:branch|branches|tag|commit) '([^']+)'/m.exec(message)
    incoming = named?.[1] ?? (incomingHash ? await shortName(root, incomingHash) : null)
    sides.right = { stage: 3, label: `Theirs (${incoming ?? 'incoming'})`, ref: incomingHash ?? '' }
  } else if (existsSync(join(dir, 'CHERRY_PICK_HEAD'))) {
    operation = 'cherry-pick'
    incomingHash = readText(join(dir, 'CHERRY_PICK_HEAD')) || null
    incoming = incomingHash ? incomingHash.slice(0, 8) : null
    message = readText(join(dir, 'MERGE_MSG'))
    sides.right = { stage: 3, label: `Theirs (cherry-pick ${incoming ?? ''})`.replace(' )', ')'), ref: incomingHash ?? '' }
  } else if (existsSync(join(dir, 'REVERT_HEAD'))) {
    operation = 'revert'
    incomingHash = readText(join(dir, 'REVERT_HEAD')) || null
    incoming = incomingHash ? incomingHash.slice(0, 8) : null
    message = readText(join(dir, 'MERGE_MSG'))
    sides.right = { stage: 3, label: `Theirs (revert of ${incoming ?? ''})`, ref: incomingHash ?? '' }
  }
  return {
    operation,
    branch,
    incoming,
    incomingHash,
    message,
    step,
    conflicts: status.conflicts.map((c) => ({ ...c, label: CONFLICT_LABELS[c.code] })),
    staged: status.staged,
    sides
  }
}

// ------------------------------------------------------------------------------------ results

export type OpResult =
  | { ok: true; message: string; state: OperationState }
  | { ok: false; kind: 'conflict'; message: string; state: OperationState }
  | { ok: false; kind: 'error'; code: string; message: string; stderr: string; state: OperationState }

function firstLines(text: string, n = 6): string {
  return text
    .split('\n')
    .map((l) => l.replace(/^(error|fatal|hint): ?/, '').trimEnd())
    .filter((l) => l.trim())
    .slice(0, n)
    .join('\n')
}

function classify(stderr: string): string {
  if (/not fully merged/i.test(stderr)) return 'not_merged'
  if (/would be overwritten|Please commit your changes or stash them|local changes/i.test(stderr)) return 'dirty'
  if (/\[rejected\]|non-fast-forward|fetch first|stale info/i.test(stderr)) return 'rejected'
  if (/already exists/i.test(stderr)) return 'exists'
  if (/Could not read from remote|Authentication failed|Permission denied|could not resolve host/i.test(stderr)) return 'remote'
  if (/timed out/i.test(stderr)) return 'timeout'
  return 'failed'
}

/** Runs a mutation and turns its outcome into an OpResult (conflicts are not errors). */
export async function mutate(root: string, args: string[], options: { timeout?: number; success?: string } = {}): Promise<OpResult> {
  const r = await execGit(root, args, { timeout: options.timeout })
  const state = await operationState(root)
  if (r.code === 0) return { ok: true, message: options.success ?? (firstLines(r.stdout, 3) || 'Done'), state }
  if (state.conflicts.length) {
    const n = state.conflicts.length
    return { ok: false, kind: 'conflict', message: `${n} file${n === 1 ? ' has' : 's have'} conflicts`, state }
  }
  const stderr = r.timedOut ? `git ${args[0]} timed out` : r.stderr || r.stdout
  return { ok: false, kind: 'error', code: r.timedOut ? 'timeout' : classify(stderr), message: firstLines(stderr) || `git ${args[0]} failed`, stderr, state }
}

// ------------------------------------------------------------------------------------ operations

export async function checkout(root: string, ref: string): Promise<OpResult> {
  return mutate(root, ['checkout', rev(ref), '--'], { success: `Checked out ${ref}` })
}

export async function checkoutDetached(root: string, hash: string): Promise<OpResult> {
  return mutate(root, ['checkout', '--detach', rev(hash), '--'], { success: `Checked out ${hash.slice(0, 8)} (detached HEAD)` })
}

/** Checks out a remote branch as a local tracking branch (`reset` moves an existing one there). */
export async function checkoutRemote(root: string, remoteRef: string, local: string, reset = false): Promise<OpResult> {
  const name = await branchName(root, local)
  return mutate(root, ['checkout', reset ? '-B' : '-b', name, '--track', rev(remoteRef), '--'], {
    success: reset ? `Reset ${name} to ${remoteRef} and checked it out` : `Checked out ${name} tracking ${remoteRef}`
  })
}

export async function createBranch(root: string, name: string, start: string, doCheckout: boolean): Promise<OpResult> {
  const n = await branchName(root, name)
  const s = rev(start)
  return doCheckout
    ? mutate(root, ['checkout', '-b', n, s, '--'], { success: `Created and checked out ${n}` })
    : mutate(root, ['branch', '--end-of-options', n, s], { success: `Created branch ${n}` })
}

export async function renameBranch(root: string, from: string, to: string): Promise<OpResult> {
  const n = await branchName(root, to)
  return mutate(root, ['branch', '-m', '--end-of-options', rev(from), n], { success: `Renamed ${from} to ${n}` })
}

export async function deleteBranch(root: string, name: string, force = false): Promise<OpResult> {
  return mutate(root, ['branch', force ? '-D' : '-d', '--end-of-options', rev(name)], { success: `Deleted branch ${name}` })
}

export async function deleteRemoteBranch(root: string, remote: string, branch: string): Promise<OpResult> {
  return mutate(root, ['push', remoteName(remote), '--delete', '--end-of-options', rev(branch)], {
    timeout: NETWORK_TIMEOUT,
    success: `Deleted ${remote}/${branch}`
  })
}

export async function createTag(root: string, name: string, target: string, message?: string): Promise<OpResult> {
  const n = await tagName(root, name)
  const args = message?.trim() ? ['tag', '-a', '-m', message.trim(), '--end-of-options', n, rev(target)] : ['tag', '--end-of-options', n, rev(target)]
  return mutate(root, args, { success: `Created tag ${n}` })
}

export async function deleteTag(root: string, name: string): Promise<OpResult> {
  return mutate(root, ['tag', '-d', '--end-of-options', rev(name)], { success: `Deleted tag ${name}` })
}

export type ResetMode = 'soft' | 'mixed' | 'hard' | 'keep'

export async function reset(root: string, mode: ResetMode, target: string): Promise<OpResult> {
  if (!['soft', 'mixed', 'hard', 'keep'].includes(mode)) throw new OpError(`Invalid reset mode: ${mode}`)
  return mutate(root, ['reset', `--${mode}`, rev(target)], { success: `Reset (${mode}) to ${target.slice(0, 8)}` })
}

export async function merge(root: string, ref: string): Promise<OpResult> {
  return mutate(root, ['merge', '--no-edit', '--end-of-options', rev(ref)], { success: `Merged ${ref}` })
}

export async function rebase(root: string, onto: string, branch?: string): Promise<OpResult> {
  const args = ['rebase', '--end-of-options', rev(onto)]
  if (branch) args.push(rev(branch))
  return mutate(root, args, { success: branch ? `Rebased ${branch} onto ${onto}` : `Rebased onto ${onto}` })
}

export async function cherryPick(root: string, hash: string): Promise<OpResult> {
  return mutate(root, ['cherry-pick', '--end-of-options', rev(hash)], { success: `Cherry-picked ${hash.slice(0, 8)}` })
}

export async function revert(root: string, hash: string): Promise<OpResult> {
  return mutate(root, ['revert', '--no-edit', '--end-of-options', rev(hash)], { success: `Reverted ${hash.slice(0, 8)}` })
}

export async function fetch(root: string, remote?: string): Promise<OpResult> {
  const args = remote ? ['fetch', '--prune', '--end-of-options', remoteName(remote)] : ['fetch', '--all', '--prune']
  return mutate(root, args, { timeout: NETWORK_TIMEOUT, success: remote ? `Fetched ${remote}` : 'Fetched all remotes' })
}

export type PullMode = 'ff-only' | 'merge' | 'rebase'

export async function pull(root: string, mode: PullMode = 'merge'): Promise<OpResult> {
  const flag = mode === 'ff-only' ? '--ff-only' : mode === 'rebase' ? '--rebase' : '--no-rebase'
  return mutate(root, ['pull', flag, '--no-edit'], { timeout: NETWORK_TIMEOUT, success: 'Pulled' })
}

export type PushOptions = { remote: string; branch: string; target?: string; setUpstream?: boolean; force?: 'lease' | 'force' | null }

export async function push(root: string, o: PushOptions): Promise<OpResult> {
  const remote = remoteName(o.remote)
  const local = rev(o.branch)
  const target = o.target?.trim() ? rev(o.target) : local
  const args = ['push']
  if (o.setUpstream) args.push('--set-upstream')
  if (o.force === 'lease') args.push('--force-with-lease')
  if (o.force === 'force') args.push('--force')
  args.push('--end-of-options', remote, `refs/heads/${local}:refs/heads/${target}`)
  return mutate(root, args, { timeout: NETWORK_TIMEOUT, success: `Pushed ${local} to ${remote}/${target}` })
}

/** Commits `branch` has that `remote/target` lacks (or that no remote has), newest first. */
export async function pushPreview(root: string, branch: string, remote: string, target?: string): Promise<{ commits: { hash: string; subject: string }[]; remoteExists: boolean }> {
  const b = rev(branch)
  const t = target?.trim() ? rev(target) : b
  const remoteRef = `refs/remotes/${remoteName(remote)}/${t}`
  const remoteExists = (await verify(root, remoteRef)) !== null
  const range = remoteExists ? [`${remoteRef}..refs/heads/${b}`] : [`refs/heads/${b}`, '--not', '--remotes']
  // Every revision here starts with refs/, so none can be read as an option.
  const r = await execGit(root, ['log', '--max-count=50', '--format=%h%x1f%s', ...range, '--'])
  const commits = r.stdout
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [hash, subject] = l.split('\x1f')
      return { hash, subject }
    })
  return { commits, remoteExists }
}

export async function abortOperation(root: string): Promise<OpResult> {
  const state = await operationState(root)
  if (!state.operation) return { ok: false, kind: 'error', code: 'idle', message: 'Nothing to abort', stderr: '', state }
  return mutate(root, [state.operation, '--abort'], { success: `Aborted ${state.operation}` })
}

/** Completes a merge (optionally with an edited message) or continues a rebase, cherry-pick or revert. */
export async function continueOperation(root: string, message?: string): Promise<OpResult> {
  const state = await operationState(root)
  if (!state.operation) return { ok: false, kind: 'error', code: 'idle', message: 'Nothing to continue', stderr: '', state }
  if (state.conflicts.length) return { ok: false, kind: 'conflict', message: 'Resolve the remaining conflicts first', state }
  if (state.operation === 'merge') {
    const args = message?.trim() ? ['commit', '-m', message.trim()] : ['commit', '--no-edit']
    return mutate(root, args, { success: 'Merge completed' })
  }
  const args = [state.operation, '--continue']
  const r = await mutate(root, args, { success: `${state.operation} continued` })
  // A cherry-pick or revert whose resolution left nothing to commit: skip that commit.
  if (!r.ok && r.kind === 'error' && /nothing to commit|empty/i.test(r.stderr) && state.operation !== 'rebase') {
    return mutate(root, [state.operation, '--skip'], { success: 'Empty commit skipped' })
  }
  return r
}

// ------------------------------------------------------------------------------------ conflicts

export type MergeStages = {
  path: string
  code: ConflictCode | null
  base: string | null
  left: string | null
  right: string | null
  leftLabel: string
  rightLabel: string
  binary: boolean
  /** The working tree file, with conflict markers. */
  working: string | null
}

async function stageText(root: string, stage: 1 | 2 | 3, path: string): Promise<string | null> {
  const r = await execGit(root, ['show', `:${stage}:${path}`])
  return r.code === 0 ? r.stdout : null
}

const isBinary = (s: string | null) => s !== null && s.slice(0, 8000).includes('\0')

/** The three versions of a conflicted file, mapped to Left (Yours) and Right (Theirs). */
export async function conflictStages(root: string, path: string): Promise<MergeStages> {
  const rel = repoPath(root, path)
  const state = await operationState(root)
  const entry = state.conflicts.find((c) => c.path === rel)
  const [base, s2, s3] = await Promise.all([stageText(root, 1, rel), stageText(root, 2, rel), stageText(root, 3, rel)])
  const left = state.sides.left.stage === 2 ? s2 : s3
  const right = state.sides.right.stage === 2 ? s2 : s3
  let working: string | null = null
  try {
    working = readFileSync(join(root, rel), 'utf8')
  } catch {
    working = null
  }
  return {
    path: rel,
    code: entry?.code ?? null,
    base,
    left,
    right,
    leftLabel: state.sides.left.label,
    rightLabel: state.sides.right.label,
    binary: isBinary(base) || isBinary(left) || isBinary(right),
    working
  }
}

/** Takes one side of a conflicted file as is: writes that stage (or removes the file when that side deleted it) and stages it. */
export async function resolveWithSide(root: string, path: string, side: 'left' | 'right'): Promise<OpResult> {
  const rel = repoPath(root, path)
  const state = await operationState(root)
  const stage = state.sides[side].stage
  const ls = await execGit(root, ['ls-files', '-u', '-z', '--', rel])
  const stages = new Set(
    ls.stdout
      .split('\0')
      .filter(Boolean)
      .map((l) => Number(l.split('\t')[0].split(' ')[2]))
  )
  if (!stages.has(stage)) {
    // That side deleted the file.
    return mutate(root, ['rm', '--quiet', '--', rel], { success: `Resolved ${rel} (deleted)` })
  }
  const flag = stage === 2 ? '--ours' : '--theirs'
  const co = await execGit(root, ['checkout', flag, '--', rel])
  if (co.code !== 0) {
    return { ok: false, kind: 'error', code: 'failed', message: firstLines(co.stderr), stderr: co.stderr, state }
  }
  return mutate(root, ['add', '--', rel], { success: `Resolved ${rel} with ${state.sides[side].label}` })
}

/** Writes merged content for a conflicted file and stages it. */
export async function saveResolution(root: string, path: string, content: string): Promise<OpResult> {
  const rel = repoPath(root, path)
  const abs = join(root, rel)
  await mkdir(dirname(abs), { recursive: true })
  await writeFile(abs, content, 'utf8')
  return mutate(root, ['add', '--', rel], { success: `Resolved ${rel}` })
}

/** Ahead/behind of HEAD against its upstream, or null without one. */
export async function aheadBehind(root: string): Promise<{ ahead: number; behind: number; upstream: string } | null> {
  const up = await execGit(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])
  if (up.code !== 0) return null
  const r = await execGit(root, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'])
  if (r.code !== 0) return null
  const [ahead, behind] = r.stdout.trim().split(/\s+/).map(Number)
  return { ahead: ahead || 0, behind: behind || 0, upstream: up.stdout.trim() }
}

export async function remotes(root: string): Promise<string[]> {
  const r = await execGit(root, ['remote'])
  return r.stdout.split('\n').map((l) => l.trim()).filter(Boolean)
}
