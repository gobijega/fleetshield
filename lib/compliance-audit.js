/**
 * Compliance & audit: the page a fleet manager opens before an insurer
 * renewal, a Chain of Responsibility audit or an incident review.
 *
 * Three things, all built from records Fleet Shield already keeps:
 *   - a readiness checklist: what an auditor is likely to ask for, and
 *     whether Fleet Shield's own records can show it (met / needs
 *     attention / not covered). "Not covered" is said plainly: Fleet Shield
 *     does not capture driver work and rest hours, for example.
 *   - an evidence register: every evidence record, tamper-evident export
 *     and audit-log export issued, parsed from the audit log.
 *   - plain-language labels for audit-log events, so the trail reads as a
 *     history rather than a list of event codes.
 *
 * Pure functions only (no database, no clock unless passed in), so they
 * can be tested directly. server.js does the queries.
 */

// Audit-log event types, in plain words, grouped so the trail can be filtered.
const EVENT_INFO = Object.freeze({
  evidence_pack: { label: 'Evidence record issued', category: 'evidence' },
  evidence_export: { label: 'Tamper-evident position export', category: 'evidence' },
  audit_log_export: { label: 'Audit log exported', category: 'evidence' },
  telemetry_csv_import: { label: 'Tracker data imported', category: 'data' },
  alert_acknowledged: { label: 'Alert acknowledged', category: 'alerts' },
  alert_resolved: { label: 'Alert resolved', category: 'alerts' },
  alert_reopened: { label: 'Alert reopened', category: 'alerts' },
  inspection_submitted: { label: 'Pre-start inspection submitted', category: 'maintenance' },
  work_order_created: { label: 'Work order raised', category: 'maintenance' },
  work_order_status: { label: 'Work order status changed', category: 'maintenance' },
  maintenance_schedule_created: { label: 'Service schedule created', category: 'maintenance' },
  vehicle_added: { label: 'Vehicle added', category: 'fleet' },
  vehicle_removed: { label: 'Vehicle removed', category: 'fleet' },
  vehicle_plate_set: { label: 'Numberplate changed', category: 'fleet' },
  geofence_created: { label: 'Geofence created', category: 'fleet' },
  geofence_updated: { label: 'Geofence changed', category: 'fleet' },
  geofence_deleted: { label: 'Geofence deleted', category: 'fleet' },
  login_success: { label: 'Signed in', category: 'access' },
  login_failed: { label: 'Failed sign-in', category: 'access' },
  mfa_failed: { label: 'Failed two-factor check', category: 'access' },
  logout: { label: 'Signed out', category: 'access' },
  org_created: { label: 'Organisation created', category: 'account' },
  org_terms_agreed: { label: 'Terms agreed', category: 'account' },
  subscription_activated: { label: 'Subscription started', category: 'account' },
  subscription_updated: { label: 'Subscription changed', category: 'account' },
});

const CATEGORY_LABELS = Object.freeze({
  evidence: 'Evidence and exports',
  data: 'Data imports',
  alerts: 'Alert handling',
  maintenance: 'Maintenance and inspections',
  fleet: 'Vehicles and geofences',
  access: 'Sign-ins',
  account: 'Account',
  other: 'Other',
});

// Events that put a record of the fleet's data into someone's hands.
const REGISTER_TYPES = Object.freeze(['evidence_pack', 'evidence_export', 'audit_log_export']);

// How recent an evidence record must be to count as "issued this month".
const EVIDENCE_FRESH_DAYS = 31;
// The window over which record coverage and findings are measured.
const WINDOW_DAYS = 7;
// Record-keeping period commonly asked for in Chain of Responsibility audits.
const RETENTION_YEARS = 3;

function eventInfo(type) {
  return (
    EVENT_INFO[type] || {
      label: String(type || 'Unknown event').replace(/_/g, ' '),
      category: 'other',
    }
  );
}

/** One audit-log row, labelled for display. */
function labelAuditRow(row) {
  const info = eventInfo(row.event_type);
  return {
    id: row.id,
    ts: row.ts instanceof Date ? row.ts.toISOString() : row.ts,
    type: row.event_type,
    label: info.label,
    category: info.category,
    username: row.username || '',
    success: row.success !== false,
    detail: row.detail || '',
  };
}

