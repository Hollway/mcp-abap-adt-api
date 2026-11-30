import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SapGraphHandlers } from '../handlers/SapGraphHandlers';
import { closeGraphs, graphFileFor, graphStore } from '../lib/sapGraph';
import { sourceCache } from '../lib/sourceCache';
import { clearTransportCache } from '../lib/sapGraph/transports';
import { fakeSql } from './helpers/fakeSql';
import { graphTables, graphSources } from './helpers/graphFixture';

const saved = { ...process.env };
let dir: string;

const client = (tables = graphTables()) => {
  const sql = fakeSql(tables);
  const read: string[] = [];
  const stateless = {
    runQuery: async (query: string, rowNumber: number) => ({ columns: [], values: await sql.rows(query, rowNumber) }),
    getObjectSource: async (url: string) => {
      read.push(url);
      const source = graphSources[url];
      if (source === undefined) throw new Error(`404 ${url}`);
      return source;
    }
  };
  return { sql, read, adt: { baseUrl: 'https://sap.example/DEV00', client: '100', language: 'RU', statelessClone: stateless } as any };
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sapgraph-handlers-'));
  process.env.SAP_GRAPH_DIR = dir;
  process.env.SAP_GRAPH_MAX_AGE_MIN = '60';
});
afterEach(() => {
  closeGraphs();
  process.env = { ...saved };
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* the WAL may linger on Windows */ }
});

