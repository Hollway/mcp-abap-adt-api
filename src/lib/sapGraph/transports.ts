/**
 * Who holds the objects of an answer in a transport not yet released - asked
 * of SAP when the question asks for it, not kept in the graph: the state of
 * requests changes by the hour, and a stale answer here is worse than none.
 *
 * Measured on the development system (30.11.2026): some 2,700 requests and
 * tasks are not released (many left open for years), and 37 released tasks
 * sit in requests that are not. E071 has an index on OBJ_NAME, so the entries
 * of a list of objects come back at once whatever their history.
 *
 * E071 names an object as the transport writes it: R3TR CLAS ZCL_X for the
 * whole class, LIMU METH with the class padded to 30 characters and the
 * method (ZCL_X                         ZIF_Y~M), LIMU CLSD/CPUB/CPRO/CPRI for its
 * sections, R3TR FUGR / LIMU FUNC for a function group and module, R3TR PROG
 * or LIMU REPS for a program or include, R3TR TABL / LIMU TABD for a table.
 */
import { batchedSql, field, dateField } from './sync';
import { isCustomerName, sqlLiteral } from './names';
import type { GraphNode } from './explore';

export type Query = (sql: string, rowNumber: number) => Promise<Record<string, unknown>[]>;

/** A request or task not released, or a released task of a request that is not. */
export interface OpenRequest {
  trkorr: string;
  /** TRFUNCTION: K workbench, W customizing, T transport of copies; S, R, Q, X tasks. */
  type: string;
  /** TRSTATUS: D modifiable, L locked, O release started, R released. */
  status: string;
  owner: string;
  date: string;
  /** The request of a task. */
  parent: string;
  text: string;
}

/** One open request or task an object is in. */
export interface TransportHit {
  request: string;
  /** Request type: K workbench, W customizing, T transport of copies. */
  type: string;
  task?: string;
  /** Owner of the task, or of the request when the object is in the request itself. */
  owner: string;
  requestOwner?: string;
  date: string;
  /** modifiable, or released task in a request not released yet. */
  status: string;
  /** The SAP-NNNNN of the request text, when it has one. */
  ticket?: string;
  text?: string;
  /** As E071 names the entry: R3TR CLAS, LIMU METH GET_BUKRS, ... */
  entry: string;
}

export interface NodeTransports {
  name: string;
  open: TransportHit[];
}

/** How long the list of open requests is reused - questions come in bursts. */
const OPEN_TTL_MS = 2 * 60 * 1000;
const openCache = new Map<string, { at: number; requests: Map<string, OpenRequest> }>();

export const clearTransportCache = (): void => openCache.clear();

const isoDate = (row: Record<string, unknown>, name: string): string => {
  const date = dateField(row, name);
  return date ? `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}` : '';
};

const openRow = (row: Record<string, unknown>): OpenRequest => ({
  trkorr: field(row, 'TRKORR').toUpperCase(),
  type: field(row, 'TRFUNCTION'),
  status: field(row, 'TRSTATUS'),
  owner: field(row, 'AS4USER'),
  date: isoDate(row, 'AS4DATE'),
  parent: field(row, 'STRKORR').toUpperCase(),
  text: field(row, 'AS4TEXT')
});

/** Every request and task that still counts as open, by number; read once per cache key and two minutes. */
export async function openRequests(query: Query, cacheKey: string, now = Date.now()): Promise<Map<string, OpenRequest>> {
  const cached = openCache.get(cacheKey);
  if (cached && now - cached.at < OPEN_TTL_MS) return cached.requests;
  const requests = new Map<string, OpenRequest>();
  for (const row of await query(
    'SELECT r~trkorr, r~trfunction, r~trstatus, r~as4user, r~as4date, r~strkorr, t~as4text FROM e070 AS r '
    + "LEFT OUTER JOIN e07t AS t ON t~trkorr = r~trkorr WHERE r~trstatus <> 'R'", 100000
  )) {
    const open = openRow(row);
    const known = requests.get(open.trkorr);
    // E07T has a row per language; any text will do.
    if (!known || (!known.text && open.text)) requests.set(open.trkorr, open);
  }
  for (const row of await query(
    'SELECT t~trkorr, t~trfunction, t~trstatus, t~as4user, t~as4date, t~strkorr FROM e070 AS t '
    + "INNER JOIN e070 AS r ON r~trkorr = t~strkorr WHERE t~trstatus = 'R' AND r~trstatus <> 'R'", 100000
  )) {
    const task = openRow(row);
    if (!requests.has(task.trkorr)) requests.set(task.trkorr, task);
  }
  openCache.set(cacheKey, { at: now, requests });
  return requests;
}

