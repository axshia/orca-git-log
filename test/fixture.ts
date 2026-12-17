// A small repository with a branch, a merge, a rename, an annotated tag and a remote ref.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export function makeRepo(): { dir: string; git: (...args: string[]) => string } {
  const dir = mkdtempSync(join(tmpdir(), 'orca-git-log-'))
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Ann',
    GIT_AUTHOR_EMAIL: 'ann@example.com',
    GIT_COMMITTER_NAME: 'Ann',
    GIT_COMMITTER_EMAIL: 'ann@example.com',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1'
  }
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Ann')
  git('config', 'user.email', 'ann@example.com')
  return { dir, git }
}

export function buildFixture() {
  const repo = makeRepo()
  const { dir, git } = repo
  writeFileSync(join(dir, 'a.txt'), 'one\ntwo\nthree\n')
  git('add', '.')
  git('commit', '-q', '-m', 'root commit')
  git('checkout', '-q', '-b', 'feat/login')
  mkdirSync(join(dir, 'src'))
  writeFileSync(join(dir, 'src', 'login.ts'), 'export const x = 1\n')
  git('add', '.')
  git('commit', '-q', '-m', 'Add login', '-m', 'Body line one.\n\nSecond paragraph.')
  git('checkout', '-q', 'main')
  writeFileSync(join(dir, 'a.txt'), 'one\nTWO\nthree\n')
  git('commit', '-q', '-am', 'Fix two')
  git('mv', 'a.txt', 'renamed.txt')
  git('commit', '-q', '-m', 'Rename a')
  git('merge', '-q', '--no-ff', 'feat/login', '-m', "Merge branch 'feat/login'")
  git('tag', '-a', 'v1.0', '-m', 'release')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  return repo
}
