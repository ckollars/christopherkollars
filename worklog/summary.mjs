#!/usr/bin/env node
/**
 * Write the review packet for a month, quarter or year: numbers against the period before, and
 * a write-up for a review or a raise built from that period's weekly wins.
 *
 * Usage:
 *   node worklog/summary.mjs --period 2026-Q3 | 2026-09 | 2026 [--force] [--dry-run]
 *
 * The numbers are counted here, not by the model. The write-up may only claim what the weekly
 * wins files say, and accomplishments may only cite tickets from those weeks. A week belongs
 * to the period its Monday falls in, the same as on the site.
 * Writes data/reviews/<period>.json for the site and <period>.md to read and paste. A period
 * whose input hasn't changed is skipped unless --force. --dry-run prints the input instead.
 */
import { createHash } from 'crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'

import { loadConfig } from './config.mjs'
import { addDays, arg, askClaude, flag, localDay } from './week.mjs'

const config = loadConfig()

// Bump when the prompt or the input shape changes, so every period regenerates
const PROMPT_VERSION = 1

const MONTHS = [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December',
]

// ---- Periods -------------------------------------------------------------

const lastDayOfMonth = (year, month) => localDay(new Date(year, month, 0))

// { key, label, start, end, previous } for 2026, 2026-Q3 or 2026-09
const parsePeriod = (key) => {
    let m
    if ((m = key.match(/^(\d{4})$/))) {
        const year = Number(m[1])
        return { key, label: key, start: `${year}-01-01`, end: `${year}-12-31`, previous: String(year - 1) }
    }
    if ((m = key.match(/^(\d{4})-Q([1-4])$/))) {
        const [year, q] = [Number(m[1]), Number(m[2])]
        const first = (q - 1) * 3 + 1
        return {
            key,
            label: `Q${q} ${year}`,
            start: `${year}-${String(first).padStart(2, '0')}-01`,
            end: lastDayOfMonth(year, first + 2),
            previous: q === 1 ? `${year - 1}-Q4` : `${year}-Q${q - 1}`,
        }
    }
    if ((m = key.match(/^(\d{4})-(0[1-9]|1[0-2])$/))) {
        const [year, month] = [Number(m[1]), Number(m[2])]
        return {
            key,
            label: `${MONTHS[month - 1]} ${year}`,
            start: `${key}-01`,
            end: lastDayOfMonth(year, month),
            previous: month === 1 ? `${year - 1}-12` : `${year}-${String(month - 1).padStart(2, '0')}`,
        }
    }
    return null
}

// ---- Numbers -------------------------------------------------------------

const daysDir = join(config.dataDir, 'days')
const winsDir = join(config.dataDir, 'wins')
const reviewsDir = join(config.dataDir, 'reviews')
const today = localDay(new Date())

const readDays = (start, end) =>
    existsSync(daysDir)
        ? readdirSync(daysDir)
              .filter((f) => f.endsWith('.json') && f.slice(0, 10) >= start && f.slice(0, 10) <= end)
              .sort()
              .map((f) => JSON.parse(readFileSync(join(daysDir, f), 'utf8')))
        : []

// Totals for a period, through today when it is still going
const countPeriod = (period) => {
    const end = period.end < today ? period.end : today
    const days = readDays(period.start, end)
    const commits = days.flatMap((d) => d.commits)
    const tickets = new Map()
    for (const c of commits.filter((c) => c.ticket)) tickets.set(c.ticket, (tickets.get(c.ticket) ?? 0) + 1)
    return {
        from: period.start,
        through: end,
        inProgress: period.end >= today,
        commits: commits.length,
        activeDays: days.filter((d) => d.commits.length).length,
        linesAdded: commits.reduce((n, c) => n + c.added, 0),
        linesRemoved: commits.reduce((n, c) => n + c.deleted, 0),
        sessions: new Set(days.flatMap((d) => d.sessions.map((s) => s.id))).size,
        tickets: tickets.size,
        topTickets: [...tickets.entries()]
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .slice(0, 10)
            .map(([id, n]) => ({ id, commits: n })),
        byMonth: Object.entries(
            commits.reduce((acc, c) => {
                const month = c.authorDate.slice(0, 7)
                acc[month] = (acc[month] ?? 0) + 1
                return acc
            }, {})
        ).map(([month, n]) => ({ month, commits: n })),
    }
}

// The weekly wins files whose Monday is in the period
const readWeeks = (period) =>
    existsSync(winsDir)
        ? readdirSync(winsDir)
              .filter((f) => f.endsWith('.json') && f.slice(0, 10) >= period.start && f.slice(0, 10) <= period.end)
              .sort()
              .map((f) => ({ monday: f.slice(0, 10), ...JSON.parse(readFileSync(join(winsDir, f), 'utf8')) }))
        : []

