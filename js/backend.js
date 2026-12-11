// =============================================
// FleetPro – Supabase authentication and sync
// =============================================

let fleetSupabase = null;
let fleetUser = null;
let fleetRole = null;
let fleetDriverId = null;
let fleetOwnerId = null;
let fleetUpdatedAt = null;
let fleetSyncedPayload = null;
let fleetSaveTimer = null;
let fleetSaveInProgress = false;
let fleetSavePending = false;
let fleetTrackingEnabled = false;
let fleetPasswordSetupPending = false;
let fleetAuthMode = 'admin';
let fleetDriverLocations = {};
let fleetLocationWatchId = null;
let fleetLocationPollTimer = null;
let fleetLocationWriteTimer = null;
let fleetLocationWriteInProgress = false;
let fleetPendingLocation = null;
let fleetLastLocationWriteAt = 0;
let fleetLocationMap = null;
let fleetLocationMapElement = null;
let fleetLocationMapHasFit = false;
let fleetLocationTilesFailed = false;
let fleetLocationLoadError = '';
let fleetLocationLiveCount = 0;
let fleetLocationCount = 0;
const fleetLocationMarkers = new Map();
const fleetProxyCache = new WeakMap();

function isBackendConfigured() {
  const config = window.FLEETPRO_SUPABASE_CONFIG;
  return Boolean(config && config.url && config.anonKey && window.supabase?.createClient);
}

function isFleetAdmin() {
  return fleetRole === 'admin';
}

function isFleetDriver() {
  return fleetRole === 'driver';
}

function formatFleetSignInError(error) {
  const message = error instanceof Error
    ? error.message
    : (error?.message || String(error || 'Unknown error'));
  if (/failed to fetch|networkerror|network request failed|load failed/i.test(message)) {
    return 'Could not reach the Supabase project. Check your internet connection and confirm that the Project URL and publishable key in js/backend-config.js belong to an active project.';
  }
  return `Sign-in failed: ${message}`;
}

function getDriverLocation(driverId) {
  return fleetDriverLocations[driverId] || null;
}

function isDriverLocationLive(location) {
  const ageMs = Date.now() - Date.parse(location.recorded_at);
  return Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= 2 * 60 * 1000;
}

function formatDriverLocationTime(location) {
  const recordedAt = new Date(location.recorded_at);
  return Number.isFinite(recordedAt.getTime())
    ? recordedAt.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })
    : 'Time unavailable';
}

function renderDriverLocation(driverId) {
  const location = getDriverLocation(driverId);
  if (!location) {
    return '<span style="font-size:11px;color:var(--text-muted);">Location not shared yet</span>';
  }

  const latitude = Number(location.latitude);
  const longitude = Number(location.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) ||
      latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
    return '<span style="font-size:11px;color:var(--text-muted);">Location data is invalid</span>';
  }

  const isLive = isDriverLocationLive(location);
  const timeLabel = formatDriverLocationTime(location);
  return `
    <span class="driver-location-label ${isLive ? 'live' : 'stale'}">
      ${isLive ? '● Live location' : 'Last known location'}
    </span>
    <span style="display:block;font-size:11px;color:var(--text-muted);margin-top:2px;">${escapeHtml(timeLabel)}</span>
  `;
}

function setDriverLocationMapStatus(message, state = '') {
  const status = document.getElementById('driver-location-map-status');
  if (!status) return;
  status.textContent = message;
  status.dataset.state = state;
}

function updateDriverLocationMapStatus(liveCount, locationCount) {
  if (fleetLocationLoadError) {
    setDriverLocationMapStatus(`Could not load Driver positions: ${fleetLocationLoadError}`, 'error');
  } else if (fleetLocationTilesFailed) {
    setDriverLocationMapStatus('Map tiles could not load. Check your connection and try again.', 'error');
  } else if (locationCount === 0) {
    setDriverLocationMapStatus(
      'Waiting for a Driver to sign in, allow location access, and share their first GPS fix.'
    );
  } else if (liveCount === 0) {
    setDriverLocationMapStatus(
      'No Drivers are currently sharing. Last known positions and timestamps remain on the map.'
    );
  } else {
    setDriverLocationMapStatus(
      `${liveCount} Driver${liveCount === 1 ? '' : 's'} currently sharing. Positions refresh every 30 seconds.`,
      'connected',
    );
  }
}

function clearDriverLocationMap() {
  if (fleetLocationMap) fleetLocationMap.remove();
  fleetLocationMap = null;
  fleetLocationMapElement = null;
  fleetLocationMapHasFit = false;
  fleetLocationTilesFailed = false;
  fleetLocationLiveCount = 0;
  fleetLocationCount = 0;
  fleetLocationMarkers.clear();
}

