// Git operations UI inside Orca: toolbar Fetch / Pull / Push, context menus on branches, tags and
// commits, the dialogs behind them, the operation banner, the conflicts dialog and the in-panel
// 3-way merge window. view.ts owns the log; it hands this module a small host interface.
import { completeLabel, conflictRowsHtml, mergeable, operationName, operationTitle, sideTitle, sidesHtml } from './conflicts-ui'
import type { OpState } from './conflicts-ui'
import { t } from './i18n'
import { icon } from './icons'
import { mountMergeView } from './merge-ui'
import type { MergeFile, MergeViewHandle } from './merge-ui'
import type { Commit, RefInfo, RefsResult } from './types'
import { alertDialog, closeMenu, confirmDialog, esc, modal, showMenu, toast } from './ui-kit'
import type { MenuItem, ModalValues } from './ui-kit'

export type Tracking = { ahead: number; behind: number; upstream: string } | null
export type RepoInfo = RefsResult & { workspaceId: string; tracking: Tracking; remoteNames: string[]; state: OpState }

export type OpsHost = {
  workspaceId(): string | null
  repo(): RepoInfo | null
  request<T>(name: string, input?: Record<string, unknown>, options?: { timeoutMs?: number }): Promise<T>
  /** Reloads refs, commits and the banner after a change. */
  reload(): Promise<void>
  rerenderToolbar(): void
  /** Copies text; `what` is already localized ("ブランチ名"). */
  copy(text: string, what: string): void
  jumpTo(hash: string): void
  /** Orca's UI locale (window.orca.locale), used by the pop-out window for "auto". */
  systemLocale(): string | undefined
}

type OpResult =
  | { ok: true; message: string; state: OpState }
  | { ok: false; kind: 'conflict'; message: string; state: OpState }
  | { ok: false; kind: 'error'; code: string; message: string; stderr: string; state: OpState }

const NETWORK = { timeoutMs: 100_000 }
const NETWORK_OPS = new Set(['fetch', 'pull', 'push', 'deleteRemoteBranch'])
const PULL_MODE_KEY = 'git-log.pullMode'

let host = null as unknown as OpsHost
let busy: string | null = null
/** Files resolved since the operation started (shown with ✓ in the conflicts dialog). */
const resolvedPaths = new Set<string>()
let lastOperation: string | null = null

export function initOps(h: OpsHost): void {
  host = h
}

export function isBusy(): string | null {
  return busy
}

const short = (hash: string) => hash.slice(0, 8)
const errorText = (e: unknown) => (e && typeof e === 'object' && 'message' in e ? String((e as Error).message) : String(e))

function repo(): RepoInfo | null {
  return host ? host.repo() : null
}

function opState(): OpState | null {
  return repo()?.state ?? null
}

/** Why mutating actions are unavailable right now, or null. */
function blocked(): string | null {
  if (busy) return t('op.running', { label: busy })
  const s = opState()
  if (s?.operation) return t('op.finishFirst', { operation: operationName(s) })
  return null
}

function busyReason(): string | null {
  return busy ? t('op.running', { label: busy }) : null
}

function current(): string | null {
  return repo()?.currentBranch ?? null
}

// ------------------------------------------------------------------------------------ runner

type RunText = { done?: string; conflicts?: string }

/** Runs a git.op, refreshes the log and reports the outcome. `label` is the localized action name. */
async function run(o: Record<string, unknown>, label: string, text: RunText = {}): Promise<OpResult | null> {
  if (busy) {
    toast(t('op.stillRunning', { label: busy }), 'error')
    return null
  }
  busy = label
  host.rerenderToolbar()
  let r: OpResult
  try {
    r = await host.request<OpResult>('git.op', { ...o, workspaceId: host.workspaceId() }, NETWORK_OPS.has(String(o.op)) ? NETWORK : undefined)
  } catch (error) {
    busy = null
    host.rerenderToolbar()
    await alertDialog(t('op.failed', { label }), errorText(error))
    return null
  }
  busy = null
  await host.reload()
  // The worker's message is English (it is also used by tests); show a localized one instead.
  if (r.ok) toast(text.done ?? t('op.done', { label }), 'ok')
  else if (r.kind === 'conflict') {
    toast(text.conflicts ?? t('op.conflicts'), 'error')
    void openConflicts()
  } else await reportError(o, r, label)
  return r
}