// ---- Claude --------------------------------------------------------------

const SYSTEM = `You write my review packet for a stretch of work: a month, a quarter or a year. I use it for performance reviews, raise conversations and my resume.

The input has:
- numbers: counted from git. Use only these numbers, exactly as given. Never compute, round up or invent a number.
- weeks: each week's headline, wins, failures and in-progress items, already checked against git. These are the only things you may claim.
- weeksWithoutPost: weeks that had commits but no write-up. Don't guess what happened in them.

The failure mode to avoid is overclaiming. Something in progress or blocked is not shipped. A teammate's work is not mine. If the weeks only show part of an effort, say what part.

Return:
- headline: two or three sentences on the shape of the period.
- accomplishments: the biggest outcomes, grouped by feature or thread across weeks, biggest first. Each names the feature, says what changed and why it mattered, and cites the ticket ids (exactly as they appear in the input) behind it. At most eight.
- themes: two to five patterns across the period, such as where time went, a kind of work I kept doing, or a change in direction.
- failures: the failures that taught something. Each says what happened and what I learned or changed. Only lessons the weeks support.
- talkingPoints: three to six short points I could say in a review or raise conversation, each grounded in an accomplishment or a number.
- resumeBullets: three to five resume bullets. Start with a strong verb, past tense, one line each. No client, product, company or people's names, and no ticket numbers.

Voice:
- First person, short, plain, friendly. No corporate words like leveraged, spearheaded or synergy.
- No em dashes or en dashes anywhere, and no hyphens used as dashes. Hyphens inside technical terms are fine.
- No ticket numbers, commit hashes or repo names in the prose. The cites carry them.`

const SCHEMA = {
    type: 'object',
    properties: {
        headline: { type: 'string', minLength: 40 },
        accomplishments: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    feature: { type: 'string', minLength: 3 },
                    summary: { type: 'string', minLength: 40 },
                    tickets: { type: 'array', items: { type: 'string' } },
                },
                required: ['feature', 'summary', 'tickets'],
                additionalProperties: false,
            },
        },
        themes: { type: 'array', items: { type: 'string', minLength: 20 } },
        failures: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    what: { type: 'string', minLength: 20 },
                    lesson: { type: 'string', minLength: 20 },
                },
                required: ['what', 'lesson'],
                additionalProperties: false,
            },
        },
        talkingPoints: { type: 'array', items: { type: 'string', minLength: 20 } },
        resumeBullets: { type: 'array', items: { type: 'string', minLength: 20 } },
    },
    required: ['headline', 'accomplishments', 'themes', 'failures', 'talkingPoints', 'resumeBullets'],
    additionalProperties: false,
}

// ---- Markdown ------------------------------------------------------------

const number = (n) => n.toLocaleString('en-US')
const change = (now, before) => {
    if (!before) return ''
    const pct = Math.round(((now - before) / before) * 100)
    return ` (${pct >= 0 ? 'up' : 'down'} ${Math.abs(pct)}% from ${number(before)})`
}

const markdown = (period, file) => {
    const { numbers: n, previous: p } = file
    const lines = [
        `# ${period.label}`,
        '',
        file.headline,
        '',
        `## Numbers`,
        '',
        `${n.inProgress ? `${n.from} through ${n.through}, still in progress. ` : ''}Compared with ${p ? p.label : 'nothing yet'}.`,
        '',
        `- ${number(n.commits)} commits${change(n.commits, p?.commits)}`,
        `- ${n.activeDays} active days${change(n.activeDays, p?.activeDays)}`,
        `- ${n.tickets} tickets with commits${change(n.tickets, p?.tickets)}`,
        `- +${number(n.linesAdded)} / −${number(n.linesRemoved)} lines, lockfiles skipped`,
        `- ${n.sessions} Claude Code sessions`,
        `- ${file.weeks.withPost} of ${file.weeks.withCommits} weeks with commits have a weekly post`,
        '',
        `## Accomplishments`,
        '',
        ...file.accomplishments.flatMap((a) => [
            `**${a.feature}.** ${a.summary}${a.tickets.length ? ` (${a.tickets.join(', ')})` : ''}`,
            '',
        ]),
        `## Themes`,
        '',
        ...file.themes.map((t) => `- ${t}`),
        '',
        `## Failures and what I learned`,
        '',
        ...file.failures.flatMap((f) => [`**${f.what}** ${f.lesson}`, '']),
        `## Talking points`,
        '',
        ...file.talkingPoints.map((t) => `- ${t}`),
        '',
        `## Resume bullets`,
        '',
        ...file.resumeBullets.map((b) => `- ${b}`),
        '',
        '---',
        '',
        `Built from my commits and the weekly posts. Meetings, reviews and work outside Claude Code don't show up here. Generated ${file.generatedAt.slice(0, 10)} with ${file.model}.`,
        '',
    ]
    return lines.join('\n')
}

