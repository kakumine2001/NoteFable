#!/usr/bin/env bash
set -euo pipefail

# Inspect the synthetic PR merge once. An unknown diff must run both checks.
emit_scope() {
  local skip_web="$1" test_merge_guard="$2"
  printf 'skip_web=%s\ntest_merge_guard=%s\n' "$skip_web" "$test_merge_guard" | tee -a "${GITHUB_OUTPUT:-/dev/null}"
}

if ! git rev-parse --verify -q HEAD^2 >/dev/null || git rev-parse --verify -q HEAD^3 >/dev/null; then
  echo "Not a two-parent PR merge; running full checks."
  emit_scope false true
  exit 0
fi

tmp_diff=$(mktemp)
trap 'rm -f -- "$tmp_diff"' EXIT
git diff --name-only --no-renames -z HEAD^1 HEAD > "$tmp_diff"

if [[ ! -s "$tmp_diff" ]]; then
  echo "Empty PR diff; running full checks."
  emit_scope false true
  exit 0
fi

skip_web=true
test_merge_guard=false
while IFS= read -r -d '' file; do
  # Keep scanning past the first source file: a later path may affect the shared guard.
  case "$file" in
    scripts/release/verify-merged-pr*.sh|scripts/ci/check-docs-only*.sh|.github/workflows/web-pr.yml|.github/workflows/ios-release.yml|.github/workflows/android-release.yml)
      test_merge_guard=true ;;
  esac
  case "$file" in
    *$'\n'*|public/*|src/*|prisma/*|.md|*/.md) skip_web=false ;;
    *.md) ;;
    # Only store images covered by store-listing-pr.yml. Native code and shared
    # resources still need web tests that check consistency across clients.
    mobile/ios/app-store/screenshots/*.png|mobile/ios/app-store/screenshots/*.jpg|mobile/ios/app-store/screenshots/*.jpeg) ;;
    mobile/android/play-store/icon-512.png|mobile/android/play-store/feature-graphic-1024x500.png|mobile/android/play-store/screenshots/*.png) ;;
    *) skip_web=false ;;
  esac
done < "$tmp_diff"

emit_scope "$skip_web" "$test_merge_guard"
