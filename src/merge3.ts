// Pure 3-way line merge: a Myers diff from base to each side, merged into chunks, and an
// interactive session over the Result document (accept / ignore / append, undo, manual edits).
// No DOM and no Node imports: the worker, the Orca view and the pop-out window all use it.
// Keep it type-strippable (no enums, no parameter properties): the pop-out server serves it as-is.

/** A changed region: lines [aStart, aEnd) of `a` became lines [bStart, bEnd) of `b`. */
export type Hunk = { aStart: number; aEnd: number; bStart: number; bEnd: number }

const MAX_EDIT_DISTANCE = 6000

/** Line diff (Myers O(ND)) with common prefix and suffix trimmed first. */
export function diffLines(a: readonly string[], b: readonly string[]): Hunk[] {
  let pre = 0
  const minLen = Math.min(a.length, b.length)
  while (pre < minLen && a[pre] === b[pre]) pre++
  let suf = 0
  while (suf < minLen - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++
  const aMid = a.slice(pre, a.length - suf)
  const bMid = b.slice(pre, b.length - suf)
  if (!aMid.length && !bMid.length) return []
  if (!aMid.length || !bMid.length) {
    return [{ aStart: pre, aEnd: pre + aMid.length, bStart: pre, bEnd: pre + bMid.length }]
  }
  const ops = myers(aMid, bMid)
  if (!ops) return [{ aStart: pre, aEnd: pre + aMid.length, bStart: pre, bEnd: pre + bMid.length }]
  // ops: 0 = equal, 1 = delete from a, 2 = insert from b.
  const hunks: Hunk[] = []
  let x = 0
  let y = 0
  let cur: Hunk | null = null
  for (const op of ops) {
    if (op === 0) {
      if (cur) {
        hunks.push(cur)
        cur = null
      }
      x++
      y++
      continue
    }
    if (!cur) cur = { aStart: pre + x, aEnd: pre + x, bStart: pre + y, bEnd: pre + y }
    if (op === 1) {
      x++
      cur.aEnd = pre + x
    } else {
      y++
      cur.bEnd = pre + y
    }
  }
  if (cur) hunks.push(cur)
  return hunks
}

/** Edit script, or null when the edit distance is too large to be useful. */
function myers(a: readonly string[], b: readonly string[]): number[] | null {
  // Compare by interned ids: much faster than strings on long files.
  const ids = new Map<string, number>()
  const id = (s: string) => {
    let v = ids.get(s)
    if (v === undefined) {
      v = ids.size
      ids.set(s, v)
    }
    return v
  }
  const A = Int32Array.from(a, id)
  const B = Int32Array.from(b, id)
  const n = A.length
  const m = B.length
  const max = Math.min(n + m, MAX_EDIT_DISTANCE)
  const off = max + 1
  const v = new Int32Array(2 * max + 3)
  const trace: Int32Array[] = []
  let found = -1
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice(off - d, off + d + 1))
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1
      let y = x - k
      while (x < n && y < m && A[x] === B[y]) {
        x++
        y++
      }
      v[off + k] = x
      if (x >= n && y >= m) {
        found = d
        break
      }
    }
    if (found >= 0) break
  }
  if (found < 0) return null
  const ops: number[] = []
  let x = n
  let y = m
  for (let d = found; d > 0; d--) {
    const prev = trace[d] // v after d - 1 steps, sliced over k = -d..d, so indexed k + d
    const base = d
    const k = x - y
    const at = (kk: number) => prev[kk + base]
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1
    const prevX = at(prevK)
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      ops.push(0)
      x--
      y--
    }
    if (x === prevX) {
      ops.push(2)
      y--
    } else {
      ops.push(1)
      x--
    }
  }
  while (x > 0 && y > 0) {
    ops.push(0)
    x--
    y--
  }
  return ops.reverse()
}

export type Range = { start: number; end: number }
export type ChunkKind = 'equal' | 'left' | 'right' | 'both-same' | 'conflict'

export type MergeChunk = {
  kind: ChunkKind
  base: Range
  left: Range
  right: Range
}