function renderDriverLocationMap() {
  const mapElement = document.getElementById('driver-location-map');
  if (!isFleetAdmin() || !mapElement) {
    if (fleetLocationMap) clearDriverLocationMap();
    return;
  }

  if (!window.L) {
    setDriverLocationMapStatus('The in-app map could not load. Check your connection and reload the app.', 'error');
    return;
  }

  if (fleetLocationMapElement !== mapElement) {
    if (fleetLocationMap) clearDriverLocationMap();
    fleetLocationMap = window.L.map(mapElement, { scrollWheelZoom: false })
      .setView([20.5937, 78.9629], 5);
    fleetLocationMapElement = mapElement;
    window.L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    })
      .on('tileerror', () => {
        fleetLocationTilesFailed = true;
        updateDriverLocationMapStatus(fleetLocationLiveCount, fleetLocationCount);
      })
      .on('load', () => {
        fleetLocationTilesFailed = false;
        updateDriverLocationMapStatus(fleetLocationLiveCount, fleetLocationCount);
      })
      .addTo(fleetLocationMap);
  }

  const selectedDriverId = mapElement.dataset.driverId;
  const locations = Object.entries(fleetDriverLocations).filter(([driverId, location]) => {
    if (selectedDriverId && driverId !== selectedDriverId) return false;
    const latitude = Number(location.latitude);
    const longitude = Number(location.longitude);
    return Number.isFinite(latitude) && latitude >= -90 && latitude <= 90 &&
      Number.isFinite(longitude) && longitude >= -180 && longitude <= 180;
  });
  const visibleDriverIds = new Set();
  const coordinates = [];
  let liveCount = 0;

  locations.forEach(([driverId, location]) => {
    const latitude = Number(location.latitude);
    const longitude = Number(location.longitude);
    const isLive = isDriverLocationLive(location);
    const driver = DB.drivers.find(item => String(item.id) === driverId);
    const currentTrip = DB.trips.find(trip =>
      trip.status === 'current' && String(trip.driverId) === driverId
    );
    const name = driver?.name || 'Driver';
    const timeLabel = formatDriverLocationTime(location);
    const markerIcon = window.L.divIcon({
      className: '',
      html: `<span class="driver-map-marker ${isLive ? 'live' : 'stale'}" aria-hidden="true"></span>`,
      iconSize: [20, 20],
      iconAnchor: [10, 10],
    });
    const popup = `
      <div class="driver-map-popup">
        <strong>${escapeHtml(name)}</strong>
        <div>${isLive ? 'Live location' : 'Last known location'} · ${escapeHtml(timeLabel)}</div>
        ${currentTrip
          ? `<div class="driver-map-trip">Current trip: ${escapeHtml(currentTrip.from)} → ${escapeHtml(currentTrip.to)}</div>`
          : ''}
      </div>
    `;

    let marker = fleetLocationMarkers.get(driverId);
    if (!marker) {
      marker = window.L.marker([latitude, longitude], { icon: markerIcon, title: name })
        .addTo(fleetLocationMap);
      fleetLocationMarkers.set(driverId, marker);
    } else {
      marker.setLatLng([latitude, longitude]);
      marker.setIcon(markerIcon);
    }
    marker.bindPopup(popup);
    visibleDriverIds.add(driverId);
    coordinates.push([latitude, longitude]);
    if (isLive) liveCount++;
  });

  fleetLocationMarkers.forEach((marker, driverId) => {
    if (!visibleDriverIds.has(driverId)) {
      fleetLocationMap.removeLayer(marker);
      fleetLocationMarkers.delete(driverId);
    }
  });

  if (selectedDriverId && coordinates.length > 0) {
    if (!fleetLocationMapHasFit || !fleetLocationMap.getBounds().contains(coordinates[0])) {
      fleetLocationMap.setView(
        coordinates[0],
        fleetLocationMapHasFit ? Math.max(fleetLocationMap.getZoom(), 13) : 13,
      );
    }
    fleetLocationMapHasFit = true;
  } else if (!fleetLocationMapHasFit && coordinates.length > 0) {
    if (coordinates.length === 1) {
      fleetLocationMap.setView(coordinates[0], 13);
    } else {
      fleetLocationMap.fitBounds(coordinates, { padding: [28, 28], maxZoom: 12 });
    }
    fleetLocationMapHasFit = true;
  } else if (coordinates.length === 0) {
    fleetLocationMapHasFit = false;
  }

  fleetLocationLiveCount = liveCount;
  fleetLocationCount = locations.length;
  updateDriverLocationMapStatus(liveCount, locations.length);
  requestAnimationFrame(() => {
    if (fleetLocationMap && mapElement.isConnected) fleetLocationMap.invalidateSize();
  });
}

function stopDriverLocationTracking() {
  if (fleetLocationWatchId !== null && navigator.geolocation) {
    navigator.geolocation.clearWatch(fleetLocationWatchId);
  }
  fleetLocationWatchId = null;
  clearTimeout(fleetLocationWriteTimer);
  fleetLocationWriteTimer = null;
  fleetLocationWriteInProgress = false;
  fleetPendingLocation = null;
  fleetLastLocationWriteAt = 0;
}

function stopDriverLocationPolling() {
  clearInterval(fleetLocationPollTimer);
  fleetLocationPollTimer = null;
}

async function refreshDriverLocations() {
  if (!isFleetAdmin() || !fleetSupabase || !fleetOwnerId) return;
  const { data, error } = await fleetSupabase
    .from('driver_locations')
    .select('driver_id, latitude, longitude, accuracy, recorded_at')
    .eq('owner_id', fleetOwnerId);
  if (error) {
    fleetLocationLoadError = error.message;
    renderDriverLocationMap();
    throw error;
  }

  fleetLocationLoadError = '';
  fleetDriverLocations = (data || []).reduce((locations, location) => {
    locations[location.driver_id] = location;
    return locations;
  }, {});
  document.querySelectorAll('[data-driver-location]').forEach(element => {
    element.innerHTML = renderDriverLocation(element.dataset.driverLocation);
  });
  renderDriverLocationMap();
}

function startDriverLocationPolling() {
  stopDriverLocationPolling();
  refreshDriverLocations().catch(error => {
    setConnectionStatus(`Could not load Driver locations: ${error.message}`, 'warning');
  });
  fleetLocationPollTimer = setInterval(() => {
    refreshDriverLocations().catch(error => {
      setConnectionStatus(`Could not refresh Driver locations: ${error.message}`, 'warning');
    });
  }, 30000);
}

