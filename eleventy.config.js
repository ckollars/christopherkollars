const { DateTime } = require('luxon')

const { default: pluginRss } = require('@11ty/eleventy-plugin-rss')
const pluginSyntaxHighlight = require('@11ty/eleventy-plugin-syntaxhighlight')
const pluginNavigation = require('@11ty/eleventy-navigation')
const { EleventyHtmlBasePlugin } = require('@11ty/eleventy')

const eleventySass = require('@11tyrocks/eleventy-plugin-sass-lightningcss')

const fs = require('fs')

// The private work log builds from this same project when WORKLOG_DATA points at its data.
// The public build never sets it, so it never sees src/worklog.
const worklogBuild = Boolean(process.env.WORKLOG_DATA)
const worklogKeeps = new Set(['worklog', '_data', '_layouts', '_includes', 'css', 'fonts', 'img'])

module.exports = function (eleventyConfig) {
    if (worklogBuild) {
        // Build only the work log, plus the layouts and shared assets it reuses
        for (const entry of fs.readdirSync('src')) {
            if (worklogKeeps.has(entry)) continue
            const isDir = fs.statSync(`src/${entry}`).isDirectory()
            eleventyConfig.ignores.add(isDir ? `src/${entry}/**` : `src/${entry}`)
        }
    } else {
        eleventyConfig.ignores.add('src/worklog/**')
    }
    eleventyConfig.addGlobalData('worklogBuild', worklogBuild)

    // Copy the contents of the `public` folder to the output folder
    eleventyConfig.addPassthroughCopy({
        './src/img': '/img',
        './src/fonts': '/fonts',
        './node_modules/prismjs/themes/prism-okaidia.css': '/css/prism-okaidia.css',
    })

    // Run Eleventy when these files change:
    // https://www.11ty.dev/docs/watch-serve/#add-your-own-watch-targets

    // Watch content images for the image pipeline.
    eleventyConfig.addWatchTarget('./src/content/**/*.{svg,webp,png,jpeg}')
    eleventyConfig.addWatchTarget('./src/css/**/*')

    // App plugins
    eleventyConfig.addPlugin(require('./eleventy.config.drafts.js'))
    eleventyConfig.addPlugin(require('./eleventy.config.images.js'))

    // Official plugins
    eleventyConfig.addPlugin(pluginRss)
    eleventyConfig.addPlugin(pluginSyntaxHighlight, {
        preAttributes: { tabindex: 0 },
    })
    eleventyConfig.addPlugin(pluginNavigation)
    eleventyConfig.addPlugin(EleventyHtmlBasePlugin)
    eleventyConfig.addBundle('css')
    eleventyConfig.addBundle('js')
    eleventyConfig.addBundle('html')

    eleventyConfig.addPlugin(eleventySass)

    // Filters
    eleventyConfig.addFilter('readableDate', (dateObj, format, zone) => {
        // Formatting tokens for Luxon: https://moment.github.io/luxon/#/formatting?id=table-of-tokens
        return DateTime.fromJSDate(dateObj, { zone: zone || 'utc' }).toFormat(format || 'dd LLLL yyyy')
    })

    eleventyConfig.addFilter('htmlDateString', (dateObj) => {
        // dateObj input: https://html.spec.whatwg.org/multipage/common-microsyntaxes.html#valid-date-string
        return DateTime.fromJSDate(dateObj, { zone: 'utc' }).toFormat('yyyy-LL-dd')
    })

    // Get the first `n` elements of a collection.
    eleventyConfig.addFilter('head', (array, n) => {
        if (!Array.isArray(array) || array.length === 0) {
            return []
        }
        if (n < 0) {
            return array.slice(n)
        }

        return array.slice(0, n)
    })

    // Return the smallest number argument
    eleventyConfig.addFilter('min', (...numbers) => {
        return Math.min.apply(null, numbers)
    })

    // Return all the tags used in a collection
    eleventyConfig.addFilter('getAllTags', (collection) => {
        let tagSet = new Set()
        for (let item of collection) {
            ;(item.data.tags || []).forEach((tag) => tagSet.add(tag))
        }
        return Array.from(tagSet)
    })

    eleventyConfig.addFilter('filterTagList', function filterTagList(tags) {
        return (tags || []).filter((tag) => ['all', 'nav', 'post', 'posts', 'notes', 'note'].indexOf(tag) === -1)
    })

    // Tag list deduplicated by slug so no two tag pages share the same permalink (e.g. "personal" vs "Personal").
    // Returns { slug, name, posts } so the template has one page per slug with merged posts from all spellings.
    const reservedTagSlugs = new Set(['all', 'nav', 'post', 'posts', 'article', 'articles', 'taglist', 'notes', 'note'])
    const slugifyTag = (s) => String(s).toLowerCase().trim().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '')
    eleventyConfig.addCollection('uniqueTagList', (api) => {
        const slugToNames = new Map()
        for (const item of api.getAll()) {
            for (const tag of item.data.tags || []) {
                const slug = slugifyTag(tag)
                if (reservedTagSlugs.has(slug)) continue
                if (!slugToNames.has(slug)) slugToNames.set(slug, [])
                const names = slugToNames.get(slug)
                if (!names.includes(tag)) names.push(tag)
            }
        }
        return Array.from(slugToNames.entries())
            .map(([slug, names]) => {
                const seen = new Set()
                const posts = []
                for (const name of names) {
                    for (const entry of api.getFilteredByTag(name)) {
                        if (!seen.has(entry.url)) {
                            seen.add(entry.url)
                            posts.push(entry)
                        }
                    }
                }
                posts.sort((a, b) => (b.date || 0) - (a.date || 0))
                return { slug, name: names[0], posts }
            })
            .sort((a, b) => a.slug.localeCompare(b.slug))
    })

    // Shortcodes
    eleventyConfig.addShortcode('year', () => `${new Date().getFullYear()}`)

    // Features to make your build faster (when you need them)

    // If your passthrough copy gets heavy and cumbersome, add this line
    // to emulate the file copy on the dev server. Learn more:
    // https://www.11ty.dev/docs/copy/#emulate-passthrough-copy-during-serve

    // eleventyConfig.setServerPassthroughCopyBehavior("passthrough");

    return {
        // Control which files Eleventy will process
        // e.g.: *.md, *.njk, *.html, *.liquid
        templateFormats: ['md', 'njk', 'html', 'liquid'],

        // Pre-process *.md files with: (default: `liquid`)
        markdownTemplateEngine: 'njk',

        // Pre-process *.html files with: (default: `liquid`)
        htmlTemplateEngine: 'njk',

        // These are all optional:
        dir: {
            input: 'src', // default: "."
            includes: '_includes', // default: "_includes"
            data: '_data', // default: "_data"
            output: '_site',
            layouts: '_layouts',
        },

        // -----------------------------------------------------------------
        // Optional items:
        // -----------------------------------------------------------------

        // If your site deploys to a subdirectory, change `pathPrefix`.
        // Read more: https://www.11ty.dev/docs/config/#deploy-to-a-subdirectory-with-a-path-prefix

        // When paired with the HTML <base> plugin https://www.11ty.dev/docs/plugins/html-base/
        // it will transform any absolute URLs in your HTML to include this
        // folder name and does **not** affect where things go in the output folder.
        pathPrefix: worklogBuild ? '/worklog/' : '/',
    }
}
