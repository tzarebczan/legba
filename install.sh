#!/bin/sh
# Use the installer from this checkout. Pass one empty destination per agent.
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec node "$here/cli/legba-skill.mjs" "$@"