async function reportError(o: Record<string, unknown>, r: Extract<OpResult, { kind: 'error' }>, label: string): Promise<void> {
  if (o.op === 'deleteBranch' && r.code === 'not_merged' && o.force !== true) {
    const ok = await confirmDialog(t('op.notMergedTitle'), t('op.notMerged', { name: String(o.name) }), {
      confirm: t('op.forceDelete'),
      danger: true
    })
    if (ok) await run({ ...o, force: true }, label)
    return
  }
  if (o.op === 'push' && r.code === 'rejected' && !o.force) {
    const choice = await modal({
      title: t('op.rejectedTitle'),
      icon: 'warn',
      message: t('op.rejected', { branch: String(o.branch) }),
      html: `<pre class="m-pre">${esc(r.message)}</pre>`,
      buttons: [
        { label: t('common.cancel'), value: 'cancel' },
        { label: t('op.rejectedForce'), value: 'force', warn: true },
        { label: t('op.pull'), value: 'pull', primary: true }
      ]
    })
    if (choice?.button === 'pull') await pullDialog()
    if (choice?.button === 'force') await pushDialog(String(o.branch), { force: true })
    return
  }
  const hint = r.code === 'dirty' ? t('op.dirty') : r.code === 'remote' ? t('op.remote') : r.code === 'timeout' ? t('op.timeout') : r.message
  await alertDialog(t('op.failed', { label }), hint, { detail: r.stderr || r.message })
}

// ------------------------------------------------------------------------------------ toolbar

export function toolbarHtml(): string {
  const tr = repo()?.tracking
  const ahead = tr && tr.ahead ? `<span class="ab">↑${tr.ahead}</span>` : ''
  const behind = tr && tr.behind ? `<span class="ab behind">↓${tr.behind}</span>` : ''
  const noRemote = !repo()?.remoteNames.length
  const cls = busy ? ' busy' : ''
  const pullTip = tr ? t('tb.pullFrom', { upstream: tr.upstream }) : t('tb.pull')
  const pushTip = tr ? t('tb.pushTo', { upstream: tr.upstream }) : t('tb.push')
  return (
    `<button class="tb-btn txt${cls}" data-act="git-fetch" title="${esc(t('tb.fetch'))}" ${noRemote ? 'disabled' : ''}>${icon('fetch')}</button>` +
    `<button class="tb-btn txt${cls}" data-act="git-pull" title="${esc(pullTip)}" ${noRemote ? 'disabled' : ''}>${icon('pull')}${behind}</button>` +
    `<button class="tb-btn txt${cls}" data-act="git-push" title="${esc(pushTip)}" ${noRemote ? 'disabled' : ''}>${icon('push')}${ahead}</button>` +
    (busy ? `<span class="spinner" title="${esc(busy)}"></span>` : '')
  )
}

/** Handles toolbar actions owned by this module; returns false for others. */
export function onToolbarAction(act: string): boolean {
  switch (act) {
    case 'git-fetch':
      void run({ op: 'fetch' }, t('run.fetch'))
      return true
    case 'git-pull':
      void pullDialog()
      return true
    case 'git-push': {
      const b = current()
      if (!b) void alertDialog(t('run.push'), t('op.detachedPush'))
      else void pushDialog(b)
      return true
    }
  }
  return false
}

async function pullDialog(): Promise<void> {
  const why = blocked()
  if (why) return alertDialog(t('run.pull'), why)
  const b = current()
  const tr = repo()?.tracking
  if (!b) return alertDialog(t('run.pull'), t('op.detachedPull'))
  if (!tr) return alertDialog(t('run.pull'), t('op.noUpstreamPull', { branch: b }))
  const saved = localStorage.getItem(PULL_MODE_KEY) ?? 'merge'
  const r = await modal({
    title: t('pull.title', { branch: b }),
    icon: 'pull',
    html:
      `<div class="m-summary"><span class="k">${esc(t('pull.from'))}</span><span>${esc(tr.upstream)}</span>` +
      `<span class="k">${esc(t('pull.incoming'))}</span><span>${esc(t('pull.incomingCount', { n: tr.behind }))}</span></div>`,
    fields: [
      {
        kind: 'radio',
        name: 'mode',
        value: saved,
        options: [
          { value: 'merge', label: t('pull.merge'), description: t('pull.mergeDesc') },
          { value: 'rebase', label: t('pull.rebase'), description: t('pull.rebaseDesc') },
          { value: 'ff-only', label: t('pull.ff'), description: t('pull.ffDesc') }
        ]
      }
    ],
    buttons: [
      { label: t('common.cancel'), value: 'cancel' },
      { label: t('pull.button'), value: 'ok', primary: true }
    ]
  })
  if (!r) return
  const mode = String(r.values.mode)
  localStorage.setItem(PULL_MODE_KEY, mode)
  await run({ op: 'pull', mode }, t('run.pull'))
}

