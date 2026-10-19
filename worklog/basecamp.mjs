#!/usr/bin/env node
/**
 * Draft the Friday Basecamp check-in for a week, from that week's wins file and its prompts.
 *
 * Usage:
 *   node worklog/basecamp.mjs [--week YYYY-MM-DD] [--force] [--no-notify] [--dry-run]
 *
 * --week takes any day in the week and defaults to today. Run wins.mjs first: the wins file is
 * what the draft may claim, and the commits and prompts only add context.
 * An existing draft is kept, since it may have been edited, unless --force.
 * --dry-run prints the input instead of calling Claude.
 */
import { execFileSync } from 'child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'

import { loadConfig } from './config.mjs'
import { arg, askClaude, buildInput, flag, loadWeek, localDay, weekOf } from './week.mjs'

const config = loadConfig()

const week = weekOf(arg('week') ?? localDay(new Date()))
const winsPath = join(config.dataDir, 'wins', `${week}.json`)
const draftDir = join(config.dataDir, 'basecamp')
const draftPath = join(draftDir, `${week}.md`)

const SYSTEM = `You draft my Friday check-in for my team's Basecamp, from my own work log for the week.

The input has:
- wins, failures and inProgress: already checked against git. These are the only things you may claim. Anything landed must be a win.
- tickets, otherCommits and sessions: my commits and Claude Code prompts for the week, for context and order only. Never claim something from these alone.

Write it the way I would post it:
- Two short paragraphs of flowing prose, first person. No headers, no bullets, no sign off.
- The first paragraph is what I got done, biggest thread first. Group related work into one thread even when it spans tickets or repos.
- The second paragraph is what is still open: blockers, things waiting on someone, and what comes next week. Mention a failure only if the team would want to know, and say it plainly.
- Friendly and plain, not corporate. Short over complete. Cut qualifiers and any sentence that only sets up the next one.
- No em dashes or en dashes anywhere, and no hyphens used as dashes. Hyphens inside technical terms like brand-aware are fine.
- No ticket numbers, commit hashes or repo names. My team knows the product, so plain feature names are fine.`

const SCHEMA = {
    type: 'object',
    properties: { draft: { type: 'string', minLength: 200 } },
    required: ['draft'],
    additionalProperties: false,
}

// A week off has nothing to draft, and isn't a failure
const days = loadWeek(join(config.dataDir, 'days'), week)
if (!days.some((d) => d.commits.length || d.sessions.length)) {
    console.log(`${week}  no commits or sessions, nothing to draft`)
    process.exit(0)
}
if (!existsSync(winsPath)) {
    console.error(`No wins file for the week of ${week}. Run: node worklog/wins.mjs --since ${week} --until ${week}`)
    process.exit(1)
}
if (existsSync(draftPath) && !flag('force') && !flag('dry-run')) {
    console.log(`${week}  draft exists, kept (use --force to replace it): ${draftPath}`)
    process.exit(0)
}

const wins = JSON.parse(readFileSync(winsPath, 'utf8'))
const item = ({ title, detail, category }) => ({ title, detail, category })
const { tickets, otherCommits, sessions } = buildInput(week, days)
const input = {
    week: wins.week,
    headline: wins.headline,
    wins: wins.wins.map(item),
    failures: wins.failures.map(item),
    inProgress: wins.inProgress.map(item),
    tickets,
    otherCommits,
    sessions,
}

if (flag('dry-run')) {
    console.log(JSON.stringify(input, null, 2))
    process.exit(0)
}

const { output, cost } = askClaude({
    claudeBin: config.claudeBin,
    model: config.models.basecamp,
    system: SYSTEM,
    schema: SCHEMA,
    input,
    cwd: config.dataDir,
})
mkdirSync(draftDir, { recursive: true })
writeFileSync(draftPath, `${output.draft.trim()}\n`)

const dashes = output.draft.match(/[—–]/g)
console.log(
    `${week}  draft written  $${cost.toFixed(3)}${dashes ? `  WARNING: ${dashes.length} dashes` : ''}: ${draftPath}`
)

// Clicking the notification opens the draft. A missing terminal-notifier only loses the ping.
// launchd's PATH leaves out Homebrew, so try its path first.
if (!flag('no-notify')) {
    const notifier =
        ['/opt/homebrew/bin/terminal-notifier', '/usr/local/bin/terminal-notifier'].find(existsSync) ??
        'terminal-notifier'
    try {
        execFileSync(notifier, [
            '-title',
            'Work log',
            '-message',
            `Basecamp draft for the week of ${week} is ready`,
            '-open',
            `file://${draftPath}`,
        ])
    } catch {
        console.log('terminal-notifier failed; the draft is still written')
    }
}