function queueDriverLocation(position) {
  fleetPendingLocation = {
    latitude: position.coords.latitude,
    longitude: position.coords.longitude,
    accuracy: position.coords.accuracy,
    recorded_at: new Date(position.timestamp || Date.now()).toISOString(),
  };
  clearTimeout(fleetLocationWriteTimer);
  const delay = Math.max(0, 15000 - (Date.now() - fleetLastLocationWriteAt));
  fleetLocationWriteTimer = setTimeout(() => {
    flushDriverLocation().catch(error => {
      setConnectionStatus(`Could not share Driver location: ${error.message}`, 'warning');
    });
  }, delay);
}

async function flushDriverLocation() {
  if (fleetLocationWriteInProgress || !fleetPendingLocation || !isFleetDriver() ||
      !fleetSupabase || !fleetUser || !fleetOwnerId || !fleetDriverId) return;

  const location = fleetPendingLocation;
  fleetPendingLocation = null;
  fleetLocationWriteInProgress = true;
  try {
    const { error } = await fleetSupabase.rpc('driver_update_location', {
      p_latitude: location.latitude,
      p_longitude: location.longitude,
      p_accuracy: location.accuracy,
      p_recorded_at: location.recorded_at,
    });
    if (error) throw error;
    fleetLastLocationWriteAt = Date.now();
    setConnectionStatus('Location sharing is on while you are signed in.', 'connected');
  } finally {
    fleetLocationWriteInProgress = false;
    if (fleetPendingLocation) queueDriverLocation({ coords: fleetPendingLocation, timestamp: Date.now() });
  }
}

function startDriverLocationTracking() {
  stopDriverLocationTracking();
  if (!navigator.geolocation) {
    setConnectionStatus('Location is unavailable in this browser. Enable a supported browser to share your location.', 'warning');
    showToast('This browser does not support location sharing.', 'error');
    return;
  }

  fleetLocationWatchId = navigator.geolocation.watchPosition(
    queueDriverLocation,
    error => {
      const message = error.code === error.PERMISSION_DENIED
        ? 'Location permission is off. Allow location access in browser settings to share your position with the Admin.'
        : error.code === error.POSITION_UNAVAILABLE
          ? 'Your current location is unavailable. Check device location settings and try again.'
          : 'Could not get your location. Check your connection and device location settings.';
      setConnectionStatus(message, 'warning');
      showToast(message, 'error');
    },
    { enableHighAccuracy: true, maximumAge: 10000, timeout: 20000 }
  );
}

function initializeFleetBackend() {
  if (!isBackendConfigured()) return false;
  const { url, anonKey } = window.FLEETPRO_SUPABASE_CONFIG;
  fleetSupabase = window.supabase.createClient(url, anonKey);
  return true;
}

function setConnectionStatus(message, state = '') {
  const status = document.getElementById('connection-status');
  if (!status) return;
  status.textContent = message;
  status.dataset.state = state;
  if (state === 'error') {
    const retryButton = document.createElement('button');
    retryButton.type = 'button';
    retryButton.className = 'connection-retry';
    retryButton.textContent = 'Retry save';
    retryButton.addEventListener('click', retryFleetSave);
    status.append(' ', retryButton);
  }
}

function showAuthScreen(message = '') {
  document.getElementById('main-app').classList.add('hidden');
  document.getElementById('subscription-screen').classList.add('hidden');
  document.getElementById('auth-screen').classList.remove('hidden');
  document.getElementById('auth-login-form').classList.remove('hidden');
  document.getElementById('auth-driver-form').classList.add('hidden');
  document.getElementById('auth-signup-form').classList.add('hidden');
  document.getElementById('auth-password-form').classList.add('hidden');
  document.getElementById('auth-mode-toggle').classList.remove('hidden');
  resetDriverSignInForm();
  setFleetAuthMode(fleetAuthMode);
  setAuthMessage(fleetAuthMode === 'admin' ? message : '');
  setDriverAuthMessage(fleetAuthMode === 'driver' ? message : '');
  setPasswordMessage('');
}

function showOwnerSignup() {
  document.getElementById('main-app').classList.add('hidden');
  document.getElementById('auth-login-form').classList.add('hidden');
  document.getElementById('auth-driver-form').classList.add('hidden');
  document.getElementById('auth-password-form').classList.add('hidden');
  document.getElementById('auth-mode-toggle').classList.add('hidden');
  document.getElementById('auth-signup-form').classList.remove('hidden');
  setSignupMessage('');
}

function setSignupMessage(message, isError = false) {
  const element = document.getElementById('auth-signup-message');
  if (!element) return;
  element.textContent = message;
  element.classList.toggle('error', isError);
}

function setSubscriptionMessage(message, isError = false) {
  const element = document.getElementById('subscription-message');
  if (!element) return;
  element.textContent = message;
  element.classList.toggle('error', isError);
}

