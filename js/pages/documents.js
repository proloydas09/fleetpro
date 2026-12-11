// =============================================
// FleetPro – Documents Page
// =============================================

function renderDocuments() {
  if (!isFleetAdmin()) return;

  const today = new Date();
  const getStatusColor = (days) => days < 0 ? 'expired' : days <= 30 ? 'expiring' : 'ok';

  const driverUploadGroups = DB.drivers.map(driver => {
    const trips = DB.trips.filter(trip =>
      String(trip.driverId) === String(driver.id) &&
      trip.createdBy === 'driver' &&
      (trip.startOdometerPhoto || trip.endOdometerPhoto)
    );
    const expenses = DB.expenses.filter(expense =>
      String(expense.driverId) === String(driver.id) &&
      expense.submittedBy === 'driver' &&
      expense.hasImage &&
      expense.imageUrl
    );
    const uploadCount = trips.reduce((count, trip) =>
      count + Number(Boolean(trip.startOdometerPhoto)) + Number(Boolean(trip.endOdometerPhoto)), 0
    ) + expenses.length;

    return { driver, trips, expenses, uploadCount };
  });
  const totalDriverUploads = driverUploadGroups.reduce((count, group) => count + group.uploadCount, 0);

  const docRows = [];
  DB.cars.forEach(car => {
    const docs = [
      { name: 'Insurance', expiry: car.insurance.expiry, icon: '🛡️', number: car.insurance.number },
      { name: 'Permit', expiry: car.permit.expiry, icon: '📄', number: car.permit.number },
      { name: 'Pollution (PUC)', expiry: car.pollution.expiry, icon: '🌿', number: '' },
      { name: 'Fitness Certificate (CF)', expiry: car.cf?.expiry, icon: '✅', number: '' },
      { name: 'Tax', expiry: car.tax?.expiry, icon: '💳', number: '' },
      { name: 'RC', expiry: car.rc.expiry, icon: '📋', number: car.rc.number },
    ];
    docs.filter(doc => doc.expiry).forEach(doc => {
      const days = daysUntil(doc.expiry);
      docRows.push({ car, doc, days, status: getStatusColor(days) });
    });
  });

  DB.drivers.forEach(d => {
    const days = daysUntil(d.licenseExpiry);
    docRows.push({
      car: null,
      driver: d,
      doc: { name: 'Driving License', expiry: d.licenseExpiry, icon: '🪪', number: d.license },
      days,
      status: getStatusColor(days)
    });
  });

  // Sort: expired first, then expiring soon, then ok
  docRows.sort((a, b) => a.days - b.days);

  const urgent = docRows.filter(r => r.days < 0 || r.days <= 30);
  const ok = docRows.filter(r => r.days > 30);

  function renderDocRow(r) {
    const st = expiryStatus(r.doc.expiry);
    return `
      <div class="doc-card" style="margin-bottom:8px;">
        <div class="doc-icon">${r.doc.icon}</div>
        <div class="doc-info">
          <div class="doc-name">${r.doc.name}</div>
          <div style="font-size:12px;color:var(--text-muted);margin-bottom:2px;">
            ${r.car ? r.car.plate : r.driver?.name}
            ${r.doc.number ? ` • ${r.doc.number}` : ''}
          </div>
          <div class="doc-exp ${st.cls}">${st.label}</div>
        </div>
        <div>
          ${r.days < 0 ? '<span class="badge badge-rejected">Expired</span>' : r.days <= 30 ? '<span class="badge badge-pending">Renew</span>' : '<span class="badge badge-approved">Valid</span>'}
        </div>
      </div>
    `;
  }

  function renderTripUploads(trip) {
    return `
      <div class="driver-upload-trip">
        <div class="driver-upload-trip-heading">
          <strong>${escapeHtml(trip.from || 'Unknown')} → ${escapeHtml(trip.to || 'Unknown')}</strong>
          <span>${escapeHtml(trip.date || 'Date unavailable')}${trip.time ? ` · ${escapeHtml(trip.time)}` : ''}</span>
        </div>
        <div class="driver-upload-actions">
          ${trip.startOdometerPhoto ? `
            <button type="button" class="btn btn-sm btn-outline"
              data-driver-document="trip" data-record-id="${escapeHtml(String(trip.id))}"
              data-document-field="startOdometerPhoto">Start odometer</button>
          ` : ''}
          ${trip.endOdometerPhoto ? `
            <button type="button" class="btn btn-sm btn-outline"
              data-driver-document="trip" data-record-id="${escapeHtml(String(trip.id))}"
              data-document-field="endOdometerPhoto">End odometer</button>
          ` : ''}
        </div>
      </div>
    `;
  }

  function renderExpenseUpload(expense) {
    return `
      <div class="driver-upload-expense">
        <div>
          <strong>${escapeHtml(expense.category || 'Expense receipt')}</strong>
          <span>${escapeHtml(expense.date || 'Date unavailable')} · ${escapeHtml(expense.description || '')}</span>
        </div>
        <button type="button" class="btn btn-sm btn-outline"
          data-driver-document="expense" data-record-id="${escapeHtml(String(expense.id))}"
          data-document-field="imageUrl">View receipt</button>
      </div>
    `;
  }

  function renderDriverUploadGroup(group) {
    return `
      <details class="driver-document-group">
        <summary>
          <span>${escapeHtml(group.driver.name)}</span>
          <span>${group.uploadCount} file${group.uploadCount === 1 ? '' : 's'}</span>
        </summary>
        <div class="driver-document-group-content">
          ${group.trips.length ? `
            <h3 class="driver-document-subtitle">Trip documents</h3>
            ${group.trips.map(renderTripUploads).join('')}
          ` : ''}
          ${group.expenses.length ? `
            <h3 class="driver-document-subtitle">Expense receipts</h3>
            ${group.expenses.map(renderExpenseUpload).join('')}
          ` : ''}
          ${group.uploadCount === 0
            ? '<p class="driver-document-empty">No Driver uploads yet.</p>'
            : ''}
        </div>
      </details>
    `;
  }

  const html = `
    <div class="page" id="docs-page">
      <div class="section-header">
        <div class="section-title">Driver Uploads (${totalDriverUploads})</div>
      </div>
      <p class="driver-documents-note">
        Trip odometer photos are grouped by Driver and trip. Driver-submitted expense receipts are listed under each Driver.
      </p>
      <div class="driver-document-groups">
        ${driverUploadGroups.map(renderDriverUploadGroup).join('') ||
          '<div class="driver-document-empty">No Drivers are registered.</div>'}
      </div>

      <div class="section-header">
        <div class="section-title">Vehicle &amp; Driver Expiry</div>
      </div>
      <!-- Summary -->
      <div style="display:flex;gap:10px;padding:0 20px 16px;overflow-x:auto;scrollbar-width:none;">
        <div style="flex-shrink:0;background:rgba(239,68,68,0.12);border:1px solid rgba(239,68,68,0.25);border-radius:12px;padding:12px 16px;min-width:100px;">
          <div style="font-size:11px;color:var(--text-muted);margin-bottom:4px;">Expired</div>
          <div style="font-size:20px;font-weight:800;color:var(--accent-red);">${docRows.filter(r=>r.days<0).length}</div>
        </div>
        <div style="flex-shrink:0;background:rgba(245,158,11,0.12);border:1px solid rgba(245,158,11,0.25);border-radius:12px;padding:12px 16px;min-width:100px;">
          <div style="font-size:11px;color:var(--text-muted);margin-bottom:4px;">Expiring (30d)</div>
          <div style="font-size:20px;font-weight:800;color:var(--accent-orange);">${docRows.filter(r=>r.days>=0&&r.days<=30).length}</div>
        </div>
        <div style="flex-shrink:0;background:rgba(16,185,129,0.12);border:1px solid rgba(16,185,129,0.25);border-radius:12px;padding:12px 16px;min-width:100px;">
          <div style="font-size:11px;color:var(--text-muted);margin-bottom:4px;">Valid</div>
          <div style="font-size:20px;font-weight:800;color:var(--accent-green);">${docRows.filter(r=>r.days>30).length}</div>
        </div>
      </div>

      ${urgent.length > 0 ? `
        <div class="section-header">
          <div class="section-title" style="color:var(--accent-red);">🔴 Needs Attention (${urgent.length})</div>
        </div>
        <div style="padding:0 20px;margin-bottom:20px;">
          ${urgent.map(renderDocRow).join('')}
        </div>
      ` : ''}

      <div class="section-header">
        <div class="section-title">✅ All Documents (${ok.length} Valid)</div>
      </div>
      <div style="padding:0 20px 20px;">
        ${ok.map(renderDocRow).join('')}
      </div>
    </div>
  `;

  document.getElementById('page-container').innerHTML = html;
  document.querySelectorAll('[data-driver-document]').forEach(button => {
    button.addEventListener('click', () => showDriverUploadedDocument(
      button.dataset.driverDocument,
      button.dataset.recordId,
      button.dataset.documentField,
    ));
  });
}

