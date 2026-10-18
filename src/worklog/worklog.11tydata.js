// Data for the private work log. Only loaded in the worklog build (WORKLOG_DATA set).
// Reads the day, wins and review files written by worklog/*.mjs and computes everything the
// pages need at build time: daily totals, weeks, months, quarters, years and tickets.
//
// A week is the Monday-to-Friday work week plus the weekend before it (Saturday to Friday),
// keyed by its Monday, the same as worklog/wins.mjs.
const fs = require('fs')
const path = require('path')

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

// Days are YYYY-MM-DD strings. Doing the arithmetic in UTC keeps DST out of it.
const toDate = (day) => new Date(`${day}T00:00:00Z`)
const fromDate = (date) => date.toISOString().slice(0, 10)
const addDays = (day, n) => {
    const d = toDate(day)
    d.setUTCDate(d.getUTCDate() + n)
    return fromDate(d)
}
const weekdayOf = (day) => toDate(day).getUTCDay()
const weekOf = (day) => addDays(day, weekdayOf(day) === 6 ? 2 : 1 - weekdayOf(day))
const monthOf = (day) => day.slice(0, 7)
const quarterOf = (day) => `${day.slice(0, 4)}-Q${Math.floor((Number(day.slice(5, 7)) - 1) / 3) + 1}`
const localToday = () => {
    const d = new Date()
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
const shortDate = (day) => `${MONTHS[Number(day.slice(5, 7)) - 1]} ${Number(day.slice(8, 10))}`
const monthLabel = (key) => `${MONTHS[Number(key.slice(5, 7)) - 1]} ${key.slice(0, 4)}`
const quarterLabel = (key) => `${key.slice(5)} ${key.slice(0, 4)}`

const readJsonDir = (dir) =>
    fs.existsSync(dir)
        ? fs
              .readdirSync(dir)
              .filter((f) => f.endsWith('.json'))
              .sort()
              .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))
        : []

const sum = (list, key) => list.reduce((n, x) => n + x[key], 0)

// The check results in one ~/.claude/evidence/<repo>/<branch> folder, as wins.mjs attached them
const readEvidence = (dir) => {
    if (!fs.existsSync(dir)) return null
    const checks = readJsonDir(dir).map((e) => ({
        kind: e.kind,
        passed: e.passed,
        command: e.command,
        recordedAt: e.recordedAt,
    }))
    return { repo: path.basename(path.dirname(dir)), branch: path.basename(dir), checks }
}

// Totals for any run of days, and the same shape for every period
const summarize = (days) => ({
    commits: sum(days, 'commits'),
    activeDays: days.filter((d) => d.commits > 0).length,
    added: sum(days, 'added'),
    deleted: sum(days, 'deleted'),
    sessions: sum(days, 'sessions'),
})

// Group commits by ticket, busiest first. Commits without one go under null.
const groupTickets = (commits) => {
    const byId = new Map()
    for (const c of commits) {
        const t = byId.get(c.ticket) ?? { id: c.ticket, commits: 0, added: 0, deleted: 0, firstDay: c.day, lastDay: c.day }
        t.commits++
        t.added += c.added
        t.deleted += c.deleted
        if (c.day < t.firstDay) t.firstDay = c.day
        if (c.day > t.lastDay) t.lastDay = c.day
        byId.set(c.ticket, t)
    }
    return [...byId.values()].sort((a, b) => b.commits - a.commits || String(a.id).localeCompare(String(b.id)))
}