async function pushDialog(branch: string, options: { force?: boolean } = {}): Promise<void> {
  const why = blocked()
  if (why) return alertDialog(t('run.push'), why)
  const info = repo()
  const remotes = info?.remoteNames ?? []
  if (!remotes.length) return alertDialog(t('run.push'), t('op.noRemotes'))
  const local = info?.locals.find((l) => l.name === branch)
  const upstream = local?.upstream ?? ''
  const upRemote = remotes.find((r) => upstream.startsWith(`${r}/`)) ?? (remotes.includes('origin') ? 'origin' : remotes[0])
  const upBranch = upstream && upstream.startsWith(`${upRemote}/`) ? upstream.slice(upRemote.length + 1) : branch
  let previewTimer = 0
  let previewSeq = 0
  const r = await modal({
    title: options.force ? t('push.forceTitle', { branch }) : t('push.title', { branch }),
    icon: options.force ? 'warn' : 'push',
    width: 520,
    fields: [
      { kind: 'select', name: 'remote', label: t('push.remote'), value: upRemote, options: remotes.map((x) => ({ value: x, label: x })) },
      { kind: 'text', name: 'target', label: t('push.target'), value: upBranch, mono: true },
      {
        kind: 'checkbox',
        name: 'setUpstream',
        label: t('push.setUpstream'),
        value: !upstream,
        description: upstream ? t('push.tracking', { upstream }) : t('push.noUpstream', { branch })
      },
      {
        kind: 'checkbox',
        name: 'rawForce',
        label: t('push.rawForce'),
        value: false,
        description: t('push.rawForceDesc')
      }
    ],
    buttons: [
      { label: t('common.cancel'), value: 'cancel' },
      { label: t('push.forceButton'), value: 'force', warn: true },
      { label: t('push.button'), value: 'push', primary: !options.force }
    ],
    validate: (v) => (String(v.target ?? '').trim() ? null : t('push.enterTarget')),
    onChange: (v, area) => {
      clearTimeout(previewTimer)
      const seq = ++previewSeq
      previewTimer = window.setTimeout(async () => {
        try {
          const p = await host.request<{ commits: { hash: string; subject: string }[]; remoteExists: boolean }>('git.pushPreview', {
            workspaceId: host.workspaceId(),
            branch,
            remote: String(v.remote),
            target: String(v.target ?? '')
          })
          if (seq !== previewSeq) return
          const n = p.commits.length
          const head = p.remoteExists ? t('push.commitsToPush', { n }) : t('push.newBranch', { remote: String(v.remote), target: String(v.target), n })
          area.innerHTML =
            `<div class="m-label">${esc(head)}${n >= 50 ? ` ${esc(t('push.first50'))}` : ''}</div>` +
            (n
              ? `<div class="m-commits">${p.commits.map((c) => `<div><span class="mono">${esc(c.hash)}</span>${esc(c.subject)}</div>`).join('')}</div>`
              : `<div class="m-desc">${esc(t('push.upToDate'))}</div>`)
        } catch {
          if (seq === previewSeq) area.innerHTML = ''
        }
      }, 150)
    }
  })
  if (!r) return
  const values = r.values
  const base = { op: 'push', branch, remote: String(values.remote), target: String(values.target).trim(), setUpstream: values.setUpstream === true }
  if (r.button === 'push') {
    await run(base, t('run.push'))
    return
  }
  const raw = values.rawForce === true
  const params = { remote: String(values.remote), target: String(values.target), branch }
  const ok = await confirmDialog(
    raw ? t('push.confirmRawTitle') : t('push.confirmLeaseTitle'),
    raw ? t('push.confirmRaw', params) : t('push.confirmLease', params),
    { confirm: raw ? t('push.confirmRawButton') : t('push.confirmLeaseButton'), danger: true }
  )
  if (ok) await run({ ...base, force: raw ? 'force' : 'lease' }, t('run.forcePush'))
}

// ------------------------------------------------------------------------------------ dialogs