// ---- Run -----------------------------------------------------------------

const period = parsePeriod(arg('period') ?? '')
if (!period) {
    console.error('Usage: node worklog/summary.mjs --period 2026 | 2026-Q3 | 2026-09 [--force] [--dry-run]')
    process.exit(1)
}
if (period.start > today) {
    console.error(`${period.key} hasn't started yet`)
    process.exit(1)
}

const numbers = countPeriod(period)
const previousPeriod = parsePeriod(period.previous)
const previousNumbers = countPeriod(previousPeriod)
// A period before the data starts has nothing to compare with
const previous = previousNumbers.commits
    ? { key: previousPeriod.key, label: previousPeriod.label, ...previousNumbers }
    : null

const weeks = readWeeks(period)
const mondays = new Set(weeks.map((w) => w.monday))
const weeksWithCommits = []
for (let monday = addDays(period.start, 0); monday <= period.end && monday <= today; monday = addDays(monday, 1)) {
    if (new Date(`${monday}T12:00:00`).getDay() !== 1) continue
    if (readDays(addDays(monday, -2), addDays(monday, 4)).some((d) => d.commits.length)) weeksWithCommits.push(monday)
}
if (!weeks.length) {
    console.error(
        `No weekly wins for ${period.key}. Run: node worklog/wins.mjs --since ${period.start} --until ${period.end}`
    )
    process.exit(1)
}

const item = ({ title, detail, category, cites }) => ({
    title,
    detail,
    category,
    tickets: cites.filter((c) => c.ticket).map((c) => c.ticket),
})
const input = {
    period: { key: period.key, label: period.label },
    numbers: {
        ...numbers,
        previous: previous && {
            label: previous.label,
            commits: previous.commits,
            activeDays: previous.activeDays,
            tickets: previous.tickets,
        },
    },
    weeks: weeks.map((w) => ({
        week: w.monday,
        headline: w.headline,
        wins: w.wins.map(item),
        failures: w.failures.map(item),
        inProgress: w.inProgress.map(item),
    })),
    weeksWithoutPost: weeksWithCommits.filter((m) => !mondays.has(m)),
}

if (flag('dry-run')) {
    console.log(JSON.stringify(input, null, 2))
    process.exit(0)
}

const inputHash = createHash('sha256')
    .update(`${PROMPT_VERSION}\n${config.models.summary}\n${JSON.stringify(input)}`)
    .digest('hex')
const jsonPath = join(reviewsDir, `${period.key}.json`)
if (!flag('force') && existsSync(jsonPath) && JSON.parse(readFileSync(jsonPath, 'utf8')).inputHash === inputHash) {
    console.log(`${period.key}  unchanged, skipped`)
    process.exit(0)
}

const { output, cost } = askClaude({
    claudeBin: config.claudeBin,
    model: config.models.summary,
    system: SYSTEM,
    schema: SCHEMA,
    input,
    cwd: config.dataDir,
})

// Keep only ticket cites that appear in the period's weeks
const known = new Set(input.weeks.flatMap((w) => [...w.wins, ...w.failures, ...w.inProgress].flatMap((x) => x.tickets)))
const unmatched = []
const accomplishments = output.accomplishments.map((a) => {
    unmatched.push(...a.tickets.filter((t) => !known.has(t)))
    return { ...a, tickets: a.tickets.filter((t) => known.has(t)) }
})

const file = {
    period: { key: period.key, label: period.label, start: period.start, end: period.end },
    inputHash,
    model: config.models.summary,
    generatedAt: new Date().toISOString(),
    numbers,
    previous,
    weeks: { withPost: weeks.length, withCommits: weeksWithCommits.length, withoutPost: input.weeksWithoutPost },
    ...output,
    accomplishments,
    unmatchedTickets: unmatched,
}
mkdirSync(reviewsDir, { recursive: true })
writeFileSync(jsonPath, `${JSON.stringify(file, null, 2)}\n`)
writeFileSync(join(reviewsDir, `${period.key}.md`), markdown(period, file))

const dashes = JSON.stringify(output).match(/[—–]/g)
console.log(
    `${period.key}  ${accomplishments.length} accomplishments  ${output.failures.length} failures` +
        `  ${unmatched.length} unmatched tickets  $${cost.toFixed(3)}` +
        (dashes ? `  WARNING: ${dashes.length} dashes in prose` : '')
)