/** Splits base, left and right into equal and changed chunks (diff3 style). */
export function mergeChunks(base: readonly string[], left: readonly string[], right: readonly string[]): MergeChunk[] {
  const lh = diffLines(base, left)
  const rh = diffLines(base, right)
  const chunks: MergeChunk[] = []
  let li = 0
  let ri = 0
  let lDelta = 0
  let rDelta = 0
  let pos = 0 // base position consumed so far

  const pushEqual = (until: number) => {
    if (until > pos) {
      chunks.push({
        kind: 'equal',
        base: { start: pos, end: until },
        left: { start: pos + lDelta, end: until + lDelta },
        right: { start: pos + rDelta, end: until + rDelta }
      })
      pos = until
    }
  }

  while (li < lh.length || ri < rh.length) {
    const nextL = li < lh.length ? lh[li].aStart : Infinity
    const nextR = ri < rh.length ? rh[ri].aStart : Infinity
    const start = Math.min(nextL, nextR)
    pushEqual(start)
    let end = start
    const lGroup: Hunk[] = []
    const rGroup: Hunk[] = []
    // Grow the region while a hunk of either side overlaps it. Like JetBrains (and unlike git's
    // zealous diff3), changes on adjacent lines stay separate; only overlapping changes, or
    // two insertions at the same point, become one conflict. Hunks of one side are separated
    // by equal lines, so a second hunk of a side joins only when the other side reaches it.
    const joins = (h: Hunk) => h.aStart < end || (h.aStart === end && start === end)
    let grew = true
    while (grew) {
      grew = false
      if (li < lh.length && joins(lh[li])) {
        lGroup.push(lh[li])
        end = Math.max(end, lh[li].aEnd)
        li++
        grew = true
      }
      if (ri < rh.length && joins(rh[ri])) {
        rGroup.push(rh[ri])
        end = Math.max(end, rh[ri].aEnd)
        ri++
        grew = true
      }
    }
    const sideRange = (group: Hunk[], delta: number): Range => {
      if (!group.length) return { start: start + delta, end: end + delta }
      const first = group[0]
      const last = group[group.length - 1]
      return { start: first.bStart - (first.aStart - start), end: last.bEnd + (end - last.aEnd) }
    }
    const lr = sideRange(lGroup, lDelta)
    const rr = sideRange(rGroup, rDelta)
    let kind: ChunkKind
    if (lGroup.length && rGroup.length) {
      const same = lr.end - lr.start === rr.end - rr.start && left.slice(lr.start, lr.end).every((l, i) => l === right[rr.start + i])
      kind = same ? 'both-same' : 'conflict'
    } else {
      kind = lGroup.length ? 'left' : 'right'
    }
    chunks.push({ kind, base: { start, end }, left: lr, right: rr })
    lDelta = lr.end - end
    rDelta = rr.end - end
    pos = end
  }
  pushEqual(base.length)
  return chunks
}

// ------------------------------------------------------------------------------------ text

export type SplitText = { lines: string[]; eol: '\n' | '\r\n'; finalNewline: boolean }

/** Lines without their endings, the dominant line ending and whether the text ends with one. */
export function splitText(text: string): SplitText {
  if (text === '') return { lines: [], eol: '\n', finalNewline: false }
  const crlf = (text.match(/\r\n/g) ?? []).length
  const lf = (text.match(/\n/g) ?? []).length - crlf
  const eol: '\n' | '\r\n' = crlf > lf ? '\r\n' : '\n'
  const finalNewline = text.endsWith('\n')
  const body = finalNewline ? text.replace(/\r?\n$/, '') : text
  return { lines: body.split(/\r?\n/), eol, finalNewline }
}

export function joinText(lines: readonly string[], eol: string, finalNewline: boolean): string {
  if (!lines.length) return ''
  return lines.join(eol) + (finalNewline ? eol : '')
}

// ------------------------------------------------------------------------------------ session

export type SideState = 'none' | 'pending' | 'accepted' | 'ignored'
export type Side = 'left' | 'right'

export type ChunkView = MergeChunk & {
  index: number
  /** Lines of the chunk in the current Result. */
  result: Range
  leftState: SideState
  rightState: SideState
  /** Sides in the order they were accepted. */
  order: Side[]
  edited: boolean
  resolved: boolean
}

type ChunkState = { leftState: SideState; rightState: SideState; order: Side[]; edited: boolean; result: Range }
type Snapshot = { lines: string[]; states: ChunkState[] }

export type MergeCounts = { conflicts: number; nonConflicting: number; resolved: boolean }

export class MergeSession {
  readonly base: string[]
  readonly left: string[]
  readonly right: string[]
  readonly chunks: MergeChunk[]
  readonly eol: '\n' | '\r\n'
  readonly finalNewline: boolean
  lines: string[] = []
  private states: ChunkState[] = []
  private undoStack: Snapshot[] = []
  private redoStack: Snapshot[] = []