/**
 * Parse an evidence_pack audit detail, written by server.js as:
 *   "<reference> scope=<scope> <from>..<to> findings=<n> fingerprint=<hex> heads=<...>"
 * Returns null for anything that doesn't match, rather than guessing.
 */
function parseEvidencePackDetail(detail) {
  const m =
    /^(\S+) scope=(\S+) (\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2}) findings=(\d+) fingerprint=([0-9a-f]+)/.exec(
      String(detail || '')
    );
  if (!m) return null;
  return {
    reference: m[1],
    scope: m[2],
    from: m[3],
    to: m[4],
    findings: Number(m[5]),
    fingerprint: m[6],
  };
}

/** Pull "key=value" pairs out of a free-text audit detail. */
function detailPairs(detail) {
  const out = {};
  for (const m of String(detail || '').matchAll(/(\w+)=([^\s,]+)/g)) out[m[1]] = m[2];
  return out;
}

/**
 * Evidence register: one row per record handed out, newest first.
 * Rows that can't be parsed are still listed, with the raw detail, so
 * nothing issued goes missing from the register.
 */
function buildRegister(auditRows) {
  return auditRows
    .filter((r) => REGISTER_TYPES.includes(r.event_type))
    .map((r) => {
      const base = {
        ts: r.ts instanceof Date ? r.ts.toISOString() : r.ts,
        type: r.event_type,
        label: eventInfo(r.event_type).label,
        username: r.username || '',
        reference: null,
        scope: null,
        period: null,
        findings: null,
        fingerprint: null,
        detail: r.detail || '',
      };
      if (r.event_type === 'evidence_pack') {
        const p = parseEvidencePackDetail(r.detail);
        if (p) {
          return {
            ...base,
            reference: p.reference,
            scope: p.scope === 'all' ? 'Whole fleet' : p.scope,
            period: { from: p.from, to: p.to },
            findings: p.findings,
            fingerprint: p.fingerprint,
          };
        }
        return base;
      }
      const kv = detailPairs(r.detail);
      if (r.event_type === 'evidence_export') {
        // "<vehicleId> <plate or label> hours=<n> rows=<n> chain_head=<hex>"
        const words = String(r.detail || '').split(/\s+/);
        const hours = Number(kv.hours);
        return {
          ...base,
          scope: words[1] && !words[1].includes('=') ? words[1] : words[0] || null,
          hours: Number.isFinite(hours) ? hours : null,
          fingerprint: kv.chain_head || null,
        };
      }
      return { ...base, scope: 'Audit log', findings: null };
    })
    .sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
}

function daysBetween(aMs, bMs) {
  return Math.floor((bMs - aMs) / 86400000);
}

/**
 * Readiness checklist. Each item: { key, title, status, detail }, where
 * status is 'met', 'attention' or 'not_covered'.
 *
 * input:
 *   now            ms
 *   vehicles       [{ id, plate, label }]
 *   recordCounts   { [vehicleId]: positions in the last WINDOW_DAYS }
 *   oldestRecordTs ISO or null (oldest position held)
 *   findings       assurance findings in the last WINDOW_DAYS (number)
 *   register       output of buildRegister()
 *   auditEvents    total audit-log rows held (number)
 *   maintenance    { overdueWorkOrders, outOfService, inspectedVehicles24h } or null
 */
