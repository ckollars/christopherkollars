/**
 * What wins.mjs and basecamp.mjs share: flags, date helpers, a week's day files, the input the
 * model reads, and the headless Claude call.
 *
 * A week is the Monday-to-Friday work week, keyed by its Monday, plus the weekend before it.
 */
import { execFileSync } from 'child_process'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'

export const arg = (name) => {
    const i = process.argv.indexOf(`--${name}`)
    return i !== -1 ? process.argv[i + 1] : undefined
}
export const flag = (name) => process.argv.includes(`--${name}`)

export const localDay = (date) =>
    `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
export const addDays = (day, n) => {
    const d = new Date(`${day}T12:00:00`)
    d.setDate(d.getDate() + n)
    return localDay(d)
}
// The Monday that names the week a day falls in. Saturday and Sunday count toward the
// week that follows them.
export const weekOf = (day) => {
    const weekday = new Date(`${day}T12:00:00`).getDay()
    return addDays(day, weekday === 6 ? 2 : 1 - weekday)
}

export const COMMIT_ID = 10
export const SESSION_ID = 8

// ---- Input ---------------------------------------------------------------

// A branch like 123-some-feature or 123_some-feature gives ticket 123. 0000 means no ticket.
export const branchTicketNumber = (branch) => {
    const m = branch.match(/^(\d{3,6})[-_]/)
    return m && Number(m[1]) ? m[1] : null
}

export const loadWeek = (daysDir, week) => {
    const days = []
    for (let i = 0; i < 7; i++) {
        const path = join(daysDir, `${addDays(week, i - 2)}.json`)
        if (existsSync(path)) days.push(JSON.parse(readFileSync(path, 'utf8')))
    }
    return days
}

export const buildInput = (week, days) => {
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

// The model's structured_output for input, checked against schema
export const askClaude = ({ claudeBin, model, system, schema, input, cwd }) => {
    // Always the default config dir, which is the work account, even when run from a shell
    // that points CLAUDE_CONFIG_DIR somewhere else
    const env = { ...process.env }
    delete env.CLAUDE_CONFIG_DIR
    const out = execFileSync(
        claudeBin,
        [
            '-p',
            '--model',
            model,
            '--no-session-persistence',
            '--tools',
            '',
            '--system-prompt',
            system,
            '--output-format',
            'json',
            '--json-schema',
            JSON.stringify(schema),
        ],
        { input: JSON.stringify(input), cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
    )
    const result = JSON.parse(out)
    if (result.is_error || !result.structured_output) {
        throw new Error(`claude -p failed: ${result.subtype ?? ''} ${String(result.result ?? '').slice(0, 300)}`)
    }
    return { output: result.structured_output, cost: result.total_cost_usd }
}
