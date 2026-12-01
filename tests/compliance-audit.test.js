const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const ca = require('../lib/compliance-audit');

const DAY = 86400000;
const NOW = Date.parse('2026-12-02T00:00:00Z');

const packRow = (daysAgo, ref = 'FS-ER-20261125-ABCDEF12') => ({
  ts: new Date(NOW - daysAgo * DAY),
  event_type: 'evidence_pack',
  username: 'gobi',
  detail: `${ref} scope=all 2026-11-25..2026-12-01 findings=3 fingerprint=abcdef1234567890 heads=VIC-01:aaaa`,
});

describe('labelAuditRow', () => {
  test('known events get a plain label and category', () => {
    const r = ca.labelAuditRow({
      id: 1,
      ts: new Date(NOW),
      event_type: 'evidence_pack',
      username: 'gobi',
      success: true,
      detail: 'x',
    });
    assert.equal(r.label, 'Evidence record issued');
    assert.equal(r.category, 'evidence');
    assert.equal(r.ts, new Date(NOW).toISOString());
  });
  test('unknown events fall back to readable words in "other"', () => {
    const r = ca.labelAuditRow({ event_type: 'something_new' });
    assert.equal(r.label, 'something new');
    assert.equal(r.category, 'other');
  });
});

describe('parseEvidencePackDetail', () => {
  test('parses the detail server.js writes', () => {
    const p = ca.parseEvidencePackDetail(packRow(0).detail);
    assert.deepEqual(p, {
      reference: 'FS-ER-20261125-ABCDEF12',
      scope: 'all',
      from: '2026-11-25',
      to: '2026-12-01',
      findings: 3,
      fingerprint: 'abcdef1234567890',
    });
  });
  test('returns null rather than guessing on other text', () => {
    assert.equal(ca.parseEvidencePackDetail('free text'), null);
    assert.equal(ca.parseEvidencePackDetail(null), null);
  });
});

describe('buildRegister', () => {
  test('lists only issued records, newest first, with parsed fields', () => {
    const rows = [
      packRow(3),
      {
        ts: new Date(NOW - DAY),
        event_type: 'evidence_export',
        username: 'gobi',
        detail: 'VIC-01 1MN0NP hours=24 rows=1200 chain_head=deadbeef',
      },
      { ts: new Date(NOW), event_type: 'audit_log_export', username: 'gobi', detail: 'rows=40' },
      { ts: new Date(NOW), event_type: 'login_success', username: 'gobi', detail: '' },
    ];
    const reg = ca.buildRegister(rows);
    assert.equal(reg.length, 3);
    assert.deepEqual(
      reg.map((r) => r.type),
      ['audit_log_export', 'evidence_export', 'evidence_pack']
    );
    const exp = reg[1];
    assert.equal(exp.scope, '1MN0NP');
    assert.equal(exp.hours, 24);
    assert.equal(exp.fingerprint, 'deadbeef');
    const pack = reg[2];
    assert.equal(pack.scope, 'Whole fleet');
    assert.deepEqual(pack.period, { from: '2026-11-25', to: '2026-12-01' });
    assert.equal(pack.findings, 3);
  });
  test('an unparseable evidence record is still listed', () => {
    const reg = ca.buildRegister([
      { ts: new Date(NOW), event_type: 'evidence_pack', detail: 'garbled' },
    ]);
    assert.equal(reg.length, 1);
    assert.equal(reg[0].reference, null);
    assert.equal(reg[0].detail, 'garbled');
  });
});

describe('buildChecklist', () => {
  const vehicles = [
    { id: 'VIC-01', plate: '1MN0NP', label: 'Van 1' },
    { id: 'VIC-02', plate: '1TK4RD', label: 'Van 2' },
  ];
  const base = {
    now: NOW,
    vehicles,
    recordCounts: { 'VIC-01': 100, 'VIC-02': 50 },
    oldestRecordTs: new Date(NOW - 10 * DAY).toISOString(),
    findings: 0,
    register: ca.buildRegister([packRow(5)]),
    auditEvents: 120,
    maintenance: { overdueWorkOrders: 0, outOfService: 0, inspectedVehicles24h: 2 },
  };
  const status = (out, key) => out.items.find((i) => i.key === key).status;

  test('a well-kept fleet meets the checks it can, and still says what it does not cover', () => {
    const out = ca.buildChecklist(base);
    for (const k of ['records', 'checks', 'evidence', 'audit', 'defects', 'inspections'])
      assert.equal(status(out, k), 'met', k);
    assert.equal(status(out, 'retention'), 'attention');
    assert.equal(status(out, 'fatigue'), 'not_covered');
    assert.equal(out.counts.not_covered, 1);
  });
  test('missing records name the vehicles', () => {
    const out = ca.buildChecklist({ ...base, recordCounts: { 'VIC-01': 10 } });
    const item = out.items.find((i) => i.key === 'records');
    assert.equal(item.status, 'attention');
    assert.match(item.detail, /1TK4RD/);
  });
  test('findings, a stale evidence record and open defects need attention', () => {
    const out = ca.buildChecklist({
      ...base,
      findings: 4,
      register: ca.buildRegister([packRow(40)]),
      maintenance: { overdueWorkOrders: 2, outOfService: 1, inspectedVehicles24h: 1 },
    });
    for (const k of ['checks', 'evidence', 'defects', 'inspections'])
      assert.equal(status(out, k), 'attention', k);
    assert.match(out.items.find((i) => i.key === 'checks').detail, /4 findings/);
  });
  test('no evidence record yet says so', () => {
    const out = ca.buildChecklist({ ...base, register: [] });
    assert.match(out.items.find((i) => i.key === 'evidence').detail, /No evidence record/);
  });
  test('three years of records meets retention', () => {
    const out = ca.buildChecklist({
      ...base,
      oldestRecordTs: new Date(NOW - 1100 * DAY).toISOString(),
    });
    assert.equal(status(out, 'retention'), 'met');
  });
  test('maintenance items are left out when the module has no data', () => {
    const out = ca.buildChecklist({ ...base, maintenance: null });
    assert.ok(!out.items.some((i) => i.key === 'defects' || i.key === 'inspections'));
  });
});