const build = (root) => {
    const today = localToday()
    const dayFiles = readJsonDir(path.join(root, 'days'))
    const winsByWeek = new Map(readJsonDir(path.join(root, 'wins')).map((w) => [weekOf(w.week.start), w]))
    const reviews = readJsonDir(path.join(root, 'reviews'))

    const repos = Object.assign({}, ...dayFiles.map((d) => d.repos))
    const commitUrl = (c) => (repos[c.repo] ? `${repos[c.repo]}/-/commit/${c.hash}` : null)
    // app#123 -> its GitLab issue, when that repo is one we know
    const ticketUrl = (id) => {
        const [repo, number] = String(id).split('#')
        return repos[repo] && number ? `${repos[repo]}/-/issues/${number}` : null
    }

    const commits = dayFiles.flatMap((d) =>
        d.commits.map((c) => ({ ...c, day: d.date, url: commitUrl(c), shortHash: c.hash.slice(0, 8) }))
    )
    const commitsByDay = new Map()
    for (const c of commits) commitsByDay.set(c.day, [...(commitsByDay.get(c.day) ?? []), c])
    const sessionsByDay = new Map(dayFiles.map((d) => [d.date, d.sessions.length]))

    // Every calendar day from the first data day through today, empty days included
    const first = dayFiles.length ? dayFiles[0].date : today
    const days = []
    for (let day = addDays(weekOf(first), -2); day <= today; day = addDays(day, 1)) {
        const list = commitsByDay.get(day) ?? []
        days.push({
            date: day,
            weekday: WEEKDAYS[weekdayOf(day)],
            label: shortDate(day),
            commits: list.length,
            added: sum(list, 'added'),
            deleted: sum(list, 'deleted'),
            sessions: sessionsByDay.get(day) ?? 0,
            week: weekOf(day),
            future: false,
        })
    }
    const dayIndex = new Map(days.map((d) => [d.date, d]))
    const dayAt = (date) =>
        dayIndex.get(date) ?? { date, weekday: WEEKDAYS[weekdayOf(date)], label: shortDate(date), commits: 0, added: 0, deleted: 0, sessions: 0, week: weekOf(date), future: date > today }

    const commitByHash = new Map(commits.map((c) => [c.hash, c]))

    // A wins file's items, with their cites turned into labelled links
    const post = (wins) => {
        if (!wins) return null
        const item = (x) => {
            const sessions = x.cites.filter((c) => c.session).length
            return {
                title: x.title,
                detail: x.detail,
                category: x.category,
                sources: [
                    ...x.cites.filter((c) => c.ticket).map((c) => ({ label: c.ticket, url: ticketUrl(c.ticket) })),
                    ...x.cites
                        .filter((c) => c.commit)
                        .map((c) => ({ label: c.commit.slice(0, 8), url: commitByHash.get(c.commit)?.url ?? null })),
                    ...(sessions ? [{ label: sessions === 1 ? '1 session' : `${sessions} sessions`, url: null }] : []),
                ],
            }
        }
        const evidenceDirs = [...new Set([...wins.wins, ...wins.failures, ...wins.inProgress].flatMap((x) => x.evidence ?? []))]
        return {
            headline: wins.headline,
            wins: wins.wins.map(item),
            failures: wins.failures.map(item),
            inProgress: wins.inProgress.map(item),
            evidence: evidenceDirs.map(readEvidence).filter(Boolean),
            generatedAt: wins.generatedAt,
        }
    }

    const weeks = []
    for (let key = weekOf(first); key <= weekOf(today); key = addDays(key, 7)) {
        const weekDays = Array.from({ length: 7 }, (_, i) => dayAt(addDays(key, i - 2)))
        const weekCommits = commits.filter((c) => c.day >= weekDays[0].date && c.day <= weekDays[6].date)
        const tickets = groupTickets(weekCommits).map((t) => ({
            ...t,
            url: t.id && ticketUrl(t.id),
            commitList: weekCommits.filter((c) => c.ticket === t.id),
        }))
        weeks.push({
            key,
            url: `/${key}/`,
            title: `Week of ${shortDate(key)}`,
            start: weekDays[0].date,
            end: weekDays[6].date,
            range: `${weekDays[0].weekday}, ${shortDate(weekDays[0].date)} to ${weekDays[6].weekday}, ${shortDate(weekDays[6].date)}, ${weekDays[6].date.slice(0, 4)}`,
            month: monthOf(key),
            monthLabel: monthLabel(monthOf(key)),
            quarter: quarterOf(key),
            quarterLabel: quarterLabel(quarterOf(key)),
            year: key.slice(0, 4),
            inProgress: weekDays[6].date >= today,
            days: weekDays,
            busiestDay: Math.max(...weekDays.map((d) => d.commits)),
            ...summarize(weekDays),
            commitList: weekCommits,
            tickets: tickets.filter((t) => t.id),
            untracked: tickets.find((t) => !t.id) ?? null,
            wins: winsByWeek.get(key) ?? null,
            post: post(winsByWeek.get(key)),
        })
    }
    weeks.forEach((w, i) => {
        w.previous = weeks[i - 1] ?? null
        w.next = weeks[i + 1] ?? null
    })
    // previous/next point at each other, so give templates a flat copy of the neighbours
    for (const w of weeks) {
        w.previous = w.previous && { key: w.previous.key, url: w.previous.url, title: w.previous.title, commits: w.previous.commits }
        w.next = w.next && { key: w.next.key, url: w.next.url, title: w.next.title, commits: w.next.commits }
    }

    // Months, quarters and years: totals so far, the period before, and the weeks touching them
    const periods = (keyOf, label, url) => {
        const keys = [...new Set(days.map((d) => keyOf(d.date)))]
        const list = keys.map((key) => {
            const periodDays = days.filter((d) => keyOf(d.date) === key)
            return {
                key,
                label: label(key),
                url: url && url(key),
                start: periodDays[0].date,
                end: periodDays[periodDays.length - 1].date,
                ...summarize(periodDays),
                weeks: weeks.filter((w) => w.days.some((d) => keyOf(d.date) === key)).map((w) => w.key),
                tickets: groupTickets(commits.filter((c) => keyOf(c.day) === key)),
            }
        })
        list.forEach((p, i) => (p.previous = list[i - 1] ? { key: list[i - 1].key, label: list[i - 1].label, commits: list[i - 1].commits } : null))
        return list
    }

    return {
        today,
        repos,
        days,
        weeks,
        months: periods(monthOf, monthLabel, (key) => `/${key}/`),
        quarters: periods(quarterOf, quarterLabel),
        years: periods((day) => day.slice(0, 4), (key) => key),
        tickets: groupTickets(commits),
        reviews,
        totals: summarize(days),
    }
}

module.exports = () => {
    const root = process.env.WORKLOG_DATA
    if (!root) return {}
    return {
        worklog: build(root),
        // Pages set their own permalinks. The stylesheet entry is the one file that needs one here.
        eleventyComputed: {
            permalink: (data) => (data.page.inputPath.endsWith('.scss') ? '/css/worklog.css' : data.permalink),
        },
    }
}
