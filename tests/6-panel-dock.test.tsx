import type { CommandInfo, On, SessionRateLimit } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'

// Requirement 6: in fullscreen (/tui fullscreen) the flag is a panel docked beside the chat, always in view, not a
// line above the prompt. It holds the same: account, usage, the other account, "Switch account" and its list.
// Where the panel cannot dock (not fullscreen, too narrow), the line above the prompt stays. (Closing the panel by
// hand brings the line back too; the test kit cannot raise the person's close, so that path is checked by hand.)

const NOW = Date.parse('2026-11-17T20:10:00')
const at = (local: string) => new Date(Date.parse(local)).toISOString()
const BAND = {
  hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 12, bodyColumns: 160,
  scroll: { offset: 0, bodyRows: 12 }, view: {},
}
const PANE = {
  title: 'Usage', isFocused: false, bodyColumns: 40, placement: 'dock' as const,
  scroll: { offset: 0, bodyRows: 30 }, view: {},
}
const FULLSCREEN = { columns: 170, rows: 45, isFullscreen: true }
const MAIN_SCREEN = { columns: 170, rows: 45, isFullscreen: false }
const HOME = '/home/jovyan/.claude-accounts'
const windows = (session: number, week: number): SessionRateLimit[] => [
  { kind: 'five_hour', percentUsed: session, resetsAt: at('2026-11-17T21:30:00') },
  { kind: 'seven_day', percentUsed: week, resetsAt: at('2026-11-23T09:00:00') },
]
const COMMANDS: CommandInfo[] = [{ name: 'exit', description: 'Exit', source: 'builtin' }]

/** Two profiles, `study` (this session) and `acc`; `panes` is what the surface has placed. */
function engine(on: On, panes: { placed: boolean } = { placed: true }) {
  const files: Record<string, string> = {
    [`${HOME}/study/.claude.json`]: JSON.stringify({ oauthAccount: { displayName: 'study', emailAddress: 'study@uni.example' } }),
    [`${HOME}/acc/.claude.json`]: JSON.stringify({ oauthAccount: { displayName: 'acc', emailAddress: 'acc@example.com' } }),
    [`${HOME}/acc/usage-flag.json`]: JSON.stringify({ limits: windows(0, 22), seenAt: NOW - 600_000 }),
  }
  mock.env(on, { HOME: '/home/jovyan', CLAUDE_CONFIG_DIR: `${HOME}/study`, CLAUDE_ACCOUNTS_HOME: HOME, CLAUDE_ACCOUNT: 'study' })
  mock.store(on)
  mock.clock(on, { now: NOW })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 200_000 }, rateLimits: windows(0, 32) } }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  const unix = (p: string) => p.replace(/^[A-Za-z]:/, '').replace(/\\/g, '/')
  on('fs.read', (_, e) => {
    const text = files[unix(e.path)]
    if (text === undefined) throw new Error(`ENOENT: ${unix(e.path)}`)
    return { value: text }
  })
  on('fs.write', (_, e) => ((files[unix(e.path)] = e.text), { value: undefined }))
  on('fs.list', () => ({ value: ['study', 'acc', '.shared-projects'].map(name => ({ name, kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false })) }))
  on('command.list', () => ({ value: COMMANDS }))
  const ran: string[] = []
  on('command.run', (_, e) => (ran.push(e.command), { text: '' }))
  // the surface's panes: what $.ui.open asked for, placed or waiting undrawn
  const opened: string[] = []
  on('ui.open', (_, e) => (opened.push(e.id), { value: { isPlaced: true as const } }))
  on('ui.panes', () => ({
    value: opened.map(id => ({ id, title: 'Usage', isShown: true, isFocused: false, isPlaced: panes.placed })),
  }))
  return { files, ran, opened }
}

const texts = async (ui: { findAll: (q: { type: 'Text' }) => Promise<{ text: string }[]> }) =>
  (await ui.findAll({ type: 'Text' })).map(t => t.text)

describe('6 · docked usage panel in fullscreen', () => {
  test('in fullscreen the panel opens, docked, and the line above the prompt gives way to it', async ($, on) => {
    const { opened } = engine(on)
    on('ui.render', { component: 'AbovePrompt' }, ($, e) => $.ui.resolve(e).Text({ children: 'engine' }))
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

    const band = await $.ui.mount({ plugin: 'usage-flag', surface: 'terminal', component: 'AbovePrompt', props: BAND, viewport: FULLSCREEN })
    expect(opened).toEqual(['usage'])
    await band.redraw() // the panel is placed now
    expect(await band.find({ type: 'Text', text: /^👤 / })).toBeUndefined()
    expect((await band.find({ type: 'Text' }))?.text).toBe('engine')
    await band.unmount()
  })

  test('the panel stacks the account, each window with its end, the other account and the button', async ($, on) => {
    engine(on)
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const pane = await $.ui.mount({ plugin: 'usage-flag', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'usage' })

    const shown = await texts(pane)
    expect(shown).toContain('👤 study')
    expect(shown).toContain('Session 0 %')
    expect(shown).toContain('  ends 21:30 (in 1 h 20 min)')
    expect(shown).toContain('Week 32 %')
    expect(shown).toContain('  ends Mon 09:00 (in 5 d 12 h)')
    expect(shown).toContain('↔ acc · Session 0 % · Week 22 % · seen 20:00')
    expect(await pane.find({ type: 'Button', key: 'switch' })).toBeDefined()
    // nothing wider than the panel's own line of text: no row is the band's long line
    expect(shown.some(t => t.includes('   Week'))).toBe(false)
    await pane.unmount()
  })

  test('"Switch account" in the panel lists the accounts, and "Switch" moves to the other', async ($, on) => {
    const { files, ran } = engine(on)
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const pane = await $.ui.mount({ plugin: 'usage-flag', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'usage' })

    await pane.press({ key: 'switch' })
    const shown = await texts(pane)
    expect(shown).toContain('study@uni.example  ')
    expect(shown).toContain('acc@example.com  ')
    expect(await pane.find({ type: 'Button', key: 'add' })).toBeDefined()
    await pane.press({ key: 'use-0' })
    expect(files[`${HOME}/next`]).toBe('acc')
    expect(ran).toEqual(['exit'])
    await pane.unmount()
  })

  test('off fullscreen, the line above the prompt stays and no panel opens', async ($, on) => {
    const { opened } = engine(on)
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const band = await $.ui.mount({ plugin: 'usage-flag', surface: 'terminal', component: 'AbovePrompt', props: BAND, viewport: MAIN_SCREEN })

    expect(opened).toEqual([])
    expect((await band.find({ type: 'Text', text: /^👤 / }))?.text).toBe('👤 study   ')
    await band.unmount()
  })

  test('where the panel cannot dock (a narrow terminal), the line above the prompt stays', async ($, on) => {
    const { opened } = engine(on, { placed: false })
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const band = await $.ui.mount({ plugin: 'usage-flag', surface: 'terminal', component: 'AbovePrompt', props: BAND, viewport: FULLSCREEN })
    await band.redraw()

    expect(opened).toEqual(['usage']) // asked once, waiting undrawn
    expect((await band.find({ type: 'Text', text: /^👤 / }))?.text).toBe('👤 study   ')
    await band.unmount()
  })
})