describe('sapGraphSync and sapGraphExplore', () => {
  it('says there is no graph yet, and how to get one', async () => {
    const answer = await new SapGraphHandlers(client().adt).exploreCore({ names: ['ZCL_A'] });
    expect(answer.status).toBe('empty');
    expect(answer.hint).toMatch(/mode full/);
  });

  it('loads the graph and reports what it holds', async () => {
    const handlers = new SapGraphHandlers(client().adt);
    const answer: any = await handlers.syncCore({ wait: 30 });
    expect(answer.status).toBe('success');
    expect(answer.note).toMatch(/full load/);
    expect(answer.load.result.mode).toBe('full');
    expect(answer.graph.counts.edges).toBeGreaterThan(10);
    expect(answer.graph.file).toBe(graphFileFor('https://sap.example/DEV00', '100'));

    const status: any = await handlers.syncCore({ mode: 'status' });
    expect(status.graph.lastSyncAt).toBeDefined();
  });

  it('answers who calls a method with the code of the method and of the calling places', async () => {
    sourceCache.clear();
    const { adt, read } = client();
    const handlers = new SapGraphHandlers(adt);
    await handlers.syncCore({ wait: 30 });
    const answer: any = await handlers.exploreCore({ names: ['ZCL_A=>GET_BUKRS'] });

    expect(answer.matched[0]).toMatchObject({ name: 'ZCL_A=>GET_BUKRS', kind: 'method', package: 'ZPK1', text: 'Балансовая единица по заводу' });
    expect(answer.results[0].callers.map((caller: any) => caller.name)).toEqual(['ZCL_A=>RUN', 'ZCL_B=>EXECUTE', 'ZR_REP_F01']);
    expect(answer.results[0].callees).toBeUndefined();

    const sources = answer.sources.map((source: any) => `${source.role}|${source.of}|${source.blocks[0].title}|${source.blocks[0].hits}`);
    expect(sources).toEqual([
      'asked|ZCL_A=>GET_BUKRS|METHOD get_bukrs|',
      'caller of ZCL_A=>GET_BUKRS|ZCL_A=>RUN|METHOD run|11',
      'caller of ZCL_A=>GET_BUKRS|ZCL_B=>EXECUTE|METHOD execute|4',
      'caller of ZCL_A=>GET_BUKRS|ZR_REP_F01|FORM read_data|3'
    ]);
    // The class source is read once for the method and its caller in the same class.
    expect(read.filter(url => url.includes('zcl_a')).length).toBe(1);
  });

  it('finds existing logic by its description and by what it uses', async () => {
    const handlers = new SapGraphHandlers(client().adt);
    await handlers.syncCore({ wait: 30 });
    const found: any = await handlers.exploreCore({ search: 'балансовая единица завода', withSource: false });
    expect(found.search.hits[0]).toMatchObject({ name: 'ZCL_A=>GET_BUKRS', usedBy: 3 });

    const shared: any = await handlers.exploreCore({ usesAll: ['ZCL_A=>GET_BUKRS', 'BAPI_PO_CREATE1'], withSource: false });
    expect(shared.usesAll.callers.map((caller: any) => caller.name).sort()).toEqual(['ZCL_A=>RUN', 'ZR_REP_F01']);
  });

  it('lists what a report reaches and cuts long lists, saying so', async () => {
    const handlers = new SapGraphHandlers(client().adt);
    await handlers.syncCore({ wait: 30 });
    const answer: any = await handlers.exploreCore({ names: ['ZR_REP'], direction: 'callees', maxResults: 2 });
    expect(answer.results[0].calleeCount).toBe(5);
    expect(answer.results[0].callees).toHaveLength(2);
    expect(answer.results[0].standardCalleesHidden).toBe(1);
    expect(answer.truncated).toEqual({ 'callees of ZR_REP': 5 });
  });

  it('walks several levels, counting each one and sharing the list between them', async () => {
    const handlers = new SapGraphHandlers(client().adt);
    await handlers.syncCore({ wait: 30 });
    const answer: any = await handlers.exploreCore({ names: ['ZCL_B=>EXECUTE'], depth: 3, withSource: false });
    expect(answer.results[0].callersByDepth).toEqual({ 1: 1, 2: 1 });
    expect(answer.results[0].callers.map((entry: any) => `${entry.depth}:${entry.name}<-${entry.via}`)).toEqual([
      '1:Z_FM_READ<-ZCL_B=>EXECUTE', '2:ZR_REP<-Z_FM_READ'
    ]);
  });

  it('counts the callers of an interface method implementation, marking those that call through the interface', async () => {
    const handlers = new SapGraphHandlers(client().adt);
    await handlers.syncCore({ wait: 30 });
    const answer: any = await handlers.exploreCore({ names: ['ZCL_B=>ZIF_C~DO'], withSource: false });
    const result = answer.results[0];
    expect(result.callerCount).toBe(2);
    expect(result.callersOnlyThrough).toBe(1);
    expect(result.callers.find((caller: any) => caller.name === 'ZCL_A=>RUN').through).toEqual(['interface ZIF_C']);
    expect(result.callers.find((caller: any) => caller.name === 'Z_FM_READ').through).toBeUndefined();
    expect(result.throughNote).toMatch(/at run time/);
    const deep: any = await handlers.exploreCore({ names: ['ZCL_B=>ZIF_C~DO'], depth: 2, withSource: false });
    expect(deep.results[0].callers.find((entry: any) => entry.name === 'ZCL_A=>RUN')).toMatchObject({ depth: 1, through: ['interface ZIF_C'] });
    const cls: any = await handlers.exploreCore({ names: ['ZCL_B', 'ZCL_A'], withSource: false });
    expect(cls.results[0].hierarchy).toEqual({ superclass: 'ZCL_A', interfaces: ['ZIF_C'] });
    expect(cls.results[1].hierarchy).toEqual({ subclasses: ['ZCL_B'] });
  });

  it('names the transactions and RFC modules the callers end at', async () => {
    const handlers = new SapGraphHandlers(client().adt);
    await handlers.syncCore({ wait: 30 });
    const deep: any = await handlers.exploreCore({ names: ['ZCL_A=>GET_BUKRS'], depth: 3, withSource: false });
    expect(deep.results[0].entryPoints).toMatchObject({
      transactionCount: 4,
      rfcCount: 1,
      rfc: [{ name: 'Z_FM_READ', runs: 'ZFG=>Z_FM_READ', reachedAt: 'Z_FM_READ' }]
    });
    expect(deep.results[0].entryPoints.transactions.map((hit: any) => hit.name)).toEqual(['ZEXEC', 'ZFGT', 'ZREP', 'ZREP_P']);
    expect(deep.results[0].entryPoints.note).toMatch(/levels walked/);
    // One level: the direct callers only - ZR_REP_F01 is part of ZR_REP, ZCL_B=>EXECUTE started by ZEXEC.
    const one: any = await handlers.exploreCore({ names: ['ZCL_A=>GET_BUKRS'], withSource: false });
    expect(one.results[0].entryPoints.transactions.map((hit: any) => hit.name)).toEqual(['ZEXEC', 'ZREP', 'ZREP_P']);
    // Nothing to name, nothing said.
    const none: any = await handlers.exploreCore({ names: ['ZCL_A=>HELPER'], withSource: false });
    expect(none.results[0].entryPoints).toBeUndefined();
  });

  it('asks SAP for the open requests of the object and its first callers only when told to', async () => {
    clearTransportCache();
    const { adt, sql } = client();
    const plain = adt.statelessClone.runQuery;
    adt.statelessClone.runQuery = async (query: string, rowNumber: number) => {
      if (/FROM e070 AS r LEFT OUTER JOIN e07t/.test(query)) {
        return { columns: [], values: [{ TRKORR: 'DEVK900001', TRFUNCTION: 'K', TRSTATUS: 'D', AS4USER: 'DEV1', AS4DATE: '20261120', STRKORR: '', AS4TEXT: 'SAP-10001 Цены' }] };
      }
      if (/FROM e070 AS t INNER JOIN/.test(query)) return { columns: [], values: [] };
      if (/FROM e071/.test(query)) {
        const rows = [{ TRKORR: 'DEVK900001', PGMID: 'LIMU', OBJECT: 'REPS', OBJ_NAME: 'ZR_REP_F01' }];
        return { columns: [], values: rows.filter(row => query.includes(`'${row.OBJ_NAME}'`)) };
      }
      return plain(query, rowNumber);
    };
    const handlers = new SapGraphHandlers(adt);
    await handlers.syncCore({ wait: 30 });

    const without: any = await handlers.exploreCore({ names: ['ZCL_A=>GET_BUKRS'], withSource: false });
    expect(without.results[0].transports).toBeUndefined();
    expect(sql.statements.some(statement => /e071|e070/.test(statement))).toBe(false);

    const answer: any = await handlers.exploreCore({ names: ['ZCL_A=>GET_BUKRS'], withSource: false, transports: true });
    expect(answer.results[0].transports).toMatchObject({
      checked: 4,
      open: [{ name: 'ZR_REP_F01', open: [{ request: 'DEVK900001', owner: 'DEV1', ticket: 'SAP-10001', entry: 'LIMU REPS', status: 'modifiable' }] }]
    });
  });

  it('brings an old graph up to date before answering', async () => {
    const tables = graphTables();
    const { adt, sql } = client(tables);
    const handlers = new SapGraphHandlers(adt);
    await handlers.syncCore({ wait: 30 });
    const writer = graphStore(graphFileFor(adt.baseUrl, adt.client)).writer();
    writer.setMeta('lastSyncAt', new Date(Date.now() - 2 * 3600 * 1000).toISOString());
    writer.close();

    const include = tables.reposrc.find(row => row.PROGNAME === 'ZR_REP_F01')!;
    include.UDAT = '20261002';
    tables.wbcrossgt = tables.wbcrossgt.filter(row => row.INCLUDE !== 'ZR_REP_F01');
    const before = sql.statements.length;

    const answer: any = await handlers.exploreCore({ names: ['ZCL_A=>GET_BUKRS'], withSource: false });
    expect(sql.statements.length).toBeGreaterThan(before);
    expect(answer.graph.refreshed).toMatch(/1 changed object/);
    expect(answer.results[0].callers.map((caller: any) => caller.name)).toEqual(['ZCL_A=>RUN', 'ZCL_B=>EXECUTE']);
  });

  it('tells who writes a table, who reads it and who only uses it as a type', async () => {
    const { adt, read } = client();
    const handlers = new SapGraphHandlers(adt);
    await handlers.syncCore({ wait: 30 });
    const answer: any = await handlers.exploreCore({ tableAccess: ['ztab'] });
    const [result] = answer.tableAccess;
    expect(result).toMatchObject({ table: 'ZTAB', candidates: 3, scannedNow: 2 });
    expect(result.writers).toEqual([expect.objectContaining({
      name: 'ZCL_B=>ZIF_C~DO', access: ['modify'],
      places: [{ line: 9, access: 'modify', statement: 'MODIFY ztab FROM TABLE lt_rows' }]
    })]);
    expect(result.readers.map((user: any) => `${user.name}:${user.access}:${user.places[0].line}`)).toEqual(['ZR_REP_F01:read:6']);
    expect(result.typeOnly).toEqual(['ZCL_B']);

    // Asked again, nothing is read: the scans are kept until the include changes.
    const before = read.length;
    const again: any = await handlers.exploreCore({ tableAccess: ['ZTAB'] });
    expect(again.tableAccess[0]).toMatchObject({ scannedNow: 0, fromCache: 2 });
    expect(again.tableAccess[0].writers[0].name).toBe('ZCL_B=>ZIF_C~DO');
    expect(read.length).toBe(before);
  });

  it('scans at most maxScan places a call and goes on from there the next time', async () => {
    const handlers = new SapGraphHandlers(client().adt);
    await handlers.syncCore({ wait: 30 });
    const first: any = await handlers.exploreCore({ tableAccess: ['ZTAB'], maxScan: 1 });
    expect(first.tableAccess[0]).toMatchObject({ scannedNow: 1, notScanned: 1 });
    expect(first.tableAccess[0].hint).toMatch(/ask again/);
    const second: any = await handlers.exploreCore({ tableAccess: ['ZTAB'], maxScan: 1 });
    expect(second.tableAccess[0]).toMatchObject({ scannedNow: 1, fromCache: 1 });
    expect(second.tableAccess[0].notScanned).toBe(0);
  });

  it('answers who calls a FORM of a report by reading the report and its includes', async () => {
    sourceCache.clear();
    const handlers = new SapGraphHandlers(client().adt);
    await handlers.syncCore({ wait: 30 });
    const answer: any = await handlers.exploreCore({ names: ['zr_rep=>read_data'] });

    expect(answer.matched[0]).toMatchObject({ name: 'ZR_REP=>READ_DATA', kind: 'form' });
    const [result] = answer.results;
    expect(result).toMatchObject({ of: 'ZR_REP=>READ_DATA', kind: 'form', definedIn: 'ZR_REP_F01:2', scannedIncludes: 2, callerCount: 2 });
    expect(result.callers).toEqual([
      { name: 'ZR_REP', kind: 'include', programs: ['ZR_REP'], kinds: ['perform'], within: ['main code'], lines: [4, 5], found: 'scan' },
      { name: 'ZR_REP_F01', kind: 'include', programs: ['ZR_REP'], kinds: ['perform'], within: ['FORM read_prices'], lines: [7], found: 'scan' }
    ]);
    expect(result.note).toMatch(/not in the SAP where-used index/);
    expect(answer.sources.map((source: any) => `${source.role}|${source.of}|${source.blocks[0].title}`)).toEqual([
      'asked|ZR_REP=>READ_DATA|FORM read_data',
      'caller of ZR_REP=>READ_DATA|ZR_REP|lines',
      'caller of ZR_REP=>READ_DATA|ZR_REP_F01|FORM read_prices'
    ]);
  });

  it('keeps a local class method a method, says a missing FORM is missing, and points a bare FORM name to REPORT=>FORM', async () => {
    const handlers = new SapGraphHandlers(client().adt);
    await handlers.syncCore({ wait: 30 });
    const local: any = await handlers.exploreCore({ names: ['ZR_REP=>LCL_APP=>RUN'], withSource: false });
    expect(local.matched[0].kind).toBe('method');

    const missing: any = await handlers.exploreCore({ names: ['ZR_REP=>NO_SUCH_FORM'], withSource: false });
    expect(missing.results[0]).toMatchObject({ kind: 'form', callerCount: 0 });
    expect(missing.results[0].notFound).toMatch(/No FORM NO_SUCH_FORM in ZR_REP/);

    const bare: any = await handlers.exploreCore({ names: ['READ_PRICES'], withSource: false });
    expect(bare.unknown).toEqual(['READ_PRICES']);
    expect(bare.unknownNote).toMatch(/REPORT=>FORM/);
  });

  it('refuses a question about nothing and a direction it does not know', async () => {
    const handlers = new SapGraphHandlers(client().adt);
    await expect(handlers.exploreCore({})).rejects.toThrow(/names, search, usesAll or tableAccess/);
    await expect(handlers.exploreCore({ names: ['ZCL_A'], direction: 'up' })).rejects.toThrow(/direction/);
    await expect(handlers.syncCore({ mode: 'all' })).rejects.toThrow(/mode/);
  });
});
