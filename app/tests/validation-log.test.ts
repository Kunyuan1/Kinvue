import { describe, expect, it } from 'vitest'
import { createValidationLog, SILENCE_MS, type ValidationLog } from '../main/validation-log'

const start = (startedAt = 0): { log: ValidationLog; printed: string[] } => {
  const printed: string[] = []
  return { log: createValidationLog(startedAt, (line) => void printed.push(line)), printed }
}

describe('createValidationLog (KV-234)', () => {
  it('prints each code once it gives way, with how many reports and since when', () => {
    const { log, printed } = start(1_000)
    for (const at of [1_960, 1_993, 2_026]) log.reported('kTooDark', at)
    expect(printed).toEqual([])

    log.reported('kOk', 2_059)
    expect(printed).toEqual(['[capture]   1.059s kTooDark x3, since 0.960s'])
  })

  it('prints as it happens, so a capture that hangs leaves what came before', () => {
    const { log, printed } = start()
    log.reported('kTooDark', 100)
    log.reported('kFaceTooClose', 133)
    log.shown('Sit back a little.', 700)

    expect(printed).toHaveLength(2)
  })

  it('prints the code still being reported when the capture ends, and nothing after', () => {
    const { log, printed } = start()
    log.reported('kOk', 100)
    log.end(200)
    log.reported('kTooDark', 300)
    log.shown('Sit back a little.', 300)
    log.end(400)

    expect(printed).toEqual(['[capture]   0.200s kOk x1, since 0.100s'])
  })

  it('says so when nothing was reported for a while: silence is one of the answers', () => {
    const { log, printed } = start()
    log.reported('kOk', 100)
    log.reported('kOk', 100 + SILENCE_MS)
    log.end(650)

    expect(printed).toEqual([
      '[capture]   0.600s kOk x1, since 0.100s',
      '[capture]   0.600s nothing reported for 0.500s',
      '[capture]   0.650s kOk x1, since 0.600s',
    ])
  })

  it('keeps every line in the order of its time, shown ones included', () => {
    const { log, printed } = start()
    log.reported('kFaceTooClose', 1_500)
    log.shown('Sit back a little.', 1_960)
    log.reported('kOk', 1_990)
    log.shown(null, 2_600)
    log.end(2_600)

    const times = printed.map((line) => Number(/ ([\d.]+)s /.exec(line)![1]))
    expect(printed).toHaveLength(5)
    expect(times).toEqual([...times].sort((a, b) => a - b))
  })

  it('prints a line once, however often it is sent again', () => {
    const { log, printed } = start()
    log.shown('Sit back a little.', 400)
    log.shown('Sit back a little.', 4_400)
    log.shown(null, 5_000)

    expect(printed).toEqual([
      '[capture]   0.400s shown "Sit back a little."',
      '[capture]   5.000s the line was taken down',
    ])
  })
})
