#!/usr/bin/env bash
set -euo pipefail
patterns=(
  'new Connection' 'new Transaction' 'new PublicKey' 'new Keypair'
  'ComputeBudgetProgram' 'SystemProgram\.transfer' '@solana/web3\.js'
  'GET .*api/v1/bundles'
)
fail=0
for p in "${patterns[@]}"; do
  if grep -rnE "$p" src tests examples package.json 2>/dev/null; then
    echo "FORBIDDEN TOKEN: $p"; fail=1
  fi
done
exit $fail
