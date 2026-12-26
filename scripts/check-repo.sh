#!/bin/sh
# Fails if the repository contains something it never should. A basic check, not a full secret scanner.
cd "$(dirname "$0")/.." || exit 1
status=0
found() { [ -n "$2" ] && { echo "$1:"; echo "$2"; status=1; }; }

# Roles 2.1.0 has a critical authentication bypass (docs/SMART-ACCOUNT.md section 9). Only the docs may name it.
found "Vulnerable Roles 2.1.0 address in code" "$(git grep -liI 9646fDAD06d3e24444381f44362a3B0eB343D337 -- . ':!docs' ':!scripts/check-repo.sh')"
found "Environment files must not be committed" "$(git ls-files | grep -E '(^|/)\.env' | grep -v '\.env\.example$')"
# File names only, so a leaked value is not repeated in the CI log.
found "Possible private key" "$(git grep -lIiE '(private_?key|secret|mnemonic)["'"'"']?[[:space:]]*[:=][[:space:]]*["'"'"']?(0x)?[0-9a-f]{64}' -- . ':!pnpm-lock.yaml')"
found "Possible Wally agent key" "$(git grep -lIE 'wly_agt_[A-Za-z0-9_-]{43}' -- .)"
found "Possible hosted database password" "$(git grep -lIE 'postgres(ql)?://[^:/ ]+:[^@ ]+@[^ ]*\.(tech|com|net|app)' -- .)"
[ $status = 0 ] && echo "Repository checks passed"
exit $status
