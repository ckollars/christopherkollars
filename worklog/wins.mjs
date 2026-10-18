#!/usr/bin/env node
/**
 * Write each week's wins and failures from the day files, with Claude doing the reading.
 *
 * Usage:
 *   node worklog/wins.mjs [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--force] [--dry-run]
 *
 * Defaults to this week and last week. A week is the Monday-to-Friday work week, keyed by its
 * Monday, plus the weekend before it, so the Friday afternoon run sees all of it. A week whose
 * input hasn't changed since the last run is skipped unless --force.
 * --dry-run prints the input for each week instead of calling Claude.
 *
 * Every win, failure and in-progress item must cite a ticket, commit or session from that
 * week. Citations that don't match are removed, and an item left with none is dropped.
 */
import { execFileSync } from 'child_process'
import { createHash } from 'crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'

import { loadConfig } from './config.mjs'

const config = loadConfig()

const arg = (name) => {
    const i = process.argv.indexOf(`--${name}`)
    return i !== -1 ? process.argv[i + 1] : undefined
}
const flag = (name) => process.argv.includes(`--${name}`)

const localDay = (date) =>
    `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
const addDays = (day, n) => {
    const d = new Date(`${day}T12:00:00`)
    d.setDate(d.getDate() + n)
    return localDay(d)
}
// The Monday that names the week a day falls in. Saturday and Sunday count toward the
// week that follows them.
const weekOf = (day) => {
    const weekday = new Date(`${day}T12:00:00`).getDay()
    return addDays(day, weekday === 6 ? 2 : 1 - weekday)
}

const today = localDay(new Date())
const firstWeek = weekOf(arg('since') ?? addDays(today, -7))
const lastWeek = weekOf(arg('until') ?? today)

const daysDir = join(config.dataDir, 'days')
const winsDir = join(config.dataDir, 'wins')
const evidenceRoot = join(homedir(), '.claude', 'evidence')

// Bump when the prompt or the input shape changes, so every week regenerates
const PROMPT_VERSION = 2

const COMMIT_ID = 10
const SESSION_ID = 8

// ---- Input ---------------------------------------------------------------

// A branch like 123-some-feature or 123_some-feature gives ticket 123. 0000 means no ticket.
const branchTicketNumber = (branch) => {
    const m = branch.match(/^(\d{3,6})[-_]/)
    return m && Number(m[1]) ? m[1] : null
}

const loadWeek = (week) => {
    const days = []
    for (let i = 0; i < 7; i++) {
        const path = join(daysDir, `${addDays(week, i - 2)}.json`)
        if (existsSync(path)) days.push(JSON.parse(readFileSync(path, 'utf8')))
    }
    return days
}

const buildInput = (week, days) => {
    const commits = days.flatMap((d) => d.commits.map((c) => ({ ...c, day: d.date })))

    // A session that ran past midnight has an entry on each day; join them back up
    const sessionsById = new Map()
    for (const d of days) {
        for (const s of d.sessions) {
            const prev = sessionsById.get(s.id)
            sessionsById.set(
                s.id,
                prev
                    ? {
                          ...prev,
                          branches: [...new Set([...prev.branches, ...s.branches])],
                          prompts: [...prev.prompts, ...s.prompts],
                      }
                    : { ...s, day: d.date }
            )
        }
    }
    const sessions = [...sessionsById.values()]

    // Commit tickets are the canonical ids (repo#number). A branch number maps onto the one
    // commit ticket that week with the same number, else stands alone as #number.
    const tickets = new Map()
    const ticket = (id) => {
        if (!tickets.has(id)) tickets.set(id, { id, commits: [], sessions: [] })
        return tickets.get(id)
    }
    for (const c of commits) if (c.ticket) ticket(c.ticket).commits.push(c)
    const commitTickets = [...tickets.keys()]
    const resolveBranch = (number) => {
        const matches = commitTickets.filter((id) => id.endsWith(`#${number}`))
        return matches.length === 1 ? matches[0] : `#${number}`
    }
    for (const s of sessions) {
        s.tickets = [...new Set(s.branches.map(branchTicketNumber).filter(Boolean).map(resolveBranch))]
        for (const id of s.tickets) ticket(id).sessions.push(s.id)
    }

    const commitView = (c) => ({
        id: c.hash.slice(0, COMMIT_ID),
        day: c.day,
        repo: c.repo,
        subject: c.subject,
        lines: `+${c.added} -${c.deleted}`,
    })

    return {
        week: { start: addDays(week, -2), end: addDays(week, 4) },
        tickets: [...tickets.values()]
            .sort((a, b) => b.commits.length - a.commits.length || a.id.localeCompare(b.id))
            .map((t) => ({
                id: t.id,
                commits: t.commits.map(commitView),
                sessions: t.sessions.map((id) => id.slice(0, SESSION_ID)),
            })),
        otherCommits: commits.filter((c) => !c.ticket).map(commitView),
        sessions: sessions.map((s) => ({
            id: s.id.slice(0, SESSION_ID),
            day: s.day,
            tickets: s.tickets,
            branches: s.branches,
            prompts: s.prompts.map((p) => p.text),
        })),
    }
}

