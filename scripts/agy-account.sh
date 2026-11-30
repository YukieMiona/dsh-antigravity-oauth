#!/bin/sh
# Add an account for the Official CLI (agy) route of dsh-antigravity-oauth.
#
#   scripts/agy-account.sh <name>                     sign in with agy in this terminal
#   scripts/agy-account.sh <name> --import <token>    use a token file from another machine
#                                                     (~/.gemini/antigravity-cli/antigravity-oauth-token)
#
# Each account is a folder that the plugin uses as HOME for agy, so agy finds that account's
# sign-in there. Then select the account on Settings > Antigravity > Route.
# Environment: DSH_HOME (default ~/.dsh), AGY (default ~/.local/bin/agy).
set -eu

name=${1:-}
case "$name" in
  ''|-*) echo "usage: $0 <name> [--import <token-file>]" >&2; exit 2 ;;
esac
# grep checks line by line, so a name with a newline must fail first.
if [ "$(printf '%s' "$name" | wc -l)" -ne 0 ] || ! printf '%s' "$name" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9._@+-]{0,63}$'; then
  echo "invalid name: use letters, digits and . _ @ + - (at most 64)" >&2; exit 2
fi

agy=${AGY:-$HOME/.local/bin/agy}
root=${DSH_HOME:-$HOME/.dsh}/.dsh-antigravity-oauth.agy-accounts
home=$root/$name
mkdir -p "$home"
chmod 700 "$root" "$home"

if [ "${2:-}" = "--import" ]; then
  token=${3:?"--import needs the path of a token file"}
  mkdir -p "$home/.gemini/antigravity-cli"
  install -m 600 "$token" "$home/.gemini/antigravity-cli/antigravity-oauth-token"
  echo "Imported. Check it: HOME='$home' '$agy' models"
  exit 0
fi

echo "Sign in to agy with the Google account for '$name'. Leave agy after the sign-in (Ctrl+C)."
HOME=$home exec "$agy"
