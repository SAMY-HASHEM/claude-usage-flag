import type { CommandInfo, On, SessionRateLimit } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'

// the test runtime has timers; the plugin's type library (es2023 only) does not declare them
declare const setTimeout: (fn: (value?: unknown) => void, ms: number) => unknown

// Requirement 4: the flag is always up, and "Switch account" opens a panel: every account with its name, full email,
// session and weekly usage, then "+ Add account". Signing in never holds the press past its budget.

const NOW = Date.parse('2026-11-17T20:10:00')
const at = (local: string) => new Date(Date.parse(local)).toISOString()
const PROPS = {
  hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 12, bodyColumns: 160,
  scroll: { offset: 0, bodyRows: 12 }, view: {},
}
const ME = { displayName: 'Samy', emailAddress: 'samy.main@example.com' }
const windows = (session: number, week: number): SessionRateLimit[] => [
  { kind: 'five_hour', percentUsed: session, resetsAt: at('2026-11-17T21:30:00') },
  { kind: 'seven_day', percentUsed: week, resetsAt: at('2026-11-23T09:00:00') },
]
const WORK = { name: 'Work', email: 'samy.work@example.com', limits: windows(55, 30), seenAt: NOW - 3_600_000 }
const LOGIN: CommandInfo = { name: 'login', description: 'Sign in with your Anthropic account', source: 'builtin' }

function engine(on: On, usage: SessionRateLimit[], options: { store?: Record<string, unknown>; login?: 'hangs' } = {}) {
  mock.env(on, { HOME: '/home/jovyan' })
  mock.store(on, options.store)
  mock.clock(on, { now: NOW })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 200_000 }, rateLimits: usage } }))
  on('ui.status', () => ({ value: undefined }))
  const toasts: string[] = []
  on('ui.toast', (_, e) => (toasts.push(e.text), { value: undefined }))
  on('fs.read', () => ({ value: JSON.stringify({ oauthAccount: ME }) }))
  on('command.list', () => ({ value: [LOGIN] }))
  const ran: string[] = []
  on('command.run', (_, e) => {
    ran.push(e.command)
    // a real /login waits for the person to finish signing in in the browser
    return options.login === 'hangs' ? new Promise<{ text: string }>(() => undefined) : { text: '' }
  })
  return { toasts, ran }
}

const texts = async (ui: { findAll: (q: { type: 'Text' }) => Promise<{ text: string }[]> }) =>
  (await ui.findAll({ type: 'Text' })).map(t => t.text)

describe('4 · always-up flag and accounts panel', () => {
  test('the flag is up from the start, before any answer reported usage', async ($, on) => {
    engine(on, []) // no usage yet
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount({ plugin: 'usage-flag', surface: 'terminal', component: 'AbovePrompt', props: PROPS })

    expect((await ui.find({ type: 'Text', text: /^👤 / }))?.text).toBe('👤 Samy   ')
    expect(await ui.find({ type: 'Text', text: /^usage shows after the next answer/ })).toBeDefined()
    expect(await ui.find({ type: 'Button', key: 'switch' })).toBeDefined()
    await ui.unmount()
  })

  test('"Switch account" lists every account with its full email and usage, then "+ Add account"', async ($, on) => {
    engine(on, windows(6, 18), { store: { accounts: [WORK] } })
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount({ plugin: 'usage-flag', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
    expect((await texts(ui)).some(t => t.includes('@'))).toBe(false) // closed: no emails

    await ui.press({ key: 'switch' })
    const shown = await texts(ui)
    // the signed-in account
    expect(shown).toContain('Samy  ')
    expect(shown).toContain('samy.main@example.com  ')
    expect(shown).toContain('Session 6 % · Week 18 %')
    expect(shown).toContain('  · signed in')
    // the other account, with its own button
    expect(shown).toContain('Work  ')
    expect(shown).toContain('samy.work@example.com  ')
    expect(shown).toContain('Session 55 % · Week 30 %  ')
    expect(await ui.find({ type: 'Button', key: 'use-0' })).toBeDefined()
    // then the line to add one, and the switch button now closes the panel
    expect(await ui.find({ type: 'Button', key: 'add' })).toBeDefined()

    await ui.press({ key: 'switch' })
    expect(await ui.find({ type: 'Button', key: 'add' })).toBeUndefined()
    await ui.unmount()
  })

  test('"Sign in" on an account opens /login, says which account, and closes the panel', async ($, on) => {
    const { ran, toasts } = engine(on, windows(6, 18), { store: { accounts: [WORK] } })
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount({ plugin: 'usage-flag', surface: 'terminal', component: 'AbovePrompt', props: PROPS })

    await ui.press({ key: 'switch' })
    await ui.press({ key: 'use-0' })
    expect(ran).toEqual(['login'])
    expect(toasts).toContain('Sign in as samy.work@example.com')
    expect(await ui.find({ type: 'Button', key: 'add' })).toBeUndefined()
    await ui.unmount()
  })

  test('the press returns at once while /login waits for the browser', async ($, on) => {
    const { ran } = engine(on, windows(6, 18), { login: 'hangs' })
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount({ plugin: 'usage-flag', surface: 'terminal', component: 'AbovePrompt', props: PROPS })

    await ui.press({ key: 'switch' })
    const started = Date.now()
    const outcome = await Promise.race([
      ui.press({ key: 'add' }).then(() => 'returned'),
      new Promise(r => setTimeout(() => r('held'), 3_000)),
    ])
    expect(outcome).toBe('returned')
    expect(Date.now() - started).toBeLessThan(3_000)
    expect(ran).toEqual(['login'])
  })
})
