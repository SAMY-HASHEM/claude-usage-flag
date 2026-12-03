#!/usr/bin/env bash
# Tests bin/claude-accounts with a stand-in for claude: run with `bash tests/launcher.test.sh`.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
export CLAUDE_ACCOUNTS_HOME="$WORK/accounts" CLAUDE_BIN="$WORK/claude" HOME="$WORK/home"
mkdir -p "$HOME" "$WORK/project"; cd "$WORK/project"
LOG="$WORK/log"
fails=0
check() { if [ "$2" = "$3" ]; then echo "(pass) $1"; else echo "(fail) $1"; echo "  expected: $3"; echo "  received: $2"; fails=$((fails+1)); fi; }

# the stand-in: logs who it runs as and how; a profile "signs in" on its first run; the script in $WORK/then
# says what the person does in each session: "switch:<profile>" as the panel's Switch would, or nothing (/exit)
cat > "$CLAUDE_BIN" << 'EOF'
#!/usr/bin/env bash
[ "${1:-}" = "--plugin-dir" ] && shift 2; args="$*"
echo "$CLAUDE_ACCOUNT|$(basename "$CLAUDE_CONFIG_DIR")|${args}" >> "$(dirname "$0")/log"
[ -f "$CLAUDE_CONFIG_DIR/.claude.json" ] || echo "{\"oauthAccount\":{\"emailAddress\":\"$CLAUDE_ACCOUNT@example.com\"}}" > "$CLAUDE_CONFIG_DIR/.claude.json"
step="$(head -n 1 "$(dirname "$0")/then" 2> /dev/null)"; sed -i '1d' "$(dirname "$0")/then" 2> /dev/null
case "$step" in switch:*) printf '%s' "${step#switch:}" > "$CLAUDE_ACCOUNTS_HOME/next" ;; esac
EOF
chmod +x "$CLAUDE_BIN"
tool="$ROOT/bin/claude-accounts"

# add two profiles: each is signed in once, its own config folder
: > "$WORK/then"
bash "$tool" add main 2> /dev/null; bash "$tool" add work 2> /dev/null
check "add makes one config folder per account" "$(ls "$CLAUDE_ACCOUNTS_HOME" | grep -v last | tr '\n' ' ')" "main work "
check "list shows each profile's login" "$(bash "$tool" list | tr -s ' ')" " main main@example.com
* work work@example.com"

# start as main, switch to work, switch back to main, then exit
: > "$LOG"; printf 'switch:work\nswitch:main\n\n' > "$WORK/then"
bash "$tool" main 2> /dev/null
check "switching opens each account in its own folder, no sign-in" "$(cut -d'|' -f1,2 "$LOG" | tr '\n' ' ')" "main|main work|work main|main "
check "the session ends after a plain /exit" "$(wc -l < "$LOG" | tr -d ' ')" "3"
check "the next file is used up" "$([ -e "$CLAUDE_ACCOUNTS_HOME/next" ] && echo left || echo gone)" "gone"

# with a conversation of its own in this folder, a switch continues it
key="$(pwd | sed 's/[^A-Za-z0-9]/-/g')"
mkdir -p "$CLAUDE_ACCOUNTS_HOME/work/projects/$key"; touch "$CLAUDE_ACCOUNTS_HOME/work/projects/$key/s.jsonl"
: > "$LOG"; printf 'switch:work\n\n' > "$WORK/then"
bash "$tool" main 2> /dev/null
check "a switch continues that account's own conversation" "$(sed -n 2p "$LOG" | cut -d'|' -f1,3)" "work|--continue"
check "the first start does not continue" "$(sed -n 1p "$LOG" | cut -d'|' -f3)" ""

# no profile name: the last one used
: > "$LOG"; : > "$WORK/then"
bash "$tool" 2> /dev/null
check "with no name, starts the last profile used" "$(cut -d'|' -f1 "$LOG")" "work"

# a bad next file stops instead of running anything
: > "$LOG"; printf 'switch:../../etc\n' > "$WORK/then"
bash "$tool" main 2> /dev/null; rc=$?
check "a switch to a bad name is refused" "$rc|$(wc -l < "$LOG" | tr -d ' ')" "1|1"

echo; [ "$fails" = 0 ] && echo "all pass" || { echo "$fails fail"; exit 1; }
