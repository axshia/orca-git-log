// Runs src/worker.ts's activate(orca) over a mock Orca host and a real temporary repository.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as main from './worker'
import { buildFixture } from '../test/fixture'

type Any = any // eslint-disable-line @typescript-eslint/no-explicit-any

function hostFor(repoPath: string, notGit: string) {
  return mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-repo', branch: 'main', displayName: 'repo', terminals: [] },
      'workspace.list': {
        workspaces: [
          { id: 'ws-plain', kind: 'folder', name: 'plain', path: notGit, branch: null, hostId: null },
          { id: 'ws-remote', kind: 'worktree', name: 'remote', path: '/srv/x', branch: 'main', hostId: 'ssh:box' },
          { id: 'ws-repo', kind: 'worktree', name: 'repo', project: 'demo', path: repoPath, branch: 'main', hostId: 'local' }
        ],
        truncated: false
      },
      'editor.open': { opened: true }
    }
  })
}

test('worker answers workspaces, refs, commits, detail, diff and open file', async () => {
  const { dir } = buildFixture()
  const plain = mkdtempSync(join(tmpdir(), 'orca-git-log-plain-'))
  try {
    const host = hostFor(dir, plain)
    const worker = await mountWorker(main, { host })

    const ws = (await worker.request('git.workspaces')) as Any
    assert.deepEqual(ws.workspaces.map((w: Any) => w.id), ['ws-repo'], 'only local Git workspaces')
    assert.equal(ws.focusedId, 'ws-repo')

    const refs = (await worker.request('git.refs', {})) as Any
    assert.equal(refs.currentBranch, 'main')
    assert.equal(refs.workspaceId, 'ws-repo')

    const authors = (await worker.request('git.authors', { workspaceId: 'ws-repo' })) as Any
    assert.equal(authors.authors[0].email, 'ann@example.com')

    const page = (await worker.request('git.commits', { workspaceId: 'ws-repo', limit: 3 })) as Any
    assert.equal(page.commits.length, 3)
    assert.equal(page.hasMore, true)
    assert.ok(JSON.stringify(page).length < 1024 * 1024)

    const hash = page.commits[0].hash
    const detail = (await worker.request('git.commitDetail', { hash })) as Any
    assert.equal(detail.parents.length, 2)
    assert.equal(detail.files[0].path, 'src/login.ts')

    const diff = (await worker.request('git.fileDiff', { hash, path: 'src/login.ts' })) as Any
    assert.match(diff.diff, /\+export const x = 1/)

    const index = (await worker.request('git.findCommitIndex', { hash: page.commits[2].hash })) as Any
    assert.equal(index.index, 2)

    const opened = (await worker.request('editor.openFile', { workspaceId: 'ws-repo', path: 'src/login.ts' })) as Any
    assert.equal(opened.opened, true)
    assert.deepEqual(host.callsOf('editor.open'), [{ workspaceId: 'ws-repo', path: 'src/login.ts' }])

    await assert.rejects(worker.request('editor.openFile', { path: '../etc/passwd' }))
    await assert.rejects(worker.request('git.fileDiff', { hash: '--output=/tmp/pwn', path: 'x' }))

    await worker.emit('workspace.changed', {
      context: { workspaceId: 'ws-repo', branch: 'main', displayName: 'repo', terminals: [] }
    })
    assert.deepEqual(worker.posts.at(-1), {
      event: 'workspace.updated',
      payload: { focusedId: 'ws-repo', focusedName: 'repo', branch: 'main' }
    })
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(plain, { recursive: true, force: true })
  }
})

test('worker falls back to the first Git workspace when the focused one is not Git', async () => {
  const { dir } = buildFixture()
  const plain = mkdtempSync(join(tmpdir(), 'orca-git-log-plain-'))
  try {
    const host = mockHost({
      results: {
        'workspace.readContext': { workspaceId: 'ws-plain', branch: '', displayName: 'plain', terminals: [] },
        'workspace.list': {
          workspaces: [
            { id: 'ws-repo', kind: 'worktree', name: 'repo', path: dir, branch: 'main', hostId: 'local' }
          ],
          truncated: false
        }
      }
    })
    const worker = await mountWorker(main, { host })
    const refs = (await worker.request('git.refs', {})) as Any
    assert.equal(refs.workspaceId, 'ws-repo')
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(plain, { recursive: true, force: true })
  }
})