const refNameError = (name: string): string | null => {
  const n = name.trim()
  if (!n) return t('ref.enterName')
  if (/\s/.test(n)) return t('ref.noSpaces')
  if (/^-|\.\.|[~^:?*[\\]|@\{|\.lock$|\/$|^\/|\.$/.test(n)) return t('ref.invalid')
  return null
}

async function newBranchDialog(start: string, startLabel: string): Promise<void> {
  const why = blocked()
  const r = await modal({
    title: t('branch.newTitle'),
    icon: 'branch',
    message: t('branch.from', { start: startLabel }),
    fields: [
      { kind: 'text', name: 'name', label: t('branch.name'), placeholder: 'feature/name', mono: true },
      { kind: 'checkbox', name: 'checkout', label: t('branch.checkout'), value: !why, description: why ?? undefined }
    ],
    buttons: [
      { label: t('common.cancel'), value: 'cancel' },
      { label: t('common.create'), value: 'ok', primary: true }
    ],
    validate: (v) => refNameError(String(v.name ?? '')) ?? (v.checkout === true && why ? why : null)
  })
  if (!r) return
  await run({ op: 'createBranch', name: String(r.values.name).trim(), start, checkout: r.values.checkout === true }, t('run.newBranch'))
}

async function newTagDialog(target: string, label: string): Promise<void> {
  const r = await modal({
    title: t('tag.newTitle'),
    icon: 'tag',
    message: t('tag.on', { target: label }),
    fields: [
      { kind: 'text', name: 'name', label: t('tag.name'), placeholder: 'v1.0.0', mono: true },
      { kind: 'textarea', name: 'message', label: t('tag.message'), rows: 3 }
    ],
    buttons: [
      { label: t('common.cancel'), value: 'cancel' },
      { label: t('tag.create'), value: 'ok', primary: true }
    ],
    validate: (v) => refNameError(String(v.name ?? ''))
  })
  if (!r) return
  await run({ op: 'createTag', name: String(r.values.name).trim(), target, message: String(r.values.message ?? '') }, t('run.newTag'))
}

async function renameDialog(from: string): Promise<void> {
  const r = await modal({
    title: t('rename.title', { name: from }),
    icon: 'edit',
    fields: [{ kind: 'text', name: 'to', label: t('rename.newName'), value: from, mono: true }],
    buttons: [
      { label: t('common.cancel'), value: 'cancel' },
      { label: t('rename.button'), value: 'ok', primary: true }
    ],
    validate: (v) => refNameError(String(v.to ?? '')) ?? (String(v.to).trim() === from ? t('rename.different') : null)
  })
  if (!r) return
  await run({ op: 'renameBranch', from, to: String(r.values.to).trim() }, t('run.rename'))
}

async function confirmDetached(action: string): Promise<boolean> {
  if (current()) return true
  return confirmDialog(t('detached.title'), t('detached.body', { action }), { confirm: t('common.continue'), icon: 'warn' })
}

async function checkoutRevision(hash: string): Promise<void> {
  const ok = await confirmDialog(t('checkoutRev.title'), t('checkoutRev.body', { hash: short(hash) }), { confirm: t('checkoutRev.button') })
  if (ok) await run({ op: 'checkoutDetached', ref: hash }, t('run.checkout'))
}

async function checkoutRemoteBranch(ref: RefInfo): Promise<void> {
  const remote = ref.remote ?? ref.name.split('/')[0]
  const branch = ref.name.slice(remote.length + 1)
  const existing = repo()?.locals.find((l) => l.name === branch)
  const label = t('run.checkout')
  if (!existing) {
    await run({ op: 'checkoutRemote', ref: ref.name, name: branch }, label)
    return
  }
  const sameCommit = existing.target === ref.target
  const r = await modal({
    title: t('checkoutRemote.title', { ref: ref.name }),
    icon: 'checkout',
    message: sameCommit
      ? t('checkoutRemote.sameCommit', { branch })
      : t('checkoutRemote.differs', { branch, local: short(existing.target), ref: ref.name, remote: short(ref.target) }),
    fields: [
      {
        kind: 'radio',
        name: 'choice',
        value: 'local',
        options: [
          { value: 'local', label: t('checkoutRemote.local', { branch }), description: t('checkoutRemote.localDesc') },
          {
            value: 'reset',
            label: t('checkoutRemote.reset', { branch, ref: ref.name }),
            description: sameCommit ? t('checkoutRemote.resetSame') : t('checkoutRemote.resetDiff', { branch, ref: ref.name }),
            danger: !sameCommit
          },
          { value: 'new', label: t('checkoutRemote.new'), description: t('checkoutRemote.newDesc', { ref: ref.name }) }
        ]
      },
      { kind: 'text', name: 'name', label: t('checkoutRemote.newName'), value: `${branch}-${remote}`, mono: true }
    ],
    buttons: [
      { label: t('common.cancel'), value: 'cancel' },
      { label: t('checkoutRev.button'), value: 'ok', primary: true }
    ],
    validate: (v) => (v.choice === 'new' ? refNameError(String(v.name ?? '')) : null)
  })
  if (!r) return
  if (r.values.choice === 'local') await run({ op: 'checkout', ref: branch }, label)
  else if (r.values.choice === 'reset') await run({ op: 'checkoutRemote', ref: ref.name, name: branch, reset: true }, label)
  else await run({ op: 'checkoutRemote', ref: ref.name, name: String(r.values.name).trim() }, label)
}

async function resetDialog(hash: string, label: string): Promise<void> {
  const b = current() ?? 'HEAD'
  const r = await modal({
    title: t('reset.title'),
    icon: 'rewind',
    width: 500,
    message: t('reset.body', { branch: b, target: label }),
    fields: [
      {
        kind: 'radio',
        name: 'mode',
        value: 'mixed',
        options: [
          { value: 'soft', label: 'Soft', description: t('reset.softDesc') },
          { value: 'mixed', label: 'Mixed', description: t('reset.mixedDesc') },
          { value: 'hard', label: 'Hard', description: t('reset.hardDesc'), danger: true },
          { value: 'keep', label: 'Keep', description: t('reset.keepDesc') }
        ]
      }
    ],
    buttons: [
      { label: t('common.cancel'), value: 'cancel' },
      { label: t('reset.button'), value: 'ok', primary: true }
    ]
  })
  if (!r) return
  const mode = String(r.values.mode)
  if (mode === 'hard') {
    const ok = await confirmDialog(t('reset.hardTitle'), t('reset.hardConfirm', { branch: b, target: label }), {
      confirm: t('reset.hardButton'),
      danger: true
    })
    if (!ok) return
  }
  await run({ op: 'reset', mode, target: hash }, t('run.reset'))
}

async function mergeInto(ref: string): Promise<void> {
  if (!(await confirmDetached(t('detached.merging')))) return
  await run({ op: 'merge', ref }, t('run.merge'))
}

async function rebaseOnto(onto: string, label: string): Promise<void> {
  if (!(await confirmDetached(t('detached.rebasing')))) return
  const ok = await confirmDialog(t('rebase.title'), t('rebase.confirm', { branch: current() ?? 'HEAD', onto: label }), {
    confirm: t('rebase.button')
  })
  if (ok) await run({ op: 'rebase', onto }, t('run.rebase'))
}

// ------------------------------------------------------------------------------------ menus

function findRef(full: string): { ref: RefInfo; kind: 'local' | 'remote' | 'tag' } | null {
  const info = repo()
  if (!info) return null
  const local = info.locals.find((r) => r.full === full)
  if (local) return { ref: local, kind: 'local' }
  const remote = info.remotes.find((r) => r.full === full)
  if (remote) return { ref: remote, kind: 'remote' }
  const tag = info.tags.find((r) => r.full === full)
  if (tag) return { ref: tag, kind: 'tag' }
  return null
}

/** Context menu for a branch or tag (tree node or commit badge). */
export function refMenu(x: number, y: number, full: string, options: { focusFirst?: boolean } = {}): void {
  const found = findRef(full)
  if (!found) return
  const { ref, kind } = found
  const why = blocked()
  const cur = current() ?? 'HEAD'
  const noRemotes = !repo()?.remoteNames.length && t('op.noRemotes')
  const items: MenuItem[] = []
  const mergeItem = (src: string, label: string): MenuItem => ({
    label: t('menu.mergeInto', { src, dst: cur }),
    icon: 'merge',
    disabled: why,
    run: () => void mergeInto(label)
  })
  const rebaseItem = (onto: string): MenuItem => ({
    label: t('menu.rebaseOnto', { cur, onto }),
    icon: 'rebase',
    disabled: why,
    run: () => void rebaseOnto(onto, `'${onto}'`)
  })
  if (kind === 'local') {
    const isCurrent = ref.name === current()
    const pushItem: MenuItem = {
      label: t('menu.push'),
      icon: 'push',
      hint: ref.upstream ? `→ ${ref.upstream}` : undefined,
      disabled: why || noRemotes,
      run: () => void pushDialog(ref.name)
    }
    const newBranch: MenuItem = { label: t('menu.newBranchFrom', { name: ref.name }), icon: 'plus', run: () => void newBranchDialog(ref.name, `'${ref.name}'`) }
    const newTag: MenuItem = { label: t('menu.newTag'), icon: 'tag', run: () => void newTagDialog(ref.target, `'${ref.name}' (${short(ref.target)})`) }
    const rename: MenuItem = { label: t('menu.rename'), icon: 'edit', disabled: why, run: () => void renameDialog(ref.name) }
    if (isCurrent) {
      items.push(
        newBranch,
        newTag,
        { sep: true },
        { label: t('menu.fetchAll'), icon: 'fetch', disabled: busyReason() ?? noRemotes, run: () => void run({ op: 'fetch' }, t('run.fetch')) },
        { label: t('menu.pullInto', { name: ref.name }), icon: 'pull', disabled: why || (!ref.upstream && t('op.noUpstream')), run: () => void pullDialog() },
        pushItem,
        { sep: true },
        rename,
        { label: t('menu.deleteBranch', { name: ref.name }), icon: 'trash', danger: true, disabled: t('menu.deleteCurrent') }
      )
    } else {
      items.push(
        { label: t('menu.checkoutName', { name: ref.name }), icon: 'checkout', disabled: why, run: () => void run({ op: 'checkout', ref: ref.name }, t('run.checkout')) },
        newBranch,
        newTag,
        { sep: true },
        mergeItem(ref.name, ref.name),
        rebaseItem(ref.name),
        { sep: true },
        pushItem,
        { sep: true },
        rename,
        {
          label: t('menu.deleteBranch', { name: ref.name }),
          icon: 'trash',
          danger: true,
          disabled: why,
          run: async () => {
            const ok = await confirmDialog(t('deleteBranch.title'), t('deleteBranch.confirm', { name: ref.name }), { confirm: t('common.delete'), danger: true })
            if (ok) await run({ op: 'deleteBranch', name: ref.name }, t('run.deleteBranch'))
          }
        }
      )
    }
    items.push({ sep: true }, { label: t('menu.copyBranch'), icon: 'copy', run: () => host.copy(ref.name, t('what.branchName')) })
  } else if (kind === 'remote') {
    const remote = ref.remote ?? ref.name.split('/')[0]
    const branch = ref.name.slice(remote.length + 1)
    const isHeadAlias = branch === 'HEAD'
    items.push(
      { label: t('menu.checkoutRemote'), icon: 'checkout', disabled: why || (isHeadAlias && t('op.symbolicRef')), run: () => void checkoutRemoteBranch(ref) },
      { label: t('menu.newBranchFrom', { name: ref.name }), icon: 'plus', run: () => void newBranchDialog(ref.name, `'${ref.name}'`) },
      { sep: true },
      mergeItem(ref.name, ref.name),
      rebaseItem(ref.name),
      { sep: true },
      { label: t('menu.fetchRemote', { remote }), icon: 'fetch', disabled: busyReason(), run: () => void run({ op: 'fetch', remote }, t('run.fetch')) },
      {
        label: t('menu.deleteRemote', { name: ref.name }),
        icon: 'trash',
        danger: true,
        disabled: busyReason() ?? (isHeadAlias ? t('op.symbolicRef') : null),
        run: async () => {
          const ok = await confirmDialog(t('deleteRemote.title'), t('deleteRemote.confirm', { remote, branch }), {
            confirm: t('deleteRemote.button'),
            danger: true
          })
          if (ok) await run({ op: 'deleteRemoteBranch', remote, branch }, t('run.deleteRemote'))
        }
      },
      { sep: true },
      { label: t('menu.copyBranch'), icon: 'copy', run: () => host.copy(ref.name, t('what.branchName')) }
    )
  } else {
    items.push(
      { label: t('menu.checkoutTag'), icon: 'checkout', hint: t('menu.detachedHint'), disabled: why, run: () => void checkoutRevision(ref.target) },
      { label: t('menu.newBranchFrom', { name: ref.name }), icon: 'plus', run: () => void newBranchDialog(ref.name, `'${ref.name}'`) },
      mergeItem(ref.name, ref.name),
      { sep: true },
      {
        label: t('menu.deleteTag', { name: ref.name }),
        icon: 'trash',
        danger: true,
        disabled: busyReason(),
        run: async () => {
          const ok = await confirmDialog(t('deleteTag.title'), t('deleteTag.confirm', { name: ref.name }), { confirm: t('common.delete'), danger: true })
          if (ok) await run({ op: 'deleteTag', name: ref.name }, t('run.deleteTag'))
        }
      },
      { sep: true },
      { label: t('menu.copyTag'), icon: 'copy', run: () => host.copy(ref.name, t('what.tagName')) }
    )
  }
  showMenu(x, y, items, options)
}

/** Context menu for a commit row. */
export function commitMenu(x: number, y: number, c: Commit, options: { focusFirst?: boolean } = {}): void {
  const why = blocked()
  const branch = current()
  const cur = branch ?? 'HEAD'
  const isMerge = c.parents.length > 1
  const head = repo()?.head
  // Prefer a branch name for merge / rebase, as JetBrains does when the commit has one.
  const branchRef = c.refs.find((r) => r.kind === 'local' && r.name !== branch) ?? c.refs.find((r) => r.kind === 'remote' && !r.name.endsWith('/HEAD'))
  const target = branchRef?.name ?? c.hash
  const targetName = branchRef ? branchRef.name : short(c.hash)
  const isHead = c.hash === head
  const headReason = isHead ? t('menu.isHead') : null
  const items: MenuItem[] = [
    {
      label: t('menu.checkoutRevision'),
      icon: 'checkout',
      disabled: why || (isHead && !branch ? t('menu.alreadyHead') : null),
      run: () => void checkoutRevision(c.hash)
    },
    { label: t('menu.newBranchHere'), icon: 'plus', run: () => void newBranchDialog(c.hash, `${short(c.hash)} ${c.subject}`) },
    { label: t('menu.newTag'), icon: 'tag', run: () => void newTagDialog(c.hash, `${short(c.hash)} ${c.subject}`) },
    { sep: true },
    {
      label: t('menu.cherryPick'),
      icon: 'cherry',
      disabled: why || headReason || (isMerge ? t('menu.noMergeCherry') : null),
      run: async () => {
        if (await confirmDetached(t('detached.cherryPicking'))) await run({ op: 'cherryPick', hash: c.hash }, t('run.cherryPick'))
      }
    },
    {
      label: t('menu.revert'),
      icon: 'revert',
      disabled: why || (isMerge ? t('menu.noMergeRevert') : null),
      run: async () => {
        const ok = await confirmDialog(t('revert.title'), t('revert.confirm', { hash: short(c.hash), subject: c.subject, branch: cur }), { confirm: t('revert.button') })
        if (ok) await run({ op: 'revert', hash: c.hash }, t('run.revert'))
      }
    },
    { sep: true },
    { label: t('menu.mergeInto', { src: targetName, dst: cur }), icon: 'merge', disabled: why || headReason, run: () => void mergeInto(target) },
    {
      label: t('menu.rebaseOnto', { cur, onto: targetName }),
      icon: 'rebase',
      disabled: why || headReason,
      run: () => void rebaseOnto(target, branchRef ? `'${targetName}'` : targetName)
    },
    { label: t('menu.resetHere', { branch: cur }), icon: 'rewind', disabled: why, run: () => void resetDialog(c.hash, `${short(c.hash)} "${c.subject}"`) },
    { sep: true },
    { label: t('menu.copyRevision'), icon: 'copy', run: () => host.copy(c.hash, t('what.revision')) },
    { label: t('menu.copyShort'), icon: 'copy', run: () => host.copy(c.short || short(c.hash), t('what.shortHash')) },
    { label: t('menu.copySubject'), icon: 'copy', run: () => host.copy(c.subject, t('what.subject')) }
  ]
  showMenu(x, y, items, options)
}

// ------------------------------------------------------------------------------------ banner

export function renderBanner(el: HTMLElement): void {
  const s = opState()
  if (!s?.operation) {
    if (lastOperation) resolvedPaths.clear()
    lastOperation = null
    el.hidden = true
    el.innerHTML = ''
    return
  }
  lastOperation = s.operation
  const n = s.conflicts.length
  el.hidden = false
  el.classList.toggle('done', n === 0)
  el.innerHTML =
    (n ? icon('warn', 'ob-ic') : icon('check', 'ob-ic')) +
    `<span class="ob-text"><b>${esc(operationTitle(s))}</b> ${esc(n ? t('state.unresolved', { n }) : t('state.allResolved'))}</span>` +
    (n ? `<button class="btn primary" data-ob="resolve">${esc(t('banner.resolve'))}</button>` : '') +
    `<button class="btn" data-ob="popout" title="${esc(t('banner.popoutTip'))}">${esc(t('banner.popout'))}</button>` +
    `<button class="btn ${n ? '' : 'primary'}" data-ob="complete" ${n ? `disabled title="${esc(t('banner.resolveFirst'))}"` : ''}>${esc(completeLabel(s))}</button>` +
    `<button class="btn danger" data-ob="abort">${esc(t('banner.abort'))}</button>`
}

export function onBannerClick(e: MouseEvent): void {
  const b = (e.target as HTMLElement).closest('button[data-ob]') as HTMLButtonElement | null
  if (!b || b.disabled) return
  switch (b.dataset.ob) {
    case 'resolve':
      void openConflicts()
      break
    case 'popout':
      void popout(opState()?.conflicts.find((c) => mergeable(c.code))?.path)
      break
    case 'complete':
      void completeOperation()
      break
    case 'abort':
      void abortOperation()
      break
  }
}

async function abortOperation(): Promise<boolean> {
  const s = opState()
  if (!s?.operation) return false
  const ok = await confirmDialog(t('abort.title'), t('abort.confirm', { title: operationTitle(s) }), {
    confirm: t('abort.button', { operation: operationName(s) }),
    danger: true
  })
  if (!ok) return false
  const r = await run({ op: 'abort' }, t('run.abort'), { done: t('abort.done') })
  if (r?.ok) resolvedPaths.clear()
  return !!r?.ok
}

async function completeOperation(): Promise<void> {
  const s = opState()
  if (!s?.operation) return
  let message: string | undefined
  if (s.operation === 'merge') {
    const r = await modal({
      title: t('complete.messageTitle'),
      icon: 'merge',
      width: 560,
      fields: [{ kind: 'textarea', name: 'message', label: t('complete.message'), value: s.message, rows: 8, mono: true }],
      buttons: [
        { label: t('common.cancel'), value: 'cancel' },
        { label: t('complete.commit'), value: 'ok', primary: true }
      ],
      validate: (v: ModalValues) => (String(v.message ?? '').trim() ? null : t('complete.emptyMessage'))
    })
    if (!r) return
    message = String(r.values.message)
  }
  resolvedPaths.clear()
  // run() opens the conflicts dialog again when the next rebase step stops on conflicts.
  await run(message === undefined ? { op: 'continue' } : { op: 'continue', message }, completeLabel(s), {
    done: t('complete.done'),
    conflicts: t('complete.nextConflicts')
  })
}

async function popout(path?: string): Promise<void> {
  try {
    const r = await host.request<{ opened: boolean; browser?: string }>('git.openMergeWindow', {
      workspaceId: host.workspaceId(),
      path: path ?? '',
      systemLocale: host.systemLocale() ?? navigator.language
    })
    toast(
      r.opened ? (r.browser ? t('conflicts.popoutOpenedIn', { browser: r.browser }) : t('conflicts.popoutOpened')) : t('conflicts.popoutReady'),
      'ok'
    )
  } catch (error) {
    await alertDialog(t('conflicts.popoutFailed'), errorText(error))
  }
}

// ------------------------------------------------------------------------------------ conflicts dialog

let dialogEl: HTMLElement | null = null

async function freshState(): Promise<OpState | null> {
  try {
    return await host.request<OpState>('git.operationState', { workspaceId: host.workspaceId() })
  } catch {
    return opState()
  }
}

export async function openConflicts(): Promise<void> {
  closeMenu()
  const s = await freshState()
  if (!s?.operation) {
    closeConflicts()
    return
  }
  if (!dialogEl) {
    dialogEl = document.createElement('div')
    dialogEl.className = 'modal-backdrop'
    dialogEl.innerHTML = `<div class="modal wide" role="dialog" aria-modal="true"></div>`
    document.body.append(dialogEl)
    dialogEl.addEventListener('click', onDialogClick)
    dialogEl.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        closeConflicts()
      }
    })
  }
  renderConflicts(s)
}

