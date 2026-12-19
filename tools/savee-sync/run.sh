#!/bin/sh
# Savee -> store one-way sync: read-only claude export, dry-run completeness check, SQLite backup, import.
set -eu
umask 077
root=$(cd "$(dirname "$0")/../.." && pwd)
cd "$root"
: "${SAVEE_SYNC_BOARDS:?set SAVEE_SYNC_BOARDS to the allowlisted Savee board ids}"
usage() { echo "usage: run.sh [--workspace <id> --user <id>]" >&2; exit 64; }
if [ "$#" = 0 ]; then
    [ "${STASH_AUTH_MODE-open}" = open ] && [ -z "${STASH_PUBLIC_ORIGIN+x}" ] || usage
    export STASH_AUTH_MODE=open
else
    [ "$#" = 4 ] && [ "$1" = --workspace ] && [ "$3" = --user ] && [ -n "$2" ] && [ -n "$4" ] || usage
fi
db=${STASH_DB:-$root/data/stash.db}
name=$(basename "$db")
[ "$name" = stash.db ] && state="$(dirname "$db")/savee-sync" || state="$(dirname "$db")/savee-sync-${name%.db}"
mkdir -p "$state"
if [ -z "${SAVEE_SYNC_LOCKED:-}" ]; then
    SAVEE_SYNC_LOCKED=1 exec /usr/bin/lockf -k -s -t 0 "$state/run.lock" /bin/sh "$root/tools/savee-sync/run.sh" "$@"
fi
echo "savee-sync: start $(date -u +%Y-%m-%dT%H:%M:%SZ)"
DENY="add_comment add_site_assets check_site_domain connect_site_domain create_board create_site describe_site_settings
edit_site get_current_user get_save get_site list_comments list_feed list_site_templates publish_site remove_save_from_board
revert_site_draft save_items score_taste search send_feedback set_site_favicon set_site_middle_svg set_site_og_image
update_board view_saves"
deny=""; for t in $DENY; do deny="$deny mcp__savee__$t"; done
# shellcheck disable=SC2086
MAX_MCP_OUTPUT_TOKENS=200000 claude -p "$(cat "$root/tools/savee-sync/export-prompt.txt")" \
    --model claude-haiku-5-5 --tools "" --restricted --permission-mode dontAsk --strict-mcp-config \
    --mcp-config '{"mcpServers":{"savee":{"type":"http","url":"https://mcp.savee.com/mcp"}}}' \
    --allowedTools mcp__savee__list_boards mcp__savee__list_board_saves mcp__savee__list_saves mcp__savee__get_usage \
    --disallowedTools $deny --permission-prompts none --output-format stream-json --verbose --no-session-persistence \
    < /dev/null > "$state/export.jsonl.tmp"
tsx="$root/apps/sync/node_modules/.bin/tsx"
cli="$root/packages/data/src/savee-sync-cli.ts"
hold=""; [ "${SAVEE_SYNC_HOLD_PRIVATE:-}" = 1 ] && hold=--hold-private-saves
"$tsx" "$cli" --stream "$state/export.jsonl.tmp" --boards "$SAVEE_SYNC_BOARDS" $hold --dry-run > "$state/plan.json.tmp"
mv "$state/export.jsonl.tmp" "$state/export.jsonl"
mv "$state/plan.json.tmp" "$state/plan.json"
backup="$state/stash.before-sync.$(date -u +%Y%m%dT%H%M%SZ).db"
/usr/bin/sqlite3 -batch -init /dev/null "$db" ".timeout 10000" ".backup '$backup.tmp'"
/usr/bin/sqlite3 -batch -init /dev/null "$backup.tmp" 'PRAGMA journal_mode=DELETE;' > /dev/null
test "$(/usr/bin/sqlite3 -batch -init /dev/null "$backup.tmp" 'PRAGMA quick_check;')" = ok
mv "$backup.tmp" "$backup"
rm -f "$backup.tmp-shm" "$backup.tmp-wal"
ls -1 "$state"/stash.before-sync.*.db | sort -r | tail -n +9 | while read -r old; do rm -f "$old"; done
status=0
"$tsx" "$cli" --stream "$state/export.jsonl" --boards "$SAVEE_SYNC_BOARDS" $hold "$@" > "$state/last-report.json.tmp" || status=$?
mv "$state/last-report.json.tmp" "$state/last-report.json"
cat "$state/last-report.json"
echo "savee-sync: done $(date -u +%Y-%m-%dT%H:%M:%SZ), importer exit $status"
exit "$status"
