import { assert, test } from 'orca/testing'
import { rmSync } from 'node:fs'
import { buildFixture } from '../test/fixture'
import {
  commitDetail,
  fileDiff,
  findCommitIndex,
  listAuthors,
  listCommits,
  literalPattern,
  logArgs,
  readRefs,
  safeRev
} from './git'
import {
  FIELD,
  RECORD,
  mergeFileStats,
  parseLog,
  parseNameStatusZ,
  parseNumstatZ,
  parseUnifiedDiff
} from './parse'
import { looksLikeHash, matchRanges, smartDate } from './format'

test('parseLog reads separated records, parents, decorations and subjects', () => {
  const rec = (fields: string[]) => fields.join(FIELD) + RECORD + '\n'
  const out =
    rec(['a'.repeat(40), 'aaaaaaa', 'b'.repeat(40) + ' ' + 'c'.repeat(40), 'Ann', 'ann@x', '100', 'Bob', 'bob@x', '200', 'HEAD -> refs/heads/main, tag: refs/tags/v1', 'Merge branch \'x\'']) +
    rec(['b'.repeat(40), 'bbbbbbb', '', 'Ann', 'ann@x', '50', 'Ann', 'ann@x', '50', '', 'root: with | pipes'])
  const commits = parseLog(out)
  assert.equal(commits.length, 2)
  assert.equal(commits[0].parents.length, 2)
  assert.equal(commits[0].isHead, true)
  assert.deepEqual(commits[0].refs.map((r) => [r.kind, r.name]), [['local', 'main'], ['tag', 'v1']])
  assert.equal(commits[0].subject, "Merge branch 'x'")
  assert.equal(commits[0].committerTime, 200)
  assert.deepEqual(commits[1].parents, [])
  assert.equal(commits[1].subject, 'root: with | pipes')
})

test('parseNameStatusZ handles renames (R100), copies and plain statuses', () => {
  const files = parseNameStatusZ('M\0src/a.ts\0R100\0old name.txt\0new name.txt\0A\0b.txt\0C075\0x\0y\0D\0gone\0')
  assert.deepEqual(files.map((f) => [f.status, f.oldPath ?? null, f.path, f.score ?? null]), [
    ['M', null, 'src/a.ts', null],
    ['R', 'old name.txt', 'new name.txt', 100],
    ['A', null, 'b.txt', null],
    ['C', 'x', 'y', 75],
    ['D', null, 'gone', null]
  ])
})

test('parseNumstatZ handles renames and binary files, and merges with statuses', () => {
  const stats = parseNumstatZ('3\t1\tsrc/a.ts\x000\t0\t\0old name.txt\0new name.txt\0-\t-\timg.png\0')
  assert.deepEqual(stats, [
    { path: 'src/a.ts', additions: 3, deletions: 1, binary: false },
    { oldPath: 'old name.txt', path: 'new name.txt', additions: 0, deletions: 0, binary: false },
    { path: 'img.png', additions: null, deletions: null, binary: true }
  ])
  const merged = mergeFileStats(parseNameStatusZ('M\0src/a.ts\0R100\0old name.txt\0new name.txt\0A\0img.png\0'), stats)
  assert.deepEqual(merged.map((f) => [f.path, f.additions, f.binary]), [
    ['src/a.ts', 3, false],
    ['new name.txt', 0, false],
    ['img.png', null, true]
  ])
})

