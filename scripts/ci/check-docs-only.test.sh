#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
check_script="$script_dir/check-docs-only.sh"

tmp_root=$(mktemp -d)
trap 'rm -rf -- "$tmp_root"' EXIT

pass_count=0
fail_count=0

init_repo() {
  local dir="$1"
  mkdir -p "$dir"
  git -C "$dir" init -q -b main
  git -C "$dir" config core.autocrlf false
  git -C "$dir" config commit.gpgsign false
  git -C "$dir" config user.email "test@example.com"
  git -C "$dir" config user.name "Test"
  mkdir -p "$dir/src" "$dir/docs/architecture" "$dir/mobile/ios"
  echo "base" > "$dir/README.md"
  echo "export const x = 1;" > "$dir/src/app.ts"
  git -C "$dir" add .
  git -C "$dir" commit -q -m "init"
}

run_case() {
  local name="$1" repo="$2" expect_value="$3" expect_guard="${4:-false}"
  local out_file="$tmp_root/out-${pass_count}-${fail_count}.txt"
  local gh_out="$tmp_root/ghout-${pass_count}-${fail_count}.txt"
  : > "$gh_out"

  set +e
  (cd "$repo" && GITHUB_OUTPUT="$gh_out" bash "$check_script") > "$out_file" 2>&1
  local code=$?
  set -e

  if (( code != 0 )) || ! grep -qx "skip_web=$expect_value" "$gh_out" || ! grep -qx "test_merge_guard=$expect_guard" "$gh_out"; then
    fail_count=$((fail_count + 1))
    echo "FAIL [$name]: exit=$code expected skip_web=$expect_value test_merge_guard=$expect_guard, got GITHUB_OUTPUT='$(tr '\n' ';' < "$gh_out")' stdout='$(cat "$out_file")'"
  else
    pass_count=$((pass_count + 1))
  fi
}

# 1. Pure docs PR (multiple .md files including spaces and nested paths)
repo1="$tmp_root/pure-docs"
init_repo "$repo1"
git -C "$repo1" checkout -q -b pr
echo "updated" > "$repo1/README.md"
echo "arch" > "$repo1/docs/architecture/ui rules.md"
echo "ios doc" > "$repo1/mobile/ios/README.md"
git -C "$repo1" add .
git -C "$repo1" commit -q -m "docs update"
git -C "$repo1" checkout -q main
echo "main code change" > "$repo1/src/app.ts"
git -C "$repo1" add .
git -C "$repo1" commit -q -m "main advances"
git -C "$repo1" merge -q --no-ff pr -m "merge pr"
run_case "pure-docs-pr-even-when-main-advanced" "$repo1" "true"

# 2. Mixed docs + code PR
repo2="$tmp_root/mixed"
init_repo "$repo2"
git -C "$repo2" checkout -q -b pr
echo "updated" > "$repo2/README.md"
echo "export const x = 2;" > "$repo2/src/app.ts"
git -C "$repo2" add .
git -C "$repo2" commit -q -m "mixed"
git -C "$repo2" checkout -q main
git -C "$repo2" merge -q --no-ff pr -m "merge pr"
run_case "mixed-docs-and-code" "$repo2" "false"

# 3. Code file renamed to .md must NOT be classified as docs-only
repo3="$tmp_root/rename-code-to-md"
init_repo "$repo3"
git -C "$repo3" checkout -q -b pr
git -C "$repo3" mv src/app.ts docs/app.md
git -C "$repo3" commit -q -m "rename ts to md"
git -C "$repo3" checkout -q main
git -C "$repo3" merge -q --no-ff pr -m "merge pr"
run_case "rename-code-to-md" "$repo3" "false"

# 4. Deleting a code file + adding a .md file must NOT be docs-only
repo4="$tmp_root/delete-code"
init_repo "$repo4"
git -C "$repo4" checkout -q -b pr
git -C "$repo4" rm -q src/app.ts
echo "note" > "$repo4/docs/note.md"
git -C "$repo4" add .
git -C "$repo4" commit -q -m "delete code"
git -C "$repo4" checkout -q main
git -C "$repo4" merge -q --no-ff pr -m "merge pr"
run_case "delete-code-file" "$repo4" "false"