function showSubscriptionScreen(subscription) {
  document.getElementById('main-app').classList.add('hidden');
  document.getElementById('auth-screen').classList.add('hidden');
  document.getElementById('subscription-screen').classList.remove('hidden');
  const status = document.getElementById('subscription-status');
  const details = document.getElementById('subscription-details');
  const checkout = document.getElementById('subscription-checkout');
  const intervalSelect = document.getElementById('subscription-interval');
  const config = window.FLEETPRO_SUBSCRIPTION_CONFIG || {};
  const isPriceConfigured = value => Number.isSafeInteger(value) && value > 0;
  const formatPrice = (value, period) => isPriceConfigured(value)
    ? `${new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: config.currency || 'INR',
    }).format(value / 100)} / ${period}`
    : 'Price to be configured';
  intervalSelect.options[0].textContent = `Monthly — ${formatPrice(config.monthlyPricePaise, 'month')}`;
  intervalSelect.options[1].textContent = `Annual — ${formatPrice(config.annualPricePaise, 'year')}`;

  if (isFleetDriver()) {
    status.textContent = 'Your fleet subscription is inactive';
    details.textContent = 'Please contact your fleet owner to renew the business subscription.';
    intervalSelect.closest('.form-group').classList.add('hidden');
    checkout.classList.add('hidden');
    document.getElementById('subscription-message').classList.add('hidden');
    return;
  }

  intervalSelect.closest('.form-group').classList.remove('hidden');
  checkout.classList.remove('hidden');
  document.getElementById('subscription-message').classList.remove('hidden');
  if (subscription.status === 'trialing') {
    status.textContent = 'Your 14-day free trial has ended';
    const trialEndsAt = Date.parse(subscription.trial_ends_at);
    const trialEndLabel = Number.isFinite(trialEndsAt)
      ? new Date(trialEndsAt).toLocaleDateString('en-IN')
      : 'an earlier date';
    details.textContent = `Your trial ended ${trialEndLabel}. Subscribe to restore access to your business workspace.`;
  } else if (subscription.status === 'pending' && subscription.plan_interval) {
    intervalSelect.value = subscription.plan_interval;
    status.textContent = 'Your subscription payment is pending';
    details.textContent = `Continue the existing ${subscription.plan_interval} Razorpay checkout, then refresh this page after payment.`;
  } else {
    status.textContent = 'A subscription is required to access this fleet';
    details.textContent = 'Your fleet data remains private. Subscribe to restore access to your business workspace.';
  }

  checkout.disabled = !isPriceConfigured(config.monthlyPricePaise) ||
    !isPriceConfigured(config.annualPricePaise);
  setSubscriptionMessage(
    checkout.disabled
      ? 'Subscription pricing is not configured yet. Contact the FleetPro administrator.'
      : ''
  );
}

function showPasswordSetupScreen(message = '') {
  document.getElementById('main-app').classList.add('hidden');
  document.getElementById('subscription-screen').classList.add('hidden');
  document.getElementById('auth-screen').classList.remove('hidden');
  document.getElementById('auth-mode-toggle').classList.add('hidden');
  document.getElementById('auth-login-form').classList.add('hidden');
  document.getElementById('auth-driver-form').classList.add('hidden');
  document.getElementById('auth-signup-form').classList.add('hidden');
  document.getElementById('auth-password-form').classList.remove('hidden');
  setPasswordMessage(message);
}

function setFleetAuthMode(mode) {
  if (!['admin', 'driver'].includes(mode)) return;
  if (fleetAuthMode !== mode) resetDriverSignInForm();
  fleetAuthMode = mode;
  const passwordForm = document.getElementById('auth-password-form');
  if (!passwordForm || !passwordForm.classList.contains('hidden')) return;

  const isDriver = mode === 'driver';
  document.getElementById('auth-login-form').classList.toggle('hidden', isDriver);
  document.getElementById('auth-driver-form').classList.toggle('hidden', !isDriver);
  document.getElementById('auth-mode-admin').classList.toggle('active', !isDriver);
  document.getElementById('auth-mode-admin').setAttribute('aria-selected', String(!isDriver));
  document.getElementById('auth-mode-driver').classList.toggle('active', isDriver);
  document.getElementById('auth-mode-driver').setAttribute('aria-selected', String(isDriver));
  setAuthMessage('');
  setDriverAuthMessage('');
}

function toggleAuthPasswordVisibility(inputId, button) {
  const input = document.getElementById(inputId);
  if (!input || !button) return;
  const showPassword = input.type === 'password';
  input.type = showPassword ? 'text' : 'password';
  button.classList.toggle('is-visible', showPassword);
  button.setAttribute('aria-label', showPassword ? 'Hide password' : 'Show password');
}

function resetDriverSignInForm() {
  const phoneInput = document.getElementById('auth-driver-phone');
  const passwordInput = document.getElementById('auth-driver-password');
  if (phoneInput) phoneInput.disabled = false;
  if (passwordInput) passwordInput.value = '';
}

function setAuthMessage(message, isError = false) {
  const element = document.getElementById('auth-message');
  if (!element) return;
  element.textContent = message;
  element.classList.toggle('error', isError);
}

function setDriverAuthMessage(message, isError = false) {
  const element = document.getElementById('auth-driver-message');
  if (!element) return;
  element.textContent = message;
  element.classList.toggle('error', isError);
}

function setPasswordMessage(message, isError = false) {
  const element = document.getElementById('auth-password-message');
  if (!element) return;
  element.textContent = message;
  element.classList.toggle('error', isError);
}

function showFleetApp() {
  document.getElementById('auth-screen').classList.add('hidden');
  document.getElementById('subscription-screen').classList.add('hidden');
  document.getElementById('main-app').classList.remove('hidden');
  document.getElementById('owner-initials').textContent = DB.owner.initials;
  updateNavigationForRole();
  updateNotifBadge();
  showPage(isFleetDriver() ? 'trips' : 'dashboard');
}

