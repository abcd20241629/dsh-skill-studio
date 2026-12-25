/**
 * Project-scoped JSON documents that belong to the v2 workflow:
 *   contract.json  the confirmed 立项契约
 *   testplan.json  the 测试方案书 (cases)
 *   loop.json      the auto-loop state (host-owned)
 */
import path from 'node:path'
import { projectDir } from './paths.js'
import { readJsonFile, writeJsonFile } from './project-store.js'

export const LOOP_STATES = ['idle', 'running', 'waiting_human', 'paused', 'stopped', 'done']

export function contractFile(project) {
  return path.join(projectDir(project.id), 'contract.json')
}

export function testplanFile(project) {
  return path.join(projectDir(project.id), 'testplan.json')
}

export function loopFile(project) {
  return path.join(projectDir(project.id), 'loop.json')
}

export async function readContract(project) {
  const doc = await readJsonFile(contractFile(project))
  return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : null
}

export async function saveContract(project, contract) {
  await writeJsonFile(contractFile(project), contract ?? {})
  return contract
}

export async function readTestplan(project) {
  const doc = await readJsonFile(testplanFile(project))
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.cases)) return null
  return doc
}

export async function saveTestplan(project, plan) {
  await writeJsonFile(testplanFile(project), plan ?? { cases: [] })
  return plan
}

export async function readLoop(project) {
  const doc = await readJsonFile(loopFile(project))
  const state = LOOP_STATES.includes(doc?.state) ? doc.state : 'idle'
  return {
    state,
    reason: typeof doc?.reason === 'string' ? doc.reason : null,
    updatedAt: doc?.updatedAt ?? null,
    lastNudgeAt: Number.isFinite(doc?.lastNudgeAt) ? doc.lastNudgeAt : 0,
  }
}

export async function saveLoop(project, loop) {
  const next = {
    state: LOOP_STATES.includes(loop?.state) ? loop.state : 'idle',
    reason: typeof loop?.reason === 'string' ? loop.reason : null,
    updatedAt: new Date().toISOString(),
    lastNudgeAt: Number.isFinite(loop?.lastNudgeAt) ? loop.lastNudgeAt : 0,
  }
  await writeJsonFile(loopFile(project), next)
  return next
}

/** True when this project has entered the v2 workflow (a contract or testplan exists). */
export async function isV2Project(project) {
  const [contract, plan] = await Promise.all([readContract(project), readTestplan(project)])
  return contract !== null || plan !== null
}