  constructor(baseText: string, leftText: string, rightText: string) {
    const b = splitText(baseText)
    const l = splitText(leftText)
    const r = splitText(rightText)
    this.base = b.lines
    this.left = l.lines
    this.right = r.lines
    // Keep the ending style of the sides: Yours first, then Theirs, then Base.
    const source = leftText ? l : rightText ? r : b
    this.eol = source.eol
    this.finalNewline = leftText || rightText ? l.finalNewline || (!leftText && r.finalNewline) : b.finalNewline
    this.chunks = mergeChunks(this.base, this.left, this.right)
    this.init()
  }

  private init(): void {
    this.lines = []
    this.states = []
    for (const c of this.chunks) {
      const start = this.lines.length
      let content: string[]
      let leftState: SideState = 'none'
      let rightState: SideState = 'none'
      if (c.kind === 'equal') content = this.base.slice(c.base.start, c.base.end)
      else if (c.kind === 'both-same') content = this.left.slice(c.left.start, c.left.end)
      else {
        content = this.base.slice(c.base.start, c.base.end)
        if (c.kind === 'left' || c.kind === 'conflict') leftState = 'pending'
        if (c.kind === 'right' || c.kind === 'conflict') rightState = 'pending'
      }
      this.lines.push(...content)
      this.states.push({ leftState, rightState, order: [], edited: false, result: { start, end: this.lines.length } })
    }
  }

  private snapshot(): Snapshot {
    return { lines: this.lines.slice(), states: this.states.map((s) => ({ ...s, order: s.order.slice(), result: { ...s.result } })) }
  }

  private restore(s: Snapshot): void {
    this.lines = s.lines.slice()
    this.states = s.states.map((x) => ({ ...x, order: x.order.slice(), result: { ...x.result } }))
  }

  private record(): void {
    this.undoStack.push(this.snapshot())
    if (this.undoStack.length > 500) this.undoStack.shift()
    this.redoStack = []
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0
  }

  undo(): boolean {
    const s = this.undoStack.pop()
    if (!s) return false
    this.redoStack.push(this.snapshot())
    this.restore(s)
    return true
  }

  redo(): boolean {
    const s = this.redoStack.pop()
    if (!s) return false
    this.undoStack.push(this.snapshot())
    this.restore(s)
    return true
  }

  reset(): void {
    this.record()
    this.init()
  }

  private sideLines(i: number, side: Side): string[] {
    const c = this.chunks[i]
    return side === 'left' ? this.left.slice(c.left.start, c.left.end) : this.right.slice(c.right.start, c.right.end)
  }

  /** Replaces chunk i's lines in Result and shifts the chunks after it. */
  private replace(i: number, content: string[]): void {
    const st = this.states[i]
    const oldLen = st.result.end - st.result.start
    this.lines.splice(st.result.start, oldLen, ...content)
    const delta = content.length - oldLen
    st.result = { start: st.result.start, end: st.result.start + content.length }
    for (let j = i + 1; j < this.states.length; j++) {
      this.states[j].result = { start: this.states[j].result.start + delta, end: this.states[j].result.end + delta }
    }
  }

  private rebuild(i: number): void {
    const st = this.states[i]
    const c = this.chunks[i]
    const content = st.order.length ? st.order.flatMap((s) => this.sideLines(i, s)) : this.base.slice(c.base.start, c.base.end)
    this.replace(i, content)
  }

  private applyAccept(i: number, side: Side): boolean {
    const st = this.states[i]
    const key = side === 'left' ? 'leftState' : 'rightState'
    if (st[key] !== 'pending') return false
    st[key] = 'accepted'
    st.order.push(side)
    // After a hand edit, append the side to what is there instead of rebuilding.
    if (st.edited) {
      const content = this.lines.slice(st.result.start, st.result.end).concat(this.sideLines(i, side))
      this.replace(i, content)
    } else {
      this.rebuild(i)
    }
    return true
  }

  private applyIgnore(i: number, side: Side): boolean {
    const st = this.states[i]
    const key = side === 'left' ? 'leftState' : 'rightState'
    if (st[key] !== 'pending') return false
    st[key] = 'ignored'
    return true
  }

  /** Accepts a side of chunk i; on a conflict whose other side is already in, appends after it. */
  accept(i: number, side: Side): boolean {
    if (this.states[i]?.[side === 'left' ? 'leftState' : 'rightState'] !== 'pending') return false
    this.record()
    return this.applyAccept(i, side)
  }

  ignore(i: number, side: Side): boolean {
    if (this.states[i]?.[side === 'left' ? 'leftState' : 'rightState'] !== 'pending') return false
    this.record()
    return this.applyIgnore(i, side)
  }

