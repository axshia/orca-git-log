import { assert, test } from 'orca/testing'
import { diffLines, mergeChunks, MergeSession, splitText } from './merge3'

const L = (s: string) => (s ? s.split(',') : [])
const text = (s: string) => (s ? s.split(',').join('\n') + '\n' : '')

test('diffLines finds replacements, insertions and deletions', () => {
  assert.deepEqual(diffLines(L('a,b,c'), L('a,b,c')), [])
  assert.deepEqual(diffLines(L('a,b,c'), L('a,X,c')), [{ aStart: 1, aEnd: 2, bStart: 1, bEnd: 2 }])
  assert.deepEqual(diffLines(L('a,c'), L('a,b,c')), [{ aStart: 1, aEnd: 1, bStart: 1, bEnd: 2 }])
  assert.deepEqual(diffLines(L('a,b,c,d'), L('a,d')), [{ aStart: 1, aEnd: 3, bStart: 1, bEnd: 1 }])
  assert.deepEqual(diffLines(L('a,b,c,d,e'), L('X,b,c,Y,e')), [
    { aStart: 0, aEnd: 1, bStart: 0, bEnd: 1 },
    { aStart: 3, aEnd: 4, bStart: 3, bEnd: 4 }
  ])
  assert.deepEqual(diffLines([], L('a')), [{ aStart: 0, aEnd: 0, bStart: 0, bEnd: 1 }])
})

test('diffLines keeps long files fast and aligned', () => {
  const base = Array.from({ length: 5000 }, (_, i) => `line ${i}`)
  const side = base.slice()
  side[100] = 'changed'
  side.splice(4000, 0, 'inserted')
  const t = Date.now()
  const hunks = diffLines(base, side)
  assert.ok(Date.now() - t < 500)
  assert.deepEqual(hunks, [
    { aStart: 100, aEnd: 101, bStart: 100, bEnd: 101 },
    { aStart: 4000, aEnd: 4000, bStart: 4000, bEnd: 4001 }
  ])
})

test('mergeChunks: left-only, right-only, both-same and conflict', () => {
  const base = L('1,2,3,4,5,6,7,8,9')
  const left = L('1,L2,3,4,5,S6,7,C8,9')
  const right = L('1,2,3,R4,5,S6,7,D8,9')
  const kinds = mergeChunks(base, left, right).map((c) => [c.kind, c.base.start, c.base.end])
  assert.deepEqual(kinds, [
    ['equal', 0, 1],
    ['left', 1, 2],
    ['equal', 2, 3],
    ['right', 3, 4],
    ['equal', 4, 5],
    ['both-same', 5, 6],
    ['equal', 6, 7],
    ['conflict', 7, 8],
    ['equal', 8, 9]
  ])
})

test('non-conflicting changes stay pending until applied, then Result has both', () => {
  const s = new MergeSession(text('a,b,c,d'), text('A,b,c,d'), text('a,b,c,D'))
  assert.deepEqual(s.counts(), { conflicts: 0, nonConflicting: 2, resolved: false })
  assert.equal(s.resultText(), text('a,b,c,d'), 'Result starts from base')
  assert.equal(s.applyNonConflicting('left'), 1)
  assert.equal(s.resultText(), text('A,b,c,d'))
  assert.equal(s.applyNonConflicting(), 1)
  assert.equal(s.resultText(), text('A,b,c,D'))
  assert.deepEqual(s.counts(), { conflicts: 0, nonConflicting: 0, resolved: true })
})

test('conflict: accept left, accept right, both (append), ignore, undo and redo', () => {
  const mk = () => new MergeSession(text('x,old,y'), text('x,mine,y'), text('x,theirs,y'))
  const s = mk()
  const i = s.views().findIndex((c) => c.kind === 'conflict')
  assert.deepEqual(s.counts(), { conflicts: 1, nonConflicting: 0, resolved: false })

  assert.ok(s.accept(i, 'left'))
  assert.equal(s.resultText(), text('x,mine,y'))
  assert.equal(s.counts().conflicts, 0, 'accepting one side resolves the conflict')
  assert.equal(s.views()[i].rightState, 'pending', 'the other side can still be appended')
  assert.ok(s.accept(i, 'right'))
  assert.equal(s.resultText(), text('x,mine,theirs,y'), 'right is appended after left')

  assert.ok(s.undo())
  assert.equal(s.resultText(), text('x,mine,y'))
  assert.ok(s.undo())
  assert.equal(s.resultText(), text('x,old,y'))
  assert.equal(s.undo(), false)
  assert.ok(s.redo())
  assert.ok(s.redo())
  assert.equal(s.resultText(), text('x,mine,theirs,y'))

  const r = mk()
  assert.ok(r.accept(i, 'right'))
  assert.ok(r.accept(i, 'left'))
  assert.equal(r.resultText(), text('x,theirs,mine,y'), 'order follows the clicks')

  const g = mk()
  assert.ok(g.ignore(i, 'left'))
  assert.equal(g.counts().conflicts, 1)
  assert.ok(g.ignore(i, 'right'))
  assert.equal(g.counts().conflicts, 0)
  assert.equal(g.resultText(), text('x,old,y'), 'ignoring both keeps base')

  const reset = mk()
  reset.accept(i, 'left')
  reset.reset()
  assert.equal(reset.resultText(), text('x,old,y'))
  assert.ok(reset.undo())
  assert.equal(reset.resultText(), text('x,mine,y'))
})

