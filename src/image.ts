import * as vscode from 'vscode';
import { JobTemplate, currentTemplate } from './project';

export function effectiveImage(root: vscode.WorkspaceFolder, jt?: JobTemplate): string {
  const t = jt ?? currentTemplate(root).data;
  return t.execution_environment || defaultImage();
}

/** EE for job templates that name none. */
export function defaultImage(): string {
  return vscode.workspace.getConfiguration('awxDev').get<string>('executionEnvironment.image', 'quay.io/ansible/awx-ee:latest');
}
