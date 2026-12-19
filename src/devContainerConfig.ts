// The generated .devcontainer/awx-ee/devcontainer.json. No vscode imports.
import { CONTAINER_HOST_HOME } from './hostEnv';

export const DEVCONTAINER_DIR = '.devcontainer/awx-ee';
export const VSIX_NAME = 'awx-playbook-dev.vsix';

export interface DevContainerInput {
  image: string;
  /** ssh_key_file values that start with ~/ and exist on this machine. */
  keyFiles: string[];
  platform: NodeJS.Platform;
  podman: boolean;
}

export function devContainerJson(i: DevContainerInput): string {
  const home = `\${localEnv:${i.platform === 'win32' ? 'USERPROFILE' : 'HOME'}}`;
  const config = {
    name: 'AWX execution environment',
    image: i.image,
    containerEnv: {
      AWXDEV_DEVCONTAINER: '1',
      AWXDEV_DEVCONTAINER_IMAGE: i.image,
      AWXDEV_HOST_FOLDER: '${localWorkspaceFolder}',
    },
    ...(i.keyFiles.length
      ? { mounts: i.keyFiles.map(k => `source=${home}/${k.replace(/^~[\\/]/, '').replace(/\\/g, '/')},target=${CONTAINER_HOST_HOME}/${k.replace(/^~[\\/]/, '').replace(/\\/g, '/')},type=bind,readonly`) }
      : {}),
    // Rootless Podman on Linux maps your user to root in the container; keep it, so the project stays writable.
    ...(i.platform === 'linux' && i.podman ? { runArgs: ['--userns=keep-id:uid=1000,gid=0', '--security-opt=label=disable'] } : {}),
    postCreateCommand: "git config --global --add safe.directory '*' || true",
    customizations: { vscode: { extensions: [`\${containerWorkspaceFolder}/${DEVCONTAINER_DIR}/${VSIX_NAME}`] } },
  };
  return `// Written by "AWX: Set Up Dev Container": opens this project inside its execution environment.
// For editing and quick runs. The preflight and the pre-push hook use a new container for every job.
// Only the SSH keys named by ssh_key_file are shared with the container, read-only.
${JSON.stringify(config, null, 2)}
`;
}
