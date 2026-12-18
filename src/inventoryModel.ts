// Pure (vscode-free) helpers for a YAML Ansible inventory. Comments and layout are preserved.
import YAML from 'yaml';

export type Path = (string | number)[];

export interface InvGroup {
  kind: 'group';
  name: string;
  path: Path; // path of the group node, e.g. ['all','children','web']
}
export interface InvHost {
  kind: 'host';
  name: string;
  path: Path; // e.g. ['all','children','web','hosts','web1']
}
export interface InvVar {
  kind: 'var';
  name: string;
  value: unknown;
  path: Path; // full path of the variable
}
export type InvNode = InvGroup | InvHost | InvVar;

export const EMPTY_INVENTORY = `# Simple inventory for local runs. Same YAML format as an AWX / AAP inventory source.
# Note: in the execution environment "localhost" is the container itself, as on the controller.
all:
  vars: {}
  hosts: {}
  children: {}
`;

const NAME_RE = /^[A-Za-z0-9_.\-:\[\]]+$/;
const GROUP_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function validateHostName(v: string): string | undefined {
  if (!v.trim()) return 'Enter a host name or address';
  if (!NAME_RE.test(v.trim())) return 'Use letters, digits, dots, dashes, colons or a [a:b] range';
  return undefined;
}

export function validateGroupName(v: string): string | undefined {
  if (!GROUP_RE.test(v.trim())) return 'Group names must start with a letter or _ and use only letters, digits and _';
  if (['all', 'ungrouped'].includes(v.trim())) return `"${v}" is a reserved group name`;
  return undefined;
}

export function parseInventory(text: string): YAML.Document {
  const doc = YAML.parseDocument(text || EMPTY_INVENTORY);
  if (!YAML.isMap(doc.contents) || !doc.has('all')) {
    // Accept files without the top-level "all:" by wrapping nothing; just make sure 'all' exists.
    if (!YAML.isMap(doc.contents)) doc.contents = doc.createNode({}) as YAML.ParsedNode;
    if (!doc.has('all')) doc.set('all', doc.createNode({ hosts: {}, children: {} }));
  }
  return doc;
}

function mapAt(doc: YAML.Document, path: Path): YAML.YAMLMap | undefined {
  const n = path.length ? doc.getIn(path, true) : doc.contents;
  return YAML.isMap(n) ? n : undefined;
}

function keysOf(map: YAML.YAMLMap | undefined): string[] {
  if (!map) return [];
  return map.items.map(p => String(YAML.isScalar(p.key) ? p.key.value : p.key));
}

/** Children of a node for a tree view. Root (undefined) returns the "all" group. */
export function childrenOf(doc: YAML.Document, node?: InvNode): InvNode[] {
  if (!node) return [{ kind: 'group', name: 'all', path: ['all'] }];
  if (node.kind === 'var') return [];
  const out: InvNode[] = [];
  if (node.kind === 'group') {
    const vars = mapAt(doc, [...node.path, 'vars']);
    for (const k of keysOf(vars)) out.push({ kind: 'var', name: k, value: doc.getIn([...node.path, 'vars', k]), path: [...node.path, 'vars', k] });
    for (const k of keysOf(mapAt(doc, [...node.path, 'children']))) out.push({ kind: 'group', name: k, path: [...node.path, 'children', k] });
    for (const k of keysOf(mapAt(doc, [...node.path, 'hosts']))) out.push({ kind: 'host', name: k, path: [...node.path, 'hosts', k] });
  } else {
    const hv = mapAt(doc, node.path);
    for (const k of keysOf(hv)) out.push({ kind: 'var', name: k, value: doc.getIn([...node.path, k]), path: [...node.path, k] });
  }
  return out;
}

/** Ensure a key holds a map (an empty "hosts:" parses as null). */
function ensureMap(doc: YAML.Document, path: Path) {
  const cur = doc.getIn(path, true);
  if (!YAML.isMap(cur)) doc.setIn(path, doc.createNode({}));
}

export function addGroup(doc: YAML.Document, parentPath: Path, name: string) {
  ensureMap(doc, [...parentPath, 'children']);
  if (doc.hasIn([...parentPath, 'children', name])) throw new Error(`Group "${name}" already exists here`);
  doc.setIn([...parentPath, 'children', name], doc.createNode({ hosts: {} }));
}

export function addHost(doc: YAML.Document, groupPath: Path, name: string, vars: Record<string, unknown> = {}) {
  ensureMap(doc, [...groupPath, 'hosts']);
  if (doc.hasIn([...groupPath, 'hosts', name])) throw new Error(`Host "${name}" is already in this group`);
  doc.setIn([...groupPath, 'hosts', name], Object.keys(vars).length ? doc.createNode(vars) : doc.createNode({}));
}

export function setVar(doc: YAML.Document, owner: InvGroup | InvHost, key: string, value: unknown) {
  if (owner.kind === 'group') {
    ensureMap(doc, [...owner.path, 'vars']);
    doc.setIn([...owner.path, 'vars', key], value);
  } else {
    ensureMap(doc, owner.path);
    doc.setIn([...owner.path, key], value);
  }
}

export function removeNode(doc: YAML.Document, node: InvNode) {
  if (node.kind === 'group' && node.path.length === 1) throw new Error('The "all" group cannot be removed');
  doc.deleteIn(node.path);
}

/** Parse "key=value" where value is read as YAML (so numbers / booleans / lists work). */
export function parseKeyValue(text: string): { key: string; value: unknown } {
  const i = text.indexOf('=');
  if (i < 1) throw new Error('Use key=value');
  const key = text.slice(0, i).trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`"${key}" is not a valid variable name`);
  const raw = text.slice(i + 1).trim();
  let value: unknown = raw;
  try {
    value = raw === '' ? '' : YAML.parse(raw);
  } catch {
    value = raw;
  }
  return { key, value };
}

/** All host names in the inventory (for --limit suggestions). */
export function allHosts(doc: YAML.Document): string[] {
  const seen = new Set<string>();
  const walk = (path: Path) => {
    for (const h of keysOf(mapAt(doc, [...path, 'hosts']))) seen.add(h);
    for (const g of keysOf(mapAt(doc, [...path, 'children']))) walk([...path, 'children', g]);
  };
  walk(['all']);
  return [...seen];
}

export function allGroups(doc: YAML.Document): string[] {
  const seen = new Set<string>(['all']);
  const walk = (path: Path) => {
    for (const g of keysOf(mapAt(doc, [...path, 'children']))) {
      seen.add(g);
      walk([...path, 'children', g]);
    }
  };
  walk(['all']);
  return [...seen];
}