function showDriverUploadedDocument(type, recordId, field) {
  if (!isFleetAdmin()) return;

  let source;
  let title;
  if (type === 'trip' && ['startOdometerPhoto', 'endOdometerPhoto'].includes(field)) {
    const trip = DB.trips.find(item =>
      String(item.id) === String(recordId) && item.createdBy === 'driver'
    );
    if (trip) {
      const driver = DB.drivers.find(item => String(item.id) === String(trip.driverId));
      source = trip[field];
      title = `${driver?.name || 'Driver'} · ${trip.from || 'Trip'} to ${trip.to || ''} · ${field === 'startOdometerPhoto' ? 'Start' : 'End'} odometer`;
    }
  } else if (type === 'expense' && field === 'imageUrl') {
    const expense = DB.expenses.find(item =>
      String(item.id) === String(recordId) &&
      item.submittedBy === 'driver' &&
      item.hasImage
    );
    if (expense) {
      const driver = DB.drivers.find(item => String(item.id) === String(expense.driverId));
      source = expense.imageUrl;
      title = `${driver?.name || 'Driver'} · ${expense.category || 'Expense'} receipt`;
    }
  }

  if (!source) {
    showToast('This Driver document is no longer available. Refresh the Documents tab and try again.', 'error');
    return;
  }
  if (!/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(source)) {
    showToast('This Driver document format cannot be previewed.', 'error');
    return;
  }

  viewImage(source, escapeHtml(title));
}
