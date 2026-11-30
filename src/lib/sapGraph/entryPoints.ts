/**
 * Where code is started from: transactions (TSTC, TSTCP) and function modules
 * that can be called remotely (TFDIR FMODE = 'R').
 *
 * A transaction names its program in TSTC PGMNA; one without a program is a
 * parameter, variant or object-oriented transaction, and TSTCP PARAM says what
 * it runs:
 *
 *   \PROGRAM=ZR_X\CLASS=LCL_MAIN\METHOD=START    a local class of a program
 *   \CLASS=ZCL_X\METHOD=RUN                       a global class
 *   /*OS_APPLICATION CLASS=ZCL_X;METHOD=RUN;      the same, as a parameter transaction
 *   /*START_REPORT D_SREPOVARI-REPORT=ZR_X;       a report (a query when REPORTTYPE is set)
 *   /*ZTCODE P_X=1;   /NZTCODE   @@ZTCODE VAR     another transaction, with values or a variant
 *
 * Maintenance dialogs (/*SM30 VIEWNAME=...) and the other standard
 * transactions with parameters lead to standard code and are dropped.
 */

/** What a transaction runs: a program, a class method, or another transaction to follow. */
export interface TransactionTarget {
  type: 'PROG' | 'CLAS' | 'TRAN';
  object: string;
  member?: string;
}

const assignments = (text: string, separator: RegExp): Record<string, string> => {
  const values: Record<string, string> = {};
  for (const part of text.split(separator)) {
    const eq = part.indexOf('=');
    if (eq > 0) values[part.slice(0, eq).trim().toUpperCase()] = part.slice(eq + 1).trim();
  }
  return values;
};

/** The target of one transaction, from its TSTC program and TSTCP parameter. */
export function transactionTarget(program: string, param: string): TransactionTarget | undefined {
  const text = (param || '').trim();
  if (text.startsWith('\\')) {
    const values = assignments(text, /\\/);
    if (values.PROGRAM) return { type: 'PROG', object: values.PROGRAM.toUpperCase() };
    if (values.CLASS && values.METHOD) return { type: 'CLAS', object: values.CLASS.toUpperCase(), member: values.METHOD.toUpperCase() };
    return undefined;
  }
  const called = /^(?:\/[*N]|@@?)([^\s;]+)\s*(.*)$/i.exec(text);
  if (called) {
    const tcode = called[1].toUpperCase();
    const values = assignments(called[2], /;/);
    if (tcode === 'OS_APPLICATION') {
      return values.CLASS && values.METHOD ? { type: 'CLAS', object: values.CLASS.toUpperCase(), member: values.METHOD.toUpperCase() } : undefined;
    }
    if (tcode === 'START_REPORT') {
      const report = values['D_SREPOVARI-REPORT'];
      // A query's "report" is the query name, not a program.
      return report && !values['D_SREPOVARI-REPORTTYPE'] ? { type: 'PROG', object: report.toUpperCase() } : undefined;
    }
    return { type: 'TRAN', object: tcode };
  }
  const name = (program || '').trim().toUpperCase();
  return name ? { type: 'PROG', object: name } : undefined;
}

export interface EntryPointRow {
  /** transaction or rfc. */
  kind: string;
  /** The transaction code or the function module. */
  name: string;
  /** PROG, CLAS or FUGR. */
  targetType: string;
  targetObj: string;
  targetMember: string | null;
}

/** Steps through transactions that call transactions before giving up - against a loop. */
const MAX_HOPS = 5;

/**
 * Every customer transaction with what it ends up running: a transaction that
 * calls another is followed to that one's program. One that ends in standard
 * code, a maintenance dialog or a query, is left out.
 */
export function transactionEntryPoints(
  tstc: { tcode: string; program: string }[],
  tstcp: { tcode: string; param: string }[]
): EntryPointRow[] {
  const params = new Map(tstcp.map(row => [row.tcode, row.param]));
  const direct = new Map<string, TransactionTarget>();
  for (const row of tstc) {
    const target = transactionTarget(row.program, params.get(row.tcode) || '');
    if (target) direct.set(row.tcode, target);
  }
  const rows: EntryPointRow[] = [];
  for (const [tcode, first] of direct) {
    let target: TransactionTarget | undefined = first;
    for (let hop = 0; target?.type === 'TRAN' && hop < MAX_HOPS; hop++) target = direct.get(target.object);
    if (!target || target.type === 'TRAN') continue;
    rows.push({ kind: 'transaction', name: tcode, targetType: target.type, targetObj: target.object, targetMember: target.member ?? null });
  }
  return rows;
}

/** An RFC entry point for a TFDIR row, when the module can be called remotely. */
export function rfcEntryPoint(name: string, group: string, mode: string): EntryPointRow | undefined {
  return mode.trim().toUpperCase() === 'R'
    ? { kind: 'rfc', name, targetType: 'FUGR', targetObj: group, targetMember: name }
    : undefined;
}