// ---- Claude --------------------------------------------------------------

const SYSTEM = `You write my private weekly work log from my own commits and Claude Code session prompts.

Return wins, failures and in-progress work for the week. The failure mode to avoid is overclaiming.

Rules for what counts:
- Did it land? A commit means it landed. Sessions without commits mean it was discussed, explored, blocked or parked. Never call that shipped.
- A win can describe a major feature worked that week and group every ticket that fed it. It needs no commit if it honestly says where the work stands.
- Failures are rework, false starts, blockers, things that slipped, and process mistakes. They can rest on sessions alone. Look for corrections, redos, "that didn't work", waiting on someone, reverted plans.
- Whose idea? When I corrected a wrong assumption the model made, that is not a discovery of mine. Leave it out.
- Is it the same ticket? Only group work that is really the same thread.
- Rank by where the time went, which is closer to prompt volume than to commit count.

Every item needs cites. A cite is "ticket:<id>", "commit:<id>" or "session:<id>", using the ids exactly as given in the input. Cite only what supports the item.

Voice:
- First person, short, plain, friendly. No corporate words.
- No em dashes or en dashes anywhere. No hyphens used as dashes.
- Titles are one short sentence ending in a period. Details are one to three sentences.
- Leave out client, product, company and people's names. Say "the app", "the product owner", "an admin".
- Leave out ticket numbers and repo names from the prose; the cites carry them.

Categories for wins: Feature, Fix, Refactor, Tooling, Security, Tests, Docs.
Categories for failures: Process, Blocked, Rework, Slipped, Bug.
headline is one or two sentences on the shape of the week.`

const itemSchema = {
    type: 'object',
    properties: {
        title: { type: 'string', minLength: 10 },
        detail: { type: 'string', minLength: 20 },
        category: { type: 'string' },
        cites: { type: 'array', items: { type: 'string' }, minItems: 1 },
    },
    required: ['title', 'detail', 'category', 'cites'],
    additionalProperties: false,
}
const SCHEMA = {
    type: 'object',
    properties: {
        headline: { type: 'string' },
        wins: { type: 'array', items: itemSchema },
        failures: { type: 'array', items: itemSchema },
        inProgress: { type: 'array', items: itemSchema },
    },
    required: ['headline', 'wins', 'failures', 'inProgress'],
    additionalProperties: false,
}