  /** Applies every undecided non-conflicting change (of one side, or both). */
  applyNonConflicting(which: 'all' | Side = 'all'): number {
    const targets = this.chunks
      .map((c, i) => ({ c, i }))
      .filter(({ c, i }) => {
        if (c.kind === 'left') return which !== 'right' && this.states[i].leftState === 'pending'
        if (c.kind === 'right') return which !== 'left' && this.states[i].rightState === 'pending'
        return false
      })
    if (!targets.length) return 0
    this.record()
    for (const { c, i } of targets) this.applyAccept(i, c.kind === 'left' ? 'left' : 'right')
    return targets.length
  }

  /** Resolves every undecided chunk in favour of one side (the other side's changes are ignored). */
  acceptAll(side: Side): number {
    const other: Side = side === 'left' ? 'right' : 'left'
    let changed = 0
    this.record()
    this.states.forEach((st, i) => {
      if (this.isResolved(i)) return
      if (this.applyAccept(i, side)) changed++
      if (this.applyIgnore(i, other)) changed++
    })
    if (!changed) this.undoStack.pop()
    return changed
  }

  /** Takes a hand-edited Result; chunks touched by the edit count as resolved. */
  setResultText(text: string): boolean {
    const next = text === '' ? [] : text.split(/\r?\n/)
    const hunks = diffLines(this.lines, next)
    if (!hunks.length) return false
    this.record()
    let prevEnd = 0
    for (const st of this.states) {
      const s = st.result.start
      const e = st.result.end
      const touched = hunks.some((h) =>
        h.aStart === h.aEnd ? h.aStart >= s && h.aStart <= e && (s === e || h.aStart < e) : h.aStart < e && h.aEnd > s
      )
      // An insertion on the boundary of two chunks belongs to the earlier one.
      const start = Math.max(prevEnd, mapPos(hunks, s, 'start'))
      const end = Math.max(start, mapPos(hunks, e, 'end'))
      st.result = { start, end }
      prevEnd = end
      if (touched && (st.leftState !== 'none' || st.rightState !== 'none')) st.edited = true
    }
    this.lines = next
    return true
  }

  private isResolved(i: number): boolean {
    const st = this.states[i]
    if (st.edited) return true
    const c = this.chunks[i]
    if (c.kind === 'equal' || c.kind === 'both-same') return true
    if (c.kind === 'conflict') {
      const accepted = st.leftState === 'accepted' || st.rightState === 'accepted'
      return accepted || (st.leftState === 'ignored' && st.rightState === 'ignored')
    }
    return (c.kind === 'left' ? st.leftState : st.rightState) !== 'pending'
  }

  views(): ChunkView[] {
    return this.chunks.map((c, i) => {
      const st = this.states[i]
      return { ...c, index: i, result: { ...st.result }, leftState: st.leftState, rightState: st.rightState, order: st.order.slice(), edited: st.edited, resolved: this.isResolved(i) }
    })
  }

  counts(): MergeCounts {
    let conflicts = 0
    let nonConflicting = 0
    this.chunks.forEach((c, i) => {
      if (this.isResolved(i)) return
      if (c.kind === 'conflict') conflicts++
      else if (c.kind === 'left' || c.kind === 'right') nonConflicting++
    })
    return { conflicts, nonConflicting, resolved: conflicts === 0 && nonConflicting === 0 }
  }

  /** Index of the next (dir 1) or previous (dir -1) unresolved chunk from `from`, wrapping. */
  findUnresolved(from: number, dir: 1 | -1, conflictsOnly = false): number {
    const n = this.chunks.length
    for (let step = 1; step <= n; step++) {
      const i = (((from + dir * step) % n) + n) % n
      const c = this.chunks[i]
      if (c.kind === 'equal' || c.kind === 'both-same') continue
      if (conflictsOnly && c.kind !== 'conflict') continue
      if (!this.isResolved(i)) return i
    }
    return -1
  }

  resultText(): string {
    return joinText(this.lines, this.eol, this.finalNewline)
  }
}

/** Where line boundary `p` of the old Result lands in the new one. */
function mapPos(hunks: Hunk[], p: number, edge: 'start' | 'end'): number {
  let delta = 0
  for (const h of hunks) {
    if (h.aEnd < p || (h.aEnd === p && h.aStart < p)) {
      delta = h.bEnd - h.aEnd
      continue
    }
    if (h.aStart > p) break
    // A change starting at p: the boundary stays just before it.
    if (h.aStart === p && h.aEnd > p) return h.bStart
    // p is inside the change, or an insertion sits exactly at p.
    return edge === 'start' ? h.bStart : h.bEnd
  }
  return p + delta
}
