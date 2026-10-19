// Data for the private work log. Only loaded in the worklog build (WORKLOG_DATA set).
// Reads the day, wins and review files written by worklog/*.mjs and computes everything the
// pages need at build time: daily totals, weeks, months, quarters, years and tickets.
//
// A week is the Monday-to-Friday work week plus the weekend before it (Saturday to Friday),
// keyed by its Monday, the same as worklog/wins.mjs.
const fs = require('fs')
const path = require('path')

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
        const t = byId.get(c.ticket) ?? {
            id: c.ticket,
            commits: 0,
            added: 0,
            deleted: 0,
            firstDay: c.day,
            lastDay: c.day,
        }
        t.commits++
        t.added += c.added
        t.deleted += c.deleted
        if (c.day < t.firstDay) t.firstDay = c.day
        if (c.day > t.lastDay) t.lastDay = c.day
        byId.set(c.ticket, t)
    }
    return [...byId.values()].sort((a, b) => b.commits - a.commits || String(a.id).localeCompare(String(b.id)))
}

// Heatmap shades: none, 1–2, 3–5, 6–10, more
const heatLevel = (n) => (n === 0 ? 0 : n <= 2 ? 1 : n <= 5 ? 2 : n <= 10 ? 3 : 4)

// The index shows the current year. Its periods are the year and each quarter so far, and each
// one counts the weeks whose Monday falls in it, the same as a week's month and quarter.
const index = ({ today, days, weeks, quarters, years, reviewKeys }) => {
    const year = today.slice(0, 4)
    const yearPeriod = years.find((y) => y.key === year)
    if (!yearPeriod) return null
    const dayIndex = new Map(days.map((d) => [d.date, d]))

    const describe = (p, kind) => {
        const periodWeeks = weeks.filter((w) => (kind === 'year' ? w.year : w.quarter) === p.key)
        const busiest = periodWeeks.reduce((a, w) => (w.commits > (a?.commits ?? 0) ? w : a), null)
        const active = periodWeeks.filter((w) => w.commits > 0)
        const soFar = p.end >= today
        let note
        if (p.previous)
            note = `vs ${p.previous.commits.toLocaleString('en-US')} in ${p.previous.label}${soFar ? ', so far' : ''}`
        else if (soFar) note = `all of ${p.label} so far`
        else note = kind === 'year' ? 'first year on record' : 'first quarter on record'
        return {
            key: p.key,
            button: kind === 'year' ? p.key : p.key.slice(5),
            label: p.label,
            commits: p.commits,
            note,
            activeDays: p.activeDays,
            elapsed: days.filter((d) => d.date >= p.start && d.date <= p.end).length,
            busiest: busiest && { commits: busiest.commits, title: busiest.title, url: busiest.url },
            posts: periodWeeks.filter((w) => w.post).length,
            activeWeeks: active.length,
            hasReview: reviewKeys.has(p.key),
        }
    }

    // One column per week, Saturday to Friday, from the week holding Jan 1 to the one holding Dec 31
    const columns = []
    for (let key = weekOf(`${year}-01-01`); key <= weekOf(`${year}-12-31`); key = addDays(key, 7)) {
        const week = weeks.find((w) => w.key === key)
        columns.push({
            key,
            cells: Array.from({ length: 7 }, (_, i) => {
                const date = addDays(key, i - 2)
                const day = dayIndex.get(date)
                const inYear = date.startsWith(year) && date <= today
                const commits = day?.commits ?? 0
                return {
                    date,
                    label: `${WEEKDAYS[weekdayOf(date)]}, ${shortDate(date)}`,
                    commits,
                    level: heatLevel(commits),
                    quarter: quarterOf(date).slice(5),
                    inYear,
                    url: inYear && commits && week ? week.url : null,
                }
            }),
        })
    }
    // A month's label sits over the column holding its 1st
    const monthLabels = MONTHS.map((name, m) => {
        const key = `${year}-${String(m + 1).padStart(2, '0')}`
        const column = columns.findIndex((c) => c.cells.some((cell) => cell.date === `${key}-01`))
        return { key, name: name.slice(0, 3), column: column + 1 }
    })

    const yearWeeks = weeks.filter((w) => w.year === year && (w.commits > 0 || w.post)).reverse()
    return {
        year,
        periods: [
            describe(yearPeriod, 'year'),
            ...quarters.filter((q) => q.key.startsWith(year)).map((q) => describe(q, 'quarter')),
        ],
        columns,
        monthLabels,
        weeks: yearWeeks.map((w) => ({
            key: w.key,
            url: w.url,
            title: w.title,
            quarter: w.quarter.slice(5),
            commits: w.commits,
            activeDays: w.activeDays,
            inProgress: w.inProgress,
            headline: w.post?.headline ?? null,
            wins: w.post ? w.post.wins.length : null,
        })),
    }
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

    // Every calendar day from the first data day's week (or Jan 1, if that is earlier) through
    // today, empty days included
    const first = dayFiles.length ? dayFiles[0].date : today
    const yearStart = `${first.slice(0, 4)}-01-01`
    const days = []
    for (let day = [addDays(weekOf(first), -2), yearStart].sort()[0]; day <= today; day = addDays(day, 1)) {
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
        dayIndex.get(date) ?? {
            date,
            weekday: WEEKDAYS[weekdayOf(date)],
            label: shortDate(date),
            commits: 0,
            added: 0,
            deleted: 0,
            sessions: 0,
            week: weekOf(date),
            future: date > today,
        }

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
        const evidenceDirs = [
            ...new Set([...wins.wins, ...wins.failures, ...wins.inProgress].flatMap((x) => x.evidence ?? [])),
        ]
        return {
            headline: wins.headline,
            wins: wins.wins.map(item),
            failures: wins.failures.map(item),
            inProgress: wins.inProgress.map(item),
            evidence: evidenceDirs.map(readEvidence).filter(Boolean),
            generatedAt: wins.generatedAt,
        }
    }

    // A review packet from summary.mjs, with its ticket ids turned into links
    const review = (r) =>
        r && {
            headline: r.headline,
            accomplishments: r.accomplishments.map((a) => ({
                ...a,
                tickets: a.tickets.map((id) => ({ label: id, url: ticketUrl(id) })),
            })),
            themes: r.themes,
            failures: r.failures,
            talkingPoints: r.talkingPoints,
            resumeBullets: r.resumeBullets,
            model: r.model,
            generatedAt: r.generatedAt.slice(0, 10),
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
        w.previous = w.previous && {
            key: w.previous.key,
            url: w.previous.url,
            title: w.previous.title,
            commits: w.previous.commits,
        }
        w.next = w.next && { key: w.next.key, url: w.next.url, title: w.next.title, commits: w.next.commits }
    }

    // Months, quarters and years: totals so far, the period before, the weeks whose Monday falls
    // in them (as on the index), and their tickets. Periods start at the first one with data, so
    // the padding days before it don't make one.
    const periods = (keyOf, label) => {
        const keys = [...new Set(days.map((d) => keyOf(d.date)))].filter((key) => key >= keyOf(first))
        const list = keys.map((key) => {
            const periodDays = days.filter((d) => keyOf(d.date) === key)
            const tickets = groupTickets(commits.filter((c) => keyOf(c.day) === key))
            return {
                key,
                label: label(key),
                url: `/${key}/`,
                start: periodDays[0].date,
                end: periodDays[periodDays.length - 1].date,
                elapsed: periodDays.length,
                ...summarize(periodDays),
                weeks: weeks
                    .filter((w) => keyOf(w.key) === key)
                    .map((w) => ({
                        key: w.key,
                        url: w.url,
                        title: w.title,
                        commits: w.commits,
                        activeDays: w.activeDays,
                        inProgress: w.inProgress,
                        headline: w.post?.headline ?? null,
                    })),
                tickets: tickets.filter((t) => t.id).map((t) => ({ ...t, url: ticketUrl(t.id) })),
                untracked: tickets.find((t) => !t.id) ?? null,
            }
        })
        list.forEach((p, i) => {
            const before = list[i - 1]
            p.previous = before
                ? {
                      key: before.key,
                      label: before.label,
                      url: before.url,
                      commits: before.commits,
                      activeDays: before.activeDays,
                      tickets: before.tickets.length,
                  }
                : null
        })
        return list
    }

    const months = periods(monthOf, monthLabel)
    const quarters = periods(quarterOf, quarterLabel)
    const years = periods(
        (day) => day.slice(0, 4),
        (key) => key
    )

    // A page per year and quarter, and per month that has a review packet. Each shows its months
    // side by side and its packet, when there is one.
    const reviewByKey = new Map(reviews.map((r) => [r.period.key, r]))
    const page = (kind) => (p) => ({
        ...p,
        kind,
        year: p.key.slice(0, 4),
        quarter: kind === 'year' ? null : quarterOf(p.start),
        quarterLabel: kind === 'year' ? null : quarterLabel(quarterOf(p.start)),
        months:
            kind === 'month'
                ? []
                : months
                      .filter((m) => m.start >= p.start && m.end <= p.end)
                      .map((m) => ({
                          key: m.key,
                          name: MONTHS[Number(m.key.slice(5)) - 1],
                          commits: m.commits,
                          activeDays: m.activeDays,
                          added: m.added,
                          deleted: m.deleted,
                          tickets: m.tickets.length,
                      })),
        quarters:
            kind === 'year'
                ? quarters
                      .filter((q) => q.key.startsWith(p.key))
                      .map((q) => ({
                          key: q.key,
                          label: q.label,
                          url: q.url,
                          commits: q.commits,
                          activeDays: q.activeDays,
                          hasReview: reviewByKey.has(q.key),
                      }))
                : [],
        review: review(reviewByKey.get(p.key)),
    })
    const periodPages = [
        ...years.map(page('year')),
        ...quarters.map(page('quarter')),
        ...months.filter((m) => reviewByKey.has(m.key)).map(page('month')),
    ]
    for (const p of periodPages) p.busiestMonth = Math.max(0, ...p.months.map((m) => m.commits))

    return {
        today,
        repos,
        days,
        weeks,
        months,
        quarters,
        years,
        periodPages,
        index: index({ today, days, weeks, quarters, years, reviewKeys: new Set(reviewByKey.keys()) }),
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
