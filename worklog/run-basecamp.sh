#!/bin/bash
# The Friday run: bring the week's data and wins up to date, then draft the Basecamp post and
# send a notification that opens it. launchd runs it Fridays at 1pm from the build worktree;
# see install-schedule.sh.
#
# Everything is inside main(), so bash has read the whole script before the worktree update
# can change this file under it.
main() {
    set -Eeuo pipefail
    source "$(dirname "$0")/run-common.sh"
    start_log basecamp
    trap on_error ERR

    update_worktree
    source "$BUILD_DIR/worklog/run-common.sh"
    install_packages
    collect_and_wins

    stage basecamp
    "$NODE_BIN" "$BUILD_DIR/worklog/basecamp.mjs"

    echo "==== basecamp done $(date '+%F %T')"
}
main "$@"
exit $?
