#!/usr/bin/env node
/**
 * Collect my commits and Claude Code session prompts into one JSON file per day.
 *
 * Usage:
 *   node worklog/collect.mjs [--since YYYY-MM-DD] [--until YYYY-MM-DD]
 *
 * Defaults to the last 7 days, today included. Writes <dataDir>/days/YYYY-MM-DD.json
 * and merges into what is already there, so a re-run never drops data and a day
 * survives after its transcripts are deleted.
 */
import { execFileSync } from 'child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'fs'
import { basename, join, relative } from 'path'

import { loadConfig } from './config.mjs'

const config = loadConfig()

const arg = (name) => {
    const i = process.argv.indexOf(`--${name}`)
    return i !== -1 ? process.argv[i + 1] : undefined
}

// Local YYYY-MM-DD, not toISOString(), which would file evening work under the next UTC day
const localDay = (date) =>
    `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`

const today = new Date()
const weekAgo = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6)
const sinceDay = arg('since') ?? localDay(weekAgo)
const untilDay = arg('until') ?? localDay(today)
const since = new Date(`${sinceDay}T00:00:00`)
const until = new Date(`${untilDay}T23:59:59.999`)
const inRange = (day) => day >= sinceDay && day <= untilDay

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })

// ---- Repos ---------------------------------------------------------------

const SKIP_DIRS = new Set(['node_modules', '.git', 'Pods', 'build', 'dist'])

const findRepos = (dir, depth = 0, out = []) => {
    if (depth > 5) return out
    let entries
    try {
        entries = readdirSync(dir, { withFileTypes: true })
    } catch {
        return out
    }
    if (entries.some((e) => e.name === '.git')) out.push(dir)
    for (const e of entries) {
        if (e.isDirectory() && !SKIP_DIRS.has(e.name)) findRepos(join(dir, e.name), depth + 1, out)
    }
    return out
}

// git@host:group/repo.git or https://user@host/group/repo.git -> https://host/group/repo
const webUrl = (remote) => {
    const ssh = remote.match(/^[\w.-]+@([^:]+):(.+?)(\.git)?$/)
    if (ssh) return `https://${ssh[1]}/${ssh[2]}`
    const http = remote.match(/^https?:\/\/(?:[^@/]+@)?(.+?)(\.git)?$/)
    return http ? `https://${http[1]}` : null
}

// One entry per real repository. Worktrees and second clones share a common dir or remote.
const repos = []
for (const root of config.repoRoots) {
    for (const path of findRepos(root)) {
        let remote = null
        try {
            remote = git(path, ['remote', 'get-url', 'origin']).trim()
        } catch {}
        const identity = remote ?? join(path, git(path, ['rev-parse', '--git-common-dir']).trim())
        if (repos.some((r) => r.identity === identity)) continue
        const name = remote ? basename(remote).replace(/\.git$/, '') : relative(root, path)
        repos.push({ path, identity, name, url: remote ? webUrl(remote) : null })
    }
}
for (const r of repos) {
    if (repos.filter((o) => o.name === r.name).length > 1) {
        r.name = relative(config.repoRoots.find((root) => r.path.startsWith(root)), r.path)
    }
}

// ---- Commits -------------------------------------------------------------

const globToRegex = (glob) => new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`)
const ignored = config.lineCountIgnore.map(globToRegex)
const countsLines = (file) => !ignored.some((re) => re.test(basename(file)))

// type(repo#ticket): subject, with the repo part optional. #0000 means no ticket.
const parseSubject = (subject) => {
    const m = subject.match(/^(\w+)(?:\(([^)#]*)#(\d+)\))?!?:/)
    if (!m) return { type: null, ticket: null }
    return { type: m[1], ticket: Number(m[3]) ? `${m[2] || ''}#${m[3]}` : null }
}

const defaultBranch = (path) => {
    try {
        return git(path, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).trim()
    } catch {
        for (const b of ['main', 'master', 'develop']) {
            try {
                git(path, ['rev-parse', '--verify', '--quiet', b])
                return b
            } catch {}
        }
        return null
    }
}