/** E071 names of a node: exact ones, and for a whole class the prefix its methods are written under. */
export function transportNames(node: GraphNode, prefixes: string[]): { exact: string[]; classOf?: string } {
  if (!isCustomerName(node.object, prefixes) && !(node.functionName && isCustomerName(node.functionName, prefixes))) return { exact: [] };
  if (node.kind === 'function') return { exact: [node.functionName!, node.object] };
  if ((node.objectType === 'CLAS' || node.objectType === 'INTF') && node.member && !node.member.includes('=>')) {
    return { exact: [node.object, `${node.object.padEnd(30)}${node.member}`] };
  }
  if ((node.objectType === 'CLAS' || node.objectType === 'INTF') && !node.member) return { exact: [node.object], classOf: node.object };
  return { exact: [node.object] };
}

const ticketOf = (text: string): string | undefined => /\bSAP-\d+/i.exec(text)?.[0].toUpperCase();

/**
 * The open requests and tasks that hold each of the nodes. One pass over E071
 * for all of them - IN lists of at most 255 characters, a LIKE of its own for
 * a class asked about as a whole - then only the entries of open requests are
 * kept. A method counts its own LIMU METH and the class as a whole (R3TR CLAS,
 * the sections), not another method of the class.
 */
export async function transportsOf(nodes: GraphNode[], query: Query, cacheKey: string, prefixes: string[]): Promise<NodeTransports[]> {
  const wanted = nodes.map(node => ({ node, ...transportNames(node, prefixes) }));
  const exact = [...new Set(wanted.flatMap(entry => entry.exact))];
  const classes = [...new Set(wanted.map(entry => entry.classOf).filter((name): name is string => !!name))];
  if (exact.length === 0 && classes.length === 0) return [];

  const statements = [
    ...(exact.length ? batchedSql('SELECT trkorr, pgmid, object, obj_name FROM e071 WHERE ', exact.map(name => `obj_name = ${sqlLiteral(name)}`)) : []),
    ...classes.map(name => `SELECT trkorr, pgmid, object, obj_name FROM e071 WHERE obj_name LIKE ${sqlLiteral(`${name}%`)}`)
  ];
  const entries: { trkorr: string; entry: string; name: string }[] = [];
  for (const sql of statements) {
    for (const row of await query(sql, 100000)) {
      // Internal spaces matter: a method entry is the class padded to 30, then the method.
      const name = String(row.OBJ_NAME ?? row.obj_name ?? '').replace(/\s+$/, '').toUpperCase();
      // A method entry says which method: LIMU METH GET_BUKRS.
      const method = name.length > 30 ? ` ${name.slice(30).trim()}` : '';
      entries.push({ trkorr: field(row, 'TRKORR').toUpperCase(), entry: `${field(row, 'PGMID')} ${field(row, 'OBJECT')}${method}`, name });
    }
  }
  if (entries.length === 0) return [];
  const open = await openRequests(query, cacheKey);

  const result: NodeTransports[] = [];
  for (const { node, exact: names, classOf } of wanted) {
    const hits = new Map<string, TransportHit>();
    for (const item of entries) {
      const mine = names.includes(item.name) || (classOf !== undefined && item.name.startsWith(classOf.padEnd(30)) && item.name.length > 30);
      if (!mine) continue;
      const held = open.get(item.trkorr);
      if (!held) continue;
      const request = held.parent ? open.get(held.parent) : held;
      const key = `${item.trkorr}|${item.entry}`;
      if (hits.has(key)) continue;
      const text = request?.text || held.text;
      hits.set(key, {
        request: held.parent || held.trkorr,
        type: request?.type || '',
        ...(held.parent ? { task: held.trkorr } : {}),
        owner: held.owner,
        ...(request && request !== held && request.owner !== held.owner ? { requestOwner: request.owner } : {}),
        date: held.date,
        status: held.status === 'R' ? 'task released, request open' : held.status === 'D' ? 'modifiable' : `status ${held.status}`,
        ...(ticketOf(text) ? { ticket: ticketOf(text) } : {}),
        ...(text ? { text } : {}),
        entry: item.entry
      });
    }
    if (hits.size > 0) {
      result.push({ name: node.label, open: [...hits.values()].sort((a, b) => b.date.localeCompare(a.date) || a.request.localeCompare(b.request)) });
    }
  }
  return result;
}
