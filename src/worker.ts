// The plugin's trusted worker: resolves Orca workspaces to Git repositories and answers the
// view's plugin.request calls. Orca transpiles this file; it must keep `activate` as the default export.
import type { OrcaWorkerApi } from 'orca/worker'
import { realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import {
  commitDetail,
  fileDiff,
  findCommitIndex,
  GitError,
  listAuthors,
  listCommits,
  readRefs,
  repoRoot
} from './git'
import type { CommitQuery, WorkspaceItem, WorkspacesResult } from './types'
import * as ops from './git-ops'
import { normalizeSetting, resolveLocale } from './i18n'
import { MergeServer, openWindow } from './merge-server'

let mergeServer: MergeServer | null = null

/** Awaited by Orca for up to 2 s before the worker stops. */
export async function deactivate(): Promise<void> {
  await mergeServer?.close()
  mergeServer = null
}

type WorkspaceRow = {
  id: string
  kind: 'worktree' | 'folder'
  name: string
  project?: string | null
  path: string
  branch: string | null
  hostId: string | null
}

const LIST_TTL_MS = 4000

function fail(code: string, message: string): never {
  throw new GitError(message, code)
}

function isLocal(row: WorkspaceRow): boolean {
  return row.hostId === null || row.hostId === 'local'
}

function asObject(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {}
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function strList(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : undefined
}

function toQuery(input: unknown): CommitQuery {
  const o = asObject(input)
  return {
    workspaceId: str(o.workspaceId) ?? null,
    refs: strList(o.refs),
    search: str(o.search),
    regex: o.regex === true,
    caseSensitive: o.caseSensitive === true,
    author: str(o.author),
    since: str(o.since),
    until: str(o.until),
    paths: strList(o.paths),
    sortOrder: o.sortOrder === 'date' ? 'date' : 'topo',
    skip: typeof o.skip === 'number' ? o.skip : 0,
    limit: typeof o.limit === 'number' ? o.limit : undefined
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  let listCache: { at: number; rows: WorkspaceRow[] } | null = null
  const rootCache = new Map<string, string | null>()
  let focused: { workspaceId: string | null; name: string | null } = { workspaceId: null, name: null }

  async function workspaceRows(force = false): Promise<WorkspaceRow[]> {
    if (!force && listCache && Date.now() - listCache.at < LIST_TTL_MS) return listCache.rows
    if (!orca.host.has('workspace.list')) return []
    const result = await orca.host.call('workspace.list', {})
    const rows = (result.workspaces as WorkspaceRow[]).filter(isLocal)
    listCache = { at: Date.now(), rows }
    return rows
  }

  async function rootOf(path: string): Promise<string | null> {
    if (rootCache.has(path)) return rootCache.get(path) ?? null
    const root = await repoRoot(path)
    rootCache.set(path, root)
    return root
  }

  async function readFocus(): Promise<void> {
    if (!orca.host.has('workspace.readContext')) return
    try {
      const context = await orca.host.call('workspace.readContext', {})
      focused = { workspaceId: context?.workspaceId ?? null, name: context?.displayName ?? null }
    } catch {
      // Keep the last known focus.
    }
  }

  async function listWorkspaces(): Promise<WorkspacesResult> {
    await readFocus()
    const rows = await workspaceRows()
    const workspaces: WorkspaceItem[] = []
    for (const row of rows) {
      if (row.kind === 'folder' && !(await rootOf(row.path))) continue
      workspaces.push({
        id: row.id,
        name: row.name,
        path: row.path,
        branch: row.branch,
        project: row.project ?? null,
        kind: row.kind
      })
    }
    return { workspaces, focusedId: focused.workspaceId, focusedName: focused.name }
  }

  /** The Git root and workspace for a request: the one named, else the focused one, else the first. */
  async function resolveRepo(workspaceId: string | null | undefined): Promise<{ root: string; workspaceId: string; path: string }> {
    let rows = await workspaceRows()
    let wanted = workspaceId || null
    if (!wanted) {
      await readFocus()
      wanted = focused.workspaceId
    }
    let row = wanted ? rows.find((r) => r.id === wanted) : undefined
    if (!row && wanted) {
      rows = await workspaceRows(true)
      row = rows.find((r) => r.id === wanted)
    }
    if (!row) {
      for (const candidate of rows) {
        if (await rootOf(candidate.path)) {
          row = candidate
          break
        }
      }
    }
    if (!row) fail('unavailable', 'No local Git workspace is open in Orca.')
    const root = await rootOf(row.path)
    if (!root) fail('unavailable', `${row.name} is not a Git repository.`)
    let path = row.path
    try {
      path = realpathSync(row.path)
    } catch {
      // Keep the listed path.
    }
    return { root, workspaceId: row.id, path }
  }

  orca.events.on('workspace.changed', async ({ context }) => {
    focused = { workspaceId: context?.workspaceId ?? null, name: context?.displayName ?? null }
    listCache = null
    orca.panels.post('workspace.updated', {
      focusedId: focused.workspaceId,
      focusedName: focused.name,
      branch: context?.branch ?? null
    })
  })

  orca.panels.handle('git.workspaces', async () => listWorkspaces())

  orca.panels.handle('git.refs', async (input) => {
    const repo = await resolveRepo(str(asObject(input).workspaceId))
    const [refs, tracking, remoteNames, state] = await Promise.all([
      readRefs(repo.root),
      ops.aheadBehind(repo.root),
      ops.remotes(repo.root),
      ops.operationState(repo.root)
    ])
    return { ...refs, workspaceId: repo.workspaceId, tracking, remoteNames, state }
  })

  orca.panels.handle('git.authors', async (input) => {
    const repo = await resolveRepo(str(asObject(input).workspaceId))
    return { authors: await listAuthors(repo.root) }
  })

  orca.panels.handle('git.commits', async (input, { signal }) => {
    const query = toQuery(input)
    const repo = await resolveRepo(query.workspaceId)
    void signal
    return { ...(await listCommits(repo.root, query)), workspaceId: repo.workspaceId }
  })

  orca.panels.handle('git.findCommitIndex', async (input) => {
    const o = asObject(input)
    const hash = str(o.hash)
    if (!hash) fail('invalid_params', 'hash is required')
    const query = toQuery(input)
    const repo = await resolveRepo(query.workspaceId)
    return { index: await findCommitIndex(repo.root, query, hash) }
  })

  orca.panels.handle('git.commitDetail', async (input) => {
    const o = asObject(input)
    const hash = str(o.hash)
    if (!hash) fail('invalid_params', 'hash is required')
    const repo = await resolveRepo(str(o.workspaceId))
    return await commitDetail(repo.root, hash)
  })

  orca.panels.handle('git.fileDiff', async (input) => {
    const o = asObject(input)
    const hash = str(o.hash)
    const path = str(o.path)
    if (!hash || !path) fail('invalid_params', 'hash and path are required')
    const repo = await resolveRepo(str(o.workspaceId))
    const context = typeof o.context === 'number' ? o.context : 3
    return await fileDiff(repo.root, hash, path, str(o.oldPath), context)
  })

  orca.panels.handle('editor.openFile', async (input) => {
    const o = asObject(input)
    const path = str(o.path)
    if (!path) fail('invalid_params', 'path is required')
    const repo = await resolveRepo(str(o.workspaceId))
    const absolute = resolve(repo.root, path)
    const rel = relative(repo.root, absolute)
    if (rel.startsWith('..') || isAbsolute(rel)) fail('invalid_params', 'path is outside the repository')
    // editor.open takes a path relative to the workspace; the repository root may sit above it.
    const target = relative(repo.path, absolute)
    if (!target || target.startsWith('..') || isAbsolute(target)) fail('invalid_params', 'The file is outside this workspace.')
    if (!orca.host.has('editor.open')) fail('unavailable', 'This Orca cannot open files from plugins.')
    await orca.host.call('editor.open', { workspaceId: repo.workspaceId, path: target.split(sep).join('/') })
    return { opened: true, path: target }
  })

  // ---------------------------------------------------------------------------- mutations
  // One mutation at a time per repository, so two clicks never race inside git.
  const locks = new Map<string, Promise<unknown>>()
  function serial<T>(root: string, run: () => Promise<T>): Promise<T> {
    const prev = locks.get(root) ?? Promise.resolve()
    const next = prev.catch(() => undefined).then(run)
    locks.set(root, next.catch(() => undefined))
    return next
  }

  function changed(workspaceId: string): void {
    orca.panels.post('git.stateChanged', { workspaceId })
  }

  const need = (o: Record<string, unknown>, key: string): string => {
    const v = str(o[key])
    if (!v) fail('invalid_params', `${key} is required`)
    return v
  }

  /** Runs one named operation; every handler that changes the repository goes through here. */
  async function runOp(root: string, o: Record<string, unknown>): Promise<ops.OpResult> {
    switch (str(o.op)) {
      case 'checkout':
        return ops.checkout(root, need(o, 'ref'))
      case 'checkoutDetached':
        return ops.checkoutDetached(root, need(o, 'ref'))
      case 'checkoutRemote':
        return ops.checkoutRemote(root, need(o, 'ref'), need(o, 'name'), o.reset === true)
      case 'createBranch':
        return ops.createBranch(root, need(o, 'name'), need(o, 'start'), o.checkout === true)
      case 'renameBranch':
        return ops.renameBranch(root, need(o, 'from'), need(o, 'to'))
      case 'deleteBranch':
        return ops.deleteBranch(root, need(o, 'name'), o.force === true)
      case 'deleteRemoteBranch':
        return ops.deleteRemoteBranch(root, need(o, 'remote'), need(o, 'branch'))
      case 'createTag':
        return ops.createTag(root, need(o, 'name'), need(o, 'target'), str(o.message))
      case 'deleteTag':
        return ops.deleteTag(root, need(o, 'name'))
      case 'reset':
        return ops.reset(root, need(o, 'mode') as ops.ResetMode, need(o, 'target'))
      case 'merge':
        return ops.merge(root, need(o, 'ref'))
      case 'rebase':
        return ops.rebase(root, need(o, 'onto'), str(o.branch))
      case 'cherryPick':
        return ops.cherryPick(root, need(o, 'hash'))
      case 'revert':
        return ops.revert(root, need(o, 'hash'))
      case 'fetch':
        return ops.fetch(root, str(o.remote))
      case 'pull':
        return ops.pull(root, (str(o.mode) as ops.PullMode) ?? 'merge')
      case 'push':
        return ops.push(root, {
          remote: need(o, 'remote'),
          branch: need(o, 'branch'),
          target: str(o.target),
          setUpstream: o.setUpstream === true,
          force: o.force === 'lease' || o.force === 'force' ? o.force : null
        })
      case 'abort':
        return ops.abortOperation(root)
      case 'continue':
        return ops.continueOperation(root, str(o.message))
      case 'resolveSide':
        return ops.resolveWithSide(root, need(o, 'path'), o.side === 'right' ? 'right' : 'left')
      case 'saveResolution':
        if (typeof o.content !== 'string') fail('invalid_params', 'content is required')
        return ops.saveResolution(root, need(o, 'path'), o.content as string)
      default:
        fail('invalid_params', `Unknown operation: ${String(o.op)}`)
    }
  }

  async function op(workspaceId: string | undefined, o: Record<string, unknown>): Promise<ops.OpResult> {
    const repo = await resolveRepo(workspaceId)
    const result = await serial(repo.root, () => runOp(repo.root, o))
    changed(repo.workspaceId)
    return result
  }

  orca.panels.handle('git.op', async (input) => {
    const o = asObject(input)
    return (await op(str(o.workspaceId), o)) as never
  })

  orca.panels.handle('git.operationState', async (input) => {
    const repo = await resolveRepo(str(asObject(input).workspaceId))
    return (await ops.operationState(repo.root)) as never
  })

  orca.panels.handle('git.conflictStages', async (input) => {
    const o = asObject(input)
    const repo = await resolveRepo(str(o.workspaceId))
    return (await ops.conflictStages(repo.root, need(o, 'path'))) as never
  })

  orca.panels.handle('git.pushPreview', async (input) => {
    const o = asObject(input)
    const repo = await resolveRepo(str(o.workspaceId))
    return await ops.pushPreview(repo.root, need(o, 'branch'), need(o, 'remote'), str(o.target))
  })

  // ---------------------------------------------------------------------------- pop-out window
  // ---------------------------------------------------------------- language (pop-out window)
  // Panels read Orca's locale themselves; the pop-out window asks here. `auto` follows the locale
  // Orca's panels last reported (they send it when opening the window), else the system's.
  let systemLocale = Intl.DateTimeFormat().resolvedOptions().locale
  async function language(): Promise<{ setting: string; locale: 'ja' | 'en' }> {
    let setting: unknown = 'ja'
    try {
      setting = await orca.settings.get('language')
    } catch {
      // No settings:own grant: the default.
    }
    const s = normalizeSetting(setting)
    return { setting: s, locale: resolveLocale(s, systemLocale) }
  }

  async function mergeApi(workspaceId: string, method: string, params: Record<string, unknown>): Promise<unknown> {
    const repo = await resolveRepo(workspaceId || undefined)
    switch (method) {
      case 'state':
        return ops.operationState(repo.root)
      case 'stages':
        return ops.conflictStages(repo.root, need(params, 'path'))
      case 'resolveSide':
        return op(repo.workspaceId, { op: 'resolveSide', path: params.path, side: params.side })
      case 'save':
        return op(repo.workspaceId, { op: 'saveResolution', path: params.path, content: params.content })
      case 'continue':
        return op(repo.workspaceId, { op: 'continue', message: params.message })
      case 'abort':
        return op(repo.workspaceId, { op: 'abort' })
      case 'language':
        return language()
      case 'setLanguage': {
        const value = normalizeSetting(params.value)
        await orca.settings.set('language', value)
        return language()
      }
      default:
        fail('invalid_params', `Unknown method: ${method}`)
    }
  }

  orca.panels.handle('git.openMergeWindow', async (input) => {
    const o = asObject(input)
    const repo = await resolveRepo(str(o.workspaceId))
    if (str(o.systemLocale)) systemLocale = str(o.systemLocale) as string
    if (!mergeServer) mergeServer = new MergeServer(mergeApi, (m) => orca.log(m))
    const { port } = await mergeServer.start()
    const url = mergeServer.url(repo.workspaceId, str(o.path), (await language()).locale)
    if (o.open === false) return { url, port, opened: false }
    const { browser } = await openWindow(url)
    return { opened: true, browser, port }
  })

  orca.panels.handle('debug.log', (input) => {
    orca.log(`[view] ${JSON.stringify(input).slice(0, 2000)}`)
    return { ok: true }
  })
}
