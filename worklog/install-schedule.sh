#!/bin/bash
# Set up the scheduled runs on this Mac:
#   - a build worktree of this repo at the config's buildDir, on local main
#   - launchd agents for run-daily.sh (every day at 3pm) and run-basecamp.sh (Fridays at 1pm)
#
# Run it again after changing the schedule; it replaces the agents. The .plist files are written
# here rather than kept in the repo, since they hold this Mac's paths.
# launchd runs a job missed while the Mac slept once it wakes.
#
# Usage: worklog/install-schedule.sh [--uninstall]
set -euo pipefail

REPO=$(cd "$(dirname "$0")/.." && pwd)
source "$REPO/worklog/run-common.sh"

AGENTS="$HOME/Library/LaunchAgents"
DOMAIN="gui/$(id -u)"

unload() {
    launchctl bootout "$DOMAIN/$1" 2>/dev/null || true
    rm -f "$AGENTS/$1.plist"
}

if [[ ${1:-} == --uninstall ]]; then
    unload com.ckollars.worklog.daily
    unload com.ckollars.worklog.basecamp
    echo "Agents removed. The build worktree stays at $BUILD_DIR"
    exit 0
fi

if [[ ! -d $BUILD_DIR ]]; then
    git -C "$REPO" worktree add --detach "$BUILD_DIR" main
fi
(cd "$BUILD_DIR" && pnpm install --frozen-lockfile)
mkdir -p "$AGENTS" "$LOG_DIR"

# write_agent <label> <script> <calendar dict entries>
write_agent() {
    unload "$1"
    cat >"$AGENTS/$1.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>$1</string>
    <key>ProgramArguments</key>
    <array>
        <string>/bin/bash</string>
        <string>$BUILD_DIR/worklog/$2</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>WORKLOG_CONFIG</key>
        <string>$CONFIG</string>
    </dict>
    <key>StartCalendarInterval</key>
    <dict>
$3
    </dict>
    <key>StandardOutPath</key>
    <string>$LOG_DIR/launchd-$1.log</string>
    <key>StandardErrorPath</key>
    <string>$LOG_DIR/launchd-$1.log</string>
</dict>
</plist>
PLIST
    plutil -lint "$AGENTS/$1.plist" >/dev/null
    launchctl bootstrap "$DOMAIN" "$AGENTS/$1.plist"
    echo "loaded $1"
}

write_agent com.ckollars.worklog.daily run-daily.sh '        <key>Hour</key><integer>15</integer>
        <key>Minute</key><integer>0</integer>'
write_agent com.ckollars.worklog.basecamp run-basecamp.sh '        <key>Weekday</key><integer>5</integer>
        <key>Hour</key><integer>13</integer>
        <key>Minute</key><integer>0</integer>'

echo "Run one now with: launchctl kickstart -k $DOMAIN/com.ckollars.worklog.daily"
