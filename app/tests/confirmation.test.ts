import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import {
  answerFor,
  CONFIRM_FOR_MS,
  confirmationDialog,
  KEY_ENDING_LENGTH,
  keyEnding,
  notConfirmed,
  waitFor,
  type Confirmation,
} from '../main/confirmation'

/**
 * The steps that send somewhere new, confirmed in a dialog the main process draws (KV-296,
 * #36's T8): the words it shows, and that each handler asks before it keeps.
 */

const NOW = 1_800_000_000_000
const RELAY: Confirmation = { kind: 'relay', address: 'https://relay.example' }
const VIEWER: Confirmation = {
  kind: 'viewer',
  person: 'Pat',
  viewer: 'Ana',
  painNote: true,
  from: '7 August 2026',
  code: 'apple river 42',
  expiresAt: NOW + 10 * 60 * 1000,
}
const KEY: Confirmation = { kind: 'key', ending: 'WXYZ', replacing: null }
const REMOVAL: Confirmation = { kind: 'removal', person: 'Pat', viewer: 'Ana' }
const CARD: Confirmation = { kind: 'card', address: 'https://relay.example', replacing: false }
const CANCEL: Confirmation = { kind: 'card-cancel', used: '29 December 2026 at 09:00', ends: '1 January 2027 at 09:00' }
const FORGET: Confirmation = { kind: 'forget', viewer: 'Ana', relay: 'https://relay.example', since: '13 December 2026' }
const AGAIN: Confirmation = { kind: 'start-again', viewers: [], address: null }
const CLEAR: Confirmation = { kind: 'clear', viewers: ['Ana', 'Ben'], address: 'https://relay.example' }