/** Re-renders the dialog if it is open (state or language changes from elsewhere). */
export function refreshConflicts(): void {
  if (!dialogEl) return
  const s = opState()
  if (!s?.operation) closeConflicts()
  else renderConflicts(s)
}

function closeConflicts(): void {
  dialogEl?.remove()
  dialogEl = null
}

function renderConflicts(s: OpState): void {
  if (!dialogEl) return
  const box = dialogEl.firstElementChild as HTMLElement
  const n = s.conflicts.length
  box.innerHTML =
    `<div class="m-head">${icon(n ? 'conflict' : 'check', 'm-ic')}<span class="m-title">${esc(t('conflicts.title', { title: operationTitle(s) }))}</span></div>` +
    `<div class="m-body">${sidesHtml(s)}` +
    `<div class="m-label">${esc(n ? t('conflicts.files', { n }) : t('conflicts.allResolved'))}</div>` +
    `<div class="cf-list">${conflictRowsHtml(s, resolvedPaths)}</div></div>` +
    `<div class="m-foot"><button class="btn danger" data-cf="abort">${esc(t('banner.abort'))}</button><span class="mg-grow"></span>` +
    `<button class="btn" data-cf="close">${esc(t('common.close'))}</button>` +
    `<button class="btn primary" data-cf="complete" ${n ? `disabled title="${esc(t('banner.resolveFirst'))}"` : ''}>${esc(completeLabel(s))}</button></div>`
  ;(box.querySelector('.btn.primary:not([disabled])') as HTMLElement | null)?.focus()
}

