# Shared setup for run-daily.sh and run-basecamp.sh. Sourced, not run.
#
# Reads paths from the private config (WORKLOG_CONFIG, else ~/Personal/worklog/config.json),
# logs every stage to <config dir>/logs/<job>-YYYY-MM-DD.log, and sends a notification
# naming the stage when one fails.

CONFIG="${WORKLOG_CONFIG:-$HOME/Personal/worklog/config.json}"

config_value() {
    local value
    value=$(plutil -extract "$1" raw -o - "$CONFIG") || return 1
    echo "${value/#\~/$HOME}"
}

NODE_BIN=$(config_value nodeBin)
DATA_DIR=$(config_value dataDir)
OUTPUT_DIR=$(config_value outputDir)
BUILD_DIR=$(config_value buildDir)
LOG_DIR="$(dirname "$CONFIG")/logs"

# launchd starts with a bare PATH: add node's folder, for npx and pnpm, and Homebrew
export PATH="$(dirname "$NODE_BIN"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export WORKLOG_CONFIG="$CONFIG"

STAGE=setup

# Start logging for a job: everything after this goes to the day's log and to stdout
start_log() {
    mkdir -p "$LOG_DIR"
    LOG_FILE="$LOG_DIR/$1-$(date +%F).log"
    exec > >(tee -a "$LOG_FILE") 2>&1
    echo
    echo "==== $1 started $(date '+%F %T')"
}

stage() {
    STAGE=$1
    echo "---- $STAGE $(date '+%T')"
}

notify() {
    local notifier
    for notifier in /opt/homebrew/bin/terminal-notifier /usr/local/bin/terminal-notifier; do
        if [[ -x $notifier ]]; then
            "$notifier" -title 'Work log' -message "$1" ${2:+-open "file://$2"} >/dev/null 2>&1 || true
            return
        fi
    done
}

on_error() {
    echo "==== failed at $STAGE $(date '+%F %T')"
    notify "The run failed at: $STAGE. Click for the log." "$LOG_FILE"
}

# Bring the build worktree to local main. Local, so an unpushed main works and a run never
# needs GitHub. Detached, so main can still be checked out in the main working copy.
update_worktree() {
    stage 'update worktree'
    if [[ -n $(git -C "$BUILD_DIR" status --porcelain --untracked-files=no) ]]; then
        echo "The build worktree has local changes; refusing to overwrite them: $BUILD_DIR"
        return 1
    fi
    git -C "$BUILD_DIR" checkout --quiet --detach main
    git -C "$BUILD_DIR" log -1 --format='at %h %s'
}

# Install packages when the lockfile has changed since the last install
install_packages() {
    stage 'install packages'
    if [[ ! -f $BUILD_DIR/node_modules/.modules.yaml || $BUILD_DIR/pnpm-lock.yaml -nt $BUILD_DIR/node_modules/.modules.yaml ]]; then
        (cd "$BUILD_DIR" && pnpm install --frozen-lockfile)
    else
        echo 'up to date'
    fi
}

collect_and_wins() {
    stage collect
    "$NODE_BIN" "$BUILD_DIR/worklog/collect.mjs"
    stage wins
    "$NODE_BIN" "$BUILD_DIR/worklog/wins.mjs"
}
