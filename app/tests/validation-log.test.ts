import { describe, expect, it } from 'vitest'
import { CHANGES_PRINTED, createValidationLog } from '../main/validation-log'

describe('createValidationLog (KV-234)', () => {
  it('prints nothing for a capture the SDK never judged', () => {
    const log = createValidationLog(0)
    log.shown('Sit back a little.', 500)

    expect(log.lines()).toEqual([])
  })

  it('counts each code by the second, with how often it changed', () => {
    const log = createValidationLog(1_000)
    for (const at of [0, 30, 60]) log.reported('kTooDark', 1_000 + at)
    for (const [i, name] of ['kTooDark', 'kFaceTooClose', 'kTooDark', 'kFaceTooClose', 'kFaceTooClose'].entries()) {
      log.reported(name, 2_000 + i * 30)
    }

    expect(log.lines()).toEqual([
      '[capture] what the camera reported, second by second:',
      '[capture]   0.0s kTooDark 3',
      '[capture]   1.0s kFaceTooClose 3, kTooDark 2; changed 3 times',
      '[capture] second 1 changed most, in order: kTooDark 1, kFaceTooClose 1, kTooDark 1, kFaceTooClose 2',
    ])
  })

  it('says so when a second had no report: silence is one of the answers', () => {
    const log = createValidationLog(0)
    log.reported('kTooDark', 100)
    log.reported('kOk', 2_100)

    expect(log.lines()).toContain('[capture]   1.0s nothing reported')
  })

  it('puts the lines the person was shown among them, where they came', () => {
    const log = createValidationLog(0)
    log.reported('kFaceTooClose', 100)
    log.shown('Sit back a little.', 500)
    log.reported('kOk', 1_100)
    log.shown(null, 1_600)

    expect(log.lines().slice(1, 5)).toEqual([
      '[capture]   0.0s kFaceTooClose 1',
      '[capture]   0.5s shown "Sit back a little."',
      '[capture]   1.0s kOk 1',
      '[capture]   1.6s the line was taken down',
    ])
  })

  it('prints only the start of a second that changed at every frame', () => {
    const log = createValidationLog(0)
    for (let i = 0; i < 40; i++) log.reported(i % 2 === 0 ? 'kTooDark' : 'kFaceTooClose', i * 20)
    const last = log.lines().at(-1)!

    expect(last.split(', ').length - 1).toBe(CHANGES_PRINTED)
    expect(last.endsWith(' …')).toBe(true)
  })
})
