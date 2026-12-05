import type { CommandInfo, On, SessionRateLimit } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'

// Requirement 5: both accounts stay signed in, each in its own profile (claude-accounts). The panel switches to the
// other profile without signing in: it leaves the profile to open next and ends the session with /exit; the
// launcher opens that profile and continues the same conversation (the profiles share their conversations).

const NOW = Date.parse('2026-11-17T20:10:00')
const at = (local: string) => new Date(Date.parse(local)).toISOString()
const PROPS = {
  hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 12, bodyColumns: 160,
  scroll: { offset: 0, bodyRows: 12 }, view: {},
}
const HOME = '/home/jovyan/.claude-accounts'
const windows = (session: number, week: number): SessionRateLimit[] => [
  { kind: 'five_hour', percentUsed: session, resetsAt: at('2026-11-17T21:30:00') },
  { kind: 'seven_day', percentUsed: week, resetsAt: at('2026-11-23T09:00:00') },
]
const login = (displayName: string, emailAddress: string) => JSON.stringify({ oauthAccount: { displayName, emailAddress } })
const COMMANDS: CommandInfo[] = [
  { name: 'login', description: 'Sign in', source: 'builtin' },
  { name: 'exit', description: 'Exit the REPL', source: 'builtin' },
]

/** A machine with two profiles under HOME: `main` (this session) and `work`. Files as path -> text. */
function engine(on: On, usage: SessionRateLimit[], files: Record<string, string>, commands = COMMANDS) {
  mock.env(on, { HOME: '/home/jovyan', CLAUDE_CONFIG_DIR: `${HOME}/main`, CLAUDE_ACCOUNTS_HOME: HOME, CLAUDE_ACCOUNT: 'main' })
  mock.store(on)
  mock.clock(on, { now: NOW })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 200_000 }, rateLimits: usage } }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('ui.status', () => ({ value: undefined }))
  const toasts: string[] = []
  on('ui.toast', (_, e) => (toasts.push(e.text), { value: undefined }))
  const unix = (p: string) => p.replace(/^[A-Za-z]:/, '').replace(/\\/g, '/')
  on('fs.read', (_, e) => {
    const text = files[unix(e.path)]
    if (text === undefined) throw new Error(`ENOENT: ${unix(e.path)}`)
    return { value: text }
  })
  on('fs.write', (_, e) => {
    files[unix(e.path)] = e.text
    return { value: undefined }
  })
  on('fs.list', (_, e) => {
    const dir = unix(e.path ?? '')
    const names = new Set(Object.keys(files).filter(f => f.startsWith(`${dir}/`)).map(f => f.slice(dir.length + 1).split('/')[0]!))
    return { value: [...names].map(name => ({ name, kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false })) }
  })
  on('command.list', () => ({ value: commands }))
  const ran: string[] = []
  on('command.run', (_, e) => (ran.push(e.command), { text: '' }))
  return { toasts, ran }
}

const machine = (): Record<string, string> => ({
  [`${HOME}/main/.claude.json`]: login('Samy', 'samy.main@example.com'),
  [`${HOME}/work/.claude.json`]: login('Work', 'samy.work@example.com'),
  [`${HOME}/work/usage-flag.json`]: JSON.stringify({ limits: windows(55, 30), seenAt: NOW - 3_600_000 }),
})