function isValidFleetPayload(payload) {
  return payload &&
    typeof payload === 'object' &&
    payload.owner &&
    Array.isArray(payload.cars) &&
    Array.isArray(payload.drivers) &&
    Array.isArray(payload.trips) &&
    Array.isArray(payload.expenses) &&
    Array.isArray(payload.maintenance) &&
    Array.isArray(payload.notifications) &&
    Array.isArray(payload.monthlyData);
}

function replaceFleetData(payload) {
  if (!isValidFleetPayload(payload)) {
    throw new Error('The saved fleet data is incomplete or invalid. Your data was not changed.');
  }
  Object.keys(payload).forEach(key => {
    DB[key] = payload[key];
  });
}

function observeFleetValue(value) {
  if (!value || typeof value !== 'object') return value;
  const cachedProxy = fleetProxyCache.get(value);
  if (cachedProxy) return cachedProxy;

  Object.keys(value).forEach(key => {
    value[key] = observeFleetValue(value[key]);
  });

  const proxy = new Proxy(value, {
    set(target, property, nextValue) {
      const observedValue = observeFleetValue(nextValue);
      if (Object.is(target[property], observedValue)) return true;
      Reflect.set(target, property, observedValue);
      if (fleetTrackingEnabled) scheduleFleetSave();
      return true;
    },
    deleteProperty(target, property) {
      if (!Reflect.has(target, property)) return true;
      Reflect.deleteProperty(target, property);
      if (fleetTrackingEnabled) scheduleFleetSave();
      return true;
    },
  });

  fleetProxyCache.set(value, proxy);
  fleetProxyCache.set(proxy, proxy);
  return proxy;
}

function enableFleetTracking() {
  Object.keys(DB).forEach(key => {
    DB[key] = observeFleetValue(DB[key]);
  });
  fleetTrackingEnabled = true;
}

function createEmptyFleetData(user) {
  const metadata = user.user_metadata || {};
  const ownerName = typeof metadata.full_name === 'string' && metadata.full_name.trim()
    ? metadata.full_name.trim()
    : 'Fleet Owner';
  const businessName = typeof metadata.business_name === 'string' && metadata.business_name.trim()
    ? metadata.business_name.trim()
    : 'My Fleet';
  const today = new Date();
  const monthlyData = Array.from({ length: 6 }, (_, index) => {
    const month = new Date(today.getFullYear(), today.getMonth() - 5 + index, 1);
    return {
      month: month.toLocaleDateString('en-IN', { month: 'short' }),
      earnings: 0,
      expenses: 0,
    };
  });

  return {
    owner: {
      name: ownerName,
      business: businessName,
      phone: 'Not provided',
      email: user.email || '',
      city: 'Not provided',
      gstin: '',
      initials: getInitials(ownerName),
      memberSince: String(today.getFullYear()),
    },
    cars: [],
    drivers: [],
    trips: [],
    expenses: [],
    maintenance: [],
    notifications: [],
    monthlyData,
  };
}

async function loadFleetData(userId) {
  const { data, error } = await fleetSupabase
    .from('fleet_data')
    .select('payload, updated_at')
    .eq('owner_id', userId)
    .maybeSingle();

  if (error) throw error;

  if (data) {
    replaceFleetData(data.payload);
    fleetUpdatedAt = data.updated_at;
  } else {
    replaceFleetData(createEmptyFleetData(fleetUser));
    const { data: inserted, error: insertError } = await fleetSupabase
      .from('fleet_data')
      .insert({ owner_id: userId, payload: JSON.parse(JSON.stringify(DB)) })
      .select('payload, updated_at')
      .single();
    if (insertError) throw insertError;
    fleetUpdatedAt = inserted.updated_at;
  }

  fleetSyncedPayload = JSON.parse(JSON.stringify(DB));
  enableFleetTracking();
}

async function loadDriverFleetData() {
  const { data, error } = await fleetSupabase.rpc('driver_fleet_context');
  if (error) throw error;
  replaceFleetData(data);
}

async function startFleetSession(user) {
  stopDriverLocationTracking();
  stopDriverLocationPolling();
  fleetUser = user;
  fleetOwnerId = null;
  fleetDriverLocations = {};
  setAuthMessage('');
  try {
    const { data: access, error } = await fleetSupabase
      .from('fleet_access')
      .select('owner_id, role, driver_id')
      .eq('user_id', user.id)
      .maybeSingle();
    if (error) throw error;
    if (!access || !['admin', 'driver'].includes(access.role)) {
      throw new Error('This account has no FleetPro role. Ask the administrator to configure access.');
    }

    fleetRole = access.role;
    fleetDriverId = access.role === 'driver' ? access.driver_id : null;
    fleetOwnerId = access.owner_id;
    const { data: subscription, error: subscriptionError } = await fleetSupabase
      .from('owner_subscriptions')
      .select('status, plan_interval, trial_ends_at, current_period_end')
      .eq('owner_id', fleetOwnerId)
      .maybeSingle();
    if (subscriptionError) throw subscriptionError;
    const { data: hasEntitlement, error: entitlementError } = await fleetSupabase.rpc(
      'fleet_subscription_allows_access',
      { p_owner_id: fleetOwnerId },
    );
    if (entitlementError) throw entitlementError;
    if (!subscription || !hasEntitlement) {
      showSubscriptionScreen(subscription || { status: 'incomplete' });
      return;
    }

    if (isFleetAdmin()) {
      if (access.owner_id !== user.id || access.driver_id) {
        throw new Error('The administrator account is not linked to its own fleet.');
      }
      await loadFleetData(user.id);
      setConnectionStatus('Connected — changes sync to your private account.', 'connected');
      startDriverLocationPolling();
    } else {
      if (!fleetDriverId || access.owner_id === user.id) {
        throw new Error('This driver account is not linked to a fleet driver record.');
      }
      await loadDriverFleetData();
      setConnectionStatus('Driver account — only your assigned car, trips, and expenses are available.', 'connected');
    }
    showFleetApp();
    if (isFleetDriver()) startDriverLocationTracking();
  } catch (error) {
    fleetUser = null;
    fleetRole = null;
    fleetDriverId = null;
    fleetOwnerId = null;
    stopDriverLocationTracking();
    stopDriverLocationPolling();
    const message = `Could not load FleetPro access: ${error.message}`;
    try {
      const { error: signOutError } = await fleetSupabase.auth.signOut();
      if (signOutError) throw signOutError;
    } catch (signOutError) {
      showAuthScreen(`${message} Sign out failed: ${signOutError.message}`);
      return;
    }
    showAuthScreen(message);
  }
}