test('parseUnifiedDiff numbers old and new lines per hunk', () => {
  const diff = [
    'diff --git a/f.txt b/f.txt',
    'index 1..2 100644',
    '--- a/f.txt',
    '+++ b/f.txt',
    '@@ -1,3 +1,4 @@ function x',
    ' one',
    '-two',
    '+TWO',
    '+2.5',
    ' three',
    '@@ -10 +11,0 @@',
    '-ten',
    '\\ No newline at end of file',
    ''
  ].join('\n')
  const parsed = parseUnifiedDiff(diff)
  assert.equal(parsed.headers.length, 4)
  assert.equal(parsed.binary, false)
  assert.equal(parsed.hunks.length, 2)
  const [h1, h2] = parsed.hunks
  assert.deepEqual([h1.oldStart, h1.oldLines, h1.newStart, h1.newLines], [1, 3, 1, 4])
  assert.deepEqual(h1.lines.map((l) => [l.type, l.oldNo, l.newNo, l.text]), [
    ['ctx', 1, 1, 'one'],
    ['del', 2, null, 'two'],
    ['add', null, 2, 'TWO'],
    ['add', null, 3, '2.5'],
    ['ctx', 3, 4, 'three']
  ])
  assert.deepEqual([h2.oldStart, h2.oldLines, h2.newLines], [10, 1, 0])
  assert.deepEqual(h2.lines.map((l) => l.type), ['del', 'meta'])
  assert.equal(parseUnifiedDiff('diff --git a/x b/x\nBinary files a/x and b/x differ\n').binary, true)
})

test('argument safety: revisions cannot be options, author patterns are literal', () => {
  assert.throws(() => safeRev('--output=/tmp/x'))
  assert.throws(() => safeRev(''))
  assert.equal(safeRev(' main '), 'main')
  assert.equal(literalPattern('a.b+c@x.com'), 'a[.]b[+]c@x[.]com')
  const args = logArgs({ refs: ['main'], search: 'fix', paths: ['src'], author: 'me@x.io', sortOrder: 'date' })
  assert.deepEqual(args, ['--date-order', '--grep=fix', '--fixed-strings', '--regexp-ignore-case', '--author=me@x.io', '--end-of-options', 'main', '--', 'src'])
  const all = logArgs({})
  assert.deepEqual(all, ['--topo-order', '--branches', '--remotes', '--tags', '--end-of-options', 'HEAD', '--'])
})

test('format helpers: smart dates, highlight ranges, hash detection', () => {
  const now = new Date(2024, 4, 10, 15, 0, 0)
  const at = (d: Date) => Math.floor(d.getTime() / 1000)
  assert.equal(smartDate(at(new Date(2024, 4, 10, 14, 53)), now, 'en'), '7 minutes ago')
  assert.equal(smartDate(at(new Date(2024, 4, 10, 9, 5)), now, 'en'), 'Today 09:05')
  assert.equal(smartDate(at(new Date(2024, 4, 9, 9, 37)), now, 'en'), 'Yesterday 09:37')
  assert.equal(smartDate(at(new Date(2023, 0, 2, 3, 4)), now, 'en'), '2023/01/02 03:04')
  assert.deepEqual(matchRanges('feat/Foo-foo', 'foo'), [[5, 8], [9, 12]])
  assert.equal(looksLikeHash('a1b2c3'), true)
  assert.equal(looksLikeHash('fix bug'), false)
})

// --- against a real repository ---------------------------------------------------------------

