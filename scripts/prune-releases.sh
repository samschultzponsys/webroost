#!/usr/bin/env bash
# Deletes every GitHub release except the newest KEEP (default 1), plus old
# workflow runs. Betas (vX.Y-beta.N pre-releases) are kept only while they're
# ahead of the newest release, and then only the newest beta. Git tags are
# always kept, so any version can be rebuilt from its tag
# (git checkout vX.Y && npm ci && npm run dist).
# Needs GH_TOKEN with contents:write (and actions:write for runs).
set -euo pipefail
KEEP="${KEEP:-1}"
KEEP_RUNS="${KEEP_RUNS:-10}"
REPO="${GITHUB_REPOSITORY:?}"

mapfile -t all < <(gh release list --repo "$REPO" --limit 200 --json tagName --jq '.[].tagName')
# Newest first by version number, not by date.
mapfile -t stable < <(printf '%s\n' "${all[@]}" | grep -v -- '-beta\.' | sort -V -r || true)
mapfile -t betas < <(printf '%s\n' "${all[@]}" | grep -- '-beta\.' | sort -V -r || true)
echo "Releases: ${stable[*]:-none}; keeping the newest $KEEP"
for t in "${stable[@]:$KEEP}"; do
  [ -n "$t" ] || continue
  echo "Deleting release $t (tag kept)"
  gh release delete "$t" --repo "$REPO" --yes
done

newest="${stable[0]:-v0.0}"
kept=""
for t in "${betas[@]}"; do
  [ -n "$t" ] || continue
  base="${t%%-beta.*}"
  # Keep the newest beta of a version that isn't released yet.
  if [ -z "$kept" ] && [ "$base" != "$newest" ] && [ "$(printf '%s\n%s\n' "$base" "$newest" | sort -V | tail -1)" = "$base" ]; then
    kept="$t"; echo "Keeping beta $t"; continue
  fi
  echo "Deleting beta $t (tag kept)"
  gh release delete "$t" --repo "$REPO" --yes
done

mapfile -t runs < <(gh api "repos/$REPO/actions/runs?per_page=100&status=completed" --jq '.workflow_runs[].id')
for id in "${runs[@]:$KEEP_RUNS}"; do
  gh api -X DELETE "repos/$REPO/actions/runs/$id" >/dev/null && echo "Deleted run $id" || echo "Could not delete run $id"
done
