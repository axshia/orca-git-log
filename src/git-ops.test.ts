// Git operations against real temporary repositories, including full conflict lifecycles.
import { assert, test } from 'orca/testing'
import { execFileSync } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeRepo } from '../test/fixture'
import * as ops from './git-ops'
import { MergeSession } from './merge3'

function setup() {
  const repo = makeRepo()
  const { dir, git } = repo
  const write = (name: string, text: string) => writeFileSync(join(dir, name), text)
  const commit = (msg: string) => {
    git('add', '-A')
    git('commit', '-q', '-m', msg)
    return git('rev-parse', 'HEAD').trim()
  }
  return { ...repo, write, commit, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

const LINES = (n: number, edit: Record<number, string> = {}) =>
  Array.from({ length: n }, (_, i) => edit[i + 1] ?? `line ${i + 1}`).join('\n') + '\n'

test('branches: create, checkout, rename, delete (unmerged refused, then forced)', async () => {
  const r = setup()
  try {
    r.write('a.txt', 'a\n')
    r.commit('init')
    assert.ok((await ops.createBranch(r.dir, 'feat/x', 'main', false)).ok)
    await assert.rejects(ops.createBranch(r.dir, 'bad..name', 'main', false))
    await assert.rejects(ops.createBranch(r.dir, '--force', 'main', false))
    const co = await ops.checkout(r.dir, 'feat/x')
    assert.ok(co.ok)
    assert.equal(co.state.branch, 'feat/x')
    r.write('b.txt', 'b\n')
    r.commit('feat work')
    assert.ok((await ops.checkout(r.dir, 'main')).ok)
    assert.ok((await ops.renameBranch(r.dir, 'feat/x', 'feat/y')).ok)
    const refused = await ops.deleteBranch(r.dir, 'feat/y')
    assert.equal(refused.ok, false)
    assert.equal(!refused.ok && refused.kind === 'error' && refused.code, 'not_merged')
    assert.ok((await ops.deleteBranch(r.dir, 'feat/y', true)).ok)
    assert.equal(r.git('branch', '--list', 'feat/*').trim(), '')
    const made = await ops.createBranch(r.dir, 'topic', 'HEAD', true)
    assert.ok(made.ok)
    assert.equal(made.state.branch, 'topic')
  } finally {
    r.cleanup()
  }
})

test('dirty checkout is reported as an error with code "dirty"', async () => {
  const r = setup()
  try {
    r.write('a.txt', 'a\n')
    r.commit('init')
    r.git('checkout', '-q', '-b', 'other')
    r.write('a.txt', 'other\n')
    r.commit('other')
    r.git('checkout', '-q', 'main')
    r.write('a.txt', 'local edit\n')
    const res = await ops.checkout(r.dir, 'other')
    assert.equal(res.ok, false)
    assert.equal(!res.ok && res.kind === 'error' && res.code, 'dirty')
  } finally {
    r.cleanup()
  }
})

test('tags: lightweight and annotated create, delete', async () => {
  const r = setup()
  try {
    r.write('a.txt', 'a\n')
    const head = r.commit('init')
    assert.ok((await ops.createTag(r.dir, 'v1', head)).ok)
    assert.ok((await ops.createTag(r.dir, 'v2', head, 'release two')).ok)
    assert.equal(r.git('cat-file', '-t', 'v2').trim(), 'tag')
    assert.equal(r.git('cat-file', '-t', 'v1').trim(), 'commit')
    await assert.rejects(ops.createTag(r.dir, 'bad tag', head))
    assert.ok((await ops.deleteTag(r.dir, 'v1')).ok)
    assert.equal(r.git('tag').trim(), 'v2')
  } finally {
    r.cleanup()
  }
})

test('reset: soft, mixed, hard and keep', async () => {
  const r = setup()
  try {
    r.write('a.txt', 'one\n')
    const c1 = r.commit('c1')
    r.write('a.txt', 'two\n')
    const c2 = r.commit('c2')

    assert.ok((await ops.reset(r.dir, 'soft', c1)).ok)
    assert.equal(r.git('status', '--porcelain').trim(), 'M  a.txt', 'soft: staged')
    r.git('reset', '-q', '--hard', c2)

    assert.ok((await ops.reset(r.dir, 'mixed', c1)).ok)
    assert.equal(r.git('status', '--porcelain').trim(), 'M a.txt', 'mixed: unstaged')
    r.git('reset', '-q', '--hard', c2)

    assert.ok((await ops.reset(r.dir, 'hard', c1)).ok)
    assert.equal(readFileSync(join(r.dir, 'a.txt'), 'utf8'), 'one\n')
    r.git('reset', '-q', '--hard', c2)

    r.write('b.txt', 'untracked keep\n')
    r.git('add', 'b.txt')
    assert.ok((await ops.reset(r.dir, 'keep', c1)).ok)
    assert.equal(readFileSync(join(r.dir, 'a.txt'), 'utf8'), 'one\n')
    assert.equal(readFileSync(join(r.dir, 'b.txt'), 'utf8'), 'untracked keep\n', 'keep: local change survives')
    await assert.rejects(ops.reset(r.dir, 'bogus' as ops.ResetMode, c1))
  } finally {
    r.cleanup()
  }
})

test('cherry-pick and revert: clean, then conflicting with abort', async () => {
  const r = setup()
  try {
    r.write('a.txt', LINES(5))
    r.commit('base')
    r.git('checkout', '-q', '-b', 'side')
    r.write('b.txt', 'side file\n')
    const clean = r.commit('add b')
    r.write('a.txt', LINES(5, { 3: 'side 3' }))
    const clash = r.commit('side edits 3')
    r.git('checkout', '-q', 'main')
    r.write('a.txt', LINES(5, { 3: 'main 3' }))
    r.commit('main edits 3')

    const picked = await ops.cherryPick(r.dir, clean)
    assert.ok(picked.ok)
    assert.equal(r.git('log', '-1', '--format=%s').trim(), 'add b')

    const conflict = await ops.cherryPick(r.dir, clash)
    assert.equal(conflict.ok, false)
    assert.equal(!conflict.ok && conflict.kind, 'conflict')
    assert.equal(conflict.state.operation, 'cherry-pick')
    assert.deepEqual(conflict.state.conflicts.map((c) => [c.code, c.path]), [['UU', 'a.txt']])
    assert.ok((await ops.abortOperation(r.dir)).ok)
    assert.equal((await ops.operationState(r.dir)).operation, null)

    const reverted = await ops.revert(r.dir, clean)
    assert.ok(reverted.ok)
    assert.match(r.git('log', '-1', '--format=%s').trim(), /^Revert "add b"/)

    // Reverting "main edits 3" after a later edit of line 3 conflicts.
    const mainEdit = r.git('log', '-1', '--format=%H', '--grep=main edits 3').trim()
    r.write('a.txt', LINES(5, { 3: 'later 3' }))
    r.commit('later 3')
    const rv = await ops.revert(r.dir, mainEdit)
    assert.equal(!rv.ok && rv.kind, 'conflict')
    assert.equal(rv.state.operation, 'revert')
    assert.ok((await ops.resolveWithSide(r.dir, 'a.txt', 'left')).ok)
    const done = await ops.continueOperation(r.dir)
    assert.ok(done.ok, !done.ok ? done.message : '')
    assert.equal(done.state.operation, null)
  } finally {
    r.cleanup()
  }
})

test('merge conflict lifecycle: conflict -> stages -> merge3 -> save -> complete', async () => {
  const r = setup()
  try {
    r.write('a.txt', LINES(9))
    r.write('keep.txt', 'k\n')
    r.commit('base')
    r.git('checkout', '-q', '-b', 'feat/foo')
    r.write('a.txt', LINES(9, { 2: 'feat 2', 5: 'feat 5' }))
    r.commit('feat')
    r.git('checkout', '-q', 'main')
    r.write('a.txt', LINES(9, { 5: 'main 5', 8: 'main 8' }))
    r.commit('main')

    const res = await ops.merge(r.dir, 'feat/foo')
    assert.equal(res.ok, false)
    assert.equal(!res.ok && res.kind, 'conflict')
    const st = res.state
    assert.equal(st.operation, 'merge')
    assert.equal(st.branch, 'main')
    assert.equal(st.incoming, 'feat/foo')
    assert.deepEqual(st.conflicts.map((c) => [c.code, c.path, c.label]), [['UU', 'a.txt', 'Both modified']])
    assert.equal(st.sides.left.stage, 2)
    assert.equal(st.sides.left.label, 'Yours (main)')
    assert.equal(st.sides.right.label, 'Theirs (feat/foo)')

    const stages = await ops.conflictStages(r.dir, 'a.txt')
    assert.equal(stages.base, LINES(9))
    assert.equal(stages.left, LINES(9, { 5: 'main 5', 8: 'main 8' }))
    assert.equal(stages.right, LINES(9, { 2: 'feat 2', 5: 'feat 5' }))
    assert.match(stages.working ?? '', /<<<<<<< /)

    const session = new MergeSession(stages.base!, stages.left!, stages.right!)
    assert.deepEqual(session.counts(), { conflicts: 1, nonConflicting: 2, resolved: false })
    session.applyNonConflicting()
    const conflict = session.views().find((c) => c.kind === 'conflict')!
    session.accept(conflict.index, 'left')
    session.accept(conflict.index, 'right')
    assert.ok(session.counts().resolved)
    const merged = session.resultText()
    assert.equal(merged, LINES(10, { 2: 'feat 2', 5: 'main 5', 6: 'feat 5', 7: 'line 6', 8: 'line 7', 9: 'main 8', 10: 'line 9' }))

    const saved = await ops.saveResolution(r.dir, 'a.txt', merged)
    assert.ok(saved.ok)
    assert.equal(saved.state.conflicts.length, 0)
    await assert.rejects(ops.saveResolution(r.dir, '../escape.txt', 'x'))

    const done = await ops.continueOperation(r.dir, "Merge branch 'feat/foo' (resolved)")
    assert.ok(done.ok, !done.ok ? done.message : '')
    assert.equal(done.state.operation, null)
    const parents = r.git('log', '-1', '--format=%P').trim().split(' ')
    assert.equal(parents.length, 2, 'merge commit has two parents')
    assert.equal(r.git('log', '-1', '--format=%s').trim(), "Merge branch 'feat/foo' (resolved)")
    assert.equal(readFileSync(join(r.dir, 'a.txt'), 'utf8'), merged)
  } finally {
    r.cleanup()
  }
})

test('rebase conflict lifecycle: stages are swapped, Left stays Yours', async () => {
  const r = setup()
  try {
    r.write('a.txt', LINES(5))
    r.commit('base')
    r.git('checkout', '-q', '-b', 'feat/foo')
    r.write('a.txt', LINES(5, { 3: 'mine 3' }))
    const mine = r.commit('mine')
    r.write('c.txt', 'second\n')
    r.commit('second feat commit')
    r.git('checkout', '-q', 'main')
    r.write('a.txt', LINES(5, { 3: 'upstream 3' }))
    r.commit('upstream')
    r.git('checkout', '-q', 'feat/foo')

    const res = await ops.rebase(r.dir, 'main')
    assert.equal(!res.ok && res.kind, 'conflict')
    const st = res.state
    assert.equal(st.operation, 'rebase')
    assert.equal(st.branch, 'feat/foo')
    assert.equal(st.incoming, 'main')
    assert.deepEqual(st.step, { current: 1, total: 2 })
    // :3: is the replayed commit (yours), :2: the target (theirs).
    assert.equal(st.sides.left.stage, 3)
    assert.equal(st.sides.right.stage, 2)
    assert.match(st.sides.left.label, new RegExp(`^Yours \\(feat/foo @ ${mine.slice(0, 8)}\\)$`))
    assert.match(st.sides.right.label, /^Theirs \(main/)

    const stages = await ops.conflictStages(r.dir, 'a.txt')
    assert.equal(stages.left, LINES(5, { 3: 'mine 3' }), 'left shows your replayed commit')
    assert.equal(stages.right, LINES(5, { 3: 'upstream 3' }), 'right shows the rebase target')

    // Accept Left really writes what Left shows.
    assert.ok((await ops.resolveWithSide(r.dir, 'a.txt', 'left')).ok)
    assert.equal(readFileSync(join(r.dir, 'a.txt'), 'utf8'), LINES(5, { 3: 'mine 3' }))

    const done = await ops.continueOperation(r.dir)
    assert.ok(done.ok, !done.ok ? done.message : '')
    assert.equal(done.state.operation, null)
    assert.equal(done.state.branch, 'feat/foo')
    const subjects = r.git('log', '--format=%s', 'main..feat/foo').trim().split('\n')
    assert.deepEqual(subjects, ['second feat commit', 'mine'])
    assert.equal(r.git('merge-base', '--is-ancestor', 'main', 'feat/foo'), '', 'feat/foo now sits on main')
  } finally {
    r.cleanup()
  }
})

test('deletion conflicts: Accept the deleting side removes the file', async () => {
  const r = setup()
  try {
    r.write('a.txt', LINES(3))
    r.commit('base')
    r.git('checkout', '-q', '-b', 'del')
    r.git('rm', '-q', 'a.txt')
    r.commit('delete a')
    r.git('checkout', '-q', 'main')
    r.write('a.txt', LINES(3, { 2: 'edited' }))
    r.commit('edit a')
    const res = await ops.merge(r.dir, 'del')
    assert.equal(!res.ok && res.kind, 'conflict')
    assert.deepEqual(res.state.conflicts.map((c) => c.code), ['UD'])
    const stages = await ops.conflictStages(r.dir, 'a.txt')
    assert.equal(stages.right, null, 'theirs deleted it')
    assert.ok((await ops.resolveWithSide(r.dir, 'a.txt', 'right')).ok)
    const state = await ops.operationState(r.dir)
    assert.equal(state.conflicts.length, 0)
    assert.throws(() => readFileSync(join(r.dir, 'a.txt')))
    assert.ok((await ops.continueOperation(r.dir)).ok)
  } finally {
    r.cleanup()
  }
})

test('push, pull, fetch and remote branch delete against a local bare remote', async () => {
  const r = setup()
  const bare = r.dir + '-remote.git'
  try {
    execFileSync('git', ['init', '-q', '--bare', bare])
    r.write('a.txt', 'a\n')
    r.commit('init')
    r.git('remote', 'add', 'origin', bare)
    const pushed = await ops.push(r.dir, { remote: 'origin', branch: 'main', setUpstream: true })
    assert.ok(pushed.ok, !pushed.ok ? pushed.message : '')
    assert.deepEqual(await ops.aheadBehind(r.dir), { ahead: 0, behind: 0, upstream: 'origin/main' })
    r.write('a.txt', 'b\n')
    r.commit('second')
    assert.deepEqual(await ops.aheadBehind(r.dir), { ahead: 1, behind: 0, upstream: 'origin/main' })
    const preview = await ops.pushPreview(r.dir, 'main', 'origin')
    assert.equal(preview.remoteExists, true)
    assert.deepEqual(preview.commits.map((c) => c.subject), ['second'])
    assert.ok((await ops.push(r.dir, { remote: 'origin', branch: 'main' })).ok)

    // Rewrite history: a plain push is rejected, force-with-lease goes through.
    r.git('commit', '-q', '--amend', '-m', 'second (amended)')
    const rejected = await ops.push(r.dir, { remote: 'origin', branch: 'main' })
    assert.equal(!rejected.ok && rejected.kind === 'error' && rejected.code, 'rejected')
    assert.ok((await ops.push(r.dir, { remote: 'origin', branch: 'main', force: 'lease' })).ok)

    assert.ok((await ops.fetch(r.dir)).ok)
    assert.ok((await ops.fetch(r.dir, 'origin')).ok)
    assert.ok((await ops.pull(r.dir, 'ff-only')).ok)

    assert.ok((await ops.push(r.dir, { remote: 'origin', branch: 'main', target: 'topic' })).ok)
    assert.ok((await ops.fetch(r.dir, 'origin')).ok)
    assert.ok(r.git('branch', '-r').includes('origin/topic'))
    assert.ok((await ops.checkoutRemote(r.dir, 'origin/topic', 'topic')).ok)
    assert.equal(r.git('rev-parse', '--abbrev-ref', '@{upstream}').trim(), 'origin/topic')
    assert.ok((await ops.checkout(r.dir, 'main')).ok)
    assert.ok((await ops.deleteRemoteBranch(r.dir, 'origin', 'topic')).ok)
    assert.equal(execFileSync('git', ['--git-dir', bare, 'branch', '--list', 'topic'], { encoding: 'utf8' }).trim(), '')
    assert.deepEqual(await ops.remotes(r.dir), ['origin'])
  } finally {
    r.cleanup()
    rmSync(bare, { recursive: true, force: true })
  }
})

test('parseStatusZ separates unmerged, staged and renamed entries', () => {
  const out = 'UU a.txt\0AA b.txt\0M  c.txt\0 M d.txt\0R  new.txt\0old.txt\0?? e.txt\0DU f.txt\0'
  const s = ops.parseStatusZ(out)
  assert.deepEqual(s.conflicts, [
    { path: 'a.txt', code: 'UU' },
    { path: 'b.txt', code: 'AA' },
    { path: 'f.txt', code: 'DU' }
  ])
  assert.equal(s.staged, 2)
  assert.equal(s.changed, 3)
})
