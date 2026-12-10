#!/usr/bin/env bash
set -euo pipefail

# Classify a GitHub pull_request checkout (synthetic merge commit HEAD = merge(base, head))
# as docs-only when every file changed between HEAD^1 and HEAD is a Markdown file (*.md).
# Fails safe (docs_only=false) whenever the checkout is not a 2-parent merge commit, has no
# changed files, or touches any non-Markdown file.

emit_output() {
  local value="$1"
  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    printf 'docs_only=%s\n' "$value" >> "$GITHUB_OUTPUT"
  fi
  printf 'docs_only=%s\n' "$value"
}

if ! git rev-parse --verify -q HEAD^1 >/dev/null || ! git rev-parse --verify -q HEAD^2 >/dev/null; then
  echo "Checkout is not a pull_request merge commit; running full checks."
  emit_output "false"
  exit 0
fi

if git rev-parse --verify -q HEAD^3 >/dev/null; then
  echo "Checkout is an octopus merge commit; running full checks."
  emit_output "false"
  exit 0
fi

tmp_diff=$(mktemp)
trap 'rm -f -- "$tmp_diff"' EXIT
git diff --name-only --no-renames -z HEAD^1 HEAD > "$tmp_diff"

file_count=0
non_doc_file=""

while IFS= read -r -d '' file; do
  file_count=$((file_count + 1))
  base_name=$(basename -- "$file")
  # Require a real filename ending in .md (not a bare ".md" dotfile), reject
  # newline-containing paths, and never skip files under runtime/source trees
  # (public/, src/, prisma/) even if they end in .md.
  if [[ "$file" == *$'\n'* || "$file" != *.md || "$base_name" == ".md" || "$file" == public/* || "$file" == src/* || "$file" == prisma/* ]]; then
    non_doc_file="$file"
    break
  fi
done < "$tmp_diff"

if (( file_count == 0 )); then
  echo "No changed files detected between HEAD^1 and HEAD; running full checks."
  emit_output "false"
  exit 0
fi

if [[ -n "$non_doc_file" ]]; then
  echo "Non-documentation file changed ($non_doc_file); running full checks."
  emit_output "false"
  exit 0
fi

echo "Docs-only PR ($file_count Markdown file(s)); skipping Web build/test checks."
emit_output "true"
