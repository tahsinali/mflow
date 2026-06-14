let audioCtx: AudioContext | null = null

function getCtx(): AudioContext {
  if (!audioCtx) audioCtx = new AudioContext()
  return audioCtx
}

function beep(ctx: AudioContext, frequency: number, startTime: number, duration: number) {
  const oscillator = ctx.createOscillator()
  const gainNode = ctx.createGain()
  oscillator.connect(gainNode)
  gainNode.connect(ctx.destination)
  oscillator.frequency.value = frequency
  oscillator.type = 'sine'
  gainNode.gain.setValueAtTime(0.4, startTime)
  gainNode.gain.exponentialRampToValueAtTime(0.001, startTime + duration)
  oscillator.start(startTime)
  oscillator.stop(startTime + duration)
}

let alarmInterval: ReturnType<typeof setInterval> | null = null

export function startAlarm() {
  const ctx = getCtx()
  const playPattern = () => {
    const now = ctx.currentTime
    beep(ctx, 880, now, 0.2)
    beep(ctx, 880, now + 0.3, 0.2)
  }
  playPattern()
  alarmInterval = setInterval(playPattern, 1500)
}

export function stopAlarm() {
  if (alarmInterval) {
    clearInterval(alarmInterval)
    alarmInterval = null
  }
}