describe('the dialog', () => {
  it.each([RELAY, VIEWER, KEY, REMOVAL, FORGET, CLEAR, AGAIN, CARD, CANCEL])('refuses by default, by Enter and by Escape alike: %o', (asked) => {
    const { box, answers } = confirmationDialog(asked)
    expect(box.defaultId).toBe(0)
    expect(box.cancelId).toBe(0)
    expect(answers[0]).toBe('no')
    expect(answers.filter((a) => a === 'yes')).toHaveLength(1)
    expect(box.buttons).toHaveLength(answers.length)
    // The refusal reads as one, and the yes as one.
    expect(box.buttons[0]).toMatch(/^(No|Don't)/)
    expect(box.buttons[answers.indexOf('yes')]).not.toMatch(/^(No|Don't|The codes)/)
    expect(box.type).toBe('question')
    expect(box.noLink).toBe(true)
  })

  it('shows the relay’s address as it will be kept', () => {
    const { box } = confirmationDialog(RELAY)
    expect(box.message).toBe('Keep this relay for sharing?')
    expect(box.detail).toContain('\n\nhttps://relay.example\n\n')
  })

  it('asks before a share ends, keeping sharing by default, and says what removing does and does not do (KV-300)', () => {
    const { box, answers } = confirmationDialog({ kind: 'removal', person: 'Pat', viewer: 'Ana' })
    expect(box.message).toBe("Stop sharing Pat's check-ins with Ana?")
    expect(box.buttons).toEqual(['No, keep sharing', 'Stop sharing'])
    expect(answers).toEqual(['no', 'yes'])
    expect(box.detail).toContain('Ana will get nothing new from now on')
    expect(box.detail).toContain('a phone that never connects again keeps it')
    expect(box.detail).toContain('Ana is told only that sharing has ended.')
    expect(confirmationDialog({ kind: 'removal', person: null, viewer: 'Ana' }).box.message).toBe(
      "Stop sharing this person's check-ins with Ana?",
    )
    expect(notConfirmed('removal', 'no')).toBe('Nobody was removed: it was not confirmed.')
  })

  it('asks before someone being removed is taken off without the relay, and says what that leaves (review of #301)', () => {
    const { box, answers } = confirmationDialog(FORGET)
    expect(box.message).toBe('Take Ana off this list without the relay?')
    expect(box.buttons).toEqual(['No, keep asking the relay', 'Take them off'])
    expect(answers).toEqual(['no', 'yes'])
    expect(box.detail).toContain("The relay at https://relay.example has not ended Ana's share since you removed them on 13 December 2026.")
    expect(box.detail).toContain('is not told that sharing has ended')
    expect(box.detail).toContain('Do this only if the relay is gone for good')
    expect(confirmationDialog({ ...FORGET, relay: null } as Confirmation).box.detail).toMatch(/^The relay has not ended/)
    expect(notConfirmed('forget', 'timed-out')).toMatch(/^Nobody was taken off the list: /)
  })

  it('names who had access before the list of them is cleared, the first few of many (KV-342)', () => {
    const { box } = confirmationDialog(CLEAR)
    expect(box.detail).toContain('The relay at https://relay.example says a recovery card ended sharing with everyone.')
    expect(box.detail).toContain("On this computer's list: Ana and Ben.")
    expect(box.detail).toContain('changes nothing on their phones')
    const many = (n: number): string =>
      confirmationDialog({ ...CLEAR, viewers: Array.from({ length: n }, (_, i) => `N${String(i)}`) } as Confirmation).box.detail
    expect(many(1)).toContain('list: N0.')
    expect(many(8)).toContain('N6 and N7.')
    expect(many(9)).toContain('N7 and 1 more person.')
    expect(many(400)).toContain('N7 and 392 more people.')
    expect(notConfirmed('clear', 'no')).toBe('The list was not cleared: it was not confirmed.')
  })

  it('says what starting sharing again keeps, and that it ends nobody’s sharing (KV-357)', () => {
    const { box } = confirmationDialog(AGAIN)
    expect(box.message).toBe('Start sharing again from the beginning?')
    expect(box.detail).toMatch(/set aside on this computer, not deleted/)
    expect(box.detail).toMatch(/does not end sharing with anyone.*until a recovery card ends that/)
    expect(box.detail).toContain('The relay takes this computer only after a recovery card')
    expect(box.detail).toContain('The check-ins on this computer are not changed.')
    expect(box.detail).not.toContain('On the list now')
    const known = confirmationDialog({ ...AGAIN, viewers: ['Ana', 'Ben'], address: 'https://relay.example' } as Confirmation).box
    expect(known.detail).toContain('On the list now: Ana and Ben.')
    expect(known.detail).toContain('The relay at https://relay.example takes this computer')
    expect(notConfirmed('start-again', 'no')).toBe('Nothing was set aside: it was not confirmed.')
  })

  it('asks before a recovery card is made, saying the one there is stops working only when there is one (KV-340)', () => {
    const { box } = confirmationDialog(CARD)
    expect(box.message).toBe('Make a recovery card?')
    expect(box.detail).toContain('\n\nhttps://relay.example\n\n')
    expect(box.detail).not.toContain('stops working')
    const replacing = confirmationDialog({ ...CARD, replacing: true } as Confirmation).box
    expect(replacing.message).toBe('Make a new recovery card, in place of the one there is?')
    expect(replacing.detail).toContain('The card there is now stops working')
    expect(replacing.buttons[0]).toBe('No, keep the one there is')
    expect(notConfirmed('card', 'no')).toBe('No card was made: it was not confirmed.')
  })

  it('asks before a used card is cancelled, letting sharing end by default (KV-340)', () => {
    const { box } = confirmationDialog(CANCEL)
    expect(box.buttons).toEqual(['No, let sharing end', 'Cancel it, go on sharing'])
    expect(box.detail).toContain('used on 29 December 2026 at 09:00')
    expect(box.detail).toContain('ends for everyone on 1 January 2027 at 09:00')
    expect(notConfirmed('card-cancel', 'timed-out')).toMatch(/^Nothing was cancelled, so sharing still ends: /)
  })

  // Review of #341: one was worded to them, and the other to someone else at the computer.
  it('says of making a card and of cancelling one alike that it is the person’s to do', () => {
    for (const asked of [CARD, { ...CARD, replacing: true } as Confirmation, CANCEL]) {
      const { box } = confirmationDialog(asked)
      expect(box.detail).toContain('It is for the person whose check-ins these are to ')
      expect(`${box.message} ${box.detail}`).not.toMatch(/\byour?\b/i)
    }
  })

  it('shows whose check-ins, who, the pain note and the code for an approval', () => {
    const { box } = confirmationDialog(VIEWER)
    expect(box.message).toBe("Let Ana see Pat's check-ins?")
    expect(box.detail).toContain('Whose check-ins: Pat\n')
    expect(box.detail).toContain('Who will see them: Ana\n')
    // Those already written go with the history they are given (KV-355).
    expect(box.detail).toContain('The pain note: shared with them, any already written in their history included\n')
    expect(confirmationDialog({ ...VIEWER, from: null } as Confirmation).box.detail).toContain(
      'The pain note: shared with them\n',
    )
    expect(box.detail).toContain('\n\napple river 42\n\n')
    expect(confirmationDialog({ ...VIEWER, painNote: false } as Confirmation).box.detail).toContain(
      'The pain note: not shared with them\n',
    )
  })

  it('shows the day their history would begin, as main read it, or that nothing before today is shared (review of #299)', () => {
    expect(confirmationDialog(VIEWER).box.detail).toContain(
      'Their history: from 7 August 2026, nothing before it\n',
    )
    expect(confirmationDialog({ ...VIEWER, from: null } as Confirmation).box.detail).toContain(
      'Their history: from now on, nothing from before today\n',
    )
  })

  // Review of #297: the dialog's own words told the person to refuse a code that differs, and
  // a refusal then left the pairing open to be asked about again.
  it('offers the codes differing as an answer of its own for an approval, and says any but yes closes it', () => {
    const { box, answers } = confirmationDialog(VIEWER)
    expect(answers).toEqual(['no', 'codes-differ', 'yes'])
    expect(box.buttons).toEqual(["No, don't share", 'The codes differ', 'Yes, share'])
    expect(box.detail).toContain('say the codes differ')
    expect(box.detail).toContain('Anything but yes closes this pairing, and nobody is added.')
  })

  it('calls someone kept from before names “this person”, as the dashboard does', () => {
    const { box } = confirmationDialog({ ...VIEWER, person: null } as Confirmation)
    expect(box.message).toBe("Let Ana see this person's check-ins?")
    expect(box.detail).toContain('Whose check-ins: this person, not named on this computer yet\n')
  })

  it('shows a key by its last four characters only, and where to check them', () => {
    const key = 'sk-0123456789abcdefWXYZ'
    expect(keyEnding(key)).toBe('WXYZ')
    expect(KEY_ENDING_LENGTH).toBe(4)
    const { box } = confirmationDialog({ kind: 'key', ending: keyEnding(key), replacing: null })
    expect(box.detail).toContain('The key ends in WXYZ.\n\n')
    expect(box.detail).not.toContain('replaces')
    expect(box.detail).not.toContain(key.slice(0, -KEY_ENDING_LENGTH))
    // Review of #297: the field hid the key, so the person is told what to compare it with.
    expect(box.detail).toContain('Check that this matches the end of the key on your SmartSpectra page.')
    // What to check and when to refuse, before what the key's account is told (review of #373).
    const at = ['The key ends in', 'Check that', 'Keep it only if', 'Presage'].map((words) => box.detail.indexOf(words))
    expect(at).not.toContain(-1)
    expect(at).toEqual([...at].sort((a, b) => a - b))
  })

  it('names the ending of the key it would replace', () => {
    const { box } = confirmationDialog({ kind: 'key', ending: 'WXYZ', replacing: 'ABCD' })
    expect(box.detail).toContain('The key ends in WXYZ. It replaces the key ending in ABCD.\n\n')
  })

  it('says each way of keeping nothing for what it was', () => {
    expect(notConfirmed('relay', 'no')).toBe('The relay was not kept: it was not confirmed.')
    expect(notConfirmed('key', 'timed-out')).toBe(
      'The key was not kept: nobody answered the question in time, which counts as no.',
    )
    expect(notConfirmed('viewer', 'not-shown')).toBe(
      'Nobody was given access: the question confirming it could not be shown.',
    )
  })
})

// Review of #297: sharing's calls queue behind an open question, so one nobody answers ends.
describe('how long a question waits', () => {
  it('waits a few minutes, and for an approval no longer than its pairing lasts', () => {
    expect(CONFIRM_FOR_MS).toBe(3 * 60 * 1000)
    expect(waitFor(RELAY, NOW)).toBe(CONFIRM_FOR_MS)
    expect(waitFor(KEY, NOW)).toBe(CONFIRM_FOR_MS)
    expect(waitFor(VIEWER, NOW)).toBe(CONFIRM_FOR_MS)
    expect(waitFor({ ...VIEWER, expiresAt: NOW + 40_000 } as Confirmation, NOW)).toBe(40_000)
    expect(waitFor({ ...VIEWER, expiresAt: NOW - 1 } as Confirmation, NOW)).toBeLessThanOrEqual(0)
  })

  it('reads the button pressed, unless the wait ran out first', () => {
    const shown = confirmationDialog(VIEWER)
    expect(answerFor(shown, 2, false)).toBe('yes')
    expect(answerFor(shown, 1, false)).toBe('codes-differ')
    expect(answerFor(shown, 0, false)).toBe('no')
    // A box closed by its time reports its cancel button; the yes is never read from it.
    expect(answerFor(shown, 2, true)).toBe('timed-out')
    expect(answerFor(shown, 0, true)).toBe('timed-out')
    expect(answerFor(shown, 9, false)).toBe('no')
  })
})

describe('each handler asks before it keeps', () => {
  const source = ts.createSourceFile(
    'index.ts',
    readFileSync(join(__dirname, '../main/index.ts'), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  )
  const nodes: ts.Node[] = []
  const walk = (node: ts.Node): void => {
    nodes.push(node)
    ts.forEachChild(node, walk)
  }
  walk(source)
  const text = (node: ts.Node): string => node.getText(source)

  /** The listener `handle(channel, …)` registers, and the name of its event parameter. */
  const listener = (channel: string): { fn: ts.ArrowFunction; event: string } => {
    const call = nodes.find(
      (n): n is ts.CallExpression =>
        ts.isCallExpression(n) &&
        text(n.expression) === 'handle' &&
        n.arguments[0] !== undefined &&
        ts.isStringLiteral(n.arguments[0]) &&
        n.arguments[0].text === channel,
    )
    const fn = call?.arguments[1]
    if (fn === undefined || !ts.isArrowFunction(fn)) throw new Error(`no listener for ${channel}`)
    const event = fn.parameters[0]?.name.getText(source)
    if (event === undefined || event.startsWith('_')) throw new Error(`${channel}'s listener takes no event`)
    return { fn, event }
  }
  const callsIn = (fn: ts.Node, callee: string): ts.CallExpression[] => {
    const found: ts.CallExpression[] = []
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && text(n.expression) === callee) found.push(n)
      ts.forEachChild(n, visit)
    }
    visit(fn)
    return found
  }

  it.each([
    ['sharing:setRelay', 'sharing.setRelay'],
    ['sharing:approve', 'sharing.approve'],
    ['sharing:remove', 'sharing.remove'],
    ['sharing:forget', 'sharing.forget'],
  ])('%s hands sharing a confirm drawn over the window that asked', (channel, callee) => {
    const { fn, event } = listener(channel)
    const calls = callsIn(fn, callee)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.arguments.map(text)[1]).toBe(`confirmIn(${event})`)
  })

  it.each([
    ['sharing:makeCard', 'sharing.makeCard', ['confirmIn', 'openCardIn']],
    ['sharing:cancelCard', 'sharing.cancelCard', ['confirmIn']],
    ['sharing:clearEnded', 'sharing.clearEnded', ['confirmIn']],
    ['sharing:startAgain', 'sharing.startAgain', ['confirmIn']],
  ])('%s is confirmed, and drawn, over the window that asked (KV-340)', (channel, callee, by) => {
    const { fn, event } = listener(channel)
    const calls = callsIn(fn, callee)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.arguments.map(text)).toEqual(by.map((f) => `${f}(${event})`))
  })

  it('setup:setApiKey asks about a new key before it is kept, and returns on anything but yes', () => {
    const { fn, event } = listener('setup:setApiKey')
    if (!ts.isBlock(fn.body)) throw new Error('setup:setApiKey has no body')
    const statements = fn.body.statements
    // The key captures use now, read before the question: the same key typed again asks
    // nothing (review of #297), and a new one names the ending of the key it replaces.
    const inUse = statements.findIndex((s) => text(s) === 'const inUse = apiKey.current();')
    const asks = statements.findIndex((s) => ts.isIfStatement(s) && text(s.expression) === 'inUse !== key')
    const keeps = statements.findIndex((s) => callsIn(s, 'keys.set').length > 0)
    expect(inUse).toBeGreaterThanOrEqual(0)
    expect(asks).toBeGreaterThan(inUse)
    expect(keeps).toBeGreaterThan(asks)
    const ask = statements[asks] as ts.IfStatement
    if (!ts.isBlock(ask.thenStatement) || ask.elseStatement !== undefined) {
      throw new Error('the question is not a block')
    }
    const inside = ask.thenStatement.statements.map(text)
    // Of the key checked here, by its ending: never the page's text shown back.
    expect(inside).toContain('const replacing = inUse === null ? null : keyEnding(inUse);')
    expect(inside).toContain(
      `const answer = await confirmIn(${event})({ kind: "key", ending: keyEnding(key), replacing });`,
    )
    const refuses = ask.thenStatement.statements.at(-1) as ts.Node
    if (!ts.isIfStatement(refuses) || !ts.isBlock(refuses.thenStatement)) throw new Error('no refusal')
    expect(text(refuses.expression)).toBe('answer !== "yes"')
    expect(refuses.thenStatement.statements.map((s) => ts.isReturnStatement(s))).toEqual([true])
    expect(callsIn(fn, 'keys.set').map((c) => c.arguments.map(text))).toEqual([['key']])
  })

  it('confirmIn draws the dialog over the window that asked, ends it in time, and reads its answer', () => {
    const declared = nodes.find(
      (n): n is ts.VariableDeclaration => ts.isVariableDeclaration(n) && text(n.name) === 'confirmIn',
    )
    expect(declared).toBeDefined()
    const body = text(declared as ts.Node)
    expect(body).toContain('BrowserWindow.fromWebContents(event.sender)')
    expect(body).toContain('if (window === null) return "not-shown"')
    expect(body).toContain('const wait = waitFor(asked, Date.now())')
    expect(body).toContain('if (wait <= 0) return "timed-out"')
    expect(body).toContain('const signal = AbortSignal.timeout(wait)')
    expect(body).toContain('const shown = confirmationDialog(asked)')
    expect(body).toContain('dialog.showMessageBox(window, { ...shown.box, signal })')
    expect(body).toContain('return answerFor(shown, response, signal.aborted)')
  })
})

// Review of #297: the claim is about every module in main, so every module is read, and a
// box drawn by `showMessageBoxSync`, or off another name for `dialog`, counts too.
describe('nothing else in main asks a question in a message box', () => {
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : [],
    )
  const MAIN = join(__dirname, '../main')
  const boxes = files(MAIN).flatMap((path) => {
    const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true)
    const found: string[] = []
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n)) {
        const callee = n.expression
        const name = ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : ts.isIdentifier(callee)
            ? callee.text
            : ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression)
              ? callee.argumentExpression.text
              : null
        if (name === 'showMessageBox' || name === 'showMessageBoxSync') {
          found.push(`${path.slice(MAIN.length + 1).replaceAll('\\', '/')}: ${n.getText(source)}`)
        }
      }
      ts.forEachChild(n, visit)
    }
    visit(source)
    return found
  })

  it('draws one, in confirmIn', () => {
    expect(boxes).toEqual(['index.ts: dialog.showMessageBox(window, { ...shown.box, signal })'])
  })
})