function buildChecklist(input) {
  const {
    now,
    vehicles,
    recordCounts,
    oldestRecordTs,
    findings,
    register,
    auditEvents,
    maintenance,
  } = input;
  const name = (v) => v.plate || v.label || v.id;
  const items = [];

  // 1. Records for every vehicle.
  const missing = vehicles.filter((v) => !(recordCounts[v.id] > 0));
  items.push({
    key: 'records',
    title: 'Position records kept for every vehicle',
    status: vehicles.length && !missing.length ? 'met' : 'attention',
    detail: !vehicles.length
      ? 'No vehicles on the account yet.'
      : missing.length
        ? `No records in the last ${WINDOW_DAYS} days for ${missing.length} of ${vehicles.length} vehicles: ${missing
            .slice(0, 5)
            .map(name)
            .join(', ')}${missing.length > 5 ? ', and others' : ''}.`
        : `Every vehicle (${vehicles.length}) has records in the last ${WINDOW_DAYS} days.`,
  });

  // 2. Data checks: findings to review.
  items.push({
    key: 'checks',
    title: 'Tracker data checked for spoofing, jamming, tampering and odometer errors',
    status: findings > 0 ? 'attention' : 'met',
    detail:
      findings > 0
        ? `${findings} finding${findings === 1 ? '' : 's'} in the last ${WINDOW_DAYS} days to review on Data trust before relying on those records.`
        : `Checks run on every record; no findings in the last ${WINDOW_DAYS} days.`,
  });

  // 3. A recent evidence record.
  const lastPack = register.find((r) => r.type === 'evidence_pack');
  const packAge = lastPack ? daysBetween(Date.parse(lastPack.ts), now) : null;
  items.push({
    key: 'evidence',
    title: `Evidence record issued in the last ${EVIDENCE_FRESH_DAYS} days`,
    status: lastPack && packAge <= EVIDENCE_FRESH_DAYS ? 'met' : 'attention',
    detail: lastPack
      ? `Last issued ${packAge === 0 ? 'today' : `${packAge} day${packAge === 1 ? '' : 's'} ago`}${lastPack.reference ? ` (${lastPack.reference})` : ''}.`
      : 'No evidence record has been issued yet. Create one for the latest period.',
  });

  // 4. Audit trail.
  items.push({
    key: 'audit',
    title: 'Audit trail of every change, export and sign-in',
    status: auditEvents > 0 ? 'met' : 'attention',
    detail:
      auditEvents > 0
        ? `${auditEvents.toLocaleString('en-AU')} events recorded, exportable as CSV.`
        : 'No audit events recorded yet.',
  });

  // 5. Retention.
  const heldDays = oldestRecordTs ? daysBetween(Date.parse(oldestRecordTs), now) : 0;
  const retentionDays = RETENTION_YEARS * 365;
  items.push({
    key: 'retention',
    title: `Records held for ${RETENTION_YEARS} years`,
    status: heldDays >= retentionDays ? 'met' : 'attention',
    detail: oldestRecordTs
      ? `Oldest record held is from ${String(oldestRecordTs).slice(0, 10)} (${heldDays.toLocaleString('en-AU')} days). Keep records for at least ${RETENTION_YEARS} years; older history from previous systems needs to be imported or kept alongside.`
      : 'No records held yet.',
  });

  // 6–7. Maintenance, when the module is in use.
  if (maintenance) {
    items.push({
      key: 'defects',
      title: 'Defects closed out on time',
      status:
        maintenance.overdueWorkOrders > 0 || maintenance.outOfService > 0 ? 'attention' : 'met',
      detail:
        maintenance.overdueWorkOrders > 0 || maintenance.outOfService > 0
          ? `${maintenance.overdueWorkOrders} work order${maintenance.overdueWorkOrders === 1 ? '' : 's'} past due; ${maintenance.outOfService} vehicle${maintenance.outOfService === 1 ? '' : 's'} off the road.`
          : 'No overdue work orders and no vehicles off the road.',
    });
    const inspected = maintenance.inspectedVehicles24h;
    items.push({
      key: 'inspections',
      title: 'Pre-start inspections recorded',
      status: vehicles.length && inspected >= vehicles.length ? 'met' : 'attention',
      detail: `${inspected} of ${vehicles.length} vehicles inspected in the last 24 hours.`,
    });
  }

  // 8. Honest gap.
  items.push({
    key: 'fatigue',
    title: 'Driver work and rest hours',
    status: 'not_covered',
    detail:
      'Fleet Shield does not capture work and rest hours or electronic work diary records yet. Keep those records alongside this account for a Chain of Responsibility audit.',
  });

  const counts = { met: 0, attention: 0, not_covered: 0 };
  for (const i of items) counts[i.status] += 1;
  return { items, counts };
}

module.exports = {
  EVENT_INFO,
  CATEGORY_LABELS,
  REGISTER_TYPES,
  EVIDENCE_FRESH_DAYS,
  WINDOW_DAYS,
  RETENTION_YEARS,
  eventInfo,
  labelAuditRow,
  parseEvidencePackDetail,
  buildRegister,
  buildChecklist,
};
