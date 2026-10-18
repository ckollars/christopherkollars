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
import { createHash } from 'crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'

import { loadConfig } from './config.mjs'
import {
    addDays,
    arg,
    askClaude,
    branchTicketNumber,
    buildInput,
    COMMIT_ID,
    flag,
    loadWeek,
    localDay,
    SESSION_ID,
    weekOf,
} from './week.mjs'

const config = loadConfig()

const today = localDay(new Date())
const firstWeek = weekOf(arg('since') ?? addDays(today, -7))
const lastWeek = weekOf(arg('until') ?? today)

const daysDir = join(config.dataDir, 'days')
const winsDir = join(config.dataDir, 'wins')
const evidenceRoot = join(homedir(), '.claude', 'evidence')

// Bump when the prompt or the input shape changes, so every week regenerates
const PROMPT_VERSION = 2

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
    const days = loadWeek(daysDir, week)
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

    const { output, cost } = askClaude({
        claudeBin: config.claudeBin,
        model: config.models.wins,
        system: SYSTEM,
        schema: SCHEMA,
        input,
        cwd: config.dataDir,
    })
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
