/**
 * Questions to the graph: what a name is, who reaches it, what it reaches,
 * what is described in given words, and which code uses several things at
 * once - the last two being how existing logic is found before it is written
 * again.
 *
 * Everything here reads the local file only. Code is fetched by the handler,
 * for the few places an answer points at.
 */
import { ftsQuery, isCustomerName, searchTerms } from './names';
import { INHERITS, IMPLEMENTS, INCLUDES } from './store';
import type { GraphStore, EdgeRow } from './store';
import type { EntryPointRow } from './entryPoints';

export type NodeKind =
  | 'class' | 'interface' | 'method' | 'component' | 'function' | 'functionGroup' | 'program' | 'include'
  | 'form' | 'table' | 'type' | 'other' | 'external';

/** One thing the graph can be asked about. */
export interface GraphNode {
  /** How it is written in an answer: ZCL_X=>METH, Z_FM, ZR_REPORT. */
  label: string;
  kind: NodeKind;
  /** The owner as the index records it: class, interface, function group, program or include. */
  object: string;
  objectType: string;
  member?: string;
  /** For a function module: its own name, which is what calls to it are recorded under. */
  functionName?: string;
  package?: string;
  text?: string;
}

export interface ResolvedNames {
  matched: GraphNode[];
  ambiguous: { name: string; candidates: GraphNode[] }[];
  unknown: string[];
}

const OBJECT_KINDS: Record<string, NodeKind> = {
  CLAS: 'class', INTF: 'interface', FUGR: 'functionGroup', PROG: 'program',
  TABL: 'table', VIEW: 'table', DDLS: 'table', TTYP: 'type', DTEL: 'type'
};
/** How much a search hit of each kind is worth when the words match equally: code before data. */
const KIND_WEIGHT: Partial<Record<NodeKind, number>> = {
  class: 3, interface: 3, method: 3, function: 3, program: 2, include: 2, form: 2, functionGroup: 2, table: 1, type: 1, component: 0, other: 0
};
/** Steps up the superclass chain, and subclasses visited down it, before giving up - a guard, not a limit met in practice. */
const MAX_HIERARCHY_STEPS = 20;
const MAX_SUBCLASSES = 2000;
const OBJECT_PREFERENCE = ['CLAS', 'INTF', 'PROG', 'FUGR', 'TABL', 'DDLS', 'VIEW', 'TTYP', 'DTEL', 'TRAN', 'MSAG'];

export class GraphExplorer {
  constructor(private readonly store: GraphStore, private readonly languages: string[]) {}

  private text(object: string, member?: string | null): string | undefined {
    return this.store.textOf(object, member, this.languages);
  }

  /** A node for an owner and member as the edges name them. */
  nodeOf(objectType: string, object: string, member?: string | null): GraphNode {
    if (objectType === 'FUGR' && member) {
      return {
        label: member, kind: 'function', object, objectType, member, functionName: member,
        package: this.store.packageOf(object), text: this.text(object, member)
      };
    }
    // REPORT=>NAME is a subroutine of the report, unless the index knows the
    // name as something else; REPORT=>LCL_X=>METH is a local class's method.
    if (objectType === 'PROG' && member && !/=>|~/.test(member)
      && !this.store.edgesTo(object, member).some(edge => edge.kind !== 'perform')) {
      return {
        label: `${object}=>${member}`, kind: 'form', object, objectType, member,
        package: this.store.packageOf(object), text: this.text(object, member)
      };
    }
    if (member) {
      // An attribute, a constant or an interface method nobody implements here:
      // known from its text only, so it is a component, not a method.
      const component = this.store.membersNamed(member, object).some(row => row.kind === 'component')
        && !this.store.edgesTo(object, member).some(edge => edge.kind === 'method');
      return {
        label: `${object}=>${member}`, kind: component ? 'component' : 'method', object, objectType, member,
        package: this.store.packageOf(object), text: this.text(object, member)
      };
    }
    const kind: NodeKind = objectType === 'PROG' && this.store.mastersOf(object).length > 0
      ? 'include'
      : OBJECT_KINDS[objectType] || 'other';
    return { label: object, kind, object, objectType, package: this.store.packageOf(object), text: this.text(object) };
  }

