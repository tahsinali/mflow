import Task from '../models/Task'

export async function stageJobToStep(jobId: string, taskType: string, mode: 'ready' | 'done') {
  const tasks = await Task.find({ jobId })
  const target = tasks.find(t => t.get('taskType') === taskType)
  if (!target) throw new Error(`stageJobToStep: task ${taskType} not found on job ${jobId}`)
  const targetSeq = target.get('sequence') as number
  const now = new Date()
  for (const t of tasks) {
    const seq = t.get('sequence') as number
    if (seq < targetSeq) await Task.findByIdAndUpdate(t._id, { status: 'done', completedAt: now })
    else if (t._id.equals(target._id)) {
      await Task.findByIdAndUpdate(t._id,
        mode === 'done' ? { status: 'done', completedAt: now } : { status: 'ready', readyAt: now })
    }
  }
}