describe('5 · both accounts signed in, one profile each', () => {
  test('the panel lists the other profile, signed in, with its usage and a "Switch" button', async ($, on) => {
    engine(on, windows(6, 18), machine())
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount({ plugin: 'usage-flag', surface: 'terminal', component: 'AbovePrompt', props: PROPS })

    expect((await ui.find({ type: 'Text', text: /^👤 / }))?.text).toBe('👤 Samy   ')
    await ui.press({ key: 'switch' })
    const shown = (await ui.findAll({ type: 'Text' })).map(t => t.text)
    expect(shown).toContain('samy.work@example.com  ')
    expect(shown).toContain('Session 55 % · Week 30 %  ')
    expect((await ui.find({ type: 'Button', key: 'use-0' }))?.props?.label).toBe('Switch')
    await ui.unmount()
  })

  test('"Switch" leaves the profile to open next and ends the session with /exit, no /login', async ($, on) => {
    const files = machine()
    const { ran, toasts } = engine(on, windows(6, 18), files)
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount({ plugin: 'usage-flag', surface: 'terminal', component: 'AbovePrompt', props: PROPS })

    await ui.press({ key: 'switch' })
    await ui.press({ key: 'use-0' })
    expect(files[`${HOME}/next`]).toBe('work')
    expect(ran).toEqual(['exit'])
    expect(toasts).toContain('Switching to Work…')
    await ui.unmount()
  })

  test('each profile leaves its usage in its own folder, for the other to show', async ($, on) => {
    const files = machine()
    engine(on, windows(6, 18), files)
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

    const saved = JSON.parse(files[`${HOME}/main/usage-flag.json`] ?? '{}')
    expect(saved.email).toBe('samy.main@example.com')
    expect(saved.profile).toBe('main')
    expect(saved.limits.map((w: { percentUsed: number }) => w.percentUsed)).toEqual([6, 18])
    // nothing written into the other profile
    expect(Object.keys(files).filter(f => f.startsWith(`${HOME}/work/`)).sort())
      .toEqual([`${HOME}/work/.claude.json`, `${HOME}/work/usage-flag.json`])
  })

  test('a profile never used with the flag shows its login, with no usage yet', async ($, on) => {
    const files = machine()
    delete files[`${HOME}/work/usage-flag.json`]
    engine(on, windows(6, 18), files)
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount({ plugin: 'usage-flag', surface: 'terminal', component: 'AbovePrompt', props: PROPS })

    await ui.press({ key: 'switch' })
    const shown = (await ui.findAll({ type: 'Text' })).map(t => t.text)
    expect(shown).toContain('samy.work@example.com  ')
    expect(shown).toContain('no usage yet  ')
    await ui.unmount()
  })

  test('when out, the notice names the other profile and says to switch to it', async ($, on) => {
    const { toasts } = engine(on, windows(100, 64), machine())
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

    expect(toasts).toEqual([
      'Samy is out until 21:30 (in 1 h 20 min). Work has room: press "Switch account" and switch to it.',
    ])
  })

  test('the shared conversations folder is not taken for an account', async ($, on) => {
    const files = machine()
    files[`${HOME}/.shared-projects/-home-jovyan/s.jsonl`] = '{}'
    engine(on, windows(6, 18), files)
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount({ plugin: 'usage-flag', surface: 'terminal', component: 'AbovePrompt', props: PROPS })

    await ui.press({ key: 'switch' })
    expect(await ui.find({ type: 'Button', key: 'use-0' })).toBeDefined() // work
    expect(await ui.find({ type: 'Button', key: 'use-1' })).toBeUndefined() // nothing more
    await ui.unmount()
  })

  test('"+ Add account" says how to add a profile', async ($, on) => {
    const { ran, toasts } = engine(on, windows(6, 18), machine())
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount({ plugin: 'usage-flag', surface: 'terminal', component: 'AbovePrompt', props: PROPS })

    await ui.press({ key: 'switch' })
    await ui.press({ key: 'add' })
    expect(ran).toEqual([])
    expect(toasts).toContain('To add an account, run in a terminal: claude-accounts add <name>')
    await ui.unmount()
  })

  test('without /exit, it says to type it', async ($, on) => {
    const files = machine()
    const { ran, toasts } = engine(on, windows(6, 18), files, [])
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount({ plugin: 'usage-flag', surface: 'terminal', component: 'AbovePrompt', props: PROPS })

    await ui.press({ key: 'switch' })
    await ui.press({ key: 'use-0' })
    expect(files[`${HOME}/next`]).toBe('work')
    expect(ran).toEqual([])
    expect(toasts).toContain('Type /exit to switch to Work')
    await ui.unmount()
  })
})