  /**
   * Names as the caller wrote them: ZCL_X=>METH or ZCL_X->METH, ZIF_X~METH,
   * a class, program, table or function module, or a bare method name when
   * it is unique. A name the graph has no definition for but that is
   * referenced - a standard class, BAPI_PO_CREATE1 - is still answerable for
   * who uses it.
   */
  resolve(names: string[]): ResolvedNames {
    const result: ResolvedNames = { matched: [], ambiguous: [], unknown: [] };
    for (const raw of names) {
      const name = raw.trim().toUpperCase().replace(/\s+/g, '');
      if (!name) continue;

      const arrow = /^(.+?)(=>|->)(.+)$/.exec(name);
      const tilde = name.indexOf('~');
      const split = arrow
        ? { object: arrow[1], member: arrow[3] }
        : tilde > 0 ? { object: name.slice(0, tilde), member: name.slice(tilde + 1) } : undefined;
      if (split) {
        const { object, member } = split;
        const known = this.store.objectsNamed([object]);
        // A report's member is one of its subroutines: PROGRAM=>FORM.
        const objectType = known.find(row => row.type === 'CLAS' || row.type === 'INTF')?.type
          || (arrow && known.some(row => row.type === 'PROG') ? 'PROG' : 'CLAS');
        const node = this.nodeOf(objectType, object, member);
        if (known.length > 0 || this.store.usageCount(object, member) > 0 || this.store.membersNamed(member, object).length > 0) {
          result.matched.push(node);
        } else {
          result.unknown.push(raw);
        }
        continue;
      }

      const objects = this.store.objectsNamed([name])
        .sort((a, b) => OBJECT_PREFERENCE.indexOf(a.type) - OBJECT_PREFERENCE.indexOf(b.type));
      if (objects.length > 0) {
        result.matched.push(this.nodeOf(objects[0].type, objects[0].name));
        continue;
      }
      const members = this.store.membersNamed(name);
      const functions = members.filter(member => member.kind === 'function');
      if (functions.length === 1) {
        result.matched.push(this.nodeOf('FUGR', functions[0].object, functions[0].member));
        continue;
      }
      if (members.length === 1) {
        result.matched.push(this.nodeOf(members[0].objectType, members[0].object, members[0].member));
        continue;
      }
      if (members.length > 1) {
        result.ambiguous.push({ name: raw, candidates: members.slice(0, 15).map(member => this.nodeOf(member.objectType, member.object, member.member)) });
        continue;
      }
      if (this.store.usageCount(name) > 0) {
        result.matched.push({ label: name, kind: 'external', object: name, objectType: '' });
        continue;
      }
      result.unknown.push(raw);
    }
    return result;
  }

  /**
   * The other names the index records a call that can reach this member
   * under. SAP files a call by the static type of the reference:
   *
   * - through an interface reference as ZIF_Y\ME:M, through a reference of the
   *   implementing class as ZCL_X\IN:ZIF_Y\ME:M. So ZCL_X=>ZIF_Y~M is also
   *   reached by the calls of ZIF_Y=>M (when the object is a ZCL_X at run
   *   time), and ZIF_Y=>M also by the calls of every implementation;
   * - through a reference typed as a superclass under the superclass. So a
   *   redefinition is also reached by the calls of the classes above it, up to
   *   the one whose method it redefines (SEOREDEF);
   * - through a reference typed as a subclass that inherits the method without
   *   redefining it under the subclass. Those calls run this very method.
   */
  relatedTargets(node: GraphNode): RelatedTarget[] {
    if (!node.member || node.kind === 'function' || node.kind === 'form' || node.member.includes('=>')) return [];
    const member = node.member;
    const targets: RelatedTarget[] = [];
    const seen = new Set<string>([`${node.object}|${member}`]);
    const add = (object: string, name: string, through: string) => {
      const key = `${object}|${name}`;
      if (seen.has(key)) return;
      seen.add(key);
      targets.push({ object, member: name, through });
    };

    if (node.objectType === 'INTF') {
      const implemented = `${node.object}~${member}`;
      for (const cls of this.store.objectsWithMember(implemented)) {
        if (cls === node.object) continue;
        add(cls, implemented, `class ${cls}`);
        this.inheritedBy(cls, implemented, add);
      }
      return targets;
    }

    const tilde = member.indexOf('~');
    if (tilde > 0) {
      const iface = member.slice(0, tilde);
      add(iface, member.slice(tilde + 1), `interface ${iface}`);
    }
    const redefined = this.store.redefinedFrom(node.object, member);
    if (redefined) {
      let current = node.object;
      for (let step = 0; step < MAX_HIERARCHY_STEPS; step++) {
        const parent = this.superclassOf(current);
        if (!parent) {
          // The chain leaves the customer classes before reaching the class whose method this is.
          if (current !== redefined) add(redefined, member, `superclass ${redefined}`);
          break;
        }
        add(parent, member, `superclass ${parent}`);
        if (parent === redefined) break;
        current = parent;
      }
    }
    this.inheritedBy(node.object, member, add);
    return targets;
  }