const askClaude = (input) => {
    // Always the default config dir, which is the work account, even when run from a shell
    // that points CLAUDE_CONFIG_DIR somewhere else
    const env = { ...process.env }
    delete env.CLAUDE_CONFIG_DIR
    const out = execFileSync(
        config.claudeBin,
        [
            '-p',
            '--model',
            config.models.wins,
            '--no-session-persistence',
            '--tools',
            '',
            '--system-prompt',
            SYSTEM,
            '--output-format',
            'json',
            '--json-schema',
            JSON.stringify(SCHEMA),
        ],
        { input: JSON.stringify(input), cwd: config.dataDir, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
    )
    const result = JSON.parse(out)
    if (result.is_error || !result.structured_output) {
        throw new Error(`claude -p failed: ${result.subtype ?? ''} ${String(result.result ?? '').slice(0, 300)}`)
    }
    return { output: result.structured_output, cost: result.total_cost_usd }
}

// ---- Citations -----------------------------------------------------------

// Map every id the model could cite back to its full form, for this week only
const citationIndex = (days, input) => {
    // Any hash of a rebased commit, aliases included, resolves to the one we kept
    const commits = new Map()
    for (const d of days) {
        for (const c of d.commits) {
            for (const hash of [c.hash, ...c.aliases]) commits.set(hash.slice(0, COMMIT_ID), { hash, kept: c.hash })
        }
    }
    const sessions = new Map(days.flatMap((d) => d.sessions.map((s) => [s.id.slice(0, SESSION_ID), s.id])))
    const tickets = new Set(input.tickets.map((t) => t.id))
    // A ticket's work can land in another repo (app#123 with commits in api), so
    // its evidence can be under any of them
    const ticketRepos = new Map(
        input.tickets.map((t) => [t.id, [...new Set([t.id.split('#')[0], ...t.commits.map((c) => c.repo)])]])
    )

    const resolve = (cite) => {
        const m = cite.trim().match(/^(ticket|commit|session):\s*(\S+)$/)
        if (!m) return null
        const [, kind, id] = m
        if (kind === 'ticket') return tickets.has(id) ? { ticket: id } : null
        if (kind === 'commit') {
            const match = commits.get(id.slice(0, COMMIT_ID))
            return match && match.hash.startsWith(id) ? { commit: match.kept } : null
        }
        const full = sessions.get(id.slice(0, SESSION_ID))
        return full && full.startsWith(id) ? { session: full } : null
    }
    // The ticket a resolved cite stands for: itself, or a commit's ticket. Not a session's,
    // since one session often moves across several tickets.
    const commitTickets = new Map(days.flatMap((d) => d.commits.map((c) => [c.hash, c.ticket])))
    const ticketsOf = (cite) => {
        if (cite.ticket) return [cite.ticket]
        if (cite.commit) return [commitTickets.get(cite.commit)].filter(Boolean)
        return []
    }

    return { resolve, ticketsOf, reposFor: (ticketId) => ticketRepos.get(ticketId) ?? [] }
}

// Evidence folders are ~/.claude/evidence/<repo>/<ticket>-<slug>
const evidenceFor = (ticketId, repos) => {
    const number = ticketId.split('#')[1]
    return repos.flatMap((repo) => {
        const dir = join(evidenceRoot, repo)
        if (!number || !existsSync(dir)) return []
        return readdirSync(dir)
            .filter((branch) => branchTicketNumber(branch) === number)
            .map((branch) => join(dir, branch))
    })
}

// Filler the model sometimes emits to fill out a list
const isPlaceholder = (item) =>
    item.title.trim() === item.detail.trim() || /^(placeholder|todo|tbd|n\/a|x)\.?$/i.test(item.title.trim())

const validate = (items, { resolve, ticketsOf, reposFor }, dropped, section) =>
    items.flatMap((item) => {
        const cites = item.cites.map(resolve).filter(Boolean)
        const unmatched = item.cites.filter((c) => !resolve(c))
        if (isPlaceholder(item)) {
            dropped.push({ section, title: item.title, cites: item.cites, reason: 'placeholder' })
            return []
        }
        if (!cites.length) {
            dropped.push({ section, title: item.title, cites: item.cites, reason: 'no matching cites' })
            return []
        }
        const tickets = [...new Set(cites.flatMap(ticketsOf))]
        const evidence = [...new Set(tickets.flatMap((t) => evidenceFor(t, reposFor(t))))]
        return [
            {
                title: item.title,
                detail: item.detail,
                category: item.category,
                cites,
                ...(unmatched.length && { unmatchedCites: unmatched }),
                ...(evidence.length && { evidence }),
            },
        ]
    })

// ---- Run -----------------------------------------------------------------

mkdirSync(winsDir, { recursive: true })

for (let week = firstWeek; week <= lastWeek; week = addDays(week, 7)) {
    const days = loadWeek(week)
    if (!days.some((d) => d.commits.length || d.sessions.length)) {
        console.log(`${week}  no data, skipped`)
        continue
    }

    const input = buildInput(week, days)
    const inputHash = createHash('sha256')
        .update(`${PROMPT_VERSION}\n${config.models.wins}\n${JSON.stringify(input)}`)
        .digest('hex')
    const path = join(winsDir, `${week}.json`)

    if (flag('dry-run')) {
        console.log(JSON.stringify(input, null, 2))
        continue
    }
    if (!flag('force') && existsSync(path) && JSON.parse(readFileSync(path, 'utf8')).inputHash === inputHash) {
        console.log(`${week}  unchanged, skipped`)
        continue
    }

    const { output, cost } = askClaude(input)
    const index = citationIndex(days, input)
    const dropped = []
    const file = {
        week: input.week,
        inputHash,
        model: config.models.wins,
        generatedAt: new Date().toISOString(),
        headline: output.headline,
        wins: validate(output.wins, index, dropped, 'wins'),
        failures: validate(output.failures, index, dropped, 'failures'),
        inProgress: validate(output.inProgress, index, dropped, 'inProgress'),
        dropped,
    }
    writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`)

    const dashes = JSON.stringify([file.headline, file.wins, file.failures, file.inProgress]).match(/[—–]/g)
    console.log(
        `${week}  ${file.wins.length} wins  ${file.failures.length} failures  ${file.inProgress.length} in progress` +
            `  ${dropped.length} dropped  $${cost.toFixed(3)}` +
            (dashes ? `  WARNING: ${dashes.length} dashes in prose` : '')
    )
}
