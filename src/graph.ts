// Commit graph lane layout and ref badge grouping. Pure TypeScript, shared by the view and tests.
import type { CommitRef } from './types'

/** JetBrains-like graph palette, by color index. */
export const GRAPH_COLORS = [
  '#35b5c8', // cyan
  '#9c6ef3', // purple
  '#62c554', // green
  '#e5a044', // orange
  '#e06c9f', // pink
  '#4d8bf5', // blue
  '#d4b84a', // gold
  '#3fb996' // teal
]

export type GraphInput = { hash: string; parents: string[] }

/** A line inside one row, from column `from` at its start to column `to` at its end. */
export type Segment = { from: number; to: number; color: number }

export type GraphRow = {
  /** Column of the commit's dot. */
  col: number
  /** Color index of the commit's lane. */
  color: number
  /** Lines from the row's top edge (y = 0) to its middle (y = H/2). */
  top: Segment[]
  /** Lines from the row's middle (y = H/2) to its bottom edge (y = H). */
  bottom: Segment[]
  /** Columns this row uses (its dot and every line). */
  width: number
  /** True when the dot has a lane coming from a child above. */
  hasChild: boolean
}

export type GraphLayout = {
  rows: GraphRow[]
  maxWidth: number
}

type Lane = { hash: string; color: number }

/**
 * Assigns each commit (in log order, children before parents) a column and the lines that
 * connect it, the way `git log --graph` and JetBrains do: a lane waits for the hash it expects
 * next, a commit's first parent continues its lane, other parents open new lanes or join a
 * lane already waiting for them, and lanes close up when one ends.
 */
export function layoutGraph(commits: readonly GraphInput[], paletteSize = GRAPH_COLORS.length): GraphLayout {
  const rows: GraphRow[] = []
  let lanes: Lane[] = []
  let nextColor = 0
  let maxWidth = 0
  const takeColor = () => {
    const c = nextColor % paletteSize
    nextColor++
    return c
  }

  for (const commit of commits) {
    const incoming: number[] = []
    lanes.forEach((lane, j) => {
      if (lane.hash === commit.hash) incoming.push(j)
    })
    const hasChild = incoming.length > 0
    const col = hasChild ? incoming[0] : lanes.length
    const color = hasChild ? lanes[col].color : takeColor()

    // Top half: every lane comes down to the row's middle, either into the dot or straight on.
    const top: Segment[] = lanes.map((lane, j) =>
      lane.hash === commit.hash ? { from: j, to: col, color: lane.color } : { from: j, to: j, color: lane.color }
    )

    // Lanes after this row, each remembering where it came from.
    type Next = Lane & { from: number | 'node' }
    const next: Next[] = []
    const nodeEntries: Next[] = []
    const [first, ...rest] = commit.parents
    if (first !== undefined) nodeEntries.push({ hash: first, color, from: 'node' })
    const joins: { hash: string; color: number }[] = []
    for (const p of rest) {
      const waiting = lanes.some((l) => l.hash === p && l.hash !== commit.hash)
      const opened = nodeEntries.some((e) => e.hash === p)
      if (waiting || opened) joins.push({ hash: p, color })
      else nodeEntries.push({ hash: p, color: takeColor(), from: 'node' })
    }

    for (let j = 0; j < lanes.length; j++) {
      if (j === col) {
        next.push(...nodeEntries)
        continue
      }
      if (lanes[j].hash === commit.hash) continue
      next.push({ ...lanes[j], from: j })
    }
    if (col >= lanes.length) next.push(...nodeEntries)

    // Bottom half: from the dot to its parents' lanes, and the other lanes on to their new place.
    const bottom: Segment[] = []
    next.forEach((entry, k) => {
      if (entry.from === 'node') bottom.push({ from: col, to: k, color: entry.color })
      else bottom.push({ from: entry.from, to: k, color: entry.color })
    })
    for (const join of joins) {
      const k = next.findIndex((e) => e.hash === join.hash && e.from !== 'node')
      const target = k >= 0 ? k : next.findIndex((e) => e.hash === join.hash)
      if (target >= 0) bottom.push({ from: col, to: target, color: next[target].color })
    }

    let width = Math.max(lanes.length, next.length, col + 1)
    for (const s of bottom) width = Math.max(width, s.from + 1, s.to + 1)
    maxWidth = Math.max(maxWidth, width)
    rows.push({ col, color, top, bottom, width, hasChild })
    lanes = next.map(({ hash, color: c }) => ({ hash, color: c }))
  }

  return { rows, maxWidth }
}

/** SVG path for a segment between two points: straight, or a smooth S-curve. */
export function segmentPath(x0: number, y0: number, x1: number, y1: number): string {
  if (x0 === x1) return `M${x0} ${y0}L${x1} ${y1}`
  const my = (y0 + y1) / 2
  return `M${x0} ${y0}C${x0} ${my} ${x1} ${my} ${x1} ${y1}`
}

export type BadgeKind = 'head' | 'current' | 'local' | 'remote' | 'local-remote' | 'tag'

export type RefBadge = {
  kind: BadgeKind
  label: string
  /** Full ref names behind the badge. */
  refs: string[]
  /** True for the checked-out branch (or detached HEAD). */
  current: boolean
  /** A ref name to filter by when clicked. */
  name: string
}

/**
 * Groups a commit's refs into badges like JetBrains: a local branch and the remote branch of
 * the same name on the same commit become one `origin & main` badge; `origin/HEAD` is hidden;
 * the checked-out branch comes first, then locals, remotes and tags.
 */
export function groupRefBadges(refs: readonly CommitRef[], currentBranch: string | null): RefBadge[] {
  const locals = refs.filter((r) => r.kind === 'local')
  const remotes = refs.filter((r) => r.kind === 'remote' && r.branch !== 'HEAD')
  const tags = refs.filter((r) => r.kind === 'tag')
  const hasDetachedHead = refs.some((r) => r.kind === 'head')
  const used = new Set<string>()
  const badges: RefBadge[] = []

  for (const local of locals) {
    const matching = remotes.filter((r) => r.branch === local.name)
    const current = local.name === currentBranch
    if (matching.length) {
      for (const m of matching) used.add(m.full)
      const remoteNames = matching.map((m) => m.remote ?? '').filter(Boolean)
      badges.push({
        kind: 'local-remote',
        label: `${remoteNames.join(' & ')} & ${local.name}`,
        refs: [local.full, ...matching.map((m) => m.full)],
        current,
        name: local.name
      })
    } else {
      badges.push({ kind: current ? 'current' : 'local', label: local.name, refs: [local.full], current, name: local.name })
    }
  }
  for (const remote of remotes) {
    if (used.has(remote.full)) continue
    badges.push({ kind: 'remote', label: remote.name, refs: [remote.full], current: false, name: remote.name })
  }
  for (const tag of tags) {
    badges.push({ kind: 'tag', label: tag.name, refs: [tag.full], current: false, name: tag.name })
  }
  if (hasDetachedHead && !badges.some((b) => b.current)) {
    badges.unshift({ kind: 'head', label: 'HEAD', refs: ['HEAD'], current: true, name: 'HEAD' })
  }

  const rank = (b: RefBadge) => (b.current ? 0 : b.kind === 'tag' ? 3 : b.kind === 'remote' ? 2 : 1)
  return badges
    .map((b, i) => ({ b, i }))
    .sort((x, y) => rank(x.b) - rank(y.b) || x.i - y.i)
    .map((x) => x.b)
}
