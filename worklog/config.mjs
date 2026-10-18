// Loads the private worklog config. The real file lives outside this repo; see config.example.json for its shape.
import { readFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'

const DEFAULT_PATH = join(homedir(), 'Personal', 'worklog', 'config.json')

const REQUIRED = ['authorEmail', 'repoRoots', 'transcriptRoot', 'claudeBin', 'nodeBin', 'models', 'dataDir', 'outputDir']

// Expand a leading ~ in every string value, so the config can use home-relative paths
const expandHome = (value) => {
    if (typeof value === 'string') return value.replace(/^~(?=\/|$)/, homedir())
    if (Array.isArray(value)) return value.map(expandHome)
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandHome(v)]))
    }
    return value
}

export function loadConfig(path = process.env.WORKLOG_CONFIG || DEFAULT_PATH) {
    let raw
    try {
        raw = readFileSync(path, 'utf8')
    } catch (err) {
        throw new Error(`Worklog config not found at ${path}. Copy worklog/config.example.json there, or set WORKLOG_CONFIG.`)
    }
    const config = expandHome(JSON.parse(raw))
    const missing = REQUIRED.filter((key) => config[key] === undefined)
    if (missing.length) throw new Error(`Worklog config at ${path} is missing: ${missing.join(', ')}`)
    return { ...config, lineCountIgnore: config.lineCountIgnore ?? [], configPath: path }
}

// `node worklog/config.mjs` prints the resolved config, as a quick check
if (import.meta.url === `file://${process.argv[1]}`) {
    console.log(JSON.stringify(loadConfig(), null, 4))
}
