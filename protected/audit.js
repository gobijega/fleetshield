// Compliance & audit page: audit readiness, incident packs, the evidence
// register and the audit trail. Data comes from /api/compliance-audit and
// /api/compliance-audit/trail (see lib/compliance-audit.js). Uses app.js's
// authedFetch, escapeHtml, plateBadge and state.
/* global state, escapeHtml, plateBadge */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const MAX_INCIDENT_DAYS = 7;
  const STATUS = {
    met: { text: 'Met', cls: 'good' },
    attention: { text: 'Needs attention', cls: 'medium' },
    not_covered: { text: 'Not covered', cls: 'info' },
  };
  let trail = [];
  let trailLimit = 200;
  let categories = {};
  let wired = false;

  const fmtStamp = (iso) =>
    iso
      ? new Date(iso).toLocaleString('en-AU', {
          day: 'numeric',
          month: 'short',
          year: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        })
      : '—';
  const fmtDay = (d) =>
    new Date(`${d}T12:00:00Z`).toLocaleDateString('en-AU', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC',
    });
  const localDate = (ms) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };

  function vehicleName(idOrPlate) {
    const v = state.vehicles.get(idOrPlate);
    return v ? plateBadge(v) : escapeHtml(idOrPlate || '—');
  }

  function renderSummary(d) {
    $('caSimNote').hidden = !d.simulated;
    const covered = d.vehicles.filter((v) => v.records > 0).length;
    const c = d.checklist.counts;
    const card = (value, label) =>
      `<div class="card"><div class="value">${value}</div><div class="label">${escapeHtml(label)}</div></div>`;
    $('caCards').innerHTML =
      card(
        `${c.met}<span class="ca-of"> / ${d.checklist.items.length}</span>`,
        'Readiness checks met'
      ) +
      card(
        `${covered}<span class="ca-of"> / ${d.vehicles.length}</span>`,
        `Vehicles with records · ${d.windowDays} days`
      ) +
      card(d.findings, `Data-check findings · ${d.windowDays} days`) +
      card(d.register.filter((r) => r.type === 'evidence_pack').length, 'Evidence records issued');

    $('caChecklist').innerHTML = d.checklist.items
      .map((i) => {
        const s = STATUS[i.status] || STATUS.not_covered;
        return `<li class="ca-item ca-item--${i.status}">
          <span class="sev sev-${s.cls}">${s.text}</span>
          <div><div class="ca-item-title">${escapeHtml(i.title)}</div><div class="hint">${escapeHtml(i.detail)}</div></div>
        </li>`;
      })
      .join('');

    $('caRegister').innerHTML = d.register.length
      ? d.register
          .map((r) => {
            const covers =
              r.type === 'evidence_pack'
                ? r.scope === 'Whole fleet' || !r.scope
                  ? 'Whole fleet'
                  : vehicleName(r.scope)
                : r.type === 'evidence_export'
                  ? escapeHtml(r.scope || '—')
                  : 'Audit log';
            const period = r.period
              ? `${fmtDay(r.period.from)} – ${fmtDay(r.period.to)}`
              : r.hours
                ? `Last ${r.hours} h`
                : '—';
            const ref =
              r.type === 'evidence_pack' && r.period
                ? `<a class="as-link" href="/evidence-pack.html?${new URLSearchParams({
                    vehicle: r.scope === 'Whole fleet' ? 'all' : r.scope,
                    from: r.period.from,
                    to: r.period.to,
                  })}" target="_blank" rel="noopener">${escapeHtml(r.reference || 'Open')}</a>`
                : escapeHtml(r.reference || '—');
            return `<tr>
              <td>${fmtStamp(r.ts)}</td>
              <td>${escapeHtml(r.label)}</td>
              <td>${ref}</td>
              <td>${covers}</td>
              <td>${period}</td>
              <td>${r.findings == null ? '—' : r.findings}</td>
              <td>${r.fingerprint ? `<code class="ca-hash" title="${escapeHtml(r.fingerprint)}">${escapeHtml(r.fingerprint.slice(0, 12))}…</code>` : '—'}</td>
              <td>${escapeHtml(r.username || '—')}</td>
            </tr>`;
          })
          .join('')
      : '<tr><td colspan="8" class="hint">Nothing issued yet. Create an evidence record to start the register.</td></tr>';
  }

  function renderTrail() {
    const cat = $('caCategory').value;
    const q = $('caSearch').value.trim().toLowerCase();
    const rows = trail.filter(
      (e) =>
        (!cat || e.category === cat) &&
        (!q || `${e.label} ${e.username} ${e.detail}`.toLowerCase().includes(q))
    );
    $('caTrail').innerHTML = rows.length
      ? rows
          .map(
            (e) => `<tr${e.success ? '' : ' class="ca-failed"'}>
              <td>${fmtStamp(e.ts)}</td>
              <td>${escapeHtml(e.label)}${e.success ? '' : ' <span class="sev sev-high">Failed</span>'}</td>
              <td>${escapeHtml(e.username || '—')}</td>
              <td class="ca-detail">${escapeHtml(e.detail)}</td>
            </tr>`
          )
          .join('')
      : '<tr><td colspan="4" class="hint">No events match.</td></tr>';
    $('caMore').hidden = trail.length < trailLimit || trailLimit >= 1000;
  }

  async function loadTrail() {
    try {
      const res = await authedFetch(`/api/compliance-audit/trail?limit=${trailLimit}`);
      if (!res.ok) throw new Error('failed');
      const d = await res.json();
      trail = d.events;
      if (!Object.keys(categories).length) {
        categories = d.categories;
        $('caCategory').insertAdjacentHTML(
          'beforeend',
          Object.entries(categories)
            .map(([k, v]) => `<option value="${escapeHtml(k)}">${escapeHtml(v)}</option>`)
            .join('')
        );
      }
      renderTrail();
    } catch {
      $('caTrail').innerHTML =
        '<tr><td colspan="4" class="hint error">Could not load the audit trail.</td></tr>';
    }
  }

  async function fillVehicles() {
    const sel = $('caVehicle');
    const current = sel.value;
    // Opened straight to #audit, the live feed may not have delivered the
    // fleet yet, so fall back to the vehicles API.
    let vehicles = Array.from(state.vehicles.values());
    if (!vehicles.length) {
      try {
        const res = await authedFetch('/api/vehicles');
        if (res.ok) vehicles = await res.json();
      } catch {
        /* the form still opens the whole-fleet record */
      }
    }
    const list = vehicles.sort((a, b) =>
      String(a.plate || a.label).localeCompare(String(b.plate || b.label))
    );
    sel.innerHTML = list
      .map(
        (v) =>
          `<option value="${escapeHtml(v.id)}">${escapeHtml(v.plate ? `${v.plate} · ${v.label}` : v.label)}</option>`
      )
      .join('');
    if (current) sel.value = current;
    if (!$('caFrom').value) {
      $('caTo').value = localDate(Date.now());
      $('caFrom').value = localDate(Date.now() - 86400000);
    }
  }

  function wire() {
    if (wired) return;
    wired = true;
    $('caCategory').addEventListener('change', renderTrail);
    $('caSearch').addEventListener('input', renderTrail);
    $('caMore').addEventListener('click', () => {
      trailLimit = Math.min(trailLimit * 2, 1000);
      loadTrail();
    });
    $('caIncident').addEventListener('submit', (e) => {
      e.preventDefault();
      const from = $('caFrom').value;
      const to = $('caTo').value;
      const span = (Date.parse(to) - Date.parse(from)) / 86400000 + 1;
      const hint = $('caIncidentHint');
      if (!from || !to || span < 1) {
        hint.textContent = 'Choose a start date on or before the end date.';
        hint.classList.add('error');
        return;
      }
      if (span > MAX_INCIDENT_DAYS) {
        hint.textContent = `An incident pack covers up to ${MAX_INCIDENT_DAYS} days. Narrow the dates.`;
        hint.classList.add('error');
        return;
      }
      hint.classList.remove('error');
      const q = new URLSearchParams({ vehicle: $('caVehicle').value, from, to });
      window.open(`/evidence-pack.html?${q}`, '_blank', 'noopener');
      // The register picks the new record up once it has been generated.
      setTimeout(load, 4000);
    });
  }

  async function load() {
    wire();
    fillVehicles();
    loadTrail();
    try {
      const res = await authedFetch('/api/compliance-audit');
      if (!res.ok) throw new Error('failed');
      renderSummary(await res.json());
    } catch {
      $('caChecklist').innerHTML = '<li class="hint error">Could not load audit readiness.</li>';
    }
  }

  window.loadAuditTab = load;
})();
