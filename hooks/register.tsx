import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionRateLimit } from 'claude-code'

import type { Account, Known, Limit } from '../types'

// The usage flag, for Claude Code in the terminal: above the prompt, which account is signed in, how much of the
// 5-hour session and of the week it has used, when each window ends and how long until then. The same in short in
// the status line.
//
// Several accounts: each account the session has been signed in with is remembered with the usage it last showed,
// so the flag can say how the other account stands. When the signed-in account runs out, the flag says so and which
// remembered account still has room; the "Switch account" button opens /login to sign in with it. Switching is
// always the person's own: the plugin never changes the account by itself.

const limits = atom({ plugin: 'usage-flag', key: 'limits' } as const, [] as Limit[])
const now = atom({ plugin: 'usage-flag', key: 'now' } as const, 0)
const warned = atom({ plugin: 'usage-flag', key: 'warned' } as const, [] as string[])
const account = atom({ plugin: 'usage-flag', key: 'account' } as const, null as Account | null)
const known = atom({ plugin: 'usage-flag', key: 'known' } as const, [] as Known[])
const awaiting = atom({ plugin: 'usage-flag', key: 'awaiting' } as const, '')
const panel = atom({ plugin: 'usage-flag', key: 'panel' } as const, false)
const profiles = atom({ plugin: 'usage-flag', key: 'profiles' } as const, { home: '', current: '' })
const paneClosed = atom({ plugin: 'usage-flag', key: 'paneClosed' } as const, false)

/** Where the remembered accounts persist across sessions, in the plugin's own store. */
const STORE_KEY = 'accounts'
const KEEP_ACCOUNTS = 5

/**
 * The signed-in account, from the login record Claude Code keeps in its config file
 * (`$CLAUDE_CONFIG_DIR/.claude.json`, else `~/.claude.json`). Null with no login there.
 */