test('real repo: commits, graph data, filters, refs and pagination', async () => {
  const { dir } = buildFixture()
  try {
    const all = await listCommits(dir, {})
    assert.equal(all.commits.length, 5)
    assert.equal(all.hasMore, false)
    const head = all.commits[0]
    assert.equal(head.subject, "Merge branch 'feat/login'")
    assert.equal(head.parents.length, 2)
    assert.equal(head.isHead, true)
    assert.deepEqual(head.refs.map((r) => r.name).sort(), ['main', 'origin/main', 'v1.0'])

    const page = await listCommits(dir, { limit: 2 })
    assert.equal(page.commits.length, 2)
    assert.equal(page.hasMore, true)
    const page2 = await listCommits(dir, { limit: 2, skip: 4 })
    assert.equal(page2.commits.length, 1)
    assert.equal(page2.hasMore, false)

    const grep = await listCommits(dir, { search: 'LOGIN' })
    assert.deepEqual(grep.commits.map((c) => c.subject), ["Merge branch 'feat/login'", 'Add login'])
    const cs = await listCommits(dir, { search: 'LOGIN', caseSensitive: true })
    assert.equal(cs.commits.length, 0)
    const re = await listCommits(dir, { search: '^(Fix|Rename)', regex: true })
    assert.equal(re.commits.length, 2)

    const byHash = await listCommits(dir, { search: all.commits[3].hash.slice(0, 8) })
    assert.equal(byHash.hashMatch, all.commits[3].hash)
    assert.equal(byHash.commits[0].hash, all.commits[3].hash)

    const branch = await listCommits(dir, { refs: ['feat/login'] })
    assert.deepEqual(branch.commits.map((c) => c.subject), ['Add login', 'root commit'])
    const paths = await listCommits(dir, { paths: ['src'] })
    assert.deepEqual(paths.commits.map((c) => c.subject), ['Add login'])
    const author = await listCommits(dir, { author: 'ann@example.com' })
    assert.equal(author.commits.length, 5)
    const nobody = await listCommits(dir, { author: 'bob@example.com' })
    assert.equal(nobody.commits.length, 0)
    const since = await listCommits(dir, { since: '2000-01-01', until: '2090-01-01', sortOrder: 'date' })
    assert.equal(since.commits.length, 5)

    assert.equal(await findCommitIndex(dir, {}, all.commits[4].hash), 4)
    assert.equal(await findCommitIndex(dir, { refs: ['feat/login'] }, all.commits[0].hash), -1)

    const refs = await readRefs(dir)
    assert.equal(refs.currentBranch, 'main')
    assert.equal(refs.head, head.hash)
    assert.deepEqual(refs.locals.map((r) => r.name).sort(), ['feat/login', 'main'])
    assert.deepEqual(refs.remotes.map((r) => [r.remote, r.name]), [['origin', 'origin/main']])
    assert.equal(refs.tags[0].name, 'v1.0')
    assert.equal(refs.tags[0].target, head.hash, 'annotated tag is peeled')
    assert.deepEqual(refs.me, { name: 'Ann', email: 'ann@example.com' })

    const authors = await listAuthors(dir)
    assert.deepEqual(authors, [{ name: 'Ann', email: 'ann@example.com', count: 5 }])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('real repo: commit detail, rename status, root commit and file diffs', async () => {
  const { dir } = buildFixture()
  try {
    const { commits } = await listCommits(dir, {})
    const byS = (s: string) => commits.find((c) => c.subject === s)!

    const login = await commitDetail(dir, byS('Add login').hash)
    assert.equal(login.subject, 'Add login')
    assert.equal(login.body, 'Body line one.\n\nSecond paragraph.')
    assert.deepEqual(login.files.map((f) => [f.status, f.path, f.additions]), [['A', 'src/login.ts', 1]])

    const rename = await commitDetail(dir, byS('Rename a').hash)
    assert.deepEqual(rename.files.map((f) => [f.status, f.oldPath, f.path, f.score]), [['R', 'a.txt', 'renamed.txt', 100]])

    const root = await commitDetail(dir, byS('root commit').hash)
    assert.deepEqual(root.parents, [])
    assert.deepEqual(root.files.map((f) => [f.status, f.path, f.additions]), [['A', 'a.txt', 3]])
    const rootDiff = await fileDiff(dir, byS('root commit').hash, 'a.txt')
    assert.match(rootDiff.diff, /\+one\n\+two\n\+three/)

    const merge = await commitDetail(dir, byS("Merge branch 'feat/login'").hash)
    assert.deepEqual(merge.files.map((f) => f.path), ['src/login.ts'], 'merge diffs against its first parent')

    const fix = await fileDiff(dir, byS('Fix two').hash, 'a.txt')
    const parsed = parseUnifiedDiff(fix.diff)
    assert.equal(parsed.hunks.length, 1)
    assert.deepEqual(parsed.hunks[0].lines.filter((l) => l.type !== 'ctx').map((l) => [l.type, l.text]), [
      ['del', 'two'],
      ['add', 'TWO']
    ])
    assert.equal(fix.truncated, false)

    const renameDiff = await fileDiff(dir, byS('Rename a').hash, 'renamed.txt', 'a.txt')
    assert.match(renameDiff.diff, /rename from a\.txt/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