# 5. Non-merge commit (e.g. regular single-parent commit) fails safe to false
repo5="$tmp_root/non-merge"
init_repo "$repo5"
echo "updated" > "$repo5/README.md"
git -C "$repo5" add .
git -C "$repo5" commit -q -m "direct docs commit"
run_case "non-merge-fails-safe" "$repo5" false true

# 6. Empty PR diff fails safe to false
repo6="$tmp_root/empty-pr"
init_repo "$repo6"
git -C "$repo6" checkout -q -b pr
git -C "$repo6" commit -q --allow-empty -m "empty"
git -C "$repo6" checkout -q main
git -C "$repo6" merge -q --no-ff pr -m "merge empty pr"
run_case "empty-diff-fails-safe" "$repo6" false true

# 7. Bare ".md" dotfile is rejected
repo7="$tmp_root/bare-dot-md"
init_repo "$repo7"
git -C "$repo7" checkout -q -b pr
echo "dotfile" > "$repo7/.md"
git -C "$repo7" add .
git -C "$repo7" commit -q -m "bare .md"
git -C "$repo7" checkout -q main
git -C "$repo7" merge -q --no-ff pr -m "merge pr"
run_case "bare-dot-md-rejected" "$repo7" "false"

# 8. Shallow fetch-depth=2 clone of synthetic PR merge commit works
repo8_remote="$tmp_root/shallow-remote"
repo8_local="$tmp_root/shallow-local"
init_repo "$repo8_remote"
git -C "$repo8_remote" checkout -q -b pr
echo "docs" > "$repo8_remote/AGENTS.md"
git -C "$repo8_remote" add .
git -C "$repo8_remote" commit -q -m "add agents"
git -C "$repo8_remote" checkout -q main
git -C "$repo8_remote" merge -q --no-ff pr -m "synthetic merge"
git clone -q --depth=2 "file://$repo8_remote" "$repo8_local"
run_case "shallow-depth-2-merge-commit" "$repo8_local" "true"

# 9. .md files under runtime/source directories (public/, src/, prisma/) must NOT skip checks
for tree in public src prisma; do
  repo_tree="$tmp_root/tree-$tree"
  init_repo "$repo_tree"
  git -C "$repo_tree" checkout -q -b pr
  mkdir -p "$repo_tree/$tree"
  echo "content" > "$repo_tree/$tree/info.md"
  git -C "$repo_tree" add .
  git -C "$repo_tree" commit -q -m "add $tree/info.md"
  git -C "$repo_tree" checkout -q main
  git -C "$repo_tree" merge -q --no-ff pr -m "merge pr"
  run_case "runtime-tree-$tree-not-skipped" "$repo_tree" "false"
done

check_paths() {
  local name="$1" web_skip="$2" guard="$3" file repo="$tmp_root/$1"
  shift 3
  init_repo "$repo"
  git -C "$repo" checkout -q -b pr
  for file in "$@"; do
    mkdir -p "$repo/$(dirname -- "$file")"
    echo "change" > "$repo/$file"
  done
  git -C "$repo" add .
  git -C "$repo" commit -q -m "$name"
  git -C "$repo" checkout -q main
  git -C "$repo" merge -q --no-ff pr -m "merge pr"
  run_case "$name" "$repo" "$web_skip" "$guard"
}

shot=mobile/ios/app-store/screenshots/ja/iphone/01-chat.jpg
play=mobile/android/play-store/screenshots/de-DE/01-chat.png
check_paths store-only true false "$shot" "$play" docs/app-store/listing.md mobile/android/play-store/icon-512.png
check_paths native-mixed false false "$shot" mobile/ios/NoteFable/Chat.swift
check_paths assets-mixed false false "$play" mobile/android/app/src/main/assets/models.json
check_paths web-image false false "$shot" public/chat.jpg
check_paths release-notes false false "$play" mobile/android/play-store/release-notes.txt
check_paths guard-after-code false true package.json scripts/release/verify-merged-pr.sh
check_paths guard-tests false true scripts/release/verify-merged-pr.test.sh
check_paths release-workflow false true .github/workflows/ios-release.yml

echo "Passed: $pass_count, Failed: $fail_count"
(( fail_count == 0 ))