  /** The subclasses, at any depth, that inherit a method without redefining it. */
  private inheritedBy(cls: string, member: string, add: (object: string, member: string, through: string) => void): void {
    const queue = [cls];
    const visited = new Set(queue);
    while (queue.length > 0 && visited.size < MAX_SUBCLASSES) {
      for (const sub of this.store.relatedTo(queue.shift()!, INHERITS)) {
        if (visited.has(sub)) continue;
        visited.add(sub);
        // A subclass with its own version, and everything under it, runs that one.
        if (this.store.redefinedFrom(sub, member)) continue;
        add(sub, member, `subclass ${sub}`);
        queue.push(sub);
      }
    }
  }

  private superclassOf(cls: string): string | undefined {
    return this.store.relationsOf(cls).find(row => row.reltype === INHERITS)?.ref;
  }

  /**
   * The transactions and remote-enabled function modules among the nodes - the
   * places a walk over callers ends at, where code is started from. A
   * transaction counts when it runs the program of a node (for an include,
   * the programs it is part of; for a function module or a form of a function
   * group, the group's main program SAPL...) or the class method a node is.
   * The first node that reached each is named.
   */
  entryPoints(nodes: GraphNode[]): EntryPoints {
    const transactions = new Map<string, EntryPointHit>();
    const rfc = new Map<string, EntryPointHit>();
    const add = (map: Map<string, EntryPointHit>, row: EntryPointRow, node: GraphNode) => {
      if (map.has(row.name)) return;
      const runs = row.targetMember ? `${row.targetObj}=>${row.targetMember}` : row.targetObj;
      map.set(row.name, { name: row.name, runs, reachedAt: node.label });
    };
    const programsSeen = new Set<string>();
    for (const node of nodes) {
      if (node.kind === 'function' && node.functionName && this.store.isRfc(node.functionName)) {
        add(rfc, { kind: 'rfc', name: node.functionName, targetType: 'FUGR', targetObj: node.object, targetMember: node.functionName }, node);
      }
      if (node.objectType === 'CLAS') {
        for (const row of this.store.entryPointsTo('CLAS', node.object)) {
          if (!row.targetMember || !node.member || row.targetMember === node.member) add(transactions, row, node);
        }
        continue;
      }
      const programs = node.objectType === 'FUGR' ? [`SAPL${node.object}`]
        : node.objectType === 'PROG' ? [node.object, ...this.store.mastersOf(node.object)] : [];
      for (const program of programs) {
        // A program reached through many of its includes is looked up once; the first include names it.
        if (programsSeen.has(program)) continue;
        programsSeen.add(program);
        for (const row of this.store.entryPointsTo('PROG', program)) add(transactions, row, node);
      }
    }
    const sort = (map: Map<string, EntryPointHit>) => [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
    return { transactions: sort(transactions), rfc: sort(rfc) };
  }

  /** Where a class or interface stands: what it inherits and implements, who inherits or implements it. */
  hierarchy(node: GraphNode): Hierarchy | undefined {
    if (node.member || (node.objectType !== 'CLAS' && node.objectType !== 'INTF')) return undefined;
    const own = this.store.relationsOf(node.object);
    const refs = (reltype: string) => own.filter(row => row.reltype === reltype).map(row => row.ref).sort();
    return {
      superclass: refs(INHERITS)[0],
      interfaces: node.objectType === 'INTF' ? refs(INCLUDES) : refs(IMPLEMENTS),
      subclasses: this.store.relatedTo(node.object, INHERITS),
      implementedBy: node.objectType === 'INTF' ? this.store.relatedTo(node.object, IMPLEMENTS) : [],
      includedIn: node.objectType === 'INTF' ? this.store.relatedTo(node.object, INCLUDES) : []
    };
  }

  /** The edges that point at a node, and those that reach it under another name. A function module is recorded under its own name. */
  private edgesInto(node: GraphNode): IncomingEdge[] {
    if (node.kind === 'function') return this.store.edgesTo(node.functionName!);
    if (!node.member) return this.store.edgesTo(node.object);
    const edges: IncomingEdge[] = this.store.edgesTo(node.object, node.member);
    for (const target of this.relatedTargets(node)) {
      for (const edge of this.store.edgesTo(target.object, target.member)) edges.push({ ...edge, through: target.through });
    }
    return edges;
  }

  /** How many references reach a node, under its own name and the related ones - the weight of a search hit. */
  usedBy(node: GraphNode): number {
    if (node.kind === 'function') return this.store.usageCount(node.functionName!);
    return this.relatedTargets(node).reduce(
      (count, target) => count + this.store.usageCount(target.object, target.member),
      this.store.usageCount(node.object, node.member)
    );
  }

  /** The edges a node makes. A program speaks through its includes too. */
  private edgesOutOf(node: GraphNode): EdgeRow[] {
    if (node.member) return this.store.edgesFrom(node.object, node.member);
    const edges = this.store.edgesFrom(node.object);
    if (node.objectType === 'PROG') {
      for (const include of this.store.includesOf(node.object)) edges.push(...this.store.edgesFrom(include));
    }
    return edges;
  }

  /**
   * Who reaches a node, one entry per calling method, function module or
   * program include, with the kinds of reference and the members used.
   */
  callers(node: GraphNode, options: CallerOptions = {}): CallerEntry[] {
    const kinds = options.kinds;
    const byCaller = new Map<string, CallerEntry>();
    for (const edge of this.edgesInto(node)) {
      if (kinds && !kinds.includes(edge.kind)) continue;
      if (!options.includeDeclarations && edge.srcPart === 'definition') continue;
      // For a whole object, its own code calling itself is not who uses it.
      if (!node.member && edge.srcObj === node.object) continue;
      const key = `${edge.srcType}:${edge.srcObj}:${edge.srcMember || ''}`;
      let entry = byCaller.get(key);
      if (!entry) {
        const caller = this.nodeOf(edge.srcType, edge.srcObj, edge.srcMember);
        entry = {
          ...caller,
          part: edge.srcPart,
          include: edge.include,
          kinds: [],
          uses: [],
          references: 0,
          direct: 0,
          through: []
        };
        if (caller.kind === 'include') entry.programs = this.store.mastersOf(edge.srcObj).slice(0, 5);
        byCaller.set(key, entry);
      }
      entry.references += 1;
      if (!edge.through) entry.direct += 1;
      else if (!entry.through.includes(edge.through)) entry.through.push(edge.through);
      if (!entry.kinds.includes(edge.kind)) entry.kinds.push(edge.kind);
      if (!node.member && edge.dstMember && !entry.uses.includes(edge.dstMember)) entry.uses.push(edge.dstMember);
    }
    return [...byCaller.values()].sort((a, b) => a.label.localeCompare(b.label));
  }

  /** What a node reaches, one entry per target. */
  callees(node: GraphNode, options: CalleeOptions = {}): { entries: CalleeEntry[]; standardHidden: number } {
    const kinds = options.kinds;
    const byTarget = new Map<string, CalleeEntry>();
    let standardHidden = 0;
    const standardSeen = new Set<string>();
    for (const edge of this.edgesOutOf(node)) {
      if (kinds && !kinds.includes(edge.kind)) continue;
      if (!options.includeDeclarations && edge.srcPart === 'definition') continue;
      // A method calling a sibling is worth showing; the object pointing at itself as a whole is not.
      if (!edge.dstMember && edge.dstObj === node.object) continue;
      const key = `${edge.kind}:${edge.dstObj}:${edge.dstMember || ''}`;
      if (options.onlyCustom !== false && !isCustomerName(edge.dstObj)) {
        if (!standardSeen.has(key)) {
          standardSeen.add(key);
          standardHidden += 1;
        }
        continue;
      }
      let entry = byTarget.get(key);
      if (!entry) {
        const label = edge.kind === 'perform' ? `FORM ${edge.dstMember}${edge.dstObj ? ` IN ${edge.dstObj}` : ''}`
          : edge.kind === 'message' ? (edge.dstMember ? `${edge.dstObj}/${edge.dstMember}` : edge.dstObj)
            : edge.dstMember ? `${edge.dstObj}=>${edge.dstMember}` : edge.dstObj;
        entry = {
          label,
          kind: edge.kind,
          object: edge.dstObj,
          member: edge.dstMember || undefined,
          text: this.targetText(edge),
          package: this.store.packageOf(edge.dstObj),
          from: [],
          references: 0
        };
        byTarget.set(key, entry);
      }
      entry.references += 1;
      const from = edge.srcMember || edge.include;
      if (!node.member && !entry.from.includes(from)) entry.from.push(from);
    }
    // DATA lo TYPE REF TO zcl_x says nothing a call of zcl_x=>m does not.
    const called = new Set([...byTarget.values()].filter(entry => entry.kind === 'method').map(entry => entry.object));
    for (const [key, entry] of byTarget) {
      if (entry.kind === 'type' && !entry.member && called.has(entry.object)) byTarget.delete(key);
    }
    const entries = [...byTarget.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.label.localeCompare(b.label));
    return { entries, standardHidden };
  }

  private targetText(edge: EdgeRow): string | undefined {
    if (edge.kind === 'function') {
      const owner = this.store.membersNamed(edge.dstObj).find(member => member.kind === 'function');
      return owner ? this.text(owner.object, owner.member) : undefined;
    }
    return this.text(edge.dstObj, edge.kind === 'perform' || edge.kind === 'message' ? null : edge.dstMember);
  }

  /**
   * Breadth-first over callers or callees, up to a depth and a node budget.
   * Each entry beyond the first level says which node it was reached through.
   */
  walk(start: GraphNode, direction: 'callers' | 'callees', depth: number, maxNodes: number, options: CallerOptions & CalleeOptions = {}): WalkEntry[] {
    const seen = new Set<string>([nodeKey(start)]);
    const out: WalkEntry[] = [];
    let level: GraphNode[] = [start];
    for (let d = 1; d <= depth && level.length > 0 && out.length < maxNodes; d++) {
      const next: GraphNode[] = [];
      for (const node of level) {
        const found: GraphNode[] = direction === 'callers'
          ? this.callers(node, options)
          : this.callees(node, options).entries.map(entry => this.calleeNode(entry)).filter((n): n is GraphNode => !!n);
        for (const reached of found) {
          const key = nodeKey(reached);
          if (seen.has(key)) continue;
          seen.add(key);
          const through = 'through' in reached ? onlyThrough(reached as CallerEntry) : undefined;
          out.push({ depth: d, via: node.label, node: reached, ...(through ? { through } : {}) });
          next.push(reached);
          if (out.length >= maxNodes) break;
        }
        if (out.length >= maxNodes) break;
      }
      level = next;
    }
    return out;
  }

  /** A callee as a node to walk on from - only what the graph has the code of. */
  private calleeNode(entry: CalleeEntry): GraphNode | undefined {
    if (entry.kind === 'function') {
      const owner = this.store.membersNamed(entry.object).find(member => member.kind === 'function');
      return owner ? this.nodeOf('FUGR', owner.object, owner.member) : undefined;
    }
    if (entry.kind === 'submit') return this.nodeOf('PROG', entry.object);
    if (entry.kind === 'method' && entry.member) {
      const type = this.store.objectsNamed([entry.object]).find(row => row.type === 'CLAS' || row.type === 'INTF')?.type;
      return type ? this.nodeOf(type, entry.object, entry.member) : undefined;
    }
    return undefined;
  }

  /**
   * Objects and members named or described in the given words, best first.
   *
   * Every word must match the start of a word in the name or the text; when
   * nothing matches all of them, any will do, and the answer says so. Then the
   * order is what a person looking for existing logic wants rather than what
   * bm25 prefers - it favours short documents, which put a dozen attributes
   * called "Company code" over the class that computes one: more of the words
   * matched first, then code (classes, methods, function modules, programs)
   * before data (tables, attributes), then what the code base uses most.
   */
  search(text: string, limit: number): { mode: 'all' | 'any'; hits: SearchEntry[] } {
    const stems = searchTerms(text);
    for (const mode of ['all', 'any'] as const) {
      const query = ftsQuery(text, mode);
      if (!query) return { mode, hits: [] };
      const raw = this.store.search(query, Math.max(limit * 8, 100));
      if (raw.length === 0) continue;
      const seen = new Set<string>();
      const scored: { entry: SearchEntry; matched: number; weight: number; rank: number }[] = [];
      for (const hit of raw) {
        const key = `${hit.object}:${hit.member || ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const node = this.nodeOf(hit.objectType, hit.object, hit.member);
        const usedBy = this.usedBy(node);
        const words = hit.words.split(' ');
        const matched = stems.filter(stem => words.some(word => word.startsWith(stem))).length;
        scored.push({ entry: { ...node, usedBy }, matched, weight: KIND_WEIGHT[node.kind] ?? 1, rank: hit.rank });
      }
      scored.sort((a, b) =>
        b.matched - a.matched || b.weight - a.weight || b.entry.usedBy - a.entry.usedBy || a.rank - b.rank);
      return { mode, hits: scored.slice(0, limit).map(item => item.entry) };
    }
    return { mode: 'any', hits: [] };
  }

  /**
   * Callers that reach every one of the nodes - code that already does
   * something with all of them, which is where a piece of logic built on
   * them is most likely to exist already.
   */
  sharedCallers(nodes: GraphNode[], options: CallerOptions = {}): CallerEntry[] {
    if (nodes.length < 2) return [];
    let shared: Map<string, CallerEntry> | undefined;
    for (const node of nodes) {
      const entries = new Map(this.callers(node, options).map(entry => [nodeKey(entry), entry]));
      if (!shared) {
        shared = entries;
        continue;
      }
      for (const key of [...shared.keys()]) if (!entries.has(key)) shared.delete(key);
    }
    return [...(shared?.values() || [])];
  }
}

export interface CallerOptions {
  kinds?: string[];
  /** References from class definition sections (CU/CO/CI): ALIASES, INTERFACES, REDEFINITION. Off by default. */
  includeDeclarations?: boolean;
}

export interface CalleeOptions {
  kinds?: string[];
  includeDeclarations?: boolean;
  /** Leave standard targets out, counting them. Default true. */
  onlyCustom?: boolean;
}

export interface CallerEntry extends GraphNode {
  part: string;
  include: string;
  kinds: string[];
  /** Members of the target object used, when the question was about the whole object. */
  uses: string[];
  references: number;
  /** References made under the asked name itself. */
  direct: number;
  /** The other names it was reached under (interface ZIF_Y, class ZCL_X, superclass ZCL_A, subclass ZCL_C) - see relatedTargets. */
  through: string[];
  /** For a program include: the programs it is part of. */
  programs?: string[];
}

/** A transaction or RFC module a walk ended at. */
export interface EntryPointHit {
  /** Transaction code or function module. */
  name: string;
  /** What the transaction runs: a program or CLASS=>METHOD; for RFC, the module. */
  runs: string;
  /** The node of the walk through which it was found. */
  reachedAt: string;
}

export interface EntryPoints {
  transactions: EntryPointHit[];
  rfc: EntryPointHit[];
}

/** Direct relations of a class or interface (SEOMETAREL). */
export interface Hierarchy {
  superclass?: string;
  /** Implemented by a class; included by an interface. */
  interfaces: string[];
  subclasses: string[];
  implementedBy: string[];
  /** The interfaces that include this one. */
  includedIn: string[];
}

/** Another name the index may record a call of a member under. */
export interface RelatedTarget {
  object: string;
  member: string;
  /** How the answer names the way: interface ZIF_Y, class ZCL_X, superclass ZCL_A, subclass ZCL_C. */
  through: string;
}

/** An edge pointing at a node, with the other name it was found under when not the node's own. */
export interface IncomingEdge extends EdgeRow {
  through?: string;
}

/** The ways a caller reached a node when it never named the node itself - a call that may go elsewhere at run time. */
export const onlyThrough = (entry: CallerEntry): string[] | undefined =>
  entry.direct === 0 && entry.through.length > 0 ? entry.through : undefined;

export interface CalleeEntry {
  label: string;
  kind: string;
  object: string;
  member?: string;
  text?: string;
  package?: string;
  /** Members of the asking object that make the reference, for a whole-object question. */
  from: string[];
  references: number;
}

export interface WalkEntry {
  depth: number;
  via: string;
  node: GraphNode;
  /** Reached only under another name of the node it was reached through. */
  through?: string[];
}

export interface SearchEntry extends GraphNode {
  usedBy: number;
}

export const nodeKey = (node: { objectType: string; object: string; member?: string | null }): string =>
  `${node.objectType}:${node.object}:${node.member || ''}`;


