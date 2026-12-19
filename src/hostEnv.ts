// What differs when the extension runs inside the project's dev container (an execution environment
// opened with the Dev Containers extension). The variables are set by the generated devcontainer.json.
// No vscode imports.
import * as os from 'os';

/** Stands in for a container engine: run the job in the container we are already in. */
export const LOCAL_ENGINE = 'dev container';

/** Where the generated devcontainer.json mounts the SSH key files. Outside the home folder, so ssh never picks them up by itself. */
export const CONTAINER_HOST_HOME = '/awxdev/home';

export function inDevContainer(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AWXDEV_DEVCONTAINER === '1';
}

/** The image this dev container was created from. */
export function devContainerImage(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return inDevContainer(env) ? env.AWXDEV_DEVCONTAINER_IMAGE || undefined : undefined;
}

/** Home folder that "~" in ssh_key_file refers to. */
export function keyHome(env: NodeJS.ProcessEnv = process.env): string {
  return inDevContainer(env) ? CONTAINER_HOST_HOME : os.homedir();
}

/**
 * Environment for a job run inside the dev container: what the image sets, without what VS Code adds.
 * SSH_AUTH_SOCK matters most: Dev Containers forwards the user's own agent, and a job must only have
 * the keys of its credentials, as in AWX.
 */
export function localJobEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (/^(VSCODE_|REMOTE_CONTAINERS|GIT_|SSH_|GPG_|ELECTRON_|AWXDEV_|WAYLAND_|XDG_|APPLICATION_INSIGHTS|NODE_|BROWSER$|DISPLAY$|TERM_PROGRAM|GITHUB_TOKEN$|GH_TOKEN$)/.test(k)) continue;
    out[k] = v;
  }
  out.PATH = (env.PATH ?? '').split(':').filter(p => p && !p.includes('.vscode-')).join(':') || '/usr/local/bin:/usr/bin:/bin';
  return out;
}

/** Why a notification could not be sent. fetch only says "fetch failed" and keeps the reason in "cause". */
export function sendError(e: unknown, url: unknown, inContainer: boolean): string {
  const err = e as Error & { cause?: { code?: string; message?: string } };
  const reason = err.cause?.code || err.cause?.message;
  const local = /^https?:\/\/(localhost|127\.|\[::1\])/i.test(String(url ?? ''));
  return `${err.message}${reason ? ` (${reason})` : ''}${inContainer && local ? '. In the dev container, localhost is the container, not your computer' : ''}`;
}

/**
 * WSL passes Windows folders to containers over 9p, which resolves at most 16 path parts at once. A folder
 * nested deeper than that mounts, but every file in it fails with "Input/output error".
 */
export function deepMounts(paths: (string | undefined)[], platform: NodeJS.Platform = process.platform): string[] {
  if (platform !== 'win32') return [];
  return paths.filter((p): p is string => !!p && /^[a-zA-Z]:/.test(p) && p.split(/[\\/]+/).filter(Boolean).length - 1 > 16);
}
