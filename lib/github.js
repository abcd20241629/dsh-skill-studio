/**
 * GitHub sync for published skills: copies a published skill directory into
 * the dedicated library repository, commits, and pushes. Failure here never
 * rolls back the local publish.
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { safeRelPath } from './skill-files.js'

const execFileAsync = promisify(execFile)

async function git(repoDir, args, { allowFailure = false } = {}) {
  try {
    const result = await execFileAsync('git', ['-C', repoDir, ...args], {
      windowsHide: true,
      timeout: 120_000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    })
    return { ok: true, stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? '') }
  } catch (error) {
    const result = {
      ok: false,
      stdout: String(error?.stdout ?? ''),
      stderr: String(error?.stderr ?? error?.message ?? String(error)),
      code: error?.code,
    }
    if (allowFailure) return result
    throw Object.assign(new Error(result.stderr.trim() || 'git failed'), { code: 'git-failed', detail: result })
  }
}

async function fsExists(target) {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

/**
 * Sync one skill to the GitHub library repository.
 *
 * @param {object} options
 * @param {{github?: {repoDir?: string, enabled?: boolean}}} options.settings
 * @param {string} options.skillName directory name inside the repo
 * @param {string} options.sourceDir local skill directory to copy from (upsert)
 * @param {string[]} [options.files] unused placeholder for selective sync (full dir copy is used)
 * @param {string} [options.commitMessage]
 * @param {'upsert'|'delete'} [options.action]
 * @returns {Promise<{status:'synced'|'failed'|'unconfigured', detail:string}>}
 */
export async function syncPublished({
  settings,
  skillName,
  sourceDir,
  files,
  commitMessage,
  action = 'upsert',
} = {}) {
  const github = settings?.github ?? {}
  const repoDir = typeof github.repoDir === 'string' ? github.repoDir.trim() : ''
  if (repoDir === '') {
    return { status: 'unconfigured', detail: 'github.repoDir 未配置' }
  }
  if (typeof skillName !== 'string' || skillName === '') {
    return { status: 'failed', detail: 'skillName 缺失' }
  }
  const name = safeRelPath(skillName)
  if (name.includes('/')) {
    return { status: 'failed', detail: `skillName 不能包含路径分隔符: ${skillName}` }
  }

  try {
    if (!(await fsExists(repoDir))) {
      return { status: 'failed', detail: `仓库目录不存在: ${repoDir}` }
    }
    const target = path.join(repoDir, name)
    if (action === 'delete') {
      await fs.rm(target, { recursive: true, force: true })
    } else {
      if (typeof sourceDir !== 'string' || sourceDir === '') {
        return { status: 'failed', detail: 'sourceDir 缺失' }
      }
      if (!(await fsExists(sourceDir))) {
        return { status: 'failed', detail: `技能目录不存在: ${sourceDir}` }
      }
      await fs.rm(target, { recursive: true, force: true })
      await fs.mkdir(target, { recursive: true })
      await fs.cp(path.resolve(sourceDir), target, {
        recursive: true,
        force: true,
        filter: (source) => {
          const base = path.basename(source)
          return base !== '.git' && base !== 'node_modules'
        },
      })
    }

    await git(repoDir, ['add', '-A'])
    const staged = await git(repoDir, ['status', '--porcelain'], { allowFailure: true })
    if (staged.ok && staged.stdout.trim() === '') {
      return { status: 'synced', detail: '无改动，无需提交' }
    }
    const message = typeof commitMessage === 'string' && commitMessage.trim() !== ''
      ? commitMessage.trim()
      : `${action === 'delete' ? 'remove' : 'publish'} ${name}`

    const identity = await git(repoDir, ['config', 'user.email'], { allowFailure: true })
    const args = ['commit', '-m', message]
    if (!identity.ok || identity.stdout.trim() === '') {
      args.unshift('-c', 'user.email=skill-studio@localhost', '-c', 'user.name=skill-studio')
    }
    const committed = await git(repoDir, args, { allowFailure: true })
    if (!committed.ok) {
      const text = `${committed.stderr} ${committed.stdout}`.trim()
      if (/nothing to commit|no changes added to commit/i.test(text)) {
        return { status: 'synced', detail: '无改动，无需提交' }
      }
      return { status: 'failed', detail: text || 'git commit 失败' }
    }

    const pushed = await git(repoDir, ['push'], { allowFailure: true })
    if (!pushed.ok) {
      return { status: 'failed', detail: `本地已提交，push 失败: ${(pushed.stderr || pushed.stdout).trim()}` }
    }
    return { status: 'synced', detail: message }
  } catch (error) {
    return { status: 'failed', detail: error instanceof Error ? error.message : String(error) }
  }
}
