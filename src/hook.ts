// Text of the git pre-push hook. No vscode imports.
export const HOOK_MARK = '# awxdev-preflight (installed by the AWX Playbook Dev extension)';

export function hookBody(prefix: string, image: string): string {
  const project = prefix ? `"$(git rev-parse --show-toplevel)/${prefix}"` : '"$(git rev-parse --show-toplevel)"';
  return [
    HOOK_MARK,
    '# Checks the commits being pushed in the execution environment. Skip once with: git push --no-verify',
    'if [ "${AWXDEV_DEVCONTAINER:-}" = 1 ] && [ "${AWXDEV_SKIP_PREFLIGHT:-}" != 1 ]; then',
    '  echo "awxdev preflight: the checks need a new container, which the dev container cannot start."',
    '  echo "Push from a terminal outside the dev container, or skip the checks with: git push --no-verify"',
    '  exit 1',
    'elif command -v node >/dev/null 2>&1; then',
    `  node "$(git rev-parse --git-path hooks)/awxdev-preflight.js" --hook --project ${project} --default-image "${image}" --remote "$1" || exit 1`,
    'else',
    '  echo "awxdev preflight: node is not on PATH, skipping"',
    'fi',
  ].join('\n');
}

/** Replace our part of a pre-push hook (with '' to remove it) and leave the rest alone. */
export function replaceHook(text: string, body: string): string {
  const start = text.indexOf(HOOK_MARK);
  if (start < 0) return text;
  const end = text.indexOf('\nfi', start);
  if (end < 0) return text;
  return text.slice(0, start) + body + text.slice(end + 3);
}