async function onDialogClick(e: MouseEvent): Promise<void> {
  if (e.target === dialogEl) return closeConflicts()
  const b = (e.target as HTMLElement).closest('button') as HTMLButtonElement | null
  if (!b || b.disabled) return
  const path = b.closest<HTMLElement>('.cf-row')?.dataset.path
  const act = b.dataset.act
  if (b.dataset.cf === 'close') return closeConflicts()
  if (b.dataset.cf === 'abort') {
    if (await abortOperation()) closeConflicts()
    return
  }
  if (b.dataset.cf === 'complete') {
    closeConflicts()
    return completeOperation()
  }
  if (!path) return
  if (act === 'left' || act === 'right') {
    b.disabled = true
    const r = await run({ op: 'resolveSide', path, side: act }, act === 'left' ? t('run.acceptYours') : t('run.acceptTheirs'), {
      done: t('conflicts.resolvedToast', { path })
    })
    if (r?.ok) resolvedPaths.add(path)
    const s = await freshState()
    if (s?.operation) renderConflicts(s)
    else closeConflicts()
    return
  }
  if (act === 'merge') {
    closeConflicts()
    return openMerge(path)
  }
  if (act === 'popout') return popout(path)
}

// ------------------------------------------------------------------------------------ merge window

let mergeView: MergeViewHandle | null = null
let overlay: HTMLElement | null = null