test('acceptAll resolves the rest in favour of one side', () => {
  const s = new MergeSession(text('a,b,c,d,e'), text('A,b,C1,d,e'), text('a,b,C2,d,E'))
  assert.deepEqual(s.counts(), { conflicts: 1, nonConflicting: 2, resolved: false })
  s.acceptAll('right')
  assert.equal(s.resultText(), text('a,b,C2,d,E'))
  assert.ok(s.counts().resolved)
})

test('manual edits in Result resolve the touched chunk and keep later spans in place', () => {
  const s = new MergeSession(text('a,b,c,d,e'), text('a,L,c,d,e'), text('a,R,c,d,E'))
  const views = s.views()
  const conflict = views.findIndex((c) => c.kind === 'conflict')
  const rightOnly = views.findIndex((c) => c.kind === 'right')
  assert.ok(s.setResultText(['a', 'hand 1', 'hand 2', 'c', 'd', 'e'].join('\n')))
  const after = s.views()
  assert.equal(after[conflict].edited, true)
  assert.equal(after[conflict].resolved, true)
  assert.deepEqual(after[conflict].result, { start: 1, end: 3 })
  assert.deepEqual(after[rightOnly].result, { start: 5, end: 6 }, 'later chunk shifted by one line')
  assert.equal(after[rightOnly].resolved, false)
  assert.ok(s.accept(rightOnly, 'right'))
  assert.equal(s.resultText(), text('a,hand 1,hand 2,c,d,E'))
  assert.ok(s.undo())
  assert.ok(s.undo())
  assert.equal(s.resultText(), text('a,b,c,d,e'))
})

test('CRLF line endings and a missing final newline are preserved', () => {
  const s = new MergeSession('a\r\nb\r\nc', 'a\r\nB\r\nc', 'a\r\nb\r\nC')
  s.applyNonConflicting()
  assert.equal(s.resultText(), 'a\r\nB\r\nC')
  assert.deepEqual(splitText('x\r\ny\r\n'), { lines: ['x', 'y'], eol: '\r\n', finalNewline: true })
})

test('identical edits on both sides merge cleanly (both-same)', () => {
  const s = new MergeSession(text('a,b,c'), text('a,B,c'), text('a,B,c'))
  assert.deepEqual(s.views().map((c) => c.kind), ['equal', 'both-same', 'equal'])
  assert.equal(s.resultText(), text('a,B,c'))
  assert.ok(s.counts().resolved)
})

test('added by both (empty base) is one conflict; accept both appends', () => {
  const s = new MergeSession('', text('mine 1,shared'), text('theirs 1,shared'))
  const views = s.views()
  assert.equal(views.filter((c) => c.kind === 'conflict').length, 1)
  assert.equal(s.resultText(), '')
  const i = views.findIndex((c) => c.kind === 'conflict')
  s.accept(i, 'left')
  s.accept(i, 'right')
  assert.equal(s.resultText(), text('mine 1,shared,theirs 1,shared'))
  assert.equal(s.findUnresolved(0, 1), -1)
})

test('findUnresolved walks conflicts in both directions', () => {
  const s = new MergeSession(text('a,b,c,d,e,f,g'), text('A,b,c,D1,e,f,G1'), text('a,b,c,D2,e,f,G2'))
  const conflicts = s.views().filter((c) => c.kind === 'conflict').map((c) => c.index)
  assert.equal(conflicts.length, 2)
  assert.equal(s.findUnresolved(-1, 1, true), conflicts[0])
  assert.equal(s.findUnresolved(conflicts[0], 1, true), conflicts[1])
  assert.equal(s.findUnresolved(conflicts[0], -1, true), conflicts[1], 'wraps')
})
