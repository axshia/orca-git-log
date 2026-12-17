// Shared data shapes between the worker (src/worker.ts) and the view (src/view.ts).
// Pure types: safe to import from both sides.

export type RefKind = 'head' | 'local' | 'remote' | 'tag'

/** One decoration from `git log --decorate=full` (`%D`). */
export type CommitRef = {
  kind: RefKind
  /** Short display name: `main`, `origin/main`, `v1.0`, `HEAD`. */
  name: string
  /** Full ref name, e.g. `refs/heads/main` (`HEAD` for HEAD). */
  full: string
  /** Remote name for remote branches (`origin`). */
  remote?: string
  /** For remote branches: the branch part without the remote (`main` for `origin/main`). */
  branch?: string
}

export type Commit = {
  hash: string
  short: string
  parents: string[]
  authorName: string
  authorEmail: string
  authorTime: number
  committerName: string
  committerEmail: string
  committerTime: number
  subject: string
  refs: CommitRef[]
  /** True when HEAD points to this commit. */
  isHead: boolean
}

export type FileStatus = 'M' | 'A' | 'D' | 'R' | 'C' | 'T' | 'U' | 'X'

export type ChangedFile = {
  status: FileStatus
  path: string
  oldPath?: string
  /** Similarity score for renames and copies (0-100). */
  score?: number
  additions: number | null
  deletions: number | null
  binary: boolean
}

export type CommitDetail = Commit & {
  body: string
  message: string
  files: ChangedFile[]
  filesTruncated: boolean
  additions: number
  deletions: number
}

export type DiffLineType = 'ctx' | 'add' | 'del' | 'meta'

export type DiffLine = {
  type: DiffLineType
  text: string
  oldNo: number | null
  newNo: number | null
}

export type DiffHunk = {
  header: string
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: DiffLine[]
}

export type ParsedDiff = {
  headers: string[]
  hunks: DiffHunk[]
  binary: boolean
}

export type RefInfo = {
  full: string
  name: string
  hash: string
  /** Commit the ref finally points to (peeled for annotated tags). */
  target: string
  time: number
  upstream?: string
  remote?: string
}

export type RefsResult = {
  root: string
  currentBranch: string | null
  head: string | null
  locals: RefInfo[]
  remotes: RefInfo[]
  tags: RefInfo[]
  me: { name: string; email: string }
}

export type WorkspaceItem = {
  id: string
  name: string
  path: string
  branch: string | null
  project: string | null
  kind: 'worktree' | 'folder'
}

export type WorkspacesResult = {
  workspaces: WorkspaceItem[]
  focusedId: string | null
  focusedName: string | null
}

export type SortOrder = 'topo' | 'date'

export type CommitQuery = {
  workspaceId?: string | null
  /** Revisions to show; empty or missing means every branch, remote and tag. */
  refs?: string[]
  search?: string
  regex?: boolean
  caseSensitive?: boolean
  /** An author pattern: an email or a name. */
  author?: string
  since?: string
  until?: string
  paths?: string[]
  sortOrder?: SortOrder
  skip?: number
  limit?: number
}

export type CommitsResult = {
  commits: Commit[]
  hasMore: boolean
  skip: number
  /** Commit found by hash search, listed first. */
  hashMatch?: string | null
}