function closeMerge(): void {
  mergeView?.destroy()
  mergeView = null
  overlay?.remove()
  overlay = null
}

export async function openMerge(path: string): Promise<void> {
  let file: MergeFile
  try {
    file = await host.request<MergeFile>('git.conflictStages', { workspaceId: host.workspaceId(), path })
  } catch (error) {
    await alertDialog(t('conflicts.loadFailed'), errorText(error))
    return
  }
  if (file.binary) {
    await alertDialog(t('conflicts.binaryTitle'), t('conflicts.binary', { path }))
    return openConflicts()
  }
  closeMerge()
  overlay = document.createElement('div')
  overlay.className = 'merge-overlay'
  document.body.append(overlay)
  const s = opState()
  const files = (s?.conflicts ?? []).filter((c) => mergeable(c.code)).map((c) => ({ path: c.path, resolved: false }))
  mergeView = mountMergeView(overlay, {
    file,
    files,
    narrow: document.documentElement.clientWidth < 820,
    sideLabels: () => {
      const st = opState()
      return st?.operation ? { left: sideTitle(st, 'left'), right: sideTitle(st, 'right') } : { left: file.leftLabel, right: file.rightLabel }
    },
    onPopout: () => {
      closeMerge()
      void popout(path)
    },
    onApply: async (text) => {
      const r = await run({ op: 'saveResolution', path, content: text }, t('run.apply'), { done: t('conflicts.resolvedToast', { path }) })
      if (!r?.ok) return
      resolvedPaths.add(path)
      closeMerge()
      const next = await freshState()
      const nextFile = next?.conflicts.find((c) => mergeable(c.code))
      if (nextFile) return openMerge(nextFile.path)
      if (next?.operation && next.conflicts.length === 0) {
        const done = await confirmDialog(t('conflicts.allDoneTitle'), t('conflicts.allDone', { title: operationTitle(next), action: completeLabel(next) }), {
          confirm: completeLabel(next),
          icon: 'check'
        })
        if (done) return completeOperation()
      }
      return openConflicts()
    },
    onCancel: () => {
      closeMerge()
      void openConflicts()
    },
    onSwitchFile: (p) => void openMerge(p)
  })
}
