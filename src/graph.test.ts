import { assert, test } from 'orca/testing'
import { groupRefBadges, layoutGraph, segmentPath } from './graph'
import { parseDecorations } from './parse'

const c = (hash: string, ...parents: string[]) => ({ hash, parents })

test('linear history stays in one lane', () => {
  const { rows, maxWidth } = layoutGraph([c('c', 'b'), c('b', 'a'), c('a')])
  assert.equal(maxWidth, 1)
  assert.deepEqual(rows.map((r) => r.col), [0, 0, 0])
  assert.deepEqual(rows.map((r) => r.color), [0, 0, 0])
  assert.deepEqual(rows[0].top, [])
  assert.equal(rows[0].hasChild, false)
  assert.deepEqual(rows[0].bottom, [{ from: 0, to: 0, color: 0 }])
  assert.deepEqual(rows[1].top, [{ from: 0, to: 0, color: 0 }])
  // The root commit ends its lane.
  assert.deepEqual(rows[2].bottom, [])
})

test('a fork: two tips converge on their common parent', () => {
  // feature (f) and main (m) both come from base (b).
  const { rows } = layoutGraph([c('m', 'b'), c('f', 'b'), c('b', 'a'), c('a')])
  assert.equal(rows[0].col, 0)
  assert.equal(rows[1].col, 1, 'second tip opens a new lane')
  assert.notEqual(rows[1].color, rows[0].color)
  // b receives both lanes: lane 1 curves into column 0.
  assert.equal(rows[2].col, 0)
  assert.deepEqual(rows[2].top, [
    { from: 0, to: 0, color: rows[0].color },
    { from: 1, to: 0, color: rows[1].color }
  ])
  assert.equal(rows[2].width, 2)
  assert.equal(rows[3].width, 1)
})

test('a two-parent merge opens a lane for the second parent and closes it at the fork', () => {
  // M merges F into main; F and B both come from A.
  const { rows, maxWidth } = layoutGraph([c('M', 'B', 'F'), c('F', 'A'), c('B', 'A'), c('A')])
  assert.equal(maxWidth, 2)
  const [m, f, b, a] = rows
  assert.equal(m.col, 0)
  assert.deepEqual(m.bottom.map((s) => [s.from, s.to]), [[0, 0], [0, 1]])
  assert.notEqual(m.bottom[1].color, m.color, 'the merged branch gets its own color')
  assert.equal(f.col, 1)
  assert.equal(f.color, m.bottom[1].color)
  assert.equal(b.col, 0)
  // A: lane 1 (from F) joins column 0.
  assert.equal(a.col, 0)
  assert.deepEqual(a.top.map((s) => [s.from, s.to]), [[0, 0], [1, 0]])
  assert.deepEqual(a.bottom, [])
})

test('an octopus merge opens one lane per extra parent', () => {
  const { rows } = layoutGraph([c('O', 'A', 'B', 'C'), c('A', 'R'), c('B', 'R'), c('C', 'R'), c('R')])
  const o = rows[0]
  assert.deepEqual(o.bottom.map((s) => [s.from, s.to]), [[0, 0], [0, 1], [0, 2]])
  assert.equal(new Set(o.bottom.map((s) => s.color)).size, 3)
  assert.deepEqual(rows.slice(1, 4).map((r) => r.col), [0, 1, 2])
  const r = rows[4]
  assert.equal(r.col, 0)
  assert.deepEqual(r.top.map((s) => [s.from, s.to]), [[0, 0], [1, 0], [2, 0]])
})

test('a merge parent already waiting in another lane joins it instead of opening one', () => {
  // T1 and T2 are tips; M (child of T1) merges X, which T2's lane already expects.
  const { rows } = layoutGraph([c('T2', 'X'), c('M', 'Y', 'X'), c('X', 'Z'), c('Y', 'Z'), c('Z')])
  const m = rows[1]
  assert.equal(m.col, 1)
  // Lanes after M: [X (from T2), Y (from M)]; the join draws M -> lane 0.
  assert.deepEqual(m.bottom.map((s) => [s.from, s.to]), [[0, 0], [1, 1], [1, 0]])
  assert.equal(rows[2].col, 0)
})

test('lanes close up and shift left when a lane in the middle ends (crossover)', () => {
  // Three tips: A (lane 0), B (lane 1), C (lane 2). B is a root, so lane 2 shifts into lane 1.
  const { rows } = layoutGraph([c('A', 'P'), c('B'), c('C', 'Q'), c('P'), c('Q')])
  const cRow = rows[2]
  assert.equal(rows[1].col, 1)
  assert.deepEqual(rows[1].bottom.map((s) => [s.from, s.to]), [[0, 0]], 'root B ends its lane')
  assert.equal(cRow.col, 1, 'C reuses the freed column')
  assert.deepEqual(rows[3].top.map((s) => [s.from, s.to]), [[0, 0], [1, 1]])
})

test('a lane waiting for a commit outside the page runs on to the bottom', () => {
  const { rows } = layoutGraph([c('b', 'a')])
  assert.deepEqual(rows[0].bottom, [{ from: 0, to: 0, color: 0 }])
})

test('segmentPath draws straight lines and S-curves', () => {
  assert.equal(segmentPath(5, 0, 5, 13), 'M5 0L5 13')
  assert.equal(segmentPath(5, 13, 19, 26), 'M5 13C5 19.5 19 19.5 19 26')
})

test('badges combine a local branch with its remote copy as "origin & main"', () => {
  const { refs } = parseDecorations(
    'HEAD -> refs/heads/main, refs/remotes/origin/main, refs/remotes/origin/HEAD, tag: refs/tags/v1.0, refs/remotes/upstream/dev'
  )
  const badges = groupRefBadges(refs, 'main')
  assert.deepEqual(
    badges.map((b) => [b.kind, b.label, b.current]),
    [
      ['local-remote', 'origin & main', true],
      ['remote', 'upstream/dev', false],
      ['tag', 'v1.0', false]
    ]
  )
  assert.deepEqual(badges[0].refs, ['refs/heads/main', 'refs/remotes/origin/main'])
})

test('badges: current branch first, plain local, and detached HEAD', () => {
  const { refs } = parseDecorations('refs/heads/feat/x, HEAD -> refs/heads/dev')
  assert.deepEqual(groupRefBadges(refs, 'dev').map((b) => [b.kind, b.label]), [
    ['current', 'dev'],
    ['local', 'feat/x']
  ])
  const detached = parseDecorations('HEAD, tag: refs/tags/v2')
  assert.equal(detached.isHead, true)
  assert.deepEqual(groupRefBadges(detached.refs, null).map((b) => [b.kind, b.label]), [
    ['head', 'HEAD'],
    ['tag', 'v2']
  ])
})
