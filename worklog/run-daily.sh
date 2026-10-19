#!/bin/bash
# The daily run: collect today's commits and sessions, update the weekly wins, rebuild the
# private site and publish it. launchd runs it at 3pm from the build worktree; see
# install-schedule.sh.
#
# Everything is inside main(), so bash has read the whole script before the worktree update
# can change this file under it.
main() {
    set -Eeuo pipefail
    source "$(dirname "$0")/run-common.sh"
    start_log daily
    trap on_error ERR

    update_worktree
    # The worktree update may have changed the shared setup; load the new one
    source "$BUILD_DIR/worklog/run-common.sh"
    install_packages
    collect_and_wins

    # Build beside the live site, then swap, so a failed build leaves the old site up and pages
    # that no longer exist don't linger
    stage build
    local next="$OUTPUT_DIR.next"
    rm -rf "$next"
    (cd "$BUILD_DIR" && WORKLOG_DATA="$DATA_DIR" npx @11ty/eleventy --quiet --output "$next")
    rm -rf "$OUTPUT_DIR.old"
    if [[ -d $OUTPUT_DIR ]]; then mv "$OUTPUT_DIR" "$OUTPUT_DIR.old"; fi
    mv "$next" "$OUTPUT_DIR"
    rm -rf "$OUTPUT_DIR.old"
    echo "$(find "$OUTPUT_DIR" -name index.html | wc -l | tr -d ' ') pages in $OUTPUT_DIR"

    stage publish
    local publish
    publish="$(dirname "$(dirname "$OUTPUT_DIR")")/publish.sh"
    if [[ -x $publish ]]; then "$publish"; else echo "no $publish, skipped"; fi

    echo "==== daily done $(date '+%F %T')"
}
main "$@"
exit $?