const commitKey = (c) => `${c.repo}\u0000${c.authorDate}\u0000${c.subject}`

const RS = '\u001e'
const US = '\u001f'

const collectCommits = (repo) => {
    // git's --since filters on committer date, which is never earlier than the author date,
    // so it is a safe prefilter. The real filter is on author date below.
    const base = ['--no-merges', `--author=${config.authorEmail}`, `--since=${since.toISOString()}`]
    const out = git(repo.path, ['log', '--all', ...base, '--numstat', `--format=${RS}%H${US}%aI${US}%cI${US}%s`])

    const branch = defaultBranch(repo.path)
    const onDefault = new Set(branch ? git(repo.path, ['log', branch, ...base, '--format=%H']).split('\n') : [])

    const commits = []
    for (const chunk of out.split(RS).slice(1)) {
        const [header, ...stat] = chunk.split('\n')
        const [hash, authorDate, committerDate, subject] = header.split(US)
        const day = authorDate.slice(0, 10)
        if (!inRange(day)) continue

        let added = 0
        let deleted = 0
        let files = 0
        for (const line of stat) {
            const [a, d, file] = line.split('\t')
            if (!file) continue
            files++
            if (a === '-' || !countsLines(file)) continue
            added += Number(a)
            deleted += Number(d)
        }
        commits.push({
            repo: repo.name,
            hash,
            aliases: [],
            authorDate,
            committerDate,
            subject,
            ...parseSubject(subject),
            added,
            deleted,
            files,
            onDefault: onDefault.has(hash),
        })
    }
    return commits
}

// Prefer the copy on the default branch, else the most recently committed one
const better = (a, b) => {
    if (a.onDefault !== b.onDefault) return a.onDefault ? a : b
    return a.committerDate >= b.committerDate ? a : b
}

// Collapse copies that share a key into one commit, keeping every other hash as an alias
const mergeCommit = (existing, incoming) => {
    if (!existing) return incoming
    const keep = better(existing, incoming)
    const hashes = new Set([existing.hash, ...existing.aliases, incoming.hash, ...incoming.aliases])
    hashes.delete(keep.hash)
    // Fields read from the subject are re-read, so a parsing fix reaches commits already stored
    return { ...keep, ...parseSubject(keep.subject), aliases: [...hashes].sort() }
}

// ---- Sessions ------------------------------------------------------------

const walk = (dir, out = []) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) {
            if (entry.name !== 'subagents') walk(path, out)
        } else if (entry.name.endsWith('.jsonl')) out.push(path)
    }
    return out
}

