import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import {
  AGREE,
  confirmationDialog,
  KEY_ENDING_LENGTH,
  keyEnding,
  NOT_CONFIRMED,
  type Confirmation,
} from '../main/confirmation'

/**
 * The steps that send somewhere new, confirmed in a dialog the main process draws (KV-296,
 * #36's T8): the words it shows, and that each handler asks before it keeps.
 */

const RELAY: Confirmation = { kind: 'relay', address: 'https://relay.example' }
const VIEWER: Confirmation = { kind: 'viewer', person: 'Pat', viewer: 'Ana', painNote: true, code: 'apple river 42' }
const KEY: Confirmation = { kind: 'key', ending: 'WXYZ' }

describe('the dialog', () => {
  it.each([RELAY, VIEWER, KEY])('refuses by default, by Enter and by Escape alike: %o', (asked) => {
    const d = confirmationDialog(asked)
    expect(d.defaultId).toBe(0)
    expect(d.cancelId).toBe(0)
    expect(AGREE).toBe(1)
    expect(d.buttons).toHaveLength(2)
    // The refusal reads as one, and the yes as one.
    expect(d.buttons[0]).toMatch(/^(No|Don't)/)
    expect(d.buttons[AGREE]).not.toMatch(/^(No|Don't)/)
    expect(d.type).toBe('question')
    expect(d.noLink).toBe(true)
  })

  it('shows the relay’s address as it will be kept', () => {
    const d = confirmationDialog(RELAY)
    expect(d.message).toBe('Keep this relay for sharing?')
    expect(d.detail).toContain('\n\nhttps://relay.example\n\n')
  })

  it('shows whose check-ins, who, the pain note and the code for an approval', () => {
    const d = confirmationDialog(VIEWER)
    expect(d.message).toBe("Let Ana see Pat's check-ins?")
    expect(d.detail).toContain('Whose check-ins: Pat\n')
    expect(d.detail).toContain('Who will see them: Ana\n')
    expect(d.detail).toContain('The pain note: shared with them\n')
    expect(d.detail).toContain('\n\napple river 42\n\n')
    expect(confirmationDialog({ ...VIEWER, painNote: false } as Confirmation).detail).toContain(
      'The pain note: not shared with them\n',
    )
  })

  it('calls someone kept from before names “this person”, as the dashboard does', () => {
    const d = confirmationDialog({ ...VIEWER, person: null } as Confirmation)
    expect(d.message).toBe("Let Ana see this person's check-ins?")
    expect(d.detail).toContain('Whose check-ins: this person, not named on this computer yet\n')
  })

  it('shows a key by its last four characters only', () => {
    const key = 'sk-0123456789abcdefWXYZ'
    expect(keyEnding(key)).toBe('WXYZ')
    expect(KEY_ENDING_LENGTH).toBe(4)
    const d = confirmationDialog({ kind: 'key', ending: keyEnding(key) })
    expect(d.detail).toContain('The key ends in WXYZ.')
    expect(d.detail).not.toContain(key.slice(0, -KEY_ENDING_LENGTH))
  })

  it('says each refusal kept nothing', () => {
    for (const words of Object.values(NOT_CONFIRMED)) expect(words).toMatch(/not confirmed/)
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
  ])('%s hands sharing a confirm drawn over the window that asked', (channel, callee) => {
    const { fn, event } = listener(channel)
    const calls = callsIn(fn, callee)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.arguments.map(text)[1]).toBe(`confirmIn(${event})`)
  })

  it('setup:setApiKey asks before the key is kept, and returns on a no', () => {
    const { fn, event } = listener('setup:setApiKey')
    if (!ts.isBlock(fn.body)) throw new Error('setup:setApiKey has no body')
    const statements = fn.body.statements
    const asks = statements.findIndex(
      (s) =>
        ts.isIfStatement(s) &&
        text(s.expression).startsWith(`!(await confirmIn(${event})(`) &&
        (ts.isReturnStatement(s.thenStatement) ||
          (ts.isBlock(s.thenStatement) &&
            s.thenStatement.statements.length === 1 &&
            ts.isReturnStatement(s.thenStatement.statements[0] as ts.Node))),
    )
    const keeps = statements.findIndex((s) => callsIn(s, 'keys.set').length > 0)
    expect(asks).toBeGreaterThanOrEqual(0)
    expect(keeps).toBeGreaterThan(asks)
    // Of the key checked here, by its ending: never the page's text shown back.
    expect(text(statements[asks] as ts.Node)).toContain('ending: keyEnding(key)')
    expect(callsIn(fn, 'keys.set').map((c) => c.arguments.map(text))).toEqual([['key']])
  })

  it('confirmIn draws the dialog over the window that asked, and agrees only on the yes', () => {
    const declared = nodes.find(
      (n): n is ts.VariableDeclaration => ts.isVariableDeclaration(n) && text(n.name) === 'confirmIn',
    )
    expect(declared).toBeDefined()
    const body = text(declared as ts.Node)
    expect(body).toContain('BrowserWindow.fromWebContents(event.sender)')
    expect(body).toContain('if (window === null) return false')
    expect(body).toContain('dialog.showMessageBox(window, confirmationDialog(asked))')
    expect(body).toContain('return response === AGREE')
    // Nowhere else in main draws one, so no step keeps something past a dialog of its own.
    expect(nodes.filter((n) => ts.isCallExpression(n) && text(n.expression) === 'dialog.showMessageBox')).toHaveLength(1)
  })
})
