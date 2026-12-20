// Use the same-origin proxy when no backend URL is configured.
export const BACKEND_URL = (import.meta.env.VITE_API_URL || '').trim().replace(/\/+$/, '');
export const API_BASE = BACKEND_URL ? `${BACKEND_URL}/api` : '/api';

const TOKEN_STORAGE_KEY = 'consortium_erp_token';
const SPARE_TOKEN_KEY = 'spare_parts_token';
let spareReadOnly = true;
let spareExpired = null;
let spareUnavailable = null;

function getSpareToken() {
  try { return sessionStorage.getItem(SPARE_TOKEN_KEY) || ''; } catch { return ''; }
}

function setSpareToken(token) {
  if (token) sessionStorage.setItem(SPARE_TOKEN_KEY, token);
  else sessionStorage.removeItem(SPARE_TOKEN_KEY);
}
let unauthorizedHandler = null;
let unavailableHandler = null;
let readOnly = true;
let mutationVersion = 0;
const pendingMutations = new Map();
const OPERATION_PREFIX = 'consortium_erp_operation:';

async function storageKey(fingerprint) {
  try {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(fingerprint));
    const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    return OPERATION_PREFIX + hash;
  } catch {
    return null;
  }
}

function readOperation(key) {
  try {
    return key ? sessionStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function saveOperation(key, value) {
  if (!key) return;
  try {
    if (value) sessionStorage.setItem(key, value);
    else sessionStorage.removeItem(key);
  } catch {
    // The in-flight request map still protects the current page session.
  }
}

export const getMutationVersion = () => mutationVersion;
const hasPendingMutations = () => [...pendingMutations.values()].some(entry => entry.promise);
export const setReadOnly = value => { readOnly = value; };
export const setUnavailableHandler = handler => { unavailableHandler = handler; };
const unavailable = () => ({
  success: false, status: 503,
  message: 'The ERP is read-only while data is unavailable.',
  error: 'The ERP is read-only while data is unavailable.'
});

function markUnavailable(mutation = false) {
  setReadOnly(true);
  unavailableHandler?.({ mutation });
}

export function getAuthToken() {
  try {
    return sessionStorage.getItem(TOKEN_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

export function setAuthToken(token) {
  try {
    if (token) {
      sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
    } else {
      sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    }
    localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

export function clearAuthToken() {
  setAuthToken('');
}

export function setUnauthorizedHandler(handler) {
  unauthorizedHandler = typeof handler === 'function' ? handler : null;
}

// Normalises ALL backend responses into { success: bool, data: any, status?: number }
// so App.jsx can safely do `if (res.success) setState(res.data)`.
async function req(url, options = {}) {
  const { optionalRead, timeoutMs = 20000, ...fetchOptions } = options;
  const cashier = /\/spare-parts\/(?:yard|auth)\//.test(url);
  const getToken = cashier ? getSpareToken : getAuthToken;
  const locked = () => cashier ? spareReadOnly : readOnly;
  const onUnavailable = () => {
    if (cashier) {
      spareReadOnly = true;
      spareUnavailable?.();
    } else markUnavailable(mutation);
  };
  const token = getToken();
  const method = options.method || 'GET';
  const mutation = method !== 'GET' && !url.includes('/auth/');
  if (mutation && locked()) return unavailable();

  const headers = { ...(options.headers || {}) };
  headers['X-ERP-Client'] = __ERP_BUILD_REVISION__ || 'independent-customer-read';
  if (token && !headers.Authorization) headers.Authorization = `Bearer ${token}`;
  const fingerprint = mutation && !url.endsWith('/change-password') ? JSON.stringify([token, method, url, options.body]) : null;
  const persistedKey = fingerprint ? await storageKey(fingerprint) : null;
  if (fingerprint) {
    if (locked() || token !== getToken()) return unavailable();
    const prior = pendingMutations.get(fingerprint);
    if (prior?.promise) return prior.promise;
    if (pendingMutations.size >= 100) {
      const oldest = [...pendingMutations].find(([, value]) => !value.promise);
      if (oldest) pendingMutations.delete(oldest[0]);
    }
    headers['Idempotency-Key'] ||= prior?.key || readOperation(persistedKey) || crypto.randomUUID();
    saveOperation(persistedKey, headers['Idempotency-Key']);
    mutationVersion++;
  }

  const request = (async () => {
    const endpoint = url.slice(API_BASE.length).split('?')[0];
    let phase = 'headers';
    let requestId;
    try {
      const signal = AbortSignal.timeout(timeoutMs);
      const response = await fetch(url, { ...fetchOptions, headers, cache: 'no-store', signal });
      const headerId = response.headers.get('X-Request-Id');
      if (headerId && /^[a-f0-9-]{36}$/i.test(headerId)) requestId = headerId;
      phase = 'download';
      const body = await response.text();
      phase = 'parse';
      let json;
      try {
        json = JSON.parse(body);
      } catch {
        json = null;
      }
      const reference = response.headers.get('X-Request-Id') || json?.requestId;
      requestId = typeof reference === 'string' && /^[a-f0-9-]{36}$/i.test(reference) ? reference : undefined;
      const diagnostics = { status: response.status, endpoint, requestId, phase: json == null ? phase : undefined };
      if (!mutation && !optionalRead && [502, 503, 504].includes(response.status) && token === getToken() && !url.includes('/auth/login')) onUnavailable();
      if (response.status === 401 && token === getToken() && !url.includes('/auth/login')) {
        const onExpired = cashier ? spareExpired : unauthorizedHandler;
        onExpired?.(json);
      }
      if (!response.ok || json?.success === false || json == null) {
        const message = json?.message || json?.error || `Invalid API response (HTTP ${response.status}).`;
        const uncertain = mutation && (response.status >= 500 || response.status === 408 || (response.ok && json == null));
        if (uncertain && token === getToken()) onUnavailable();
        if (fingerprint && !uncertain && response.status >= 400 && response.status < 500) {
          pendingMutations.delete(fingerprint);
          saveOperation(persistedKey, null);
        }
        const detail = `${message} (HTTP ${response.status}${requestId ? `, request ${requestId}` : ''})`;
        return { success: false, ...diagnostics, uncertain, code: json?.code, message: detail, error: detail };
      }
      if (fingerprint) {
        pendingMutations.delete(fingerprint);
        saveOperation(persistedKey, null);
      }
      return typeof json.success === 'boolean'
        ? { ...json, ...diagnostics }
        : { success: true, ...diagnostics, data: json };
    } catch (err) {
      if (!optionalRead && token === getToken() && err.name !== 'AbortError') onUnavailable();
      const kind = err.name === 'TimeoutError' ? 'timeout' : err.name === 'AbortError' ? 'cancelled' : 'network';
      const message = mutation
        ? 'The transaction outcome could not be confirmed. Refresh the ERP and retry the same operation.'
        : err.message;
      return { success: false, endpoint, kind, phase, requestId, uncertain: mutation, error: message, message };
    } finally {
      if (fingerprint) {
        mutationVersion++;
        const remaining = pendingMutations.get(fingerprint);
        if (remaining) remaining.promise = null;
      }
    }
  })();
  if (fingerprint) pendingMutations.set(fingerprint, { key: headers['Idempotency-Key'], promise: request });
  return request;
}

function chinaPath(kind, filters = {}, path = '') {
  const resource = kind === 'expenses' ? 'china-operational-expenses' : 'china-customer-orders';
  const params = new URLSearchParams(Object.entries(filters).filter(([, value]) => value));
  return `${API_BASE}/global/${resource}${path}${params.size ? '?' + params : ''}`;
}

const invalidData = { success: false, error: 'Unexpected response from the ERP API.' };
function ensureArray(res) {
  return res.success && !Array.isArray(res.data) ? { ...res, ...invalidData } : res;
}

function ensureObject(res) {
  return res.success && (res.data === null || typeof res.data !== 'object' || Array.isArray(res.data))
    ? { ...res, ...invalidData } : res;
}

const J = { 'Content-Type': 'application/json' };

export const spareApi = {
  getToken: getSpareToken,
  setToken: setSpareToken,
  setReadOnly(value) { spareReadOnly = value; },
  setHandlers(expired, unavailable) { spareExpired = expired; spareUnavailable = unavailable; },
  async request(path, { method = 'GET', body, filters = {} } = {}) {
    const params = new URLSearchParams(Object.entries(filters).filter(([, value]) => value !== undefined && value !== ''));
    return req(`${API_BASE}/spare-parts/${path}${params.size ? '?' + params : ''}`,
      { method, ...(body !== undefined && { headers: J, body: JSON.stringify(body) }) });
  }
};

export const api = {
  getAuthToken,
  setAuthToken,
  clearAuthToken,
  setUnauthorizedHandler,
  setUnavailableHandler,
  setReadOnly,
  getMutationVersion,
  hasPendingMutations,

  async getSystemStatus() { return req(`${API_BASE}/system/status`); },

  async login(path, role, credential) {
    const payload = role === 'PARTNER'
      ? { path, role, pin: credential }
      : { path, role, password: credential };
    return req(`${API_BASE}/auth/login`, { method: 'POST', headers: J, body: JSON.stringify(payload) });
  },

  async verifySession() {
    return req(`${API_BASE}/auth/session`);
  },

  async logout() {
    return req(`${API_BASE}/auth/logout`, { method: 'POST' });
  },

  async changeAdminPassword({ currentPassword, newPassword, confirmPassword }) {
    return req(`${API_BASE}/auth/change-password`, {
      method: 'POST',
      headers: J,
      body: JSON.stringify({ currentPassword, newPassword, confirmPassword })
    });
  },

  async getCompanySettings() {
    return req(`${API_BASE}/admin/company-settings`);
  },

  async updateCompanySettings(data) {
    return req(`${API_BASE}/admin/company-settings`, {
      method: 'PUT',
      headers: J,
      body: JSON.stringify(data)
    });
  },

  // Global: Machines
  async getChinaOperationalExpenses(filters = {}) { return ensureArray(await req(chinaPath('expenses', filters))); },
  async getChinaExpenseSummary(filters = {}) { return ensureObject(await req(chinaPath('expenses', filters, '/summary'))); },
  async getChinaCustomerOrders(filters = {}) { return ensureArray(await req(chinaPath('orders', filters))); },
  async getChinaOrderSummary(filters = {}) { return ensureObject(await req(chinaPath('orders', filters, '/summary'))); },
  async getChinaOperationalExpense(id) { return ensureObject(await req(chinaPath('expenses', {}, '/' + encodeURIComponent(id)))); },
  async getChinaCustomerOrder(id) { return ensureObject(await req(chinaPath('orders', {}, '/' + encodeURIComponent(id)))); },
  async getChinaOrderInvoice(id) { return ensureObject(await req(chinaPath('orders', {}, '/' + encodeURIComponent(id) + '/invoice'))); },
  async writeChinaRecord(kind, action, body, id) {
    const methods = { create: 'POST', edit: 'PUT', void: 'DELETE', delete: 'DELETE' };
    const suffixes = { pay: 'payments', restore: 'restore', approve: 'approve', revise: 'revise', cancel: 'cancel' };
    const path = (id ? '/' + encodeURIComponent(id) : '') + (suffixes[action] ? '/' + suffixes[action] : '');
    return ensureObject(await req(chinaPath(kind, {}, path), {
      method: methods[action] || 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    }));
  },
  async getGlobalInventory() { return ensureObject(await req(`${API_BASE}/global/inventory`)); },
  async getGlobalMachines() { return ensureArray(await req(`${API_BASE}/global/machines`)); },
  async getMachineOwnershipRules() { return ensureArray(await req(`${API_BASE}/global/machine-ownership-rules`)); },
  async addGlobalMachine(data) { return req(`${API_BASE}/global/machines`, { method: 'POST', headers: J, body: JSON.stringify(data) }); },
  async updateGlobalMachine(id, data) { return req(`${API_BASE}/global/machines/${id}`, { method: 'PUT', headers: J, body: JSON.stringify(data) }); },
  async deleteGlobalMachine(id) { return req(`${API_BASE}/global/machines/${id}`, { method: 'DELETE' }); },

  // Global: Clients (Apparel Manufacturers)
  async getGlobalClients() { return ensureArray(await req(`${API_BASE}/global/clients`)); },
  async addGlobalClient(data) { return req(`${API_BASE}/global/clients`, { method: 'POST', headers: J, body: JSON.stringify(data) }); },
  async updateGlobalClient(id, data) { return req(`${API_BASE}/global/clients/${id}`, { method: 'PUT', headers: J, body: JSON.stringify(data) }); },
  async deleteGlobalClient(id) { return req(`${API_BASE}/global/clients/${id}`, { method: 'DELETE' }); },

  // Global: Sales
  async getGlobalSales() { return ensureArray(await req(`${API_BASE}/global/sales`)); },
  async addGlobalSale(sale) { return req(`${API_BASE}/global/sales`, { method: 'POST', headers: J, body: JSON.stringify(sale) }); },
  async updateGlobalSale(id, data) { return req(`${API_BASE}/global/sales/${id}`, { method: 'PUT', headers: J, body: JSON.stringify(data) }); },
  async deleteGlobalSale(id) { return req(`${API_BASE}/global/sales/${id}`, { method: 'DELETE' }); },

  // Global: Disbursements
  async getGlobalDisbursements() { return ensureArray(await req(`${API_BASE}/global/disbursements`)); },
  async addGlobalDisbursement(data) { return req(`${API_BASE}/global/disbursements`, { method: 'POST', headers: J, body: JSON.stringify(data) }); },
  async updateGlobalDisbursement(id, data) { return req(`${API_BASE}/global/disbursements/${id}`, { method: 'PUT', headers: J, body: JSON.stringify(data) }); },
  async deleteGlobalDisbursement(id) { return req(`${API_BASE}/global/disbursements/${id}`, { method: 'DELETE' }); },

  // Global: Config
  async getGlobalConfig() { return ensureObject(await req(`${API_BASE}/global/config`)); },
  async updateGlobalConfig(data) { return req(`${API_BASE}/global/config`, { method: 'PUT', headers: J, body: JSON.stringify(data) }); },

  // Global: China Import & Settlements
  async getChinaShipments() { return ensureArray(await req(`${API_BASE}/global/china-shipments`)); },
  async verifyChinaItemSku(id, itemId, data) {
    return req(`${API_BASE}/global/china-shipments/${encodeURIComponent(id)}/items/${encodeURIComponent(itemId)}/warehouse-sku`,
      { method: 'PUT', headers: J, body: JSON.stringify(data) });
  },

  async getChinaShipment(id) { return req(`${API_BASE}/global/china-shipments/${id}`); },
  async addChinaShipment(data) { return req(`${API_BASE}/global/china-shipments`, { method: 'POST', headers: J, body: JSON.stringify(data) }); },
  async updateChinaShipment(id, data) { return req(`${API_BASE}/global/china-shipments/${id}`, { method: 'PUT', headers: J, body: JSON.stringify(data) }); },
  async deleteChinaShipment(id) { return req(`${API_BASE}/global/china-shipments/${id}`, { method: 'DELETE' }); },
  async receiveChinaShipmentStock(id, data) { return req(`${API_BASE}/global/china-shipments/${id}/goods-receipt`, { method: 'POST', headers: J, body: JSON.stringify(data) }); },
  async addPartnerReceipt(id, data) { return req(`${API_BASE}/global/china-shipments/${id}/partner-receipts`, { method: 'POST', headers: J, body: JSON.stringify(data) }); },
  async addSupplierPayment(id, data) { return req(`${API_BASE}/global/china-shipments/${id}/supplier-payments`, { method: 'POST', headers: J, body: JSON.stringify(data) }); },
  async addIntermediaryAdvance(id, data) { return req(`${API_BASE}/global/china-shipments/${id}/intermediary-advances`, { method: 'POST', headers: J, body: JSON.stringify(data) }); },
  async addCustomsExpense(id, data) { return req(`${API_BASE}/global/china-shipments/${id}/customs-expenses`, { method: 'POST', headers: J, body: JSON.stringify(data) }); },

  // China: Sub-record Edit & Delete
  async deletePartnerReceipt(shipId, recordId) { return req(`${API_BASE}/global/china-shipments/${shipId}/partner-receipts/${recordId}`, { method: 'DELETE' }); },
  async updatePartnerReceipt(shipId, recordId, data) { return req(`${API_BASE}/global/china-shipments/${shipId}/partner-receipts/${recordId}`, { method: 'PUT', headers: J, body: JSON.stringify(data) }); },
  async deleteSupplierPayment(shipId, recordId) { return req(`${API_BASE}/global/china-shipments/${shipId}/supplier-payments/${recordId}`, { method: 'DELETE' }); },
  async updateSupplierPayment(shipId, recordId, data) { return req(`${API_BASE}/global/china-shipments/${shipId}/supplier-payments/${recordId}`, { method: 'PUT', headers: J, body: JSON.stringify(data) }); },
  async deleteIntermediaryAdvance(shipId, recordId) { return req(`${API_BASE}/global/china-shipments/${shipId}/intermediary-advances/${recordId}`, { method: 'DELETE' }); },
  async updateIntermediaryAdvance(shipId, recordId, data) { return req(`${API_BASE}/global/china-shipments/${shipId}/intermediary-advances/${recordId}`, { method: 'PUT', headers: J, body: JSON.stringify(data) }); },
  async deleteCustomsExpense(shipId, recordId) { return req(`${API_BASE}/global/china-shipments/${shipId}/customs-expenses/${recordId}`, { method: 'DELETE' }); },
  async updateCustomsExpense(shipId, recordId, data) { return req(`${API_BASE}/global/china-shipments/${shipId}/customs-expenses/${recordId}`, { method: 'PUT', headers: J, body: JSON.stringify(data) }); },

  // Local: Machines
  async getLocalMachines() { return ensureArray(await req(`${API_BASE}/local/machines`)); },
  async addLocalMachine(data) { return req(`${API_BASE}/local/machines`, { method: 'POST', headers: J, body: JSON.stringify(data) }); },
  async updateLocalMachine(id, data) { return req(`${API_BASE}/local/machines/${id}`, { method: 'PUT', headers: J, body: JSON.stringify(data) }); },
  async deleteLocalMachine(id) { return req(`${API_BASE}/local/machines/${id}`, { method: 'DELETE' }); },

  // Local: Customers
  async getLocalRentalLedger() { return ensureObject(await req(`${API_BASE}/local/rental-ledger`)); },
  async getLocalCustomers() { return ensureArray(await req(`${API_BASE}/local/customers`, { timeoutMs: 50000 })); },
  async addLocalCustomer(data) { return req(`${API_BASE}/local/customers`, { method: 'POST', headers: J, body: JSON.stringify(data) }); },
  async updateLocalCustomer(id, data) { return req(`${API_BASE}/local/customers/${id}`, { method: 'PUT', headers: J, body: JSON.stringify(data) }); },
  async deleteLocalCustomer(id) { return req(`${API_BASE}/local/customers/${id}`, { method: 'DELETE' }); },

  // Local: Payments
  async getLocalPayments() { return ensureArray(await req(`${API_BASE}/local/payments`)); },
  async addLocalPayment(data) { return req(`${API_BASE}/local/payments`, { method: 'POST', headers: J, body: JSON.stringify(data) }); },
  async updateLocalPayment(id, data) { return req(`${API_BASE}/local/payments/${id}`, { method: 'PUT', headers: J, body: JSON.stringify(data) }); },
  async deleteLocalPayment(id) { return req(`${API_BASE}/local/payments/${id}`, { method: 'DELETE' }); },

  // Local: Partners
  async getLocalPartners() { return ensureArray(await req(`${API_BASE}/local/partners`)); },
  async addLocalPartner(data) { return req(`${API_BASE}/local/partners`, { method: 'POST', headers: J, body: JSON.stringify(data) }); },
  async updateLocalPartner(id, data) { return req(`${API_BASE}/local/partners/${id}`, { method: 'PUT', headers: J, body: JSON.stringify(data) }); },
  async deleteLocalPartner(id) { return req(`${API_BASE}/local/partners/${id}`, { method: 'DELETE' }); },

  // Local: Expenses
  async getLocalExpenses() { return ensureArray(await req(`${API_BASE}/local/expenses`)); },
  async addLocalExpense(data) { return req(`${API_BASE}/local/expenses`, { method: 'POST', headers: J, body: JSON.stringify(data) }); },
  async updateLocalExpense(id, data) { return req(`${API_BASE}/local/expenses/${id}`, { method: 'PUT', headers: J, body: JSON.stringify(data) }); },
  async deleteLocalExpense(id) { return req(`${API_BASE}/local/expenses/${id}`, { method: 'DELETE' }); },

  // Local: Config
  async getLocalConfig() {
    return ensureObject(await req(`${API_BASE}/local/config`));
  },
  async updateLocalConfig(data) { return req(`${API_BASE}/local/config`, { method: 'PUT', headers: J, body: JSON.stringify(data) }); },

  // Alerts
  async getAlertsOverview() {
    return ensureObject(await req(`${API_BASE}/alerts/overview?summary=1`, { optionalRead: true }));
  },
  async sendCustomerAlert(customerId) { return req(`${API_BASE}/alerts/send/${customerId}`, { method: 'POST' }); },
  async sendBatchAlerts() { return req(`${API_BASE}/alerts/send-batch`, { method: 'POST' }); },
  async getAlertLogs() { return ensureArray(await req(`${API_BASE}/alerts/logs`, { optionalRead: true })); },

  // Audit Export
  async exportFullAudit() { return req(`${API_BASE}/system/export-audit`); },
};