async function signIn(event) {
  event.preventDefault();
  const button = document.getElementById('auth-submit');
  const email = document.getElementById('auth-email').value.trim();
  const password = document.getElementById('auth-password').value;
  button.disabled = true;
  setAuthMessage('Signing in…');

  try {
    const { data, error } = await fleetSupabase.auth.signInWithPassword({ email, password });
    if (error) {
      setAuthMessage(error.message, true);
      return;
    }

    await startFleetSession(data.user);
  } catch (error) {
    setAuthMessage(formatFleetSignInError(error), true);
  } finally {
    button.disabled = false;
  }
}

async function signUpOwner(event) {
  event.preventDefault();
  const button = document.getElementById('auth-signup-submit');
  const name = document.getElementById('auth-signup-name').value.trim();
  const business = document.getElementById('auth-signup-business').value.trim();
  const email = document.getElementById('auth-signup-email').value.trim();
  const password = document.getElementById('auth-signup-password').value;
  const confirmation = document.getElementById('auth-signup-confirm-password').value;
  if (!name || !business) {
    setSignupMessage('Enter your name and business name.', true);
    return;
  }
  if (password !== confirmation) {
    setSignupMessage('Passwords do not match.', true);
    document.getElementById('auth-signup-confirm-password').focus();
    return;
  }
  button.disabled = true;
  setSignupMessage('Creating your business account…');

  try {
    const { data, error } = await fleetSupabase.auth.signUp({
      email,
      password,
      options: {
        data: {
          fleetpro_account_type: 'owner',
          full_name: name,
          business_name: business,
        },
        emailRedirectTo: window.location.origin + window.location.pathname,
      },
    });
    if (error) throw error;
    if (data.session && data.user) {
      await startFleetSession(data.user);
    } else {
      setSignupMessage('Account created. Check your email to confirm your address, then sign in.');
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Account creation failed.';
    if (/signups? (?:are )?not allowed|signups? (?:are )?disabled/i.test(message)) {
      setSignupMessage(
        'Owner sign-up is disabled in this Supabase project. Enable “Allow new users to sign up” under Authentication → Settings, then try again.',
        true,
      );
    } else {
      setSignupMessage(`Could not create your account: ${message}`, true);
    }
  } finally {
    button.disabled = false;
  }
}

async function startSubscriptionCheckout() {
  const button = document.getElementById('subscription-checkout');
  const interval = document.getElementById('subscription-interval').value;
  button.disabled = true;
  setSubscriptionMessage('Preparing secure Razorpay checkout…');
  try {
    const { data, error } = await fleetSupabase.functions.invoke('create-subscription', {
      body: { interval },
    });
    if (error) throw error;
    if (!data || typeof data.checkoutUrl !== 'string' ||
        !data.checkoutUrl.startsWith('https://')) {
      throw new Error(data?.error || 'The payment provider did not return a valid checkout link.');
    }
    window.location.assign(data.checkoutUrl);
  } catch (error) {
    setSubscriptionMessage(`Could not start checkout: ${error.message}`, true);
    button.disabled = false;
  }
}

async function refreshFleetSubscription() {
  if (!fleetUser) {
    setSubscriptionMessage('Your sign-in session has expired. Sign in again.', true);
    return;
  }
  setSubscriptionMessage('Checking subscription status…');
  await startFleetSession(fleetUser);
}

function normalizeFleetPhone(value) {
  const phone = value.trim();
  const digits = phone.replace(/\D/g, '');
  if (phone.startsWith('+')) {
    return /^\+[1-9]\d{7,14}$/.test(`+${digits}`) ? `+${digits}` : '';
  }
  if (/^\d{10}$/.test(digits)) return `+91${digits}`;
  if (/^0\d{10}$/.test(digits)) return `+91${digits.slice(1)}`;
  if (/^91\d{10}$/.test(digits)) return `+${digits}`;
  return '';
}

function driverLoginEmail(phone) {
  return `driver-${phone.replace(/\D/g, '')}@login.fleetpro.invalid`;
}

async function signInDriver(event) {
  event.preventDefault();
  const phone = normalizeFleetPhone(document.getElementById('auth-driver-phone').value);
  if (!phone) {
    setDriverAuthMessage('Enter a valid phone number. Indian numbers can use 10 digits or the +91 country code.', true);
    return;
  }

  const password = document.getElementById('auth-driver-password').value;
  const button = document.getElementById('auth-driver-submit');
  button.disabled = true;
  setDriverAuthMessage('Signing in…');
  try {
    const { data, error } = await fleetSupabase.auth.signInWithPassword({
      email: driverLoginEmail(phone),
      password,
    });
    if (error) throw error;
    if (!data.user) throw new Error('Sign-in succeeded but no account was returned.');
    await startFleetSession(data.user);
  } catch (error) {
    setDriverAuthMessage(formatFleetSignInError(error), true);
  } finally {
    button.disabled = false;
  }
}

async function sendPasswordRecovery() {
  const emailInput = document.getElementById('auth-email');
  const email = emailInput.value.trim();
  if (!emailInput.checkValidity()) {
    emailInput.reportValidity();
    return;
  }

  const button = document.querySelector('.auth-link');
  button.disabled = true;
  setAuthMessage('Sending password setup link…');

  try {
    const { error } = await fleetSupabase.auth.resetPasswordForEmail(email, {
      redirectTo: window.location.origin + window.location.pathname,
    });
    if (error) {
      setAuthMessage(`Could not send password setup link: ${error.message}`, true);
      return;
    }

    setAuthMessage('If that email belongs to an account, a password setup link has been sent.');
  } catch (error) {
    setAuthMessage(`Could not send password setup link: ${error.message}`, true);
  } finally {
    button.disabled = false;
  }
}

async function setFleetPassword(event) {
  event.preventDefault();
  const password = document.getElementById('auth-new-password').value;
  const confirmation = document.getElementById('auth-confirm-password').value;
  if (password !== confirmation) {
    setPasswordMessage('The passwords do not match.', true);
    return;
  }

  const button = document.getElementById('auth-password-submit');
  button.disabled = true;
  setPasswordMessage('Saving password…');

  try {
    const { data, error } = await fleetSupabase.auth.updateUser({ password });
    if (error) {
      setPasswordMessage(`Could not save password: ${error.message}`, true);
      return;
    }
    if (!data.user) {
      setPasswordMessage('Password update returned no account. Request a new setup link and try again.', true);
      return;
    }

    fleetPasswordSetupPending = false;
    window.history.replaceState(null, document.title, window.location.pathname);
    await startFleetSession(data.user);
  } catch (error) {
    setPasswordMessage(`Could not save password: ${error.message}`, true);
  } finally {
    button.disabled = false;
  }
}

async function signOutFleet() {
  try {
    await flushFleetSave();
    const { error } = await fleetSupabase.auth.signOut();
    if (error) throw error;
    fleetTrackingEnabled = false;
    fleetUser = null;
    fleetRole = null;
    fleetDriverId = null;
    fleetOwnerId = null;
    stopDriverLocationTracking();
    stopDriverLocationPolling();
    fleetUpdatedAt = null;
    fleetSyncedPayload = null;
    showAuthScreen('You have been signed out.');
  } catch (error) {
    showToast(`Could not sign out safely: ${error.message}`, 'error');
  }
}

function scheduleFleetSave() {
  if (!fleetSupabase || !fleetUser) return;
  fleetSavePending = true;
  setConnectionStatus('Saving changes…', 'saving');
  clearTimeout(fleetSaveTimer);
  fleetSaveTimer = setTimeout(() => {
    flushFleetSave().catch(error => {
      setConnectionStatus(`Save failed: ${error.message}`, 'error');
      showToast('Could not save your changes. Check your connection and try again.', 'error');
    });
  }, 650);
}

async function reconcileDriverChanges() {
  const { data, error } = await fleetSupabase
    .from('fleet_data')
    .select('payload, updated_at')
    .eq('owner_id', fleetUser.id)
    .single();
  if (error) throw error;

  const latest = data.payload;
  const previous = fleetSyncedPayload;
  if (!previous) throw new Error('Fleet save state is missing. Reload before saving.');

  const previousTripIds = new Set(previous.trips.map(trip => trip.id));
  const previousExpenseIds = new Set(previous.expenses.map(expense => expense.id));
  const newDriverTrips = latest.trips.filter(trip =>
    trip.createdBy === 'driver' && !previousTripIds.has(trip.id)
  );
  const newDriverExpenses = latest.expenses.filter(expense =>
    expense.submittedBy === 'driver' && !previousExpenseIds.has(expense.id)
  );
  const newExpenseIds = new Set(newDriverExpenses.map(expense => expense.id));
  const newNotifications = latest.notifications.filter(notification =>
    newExpenseIds.has(notification.refId)
  );

  const latestWithoutDriverChanges = JSON.parse(JSON.stringify(latest));
  const addedTripIds = new Set(newDriverTrips.map(trip => trip.id));
  const addedExpenseIds = new Set(newDriverExpenses.map(expense => expense.id));
  const addedNotificationIds = new Set(newNotifications.map(notification => notification.id));
  latestWithoutDriverChanges.trips = latestWithoutDriverChanges.trips.filter(trip => !addedTripIds.has(trip.id));
  latestWithoutDriverChanges.expenses = latestWithoutDriverChanges.expenses.filter(expense => !addedExpenseIds.has(expense.id));
  latestWithoutDriverChanges.notifications = latestWithoutDriverChanges.notifications.filter(notification => !addedNotificationIds.has(notification.id));

  const driverEarningsByCar = new Map();
  newDriverTrips.forEach(trip => {
    driverEarningsByCar.set(
      trip.carId,
      (driverEarningsByCar.get(trip.carId) || 0) + Number(trip.fare)
    );
  });
  latestWithoutDriverChanges.cars.forEach(car => {
    if (!driverEarningsByCar.has(car.id)) return;
    const previousCar = previous.cars.find(item => item.id === car.id);
    if (!previousCar) return;
    const expectedEarnings = Number(previousCar.totalEarnings) + driverEarningsByCar.get(car.id);
    if (Math.abs(Number(car.totalEarnings) - expectedEarnings) > 0.000001) return;
    car.totalEarnings = previousCar.totalEarnings;
  });

  const normalize = value => Array.isArray(value)
    ? value.map(normalize)
    : value && typeof value === 'object'
      ? Object.keys(value).sort().reduce((result, key) => {
        result[key] = normalize(value[key]);
        return result;
      }, {})
      : value;
  if (JSON.stringify(normalize(latestWithoutDriverChanges)) !== JSON.stringify(normalize(previous))) {
    throw new Error('Fleet data also changed in another Admin session. Reload the app before saving to avoid overwriting newer changes.');
  }

  const existingTripIds = new Set(DB.trips.map(trip => trip.id));
  const tripsToAdd = newDriverTrips.filter(trip => !existingTripIds.has(trip.id));
  if (tripsToAdd.length) DB.trips.unshift(...tripsToAdd);

  const existingExpenseIds = new Set(DB.expenses.map(expense => expense.id));
  newDriverExpenses.forEach(expense => {
    if (!existingExpenseIds.has(expense.id)) DB.expenses.push(expense);
  });

  const existingNotificationIds = new Set(DB.notifications.map(notification => notification.id));
  newNotifications.forEach(notification => {
    if (!existingNotificationIds.has(notification.id)) DB.notifications.push(notification);
  });

  newDriverTrips.forEach(trip => {
    const car = getCarById(trip.carId);
    if (car) car.totalEarnings += Number(trip.fare) || 0;
  });

  fleetUpdatedAt = data.updated_at;
  fleetSyncedPayload = JSON.parse(JSON.stringify(latest));
  fleetSavePending = true;
}

async function retryFleetSave() {
  try {
    await flushFleetSave();
  } catch (error) {
    setConnectionStatus(`Save failed: ${error.message}`, 'error');
    showToast('Could not save your changes. Check your connection and try again.', 'error');
  }
}

async function flushFleetSave() {
  clearTimeout(fleetSaveTimer);
  if (fleetSaveInProgress) {
    await new Promise(resolve => {
      const waitForSave = () => {
        if (fleetSaveInProgress) {
          setTimeout(waitForSave, 50);
        } else {
          resolve();
        }
      };
      waitForSave();
    });
  }

  while (fleetSavePending && fleetSupabase && fleetUser) {
    fleetSavePending = false;
    fleetSaveInProgress = true;
    try {
      const payload = JSON.parse(JSON.stringify(DB));
      if (!fleetUpdatedAt) throw new Error('Fleet save state is missing. Reload before saving.');
      const { data, error } = await fleetSupabase
        .from('fleet_data')
        .update({ payload, updated_at: new Date().toISOString() })
        .eq('owner_id', fleetUser.id)
        .eq('updated_at', fleetUpdatedAt)
        .select('updated_at')
        .maybeSingle();
      if (error) throw error;
      if (!data) {
        await reconcileDriverChanges();
        continue;
      }
      fleetUpdatedAt = data.updated_at;
      fleetSyncedPayload = payload;
      setConnectionStatus('Connected — all changes saved.', 'connected');
    } catch (error) {
      fleetSavePending = true;
      throw error;
    } finally {
      fleetSaveInProgress = false;
    }
  }
}

async function initializeFleetApp() {
  if (!initializeFleetBackend()) {
    fleetRole = 'admin';
    fleetDriverId = null;
    const config = window.FLEETPRO_SUPABASE_CONFIG;
    const message = config?.url && config?.anonKey
      ? 'Demo mode — the Supabase client could not load. Changes are not saved.'
      : 'Demo mode — add your Supabase URL and publishable key to enable sign-in and cloud saving.';
    setConnectionStatus(message, 'demo');
    showFleetApp();
    return;
  }

  const hashType = new URLSearchParams(window.location.hash.slice(1)).get('type');
  const queryType = new URLSearchParams(window.location.search).get('type');
  fleetPasswordSetupPending =
    ['invite', 'recovery'].includes(hashType) ||
    ['invite', 'recovery'].includes(queryType);

  fleetSupabase.auth.onAuthStateChange(event => {
    if (event === 'PASSWORD_RECOVERY') {
      fleetPasswordSetupPending = true;
      showPasswordSetupScreen();
    } else if (event === 'SIGNED_OUT') {
      fleetTrackingEnabled = false;
      fleetUser = null;
      fleetRole = null;
      fleetDriverId = null;
      fleetOwnerId = null;
      fleetDriverLocations = {};
      stopDriverLocationTracking();
      stopDriverLocationPolling();
      fleetUpdatedAt = null;
      fleetSyncedPayload = null;
      showAuthScreen();
    }
  });

  const { data, error } = await fleetSupabase.auth.getSession();
  if (error) {
    const message = /failed to fetch|networkerror|network request failed|load failed/i.test(error.message || '')
      ? 'Could not reach the Supabase project. Check your internet connection and confirm that the Project URL and publishable key in js/backend-config.js belong to an active project.'
      : `Could not check your session: ${error.message}`;
    showAuthScreen(message);
    return;
  }

  if (data.session && fleetPasswordSetupPending) {
    showPasswordSetupScreen();
    return;
  }

  if (data.session) {
    await startFleetSession(data.session.user);
  } else {
    showAuthScreen();
  }
}
