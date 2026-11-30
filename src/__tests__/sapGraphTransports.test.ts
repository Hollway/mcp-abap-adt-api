import { transportsOf, transportNames, clearTransportCache, openRequests } from '../lib/sapGraph/transports';
import type { GraphNode } from '../lib/sapGraph/explore';

const node = (label: string, objectType: string, object: string, member?: string, kind = member ? 'method' : 'class'): GraphNode =>
  ({ label, kind: kind as any, objectType, object, member, ...(kind === 'function' ? { functionName: member } : {}) });

/** E070 with its text, as the two joins answer it, and E071 by name. */
const fakeTransports = () => {
  const requests = [
    { TRKORR: 'DEVK900001', TRFUNCTION: 'K', TRSTATUS: 'D', AS4USER: 'DEV1', AS4DATE: '20261120', STRKORR: '', AS4TEXT: 'SAP-10001 Прайс поставщика' },
    { TRKORR: 'DEVK900002', TRFUNCTION: 'S', TRSTATUS: 'D', AS4USER: 'DEV2', AS4DATE: '20261121', STRKORR: 'DEVK900001', AS4TEXT: 'SAP-10001 Прайс поставщика' },
    { TRKORR: 'DEVK900010', TRFUNCTION: 'K', TRSTATUS: 'D', AS4USER: 'DEV3', AS4DATE: '20090725', STRKORR: '', AS4TEXT: 'Старый открытый запрос' }
  ];
  const releasedTasks = [
    { TRKORR: 'DEVK900011', TRFUNCTION: 'S', TRSTATUS: 'R', AS4USER: 'DEV3', AS4DATE: '20090726', STRKORR: 'DEVK900010' }
  ];
  const e071 = [
    { TRKORR: 'DEVK900002', PGMID: 'LIMU', OBJECT: 'METH', OBJ_NAME: `${'ZCL_A'.padEnd(30)}GET_BUKRS` },
    { TRKORR: 'DEVK900002', PGMID: 'LIMU', OBJECT: 'METH', OBJ_NAME: `${'ZCL_A'.padEnd(30)}OTHER` },
    { TRKORR: 'DEVK900011', PGMID: 'R3TR', OBJECT: 'PROG', OBJ_NAME: 'ZR_REP' },
    { TRKORR: 'DEVK900001', PGMID: 'LIMU', OBJECT: 'FUNC', OBJ_NAME: 'Z_FM_READ' },
    // Released long ago: not open.
    { TRKORR: 'DEVK800000', PGMID: 'R3TR', OBJECT: 'CLAS', OBJ_NAME: 'ZCL_A' },
    { TRKORR: 'DEVK900002', PGMID: 'R3TR', OBJECT: 'CLAS', OBJ_NAME: 'ZCL_AB' }
  ];
  const statements: string[] = [];
  const query = async (sql: string) => {
    statements.push(sql);
    if (sql.length > 255) throw new Error(`over 255: ${sql}`);
    if (/FROM e070 AS r LEFT OUTER JOIN e07t/.test(sql)) return requests;
    if (/FROM e070 AS t INNER JOIN e070 AS r/.test(sql)) return releasedTasks;
    const like = /obj_name LIKE '([^']+)%'/.exec(sql);
    if (like) return e071.filter(row => row.OBJ_NAME.startsWith(like[1]));
    const names = [...sql.matchAll(/obj_name = '([^']+)'/g)].map(match => match[1]);
    return e071.filter(row => names.includes(row.OBJ_NAME));
  };
  return { query, statements };
};

beforeEach(() => clearTransportCache());

describe('open transports of the objects of an answer', () => {
  it('names an object as E071 writes it', () => {
    expect(transportNames(node('ZCL_A=>GET_BUKRS', 'CLAS', 'ZCL_A', 'GET_BUKRS'), ['Z', 'Y']).exact)
      .toEqual(['ZCL_A', `${'ZCL_A'.padEnd(30)}GET_BUKRS`]);
    expect(transportNames(node('Z_FM_READ', 'FUGR', 'ZFG', 'Z_FM_READ', 'function'), ['Z', 'Y']).exact).toEqual(['Z_FM_READ', 'ZFG']);
    expect(transportNames(node('ZCL_A', 'CLAS', 'ZCL_A'), ['Z', 'Y'])).toEqual({ exact: ['ZCL_A'], classOf: 'ZCL_A' });
    expect(transportNames(node('CL_GUI_ALV_GRID', 'CLAS', 'CL_GUI_ALV_GRID'), ['Z', 'Y']).exact).toEqual([]);
  });

  it('finds the open request and task of a method, a released task of an open request, and leaves the released out', async () => {
    const { query, statements } = fakeTransports();
    const found = await transportsOf([
      node('ZCL_A=>GET_BUKRS', 'CLAS', 'ZCL_A', 'GET_BUKRS'),
      node('ZR_REP', 'PROG', 'ZR_REP', undefined, 'program'),
      node('Z_FM_READ', 'FUGR', 'ZFG', 'Z_FM_READ', 'function'),
      node('ZCL_B=>RUN', 'CLAS', 'ZCL_B', 'RUN')
    ], query, 'dev', ['Z', 'Y']);
    expect(found).toEqual([
      { name: 'ZCL_A=>GET_BUKRS', open: [{
        request: 'DEVK900001', type: 'K', task: 'DEVK900002', owner: 'DEV2', requestOwner: 'DEV1', date: '2026-11-21',
        status: 'modifiable', ticket: 'SAP-10001', text: 'SAP-10001 Прайс поставщика', entry: 'LIMU METH GET_BUKRS'
      }] },
      { name: 'ZR_REP', open: [{
        request: 'DEVK900010', type: 'K', task: 'DEVK900011', owner: 'DEV3', date: '2009-07-26',
        status: 'task released, request open', text: 'Старый открытый запрос', entry: 'R3TR PROG'
      }] },
      { name: 'Z_FM_READ', open: [{
        request: 'DEVK900001', type: 'K', owner: 'DEV1', date: '2026-11-20',
        status: 'modifiable', ticket: 'SAP-10001', text: 'SAP-10001 Прайс поставщика', entry: 'LIMU FUNC'
      }] }
    ]);
    for (const sql of statements) expect(sql.length).toBeLessThanOrEqual(255);
  });

  it('gives a class asked as a whole the entries of all its methods, not of a class with a longer name', async () => {
    const { query } = fakeTransports();
    const [found] = await transportsOf([node('ZCL_A', 'CLAS', 'ZCL_A')], query, 'dev', ['Z', 'Y']);
    expect(found.open.map(hit => hit.entry).sort()).toEqual(['LIMU METH GET_BUKRS', 'LIMU METH OTHER']);
  });

  it('reads the open requests once in two minutes, and nothing when no object is a customer one', async () => {
    const { query, statements } = fakeTransports();
    await openRequests(query, 'dev', 1000);
    await openRequests(query, 'dev', 1000 + 60000);
    expect(statements).toHaveLength(2);
    await openRequests(query, 'dev', 1000 + 180000);
    expect(statements).toHaveLength(4);
    expect(await transportsOf([node('CL_X', 'CLAS', 'CL_X')], query, 'dev', ['Z'])).toEqual([]);
    expect(statements).toHaveLength(4);
  });
});
