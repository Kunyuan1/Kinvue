import { describe, expect, it } from 'vitest'
import { createCallQueue, TOO_MANY_WAITING } from '../main/call-queue'

/** Sharing's calls, one at a time, with a bound on how many wait (review of #312). */

/** A call that runs until it is let go, noting when it starts. */
function calls() {
  const ran: string[] = []
  const work = (name: string) => {
    let go = (): void => undefined
    const until = new Promise<void>((done) => (go = done))
    return {
      go: () => go(),
      run: async () => {
        ran.push(name)
        await until
        return name
      },
    }
  }
  return { ran, work }
}

describe('sharing’s queue', () => {
  it('runs one at a time, in order, and goes on after one that fails', async () => {
    const q = createCallQueue(8)
    const { ran, work } = calls()
    const [a, b] = [work('a'), work('b')]
    const first = q.add(a.run)
    const failed = q.add(() => Promise.reject(new Error('broke')))
    const last = q.add(b.run)
    expect(ran).toEqual(['a'])
    a.go()
    expect(await first).toBe('a')
    await expect(failed).rejects.toThrow('broke')
    b.go()
    expect(await last).toBe('b')
  })

  it('goes on after a call that throws before it returns a promise', async () => {
    const q = createCallQueue(8)
    const thrown = q.add((): Promise<never> => {
      throw new Error('at once')
    })
    await expect(thrown).rejects.toThrow('at once')
    expect(await q.add(() => Promise.resolve(1))).toBe(1)
  })

  it('refuses a call past the most that may wait, and takes them again once there is room', async () => {
    const q = createCallQueue(2)
    const { work } = calls()
    const a = work('a')
    const running = q.add(a.run)
    const waiting = [q.add(() => Promise.resolve(1)), q.add(() => Promise.resolve(2))]
    await expect(q.add(() => Promise.resolve(3))).rejects.toThrow(TOO_MANY_WAITING)
    a.go()
    await running
    expect(await Promise.all(waiting)).toEqual([1, 2])
    expect(await q.add(() => Promise.resolve(4))).toBe(4)
  })

  it('runs what goes next after only the one running, in order, however many wait', async () => {
    const q = createCallQueue(2)
    const { ran, work } = calls()
    const a = work('a')
    const all = [q.add(a.run)]
    const quick = (name: string) => () => {
      ran.push(name)
      return Promise.resolve(name)
    }
    all.push(q.add(quick('waiting 1')), q.add(quick('waiting 2')))
    all.push(q.next(quick('next 1')), q.next(quick('next 2')))
    a.go()
    await Promise.all(all)
    expect(ran).toEqual(['a', 'next 1', 'next 2', 'waiting 1', 'waiting 2'])
  })
})
