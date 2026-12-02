import { z } from 'zod'
import { key } from './vendor/superagent/src/core/index.ts'

const memberName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/)
export const teamStep = z.object({
  instruction: z.string().trim().min(1).max(600),
  assignee: memberName,
  dependsOn: z.array(z.number().int().min(1).max(11)).max(11),
  requiresReview: z.boolean(),
}).strict()
export type TeamStep = z.infer<typeof teamStep>
export type StepDecision = { step: number, attempt: number, task: string, assignee: string, report: string,
  summary: string, decision: 'accepted' | 'returned', by: string, reason?: string }
export type StepRun = { index: number, attempt: number, decisions: StepDecision[] }
export function taskName(run: StepRun) { return 'step-' + (run.index + 1) + '-v' + run.attempt }
export function stepPrompt(step: TeamStep, run: StepRun) {
  const before = step.dependsOn.map(n => {
    const done = run.decisions.findLast(d => d.step === n && d.decision === 'accepted')
    if (!done) throw Error('Missing accepted prerequisite')
    const limit = Math.floor(1500 / step.dependsOn.length)
    const summary = done.summary.length <= limit ? done.summary : done.summary.slice(0,limit) + '…'
    return '已验收的前置任务 ' + done.task + '，报告版本 ' + done.report + '，执行者 ' + done.assignee + '，交付：' + summary
  })
  const returned = run.decisions.findLast(d => d.step === run.index + 1 && d.decision === 'returned')
  return [...before, ...(returned ? ['上一版退回理由：' + returned.reason] : []),
    '只执行本步，原生任务 ID 必须为 ' + taskName(run) + '，指派给原生成员 ' + step.assignee + '。',
    step.instruction, '由该成员本人使用 member_complete_task 提交结果。组长收到后返回本步的交付报告，等待下一步派工。'].join('\n')
}
export function stageView(steps: TeamStep[], run: StepRun, report: {version: string, summary: string} | undefined,
  tasks: Record<string, {assignee: string, status: string}>) {
  const step = steps[run.index]!
  const task = taskName(run)
  const actual = tasks[task]
  const ready = Boolean(report && actual?.status === 'completed' && actual.assignee === step.assignee)
  const decision = run.decisions.findLast(d => d.step === run.index + 1 && d.attempt === run.attempt)
  const last = run.index === steps.length - 1
  return { number: run.index + 1, attempt: run.attempt, task, assignee: step.assignee, actual: actual?.assignee,
    requiresReview: step.requiresReview, last, ready, decision: decision?.decision, history: run.decisions,
    version: key('stage-view',task,report?.version ?? '',decision?.decision ?? ''),
    canAdvance: ready && (decision?.decision === 'returned' || !last && (decision?.decision === 'accepted' || !step.requiresReview)),
    canFinish: ready && last && decision?.decision !== 'returned' && (!step.requiresReview || decision?.decision === 'accepted') }
}