// Same noise filter as weekly-recap: keep only what the human typed
const isNoise = (text) =>
    !text ||
    text.length < 3 ||
    text.startsWith('<') ||
    /^(Caveat:|\[Request interrupted)/.test(text) ||
    /^Background agent .* was stopped/.test(text)

const PROMPT_LIMIT = 600

// Returns { day: [session] }. A session that runs past midnight appears on each day it has prompts.
const collectSessions = () => {
    const byDay = {}
    if (!existsSync(config.transcriptRoot)) return byDay

    for (const file of walk(config.transcriptRoot)) {
        if (statSync(file).mtime < since) continue
        let lines
        try {
            lines = readFileSync(file, 'utf8').split('\n').filter(Boolean)
        } catch {
            continue
        }

        const id = basename(file, '.jsonl')
        const project = relative(config.transcriptRoot, file).split('/')[0]
        const days = {}

        for (const line of lines) {
            let event
            try {
                event = JSON.parse(line)
            } catch {
                continue
            }
            if (!event.timestamp) continue
            const ts = new Date(event.timestamp)
            const day = localDay(ts)
            if (!inRange(day)) continue

            const s = (days[day] ||= { id, project, cwd: null, branches: [], start: ts, end: ts, prompts: [] })
            if (ts < s.start) s.start = ts
            if (ts > s.end) s.end = ts
            if (!s.cwd && event.cwd) s.cwd = event.cwd
            if (event.gitBranch && event.gitBranch !== 'HEAD' && !s.branches.includes(event.gitBranch)) {
                s.branches.push(event.gitBranch)
            }

            if (event.type !== 'user' || !event.message || event.isMeta || event.isCompactSummary) continue
            let content = event.message.content
            if (typeof content === 'string') content = [{ type: 'text', text: content }]
            if (!Array.isArray(content)) continue

            for (const block of content) {
                if (block.type !== 'text' || !block.text) continue
                const text = block.text
                    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
                    .trim()
                    .slice(0, PROMPT_LIMIT)
                if (isNoise(text)) continue
                // Collapse consecutive resends of the same prompt
                if (s.prompts.at(-1)?.text === text) continue
                s.prompts.push({ ts: ts.toISOString(), text })
            }
        }

        for (const [day, s] of Object.entries(days)) {
            if (!s.prompts.length) continue
            ;(byDay[day] ||= []).push({ ...s, start: s.start.toISOString(), end: s.end.toISOString() })
        }
    }
    return byDay
}

const mergeSession = (existing, incoming) => {
    if (!existing) return incoming
    const seen = new Set(existing.prompts.map((p) => `${p.ts}\u0000${p.text}`))
    const prompts = [...existing.prompts, ...incoming.prompts.filter((p) => !seen.has(`${p.ts}\u0000${p.text}`))]
    return {
        ...existing,
        cwd: existing.cwd ?? incoming.cwd,
        branches: [...new Set([...existing.branches, ...incoming.branches])],
        start: existing.start < incoming.start ? existing.start : incoming.start,
        end: existing.end > incoming.end ? existing.end : incoming.end,
        prompts: prompts.sort((a, b) => a.ts.localeCompare(b.ts)),
    }
}

// ---- Day files -----------------------------------------------------------

const daysDir = join(config.dataDir, 'days')
mkdirSync(daysDir, { recursive: true })

const fresh = {}
const dayOf = (day) => (fresh[day] ||= { commits: new Map(), sessions: new Map(), repos: {} })

for (const repo of repos) {
    for (const c of collectCommits(repo)) {
        const d = dayOf(c.authorDate.slice(0, 10))
        d.commits.set(commitKey(c), mergeCommit(d.commits.get(commitKey(c)), c))
        if (repo.url) d.repos[repo.name] = repo.url
    }
}
for (const [day, sessions] of Object.entries(collectSessions())) {
    const d = dayOf(day)
    for (const s of sessions) d.sessions.set(s.id, mergeSession(d.sessions.get(s.id), s))
}

let written = 0
let unchanged = 0
for (const [day, d] of Object.entries(fresh).sort()) {
    const path = join(daysDir, `${day}.json`)
    const before = existsSync(path) ? readFileSync(path, 'utf8') : null
    const old = before ? JSON.parse(before) : { commits: [], sessions: [], repos: {} }

    const commits = new Map(old.commits.map((c) => [commitKey(c), c]))
    for (const [key, c] of d.commits) commits.set(key, mergeCommit(commits.get(key), c))
    const sessions = new Map(old.sessions.map((s) => [s.id, s]))
    for (const [id, s] of d.sessions) sessions.set(id, mergeSession(sessions.get(id), s))

    const file = {
        date: day,
        repos: Object.fromEntries(Object.entries({ ...old.repos, ...d.repos }).sort()),
        commits: [...commits.values()].sort(
            (a, b) => a.authorDate.localeCompare(b.authorDate) || commitKey(a).localeCompare(commitKey(b))
        ),
        sessions: [...sessions.values()].sort((a, b) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id)),
    }
    const after = `${JSON.stringify(file, null, 2)}\n`
    if (after === before) {
        unchanged++
        continue
    }
    writeFileSync(path, after)
    written++
    console.log(`${day}  ${file.commits.length} commits  ${file.sessions.length} sessions`)
}

console.log(`${sinceDay}..${untilDay}: ${repos.length} repos, ${written} day files written, ${unchanged} unchanged`)