async function signedIn($: EngineInterface): Promise<Account | null> {
  try {
    const dir = (await $.env.get('CLAUDE_CONFIG_DIR')) ?? (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE'))
    if (!dir) return null
    const config = JSON.parse(await $.fs.read(`${dir.replace(/[\\/]+$/, '')}/.claude.json`)) as {
      oauthAccount?: { displayName?: string; fullName?: string; emailAddress?: string; organizationName?: string }
    }
    const o = config.oauthAccount
    if (!o?.emailAddress && !o?.displayName && !o?.fullName) return null
    return { name: o.displayName || o.fullName || undefined, email: o.emailAddress || undefined }
  } catch {
    return null // no config yet, one being written, or no access: keep what is shown
  }
}

/** The part of an email before the @: "samy" for samy@example.com. */
const short = (email?: string) => email?.split('@')[0] ?? ''

/**
 * The account's name alone ("Samy"), to keep the flag short. With no name, the start of the email. When another
 * remembered account has the same name, the start of the email follows it: "Samy (work)".
 */
function label(a: Account, all: readonly Account[] = []): string {
  if (!a.name) return short(a.email) || 'Account'
  const twin = all.some(o => o.email !== a.email && o.name === a.name)
  return twin && a.email ? `${a.name} (${short(a.email)})` : a.name
}

const NAME: Record<string, string> = { five_hour: 'Session', seven_day: 'Week', spend_limit: 'Spend' }
const ORDER = ['five_hour', 'seven_day', 'spend_limit']
/** The windows that stop the account answering when full. */
const BLOCKING = ['five_hour', 'seven_day']

const tone = (percent: number) => (percent >= 85 ? 'error' : percent >= 60 ? 'warning' : 'success')
const two = (n: number) => String(n).padStart(2, '0')

/** "21:30", or "Mon 09:00" when the window ends on another day. */
function endsAt(iso: string, nowMs: number): string {
  const end = new Date(iso), today = new Date(nowMs)
  const time = `${two(end.getHours())}:${two(end.getMinutes())}`
  if (end.toDateString() === today.toDateString()) return time
  return `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][end.getDay()]} ${time}`
}

/** "1 h 20 min", "12 min", "2 d 4 h". */
function left(iso: string, nowMs: number): string {
  const minutes = Math.max(0, Math.round((Date.parse(iso) - nowMs) / 60000))
  if (minutes >= 48 * 60) return `${Math.floor(minutes / 1440)} d ${Math.floor((minutes % 1440) / 60)} h`
  if (minutes >= 60) return `${Math.floor(minutes / 60)} h ${minutes % 60} min`
  return `${minutes} min`
}

const rank = (kind: string) => (ORDER.indexOf(kind) + 99) % 99 // unknown kinds last

const sorted = (list: readonly SessionRateLimit[] | Limit[]): Limit[] =>
  [...list]
    .map(l => ({ kind: l.kind, percentUsed: l.percentUsed, resetsAt: l.resetsAt }))
    .sort((a, b) => rank(a.kind) - rank(b.kind))

/** A remembered window as it stands now: a window whose end has passed has started again at 0 %. */
const asOf = (w: Limit, nowMs: number): Limit =>
  w.resetsAt && Date.parse(w.resetsAt) <= nowMs ? { kind: w.kind, percentUsed: 0 } : w

/** Whether an account with these windows can answer now. */
const hasRoom = (windows: Limit[], nowMs: number) =>
  windows.every(w => !BLOCKING.includes(w.kind) || asOf(w, nowMs).percentUsed < 100)

/** "Session 12 % · Week 7 %", a window whose end has passed as "0 % (reset)". */
function usageOf(limits: Limit[], nowMs: number): string {
  return limits.filter(w => BLOCKING.includes(w.kind)).map(w => {
    const reset = asOf(w, nowMs) !== w
    return `${NAME[w.kind] ?? w.kind} ${reset ? '0 % (reset)' : `${Math.round(w.percentUsed)} %`}`
  }).join(' · ')
}

const seen = (k: Known, nowMs: number) => `seen ${endsAt(new Date(k.seenAt).toISOString(), nowMs)}`

/** "↔ Samy (second) · Session 12 % · Week 7 % · seen 20:40" */
function otherLine(k: Known, all: readonly Account[], nowMs: number): string {
  return [`↔ ${label(k, all)}`, usageOf(k.limits, nowMs), seen(k, nowMs)].filter(Boolean).join(' · ')
}

/** Remembers the account with the windows it shows now, in the store and for drawing. */
async function remember($: EngineInterface, who: Account, windows: Limit[], clock: number): Promise<Known[]> {
  let list: Known[] = []
  try {
    const stored = await $.store.get(STORE_KEY)
    if (Array.isArray(stored)) list = stored as Known[]
  } catch { /* no store: remember for this session only */ }
  list = [{ ...who, limits: windows, seenAt: clock }, ...list.filter(k => k.email !== who.email)].slice(0, KEEP_ACCOUNTS)
  try { await $.store.set(STORE_KEY, list) } catch { /* as above */ }
  await update($, known, () => list)
  return list
}

/** Launched by `claude-accounts`: the folder of account profiles, and the one this session runs as. */
type Profiles = { home: string; current: string }

async function profileMode($: EngineInterface): Promise<Profiles | null> {
  try {
    const home = await $.env.get('CLAUDE_ACCOUNTS_HOME')
    const current = await $.env.get('CLAUDE_ACCOUNT')
    return home && current ? { home: home.replace(/[\\/]+$/, ''), current } : null
  } catch {
    return null
  }
}

/** The file in each profile folder where this plugin leaves that account's last usage. */
const USAGE_FILE = 'usage-flag.json'

async function readJson($: EngineInterface, path: string): Promise<any> {
  try { return JSON.parse(await $.fs.read(path)) } catch { return undefined }
}

/**
 * Profile mode: leaves this account's usage in its own folder, and reads every other profile's: its login record for
 * the name and email, the usage it last left. Each account keeps its own login, so switching needs no sign-in.
 */
async function profilesKnown($: EngineInterface, p: Profiles, who: Account | null, windows: Limit[], clock: number) {
  const mine: Known = { ...(who ?? {}), limits: windows, seenAt: clock, profile: p.current }
  if (windows.length) {
    try { await $.fs.write(`${p.home}/${p.current}/${USAGE_FILE}`, JSON.stringify(mine)) } catch { /* shown, not kept */ }
  }
  let names: string[] = []
  try {
    // every folder but this one and the launcher's own (.shared-projects, the conversations all profiles share)
    names = (await $.fs.list(p.home))
      .filter(e => e.kind === 'dir' && e.name !== p.current && !e.name.startsWith('.'))
      .map(e => e.name).sort()
  } catch { /* no folder: this account alone */ }
  const others: Known[] = []
  for (const name of names) {
    const saved = (await readJson($, `${p.home}/${name}/${USAGE_FILE}`)) as Known | undefined
    const login = (await readJson($, `${p.home}/${name}/.claude.json`))?.oauthAccount
    others.push({
      name: login?.displayName || login?.fullName || saved?.name || undefined,
      email: login?.emailAddress || saved?.email || undefined,
      limits: saved?.limits ?? [], seenAt: saved?.seenAt ?? 0, profile: name,
    })
  }
  const list = [mine, ...others]
  await update($, known, () => list)
  return list
}

/**
 * Keeps the windows and the account, writes the status line, warns once per window past 90 %, and once per window
 * that runs out. `measured` is true when the figures come from an answer the engine just measured.
 */
async function keep($: EngineInterface, list: readonly SessionRateLimit[], measured: boolean) {
  let windows = sorted(list)
  const clock = await $.clock.now()
  const who = await signedIn($)
  const before = await read($, account)
  if (who) {
    // a new login: the windows the session holds are still the previous account's until an answer is measured
    if (before && who.email !== before.email && !measured) await update($, awaiting, () => who.email ?? '?')
    if (measured) await update($, awaiting, () => '')
    await update($, account, () => who)
  }
  const waiting = await read($, awaiting)
  if (waiting && waiting === who?.email) windows = []
  await update($, limits, () => windows)
  await update($, now, () => clock)

  const p = await profileMode($)
  await update($, profiles, () => p ?? { home: '', current: '' })
  const all = p
    ? await profilesKnown($, p, who, windows, clock)
    : who?.email && windows.length ? await remember($, who, windows, clock) : await read($, known)
  const others = p ? all.filter(k => k.profile !== p.current) : all.filter(k => k.email !== who?.email)

  const session = windows.find(w => w.kind === 'five_hour') ?? windows[0]
  $.ui.status(session ? `⚑ ${NAME[session.kind] ?? session.kind} ${Math.round(session.percentUsed)} %` +
    (session.resetsAt ? ` · ends ${endsAt(session.resetsAt, clock)}` : '') : undefined)

  const told = [...(await read($, warned))] // a copy: what state hands back is frozen
  const tell = async (id: string, text: string) => {
    if (told.includes(id)) return
    told.push(id)
    await update($, warned, list => [...list, id].slice(-20))
    $.ui.toast(text)
  }
  for (const w of windows) {
    const id = `${w.kind}@${w.resetsAt ?? ''}`
    const until = w.resetsAt ? ` until ${endsAt(w.resetsAt, clock)} (in ${left(w.resetsAt, clock)})` : ''
    if (w.percentUsed >= 100 && BLOCKING.includes(w.kind)) {
      told.push(id) // out says more than the 90 % warning
      const spare = others.find(k => hasRoom(k.limits, clock))
      const me = who ? label(who, all) : 'This account'
      await tell(`out:${id}`, spare
        ? `${me} is out${until}. ${label(spare, all)} has room: press "Switch account" and ` +
          (spare.profile ? 'switch to it.' : 'sign in with it.')
        : `${me} is out${until}. Press "Switch account" to sign in with your other account.`)
    } else if (w.percentUsed >= 90) {
      await tell(id, `${NAME[w.kind] ?? w.kind}: ${Math.round(w.percentUsed)} % used` +
        (w.resetsAt ? `, ends ${endsAt(w.resetsAt, clock)} (in ${left(w.resetsAt, clock)})` : ''))
    }
  }
}

/**
 * Closes the panel and opens /login, where the person signs in (`hint` says with which account). The login is not
 * waited for: signing in takes longer than a press may run, so the press returns at once and /login runs on.
 */
async function signIn($: EngineInterface, hint: string) {
  await update($, panel, () => false)
  const names = (await $.command.list()).map(c => c.name)
  if (!names.includes('login')) {
    $.ui.toast(`Run /login: ${hint}`)
    return
  }
  $.ui.toast(hint)
  void $.command.run({ command: 'login' }).catch(() => undefined)
}

/**
 * Profile mode: leaves the account to open next for `claude-accounts`, and ends this session with /exit, the way
 * the person would type it. The launcher then opens that account, already signed in, continuing this same
 * conversation: the profiles share their conversations folder.
 */
async function switchTo($: EngineInterface, p: Profiles, to: Known, name: string) {
  await update($, panel, () => false)
  try {
    await $.fs.write(`${p.home}/next`, to.profile ?? '')
  } catch {
    $.ui.toast(`Could not switch: exit and run "claude-accounts ${to.profile}"`)
    return
  }
  const names = (await $.command.list()).map(c => c.name)
  if (!names.includes('exit')) {
    $.ui.toast(`Type /exit to switch to ${name}`)
    return
  }
  $.ui.toast(`Switching to ${name}…`)
  void $.command.run({ command: 'exit' }).catch(() => $.ui.toast(`Type /exit to switch to ${name}`))
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    await keep($, (await $.session.usage()).rateLimits, false)
    // the countdown moves every 30 s; a quiet session reads the windows and the login again then too
    $.clock.every(30_000, () => {
      void $.session.usage().then(usage => keep($, usage.rateLimits, false)).catch(() => undefined)
    })
    return result
  })

  on('session.measure', async ($, e, next) => {
    if (e.changed.includes('rateLimits')) await keep($, e.rateLimits, true)
    return next(e)
  })


  // Fullscreen (/tui fullscreen): the flag is a panel docked beside the chat, always in view. Elsewhere, or while
  // the panel cannot dock (a narrow terminal) or was closed by hand, it is the band above the prompt.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.viewport?.isFullscreen === true && !(await read($, paneClosed))) {
      const panes = await $.ui.panes().catch(() => [] as readonly { id: string; isPlaced: boolean }[])
      if (panes.some(p => p.id === PANE && p.isPlaced)) return next(e) // docked: shown there, not twice
      if (!panes.some(p => p.id === PANE)) {
        void $.ui.open({ id: PANE, title: 'Usage', columns: PANE_COLUMNS }).catch(() => undefined)
      }
    }
    return (await draw($, e, 'band')) ?? next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Text } = $.ui.resolve(e)
    return (await draw($, e, 'column')) ?? <Text dimColor>No Claude subscription usage in this session.</Text>
  })

  // closed by hand: it stays closed this session, and the band above the prompt comes back
  on('ui.close', async ($, e, next) => {
    if (e.id === PANE && e.origin.kind === 'person') await update($, paneClosed, () => true)
    return next(e)
  })
}

