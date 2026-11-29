#!/usr/bin/env bash
# Fake `claude` that has to be signed in, in one of the two ways of
# docs/deploy.md §6.1: a `.credentials.json` in its home (the interactive
# login), or a `--settings <file>` argument naming a file that holds
# CLAUDE_CODE_OAUTH_TOKEN (the setup token, which a host passes through
# `providers.claude.args_extra`). Signed in, it is fake-claude.sh; otherwise it
# replays the real CLI's answer to an invalid credential.
#
# Its home is FAKE_CLAUDE_HOME and not $HOME, so a test can stand two hosts
# side by side in one process (test/verify.test.ts writes a one-line wrapper
# per host that sets it).
set -euo pipefail
dir="$(cd "$(dirname "$0")" && pwd)"
home="${FAKE_CLAUDE_HOME:?fake-claude-auth: FAKE_CLAUDE_HOME is not set}"
settings=""
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
  [[ "${args[i]}" == --settings ]] && settings="${args[i + 1]:-}"
done
if [[ -f "$home/.credentials.json" ]] || { [[ -n "$settings" && -f "$settings" ]] && grep -q CLAUDE_CODE_OAUTH_TOKEN "$settings"; }; then
  exec "$dir/fake-claude.sh" "$@"
fi
exec node "$dir/fake-cli.mjs" --mode replay --file "$dir/../fixtures/claude/auth-expired.json"