/** The docked panel's id, and the width it asks for. */
const PANE = 'usage'
const PANE_COLUMNS = 40

/**
 * Draws the flag: `band`, one line above the prompt with the other accounts under it; `column`, the same stacked
 * for the panel beside the chat. Null when there is nothing to show (an API key, a cloud provider).
 */
async function draw($: EngineInterface, e: any, layout: 'band' | 'column') {
  const windows = await read($, limits)
  const who = await read($, account)
  if (!windows.length && !who) return null
  // a signed-in account always shows, its usage once an answer has reported it
  const pending = !windows.length
  const clock = (await read($, now)) || (await $.clock.now())
  const remembered = await read($, known)
  const prof = await read($, profiles)
  const p: Profiles | null = prof.home && prof.current ? prof : null
  const others = p ? remembered.filter(k => k.profile !== p.current) : remembered.filter(k => k.email !== who?.email)
  const all: Account[] = who ? [who, ...others] : others
  const open = await read($, panel)
  const { Box, Button, Text } = $.ui.resolve(e) as any
  const worst = Math.max(0, ...windows.map(w => w.percentUsed))
  const column = layout === 'column'
  const gap = column ? '' : '   '

  const switchButton = (
    <Button key="switch" label={open ? 'Close' : 'Switch account'} onPress={() => update($, panel, o => !o)} />
  )
  const accountButton = (k: Known, i: number) => p ? (
    // its own profile, signed in already: switch to it
    <Button key={`use-${i}`} label="Switch" onPress={() => switchTo($, p, k, label(k, all))} />
  ) : (
    <Button key={`use-${i}`} label="Sign in" onPress={() => signIn($, `Sign in as ${k.email ?? label(k, all)}`)} />
  )
  const addButton = (
    <Button key="add" label="+ Add account"
      onPress={() => p
        ? (update($, panel, () => false),
          $.ui.toast('To add an account, run in a terminal: claude-accounts add <name>'))
        : signIn($, 'Sign in with the account to add')} />
  )

  const head = (
    <Box key="head" flexDirection={column ? 'column' : 'row'}>
      <Text>
        <Text color={tone(worst)} weight="bold">⚑ </Text>
        {who ? <Text weight="bold">{`👤 ${label(who, all)}${gap}`}</Text> : null}
      </Text>
      {pending ? <Text dimColor>{`usage shows after the next answer${gap}`}</Text> : null}
      {windows.map(w => column ? (
        <Box key={w.kind} flexDirection="column">
          <Text color={tone(w.percentUsed)} weight="semibold" tabular>
            {NAME[w.kind] ?? w.kind} {Math.round(w.percentUsed)} %
          </Text>
          {w.resetsAt ? <Text dimColor>{`  ends ${endsAt(w.resetsAt, clock)} (in ${left(w.resetsAt, clock)})`}</Text> : null}
        </Box>
      ) : (
        <Text key={w.kind}>
          <Text color={tone(w.percentUsed)} weight="semibold" tabular>
            {NAME[w.kind] ?? w.kind} {Math.round(w.percentUsed)} %
          </Text>
          <Text dimColor>
            {w.resetsAt ? ` · ends ${endsAt(w.resetsAt, clock)} (in ${left(w.resetsAt, clock)})` : ''}
            {gap}
          </Text>
        </Text>
      ))}
      {switchButton}
    </Box>
  )

  // the accounts panel: every account with its full email and its usage, then a line to add one
  const accounts = (
    <Box key="accounts" flexDirection="column">
      {who ? (
        <Box key="current" flexDirection={column ? 'column' : 'row'}>
          <Text>
            <Text color="success" weight="bold">{'● '}</Text>
            <Text weight="bold">{`${label(who, all)}  `}</Text>
          </Text>
          <Text>{`${who.email ?? ''}  `}</Text>
          <Text>{pending ? 'usage shows after the next answer' : usageOf(windows, clock)}</Text>
          <Text dimColor>{column ? 'signed in' : '  · signed in'}</Text>
        </Box>
      ) : null}
      {others.map((k, i) => (
        <Box key={k.profile ?? k.email} flexDirection={column ? 'column' : 'row'}>
          <Text>
            <Text>{'○ '}</Text>
            <Text weight="bold">{`${label(k, all)}  `}</Text>
          </Text>
          <Text>{`${k.email ?? ''}  `}</Text>
          <Text>{`${usageOf(k.limits, clock) || 'no usage yet'}  `}</Text>
          {k.seenAt ? <Text dimColor>{column ? seen(k, clock) : `· ${seen(k, clock)}   `}</Text> : null}
          {accountButton(k, i)}
        </Box>
      ))}
      {addButton}
    </Box>
  )

  return (
    <Box flexDirection="column">
      {head}
      {open ? accounts : others.map(k => <Text key={k.profile ?? k.email} dimColor>{otherLine(k, all, clock)}</Text>)}
    </Box>
  )
}