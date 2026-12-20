import { saleAmounts } from './utils/saleAmounts';
import { globalStockRows } from './utils/inventory';
import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { 
  Globe, 
  Warehouse, 
  LayoutDashboard, 
  Boxes, 
  Receipt, 
  Users, 
  Scale, 
  CreditCard, 
  RotateCcw, 
  TrendingUp, 
  Building2,
  Bell,
  RefreshCw,
  PlusCircle,
  FileText,
  Handshake,
  BarChart3,
  Ship,
  Settings
} from 'lucide-react';

import { api, spareApi } from './services/api';
import { createSnapshotRefresh, readSnapshot, snapshotFailure, withSnapshotRetry } from './services/snapshotRefresh';
import { SparePartsAdmin, SparePartsPortal } from './components/spareParts/SparePartsPortal';
import { Navbar } from './components/common/Navbar';
import { LoginModal } from './components/common/LoginModal';
import { CompanySettings } from './components/common/CompanySettings';
import { ToastContainer } from './components/common/ToastContainer';

// Global Components & Modals
import { GlobalDashboard } from './components/global/GlobalDashboard';
import { GlobalMachineryMaster } from './components/global/GlobalMachineryMaster';
import { GlobalSalesLedger } from './components/global/GlobalSalesLedger';
import { GlobalApparelClients } from './components/global/GlobalApparelClients';
import { GlobalPartnerSettlement } from './components/global/GlobalPartnerSettlement';
import { GlobalTaxInvoiceModal } from './components/global/GlobalTaxInvoiceModal';
import { GlobalSaleModal } from './components/global/GlobalSaleModal';
import { GlobalMachineModal } from './components/global/GlobalMachineModal';
import { GlobalDisburseModal } from './components/global/GlobalDisburseModal';
import { GlobalClientModal } from './components/global/GlobalClientModal';
import { ChinaImportModule } from './components/global/ChinaImport/ChinaImportModule';
import { ChinaOrderInvoice } from './components/global/ChinaImport/ChinaCustomerOrdersTab';
import { ChinaProfitReport } from './components/global/ChinaImport/ChinaProfitReport';
import { expenseTotals } from './utils/chinaFinance';

// Local Components & Modals
import { LocalDashboard } from './components/local/LocalDashboard';
import { LocalMachineryMaster } from './components/local/LocalMachineryMaster';
import { LocalCustomerDirectory, isMachineRentedInMonth, getYearMonth, paymentBelongsToYM, getRentForMonth } from './components/local/LocalCustomerDirectory';
import { LocalPaymentsLedger } from './components/local/LocalPaymentsLedger';
import { LocalReturnsWorkflow } from './components/local/LocalReturnsWorkflow';
import { LocalExpensesLedger } from './components/local/LocalExpensesLedger';
import { LocalDocumentsModal } from './components/local/LocalDocumentsModal';
import { LocalCustomerModal } from './components/local/LocalCustomerModal';
import { LocalPaymentModal } from './components/local/LocalPaymentModal';
import { LocalReturnModal } from './components/local/LocalReturnModal';
import { LocalYardMachineModal } from './components/local/LocalYardMachineModal';
import { 
  LocalPartnerModal, 
  LocalPartnerPurchaseModal, 
  LocalPartnerReturnModal, 
  LocalPartnerPaymentModal 
} from './components/local/LocalPartnerModals';
import { LocalExpenseModal } from './components/local/LocalExpenseModal';
import { LocalAlertLogsModal } from './components/local/LocalAlertLogsModal';
import { LocalQuotationModal } from './components/local/LocalQuotationModal';
import { LocalRentalPartners } from './components/local/LocalRentalPartners';
import { LocalReportsAnalytics } from './components/local/LocalReportsAnalytics';

export default function App() {
  const [spare, setSpare] = useState(() => Boolean(spareApi.getToken()));
  const [notice, setNotice] = useState(null);
  const openSpare = useCallback(token => {
    api.clearAuthToken();
    sessionStorage.removeItem('consortium_erp_user');
    sessionStorage.removeItem('consortium_erp_path');
    setNotice(null);
    spareApi.setToken(token);
    setSpare(true);
  }, []);
  const closeSpare = useCallback(message => {
    spareApi.setToken('');
    setNotice({ type: 'warning', message });
    setSpare(false);
  }, []);
  return spare ? <SparePartsPortal onExit={closeSpare} /> :
    <LegacyApp onSpareLogin={openSpare} initialNotice={notice} />;
}

const localViewRequirements = {
  dashboard: ['customers', 'payments', 'expenses', 'partners', 'config'],
  yard_warehouse: ['fleet'],
  customers: ['customers', 'payments', 'fleet', 'partners', 'config'],
  payments: ['payments', 'customers', 'config'],
  yard_returns: ['customers', 'config'],
  expenses: ['expenses', 'config'],
  rental_partners: ['partners', 'customers', 'config'],
  reports: ['customers', 'fleet', 'payments', 'expenses', 'partners', 'config'],
  company_settings: ['config']
};

const snapshotLabels = {
  connection: 'Connection', global: 'Global China ERP', config: 'Company configuration',
  fleet: 'Kosgama Fleet', customers: 'Customer records and rental history', payments: 'Collections Ledger',
  expenses: 'Operating Expenses', partners: 'Renting Partners', alerts: 'Rental alerts', alertLogs: 'Alert history'
};
const localWriteRequirements = ['config', 'fleet', 'customers', 'payments', 'expenses', 'partners'];
const optionalReads = ['alerts', 'alertLogs'];

function LegacyApp({ onSpareLogin, initialNotice }) {
  // Navigation & Authentication State (sessionStorage enforces login prompt on every new browser session / machine)
  const [currentUser, setCurrentUser] = useState(() => {
    try {
      const saved = sessionStorage.getItem('consortium_erp_user');
      const token = api.getAuthToken();
      if (!saved || !token) {
        sessionStorage.removeItem('consortium_erp_user');
        api.clearAuthToken();
        return null;
      }
      const user = JSON.parse(saved);
      return ['ADMIN', 'PARTNER'].includes(user?.role) ? user : null;
    } catch {
      return null;
    }
  });
  const [authNotice, setAuthNotice] = useState(initialNotice);

  const [currentPath, setCurrentPath] = useState(() => {
    try {
      const savedUser = sessionStorage.getItem('consortium_erp_user');
      if (savedUser && JSON.parse(savedUser)?.role === 'PARTNER') {
        return 'global';
      }
      return sessionStorage.getItem('consortium_erp_path') || 'global';
    } catch {
      return 'global';
    }
  });
  const [currentLang, setCurrentLang] = useState('en');
  const [activeGlobalTab, setActiveGlobalTab] = useState('dashboard');
  const [activeLocalTab, setActiveLocalTab] = useState('dashboard');
  const [toasts, setToasts] = useState([]);
  const [dbStatus, setDbStatus] = useState(null);
  const [loading, setLoading] = useState(false);
  const [dataStale, setDataStale] = useState(true);
  const [readiness, setReadiness] = useState(null);
  const [snapshotErrors, setSnapshotErrors] = useState({});
  const [documentConfig, setDocumentConfig] = useState(null);
  const [scheduleSnapshot] = useState(createSnapshotRefresh);
  const fetchSequence = useRef(0);
  const validated = useRef(null);
  const pendingReturn = useRef(null);
  const pendingRegistration = useRef(null);

  // Toast Helper
  const addToast = useCallback((message, type = 'info') => {
    const id = Date.now() + Math.random();
    setToasts(prev => [...prev, { id, message, type }]);
    setTimeout(() => {
      setToasts(prev => prev.filter(t => t.id !== id));
    }, 4500);
  }, []);

  const removeToast = useCallback((id) => {
    setToasts(prev => prev.filter(t => t.id !== id));
  }, []);

  // Global Path State
  const [globalMachines, setGlobalMachines] = useState([]);
  const [machineOwnershipRules, setMachineOwnershipRules] = useState([]);
  const [globalClients, setGlobalClients] = useState([]);
  const [globalSales, setGlobalSales] = useState([]);
  const [chinaExpenses, setChinaExpenses] = useState([]);
  const [partnerExpenseTotals, setPartnerExpenseTotals] = useState(null);
  const [linkedOrderId, setLinkedOrderId] = useState(null);
  const [chinaInvoice, setChinaInvoice] = useState(null);
  const invoiceSequence = useRef(0);
  const clearLinkedOrder = useCallback(() => setLinkedOrderId(null), []);
  const clearChinaSession = useCallback(() => {
    invoiceSequence.current++;
    setChinaInvoice(null);
    setLinkedOrderId(null);
    setChinaExpenses([]);
    setPartnerExpenseTotals(null);
  }, []);
  const [globalDisbursements, setGlobalDisbursements] = useState([]);
  const [globalConfig, setGlobalConfig] = useState({ usdRate: 330, openingCapitalReserve: 15000000 });

  // Local Path State
  const [localMachines, setLocalMachines] = useState([]);
  const [localCustomers, setLocalCustomers] = useState([]);
  const [localPayments, setLocalPayments] = useState([]);
  const [localPartners, setLocalPartners] = useState([]);
  const [localExpenses, setLocalExpenses] = useState([]);
  const [viewedLocalMonth, setViewedLocalMonth] = useState(null);
  const [localConfig, setLocalConfig] = useState({
    activeMonth: '2026-03',
    allMonths: ['2026-01', '2026-02', '2026-03'],
    companyInfo: {
      name: "ANUJAYA ENTERPRISES",
      regNo: "PV/WP/78412",
      taglineEn: "INDUSTRIAL SEWING MACHINERY FLEET, AUTOMATION & MAINTENANCE",
      taglineSi: "කාර්මික මහන මැෂින් කුලියට දීම, නඩත්තුව සහ අලෙවිය",
      addressEn: "200/2B/1, Pahala Kosgama, Kosgama, Sri Lanka",
      addressSi: "200/2බී/1, පහළ කොස්ගම, කොස්ගම, ශ්‍රී ලංකාව",
      hotline: "077 412 7702",
      email: "anujayaenterprises.info@gmail.com"
    },
    bankInfo: {
      bankNameEn: "Bank Of Ceylon",
      accountName: "Anujaya Enterprises",
      accountNo: "94459826",
      branchEn: "Ruwanwella Branch"
    }
  });
  const [alertsData, setAlertsData] = useState(null);
  const [alertLogs, setAlertLogs] = useState([]);

  // ================= MODAL STATES =================
  // Global Modals
  const [isGlobalSaleModalOpen, setIsGlobalSaleModalOpen] = useState(false);
  const [selectedGlobalSale, setSelectedGlobalSale] = useState(null);
  const [isGlobalMachineModalOpen, setIsGlobalMachineModalOpen] = useState(false);
  const [selectedGlobalMachine, setSelectedGlobalMachine] = useState(null);
  const [isGlobalClientModalOpen, setIsGlobalClientModalOpen] = useState(false);
  const [selectedGlobalClient, setSelectedGlobalClient] = useState(null);
  const [globalClientModalMode, setGlobalClientModalMode] = useState('ADD');
  const [isGlobalDisburseModalOpen, setIsGlobalDisburseModalOpen] = useState(false);
  const [selectedGlobalDisbursement, setSelectedGlobalDisbursement] = useState(null);
  const [globalDisburseModalMode, setGlobalDisburseModalMode] = useState('ADD');
  const [globalTaxInvoiceData, setGlobalTaxInvoiceData] = useState(null);

  // Local Modals
  const [isLocalYardMachineModalOpen, setIsLocalYardMachineModalOpen] = useState(false);
  const [selectedLocalYardMachine, setSelectedLocalYardMachine] = useState(null);

  const [isLocalCustomerModalOpen, setIsLocalCustomerModalOpen] = useState(false);
  const [localCustomerModalMode, setLocalCustomerModalMode] = useState('ADD');
  const [selectedLocalCustomer, setSelectedLocalCustomer] = useState(null);

  const [isLocalPaymentModalOpen, setIsLocalPaymentModalOpen] = useState(false);
  const [localPaymentModalMode, setLocalPaymentModalMode] = useState('ADD');
  const [selectedLocalPayment, setSelectedLocalPayment] = useState(null);
  const [prefilledPaymentCustomer, setPrefilledPaymentCustomer] = useState(null);
  const [paymentModalActiveMonth, setPaymentModalActiveMonth] = useState('');

  const [isLocalReturnModalOpen, setIsLocalReturnModalOpen] = useState(false);
  const [selectedReturnCustomer, setSelectedReturnCustomer] = useState(null);
  const [prefilledReturnRental, setPrefilledReturnRental] = useState(null);

  const [isLocalPartnerModalOpen, setIsLocalPartnerModalOpen] = useState(false);
  const [selectedLocalPartner, setSelectedLocalPartner] = useState(null);

  const [isLocalPurchaseModalOpen, setIsLocalPurchaseModalOpen] = useState(false);
  const [selectedPartnerForPurchase, setSelectedPartnerForPurchase] = useState(null);

  const [isLocalPartnerReturnModalOpen, setIsLocalPartnerReturnModalOpen] = useState(false);
  const [selectedPartnerForReturn, setSelectedPartnerForReturn] = useState(null);

  const [isLocalPartnerPaymentModalOpen, setIsLocalPartnerPaymentModalOpen] = useState(false);
  const [selectedPartnerForPayment, setSelectedPartnerForPayment] = useState(null);

  const [isLocalExpenseModalOpen, setIsLocalExpenseModalOpen] = useState(false);
  const [selectedLocalExpense, setSelectedLocalExpense] = useState(null);

  const [isLocalAlertLogsModalOpen, setIsLocalAlertLogsModalOpen] = useState(false);
  const [isLocalQuotationModalOpen, setIsLocalQuotationModalOpen] = useState(false);

  // All 10 Documents Modal State
  const [localDocModalData, setLocalDocModalData] = useState(null);

  const refreshSnapshot = useCallback(async (onlyModule) => {
    const sequence = ++fetchSequence.current;
    const token = api.getAuthToken();
    const mutationVersion = api.getMutationVersion();
    if (!onlyModule || validated.current?.token !== token || validated.current?.version !== mutationVersion) {
      validated.current = { token, version: mutationVersion, resources: new Set() };
    }
    const resources = validated.current.resources;
    const sameSession = () => sequence === fetchSequence.current && token === api.getAuthToken();
    const isCurrent = () => sameSession() && mutationVersion === api.getMutationVersion();
    const canPublish = () => isCurrent() && !api.hasPendingMutations();
    const markFailed = (module, error) => {
      if (!sameSession()) return;
      if (module === 'connection') resources.clear();
      else resources.delete(module);
      if (!optionalReads.includes(module)) {
        api.setReadOnly(true);
        setDataStale(true);
      }
      setSnapshotErrors(previous => ({ ...previous, [module]: error.message }));
    };
    const setReady = values => setReadiness(previous => ({
      ...(previous?.token === token ? previous : { token }), ...values
    }));
    const refreshModule = (module, load) => withSnapshotRetry(async () => {
      const result = await load(error => markFailed(module, error));
      if (!canPublish()) return undefined;
      if (result) {
        resources.add(module);
        setSnapshotErrors(previous => ({ ...previous, [module]: null }));
      }
      return result;
    }, isCurrent, error => markFailed(module, error));

    setLoading(true);
    try {
      const role = await refreshModule('connection', async () => {
        const status = await api.getSystemStatus();
        if (!isCurrent()) return;
        if (status.success) setDbStatus(status.data);
        if (!status.success || !status.data?.db?.connected) {
          throw snapshotFailure(status.success ? { ...status, status: 503 } : status, '/system/status');
        }
        if (!currentUser || !token) return;
        const session = await api.verifySession();
        if (!canPublish()) return;
        if (!session.success || !['ADMIN', 'PARTNER'].includes(session.user?.role)) {
          throw snapshotFailure(session, '/auth/session');
        }
        setReady({ role: session.user.role });
        return session.user.role;
      });
      if (!role || !canPublish()) return;
      const admin = role === 'ADMIN';

      const readResource = (module, endpoint, request, publish) => refreshModule(module, async onFailure => {
        const [response] = await readSnapshot([[endpoint, request]], onFailure);
        if (!canPublish()) return;
        if (publish(response.data) === false) throw snapshotFailure(response, endpoint);
        setReady({ [module]: true });
        return true;
      });
      const selected = module => !onlyModule || [onlyModule].flat().includes(module);
      const global = selected('global') && refreshModule('global', async onFailure => {
        const requests = [
          ['/global/inventory', api.getGlobalInventory],
          ['/global/machine-ownership-rules', api.getMachineOwnershipRules],
          ['/global/disbursements', api.getGlobalDisbursements],
          ['/global/config', api.getGlobalConfig],
          ['/global/clients', api.getGlobalClients]
        ];
        if (admin) requests.push(['/global/china-operational-expenses', api.getChinaOperationalExpenses]);
        const [inventory, ownership, disbursements, settings, clients, expenses] = await readSnapshot(requests, onFailure);
        if (!canPublish()) return;
        if (!Array.isArray(inventory.data.machines) || !Array.isArray(inventory.data.sales)) {
          throw snapshotFailure(inventory, '/global/inventory');
        }
        setChinaExpenses(admin ? expenses.data : []);
        setPartnerExpenseTotals(admin ? null : inventory.data.expenseTotals || null);
        setGlobalMachines(inventory.data.machines);
        setGlobalSales(inventory.data.sales);
        setMachineOwnershipRules(ownership.data);
        setGlobalDisbursements(disbursements.data);
        setGlobalConfig(settings.data);
        setGlobalClients(clients.data);
        setReady({ global: true });
        return true;
      });

      const localReads = [
        ['config', '/local/config', api.getLocalConfig, data => {
          const settings = {
            ...data,
            companyInfo: data.companyInfo || data.company,
            bankInfo: data.bankInfo || data.bank
          };
          setLocalConfig(settings);
          setDocumentConfig(settings);
        }],
        ['fleet', '/local/machines', api.getLocalMachines, setLocalMachines],
        ['customers', '/local/customers', api.getLocalCustomers, setLocalCustomers],
        ['payments', '/local/payments', api.getLocalPayments, setLocalPayments],
        ['expenses', '/local/expenses', api.getLocalExpenses, setLocalExpenses],
        ['partners', '/local/partners', api.getLocalPartners, setLocalPartners]
      ];
      const runLocal = reads => admin
        ? reads.filter(([module]) => selected(module)).map(args => readResource(...args))
        : [];
      await Promise.all([global, ...runLocal(localReads)]);
      if (canPublish() && resources.has('global') &&
          (!admin || localWriteRequirements.every(module => resources.has(module)))) {
        api.setReadOnly(false);
        setDataStale(false);
      }
      if (!canPublish()) return;
      await Promise.all(runLocal([
        ['alerts', '/alerts/overview', api.getAlertsOverview, data => {
          if (!Array.isArray(data.activeAlerts) || !data.counts) return false;
          setAlertsData(data);
        }],
        ['alertLogs', '/alerts/logs', api.getAlertLogs, setAlertLogs]
      ]));
    } finally {
      if (sequence === fetchSequence.current) setLoading(false);
    }
  }, [currentUser]);

  const fetchAllData = useCallback(() => scheduleSnapshot(refreshSnapshot, api.getMutationVersion()),
    [refreshSnapshot, scheduleSnapshot]);
  const retryModule = module => module === 'connection' ? fetchAllData()
    : scheduleSnapshot(() => refreshSnapshot(module), api.getMutationVersion(), true);

  useEffect(() => {
    api.setReadOnly(true);
    setReadiness(null);
    validated.current = null;
    pendingReturn.current = null;
    pendingRegistration.current = null;
    setDataStale(true);
    setSnapshotErrors({});
    setDocumentConfig(null);
    api.setUnavailableHandler(({ mutation } = {}) => {
      setDataStale(true);
      if (mutation) {
        validated.current = null;
        queueMicrotask(() => scheduleSnapshot(refreshSnapshot, api.getMutationVersion(), true));
      }
    });
    let stopped = false;
    let timer;
    const poll = async () => {
      await fetchAllData();
      if (!stopped) timer = setTimeout(poll, 20000);
    };
    const reconnect = () => scheduleSnapshot(refreshSnapshot, api.getMutationVersion(), true);
    poll();
    window.addEventListener('online', reconnect);
    return () => {
      stopped = true;
      fetchSequence.current++;
      api.setUnavailableHandler(null);
      clearTimeout(timer);
      window.removeEventListener('online', reconnect);
    };
  }, [fetchAllData, refreshSnapshot, scheduleSnapshot]);

  // Global 401 unauthorized / invalidated session handler
  useEffect(() => {
    api.setUnauthorizedHandler((errPayload) => {
      api.clearAuthToken();
      sessionStorage.removeItem('consortium_erp_user');
      sessionStorage.removeItem('consortium_erp_path');
      localStorage.removeItem('consortium_erp_user');
      localStorage.removeItem('consortium_erp_path');
      clearChinaSession();
      setCurrentUser(null);
      setActiveGlobalTab('dashboard');
      setActiveLocalTab('dashboard');
      setAuthNotice({
        type: 'warning',
        message: errPayload?.message || 'Your session has expired or been invalidated. Please log in again.'
      });
    });
    return () => api.setUnauthorizedHandler(null);
  }, [clearChinaSession]);

  // Enforce partner role strictly to global path and block direct/manual access to Admin-only views or URLs
  useEffect(() => {
    const checkUrlAndRoleGuards = () => {
      const pathLower = (window.location.pathname || '').toLowerCase();
      const hashLower = (window.location.hash || '').toLowerCase();
      const searchParams = new URLSearchParams(window.location.search || '');
      const tabParam = (searchParams.get('tab') || '').toLowerCase();

      const requestingSettings =
        pathLower.includes('company-settings') ||
        pathLower.includes('settings') ||
        hashLower.includes('company-settings') ||
        hashLower.includes('settings') ||
        tabParam === 'company_settings' ||
        tabParam === 'company-settings' ||
        tabParam === 'settings';

      if (currentUser?.role !== 'ADMIN') {
        if (requestingSettings) {
          window.history.replaceState(null, '', '/');
        }
        if (activeGlobalTab === 'company_settings' || activeGlobalTab === 'china_import') {
          setActiveGlobalTab('dashboard');
        }
        if (activeLocalTab === 'company_settings') {
          setActiveLocalTab('dashboard');
        }
      } else if (requestingSettings) {
        if (currentPath === 'local') setActiveLocalTab('company_settings');
        else setActiveGlobalTab('company_settings');
      }

      if (currentUser?.role === 'PARTNER' && currentPath !== 'global') {
        setCurrentPath('global');
        sessionStorage.setItem('consortium_erp_path', 'global');
      }
    };

    checkUrlAndRoleGuards();
    window.addEventListener('hashchange', checkUrlAndRoleGuards);
    window.addEventListener('popstate', checkUrlAndRoleGuards);
    return () => {
      window.removeEventListener('hashchange', checkUrlAndRoleGuards);
      window.removeEventListener('popstate', checkUrlAndRoleGuards);
    };
  }, [currentUser, currentPath, activeGlobalTab, activeLocalTab]);

  // Handle Path Switching
  const handlePathChange = (newPath) => {
    if (currentUser?.role === 'PARTNER') {
      return; // Partner is strictly restricted to global path
    }
    setCurrentPath(newPath);
    sessionStorage.setItem('consortium_erp_path', newPath);
  };

  // Login handler
  const handleLoginSuccess = (user, token) => {
    if (token) {
      api.setAuthToken(token);
    }
    setAuthNotice(null);
    setCurrentUser(user);
    if (user.role === 'PARTNER') {
      setCurrentPath('global');
      setActiveGlobalTab('dashboard');
      setActiveLocalTab('dashboard');
      sessionStorage.setItem('consortium_erp_path', 'global');
    } else if (user.path === 'local' || user.path === 'global') {
      setCurrentPath(user.path);
      sessionStorage.setItem('consortium_erp_path', user.path);
    }
    sessionStorage.setItem('consortium_erp_user', JSON.stringify(user));
    // Clear any lingering localStorage auth so it never persists indefinitely on a machine
    localStorage.removeItem('consortium_erp_user');
    addToast(`Authenticated as ${user.title} (${user.role})`, "success");
  };

  const handleLogout = () => {
    api.logout().catch(() => {});
    api.clearAuthToken();
    clearChinaSession();
    setCurrentUser(null);
    setActiveGlobalTab('dashboard');
    setActiveLocalTab('dashboard');
    sessionStorage.removeItem('consortium_erp_user');
    sessionStorage.removeItem('consortium_erp_path');
    localStorage.removeItem('consortium_erp_user');
    localStorage.removeItem('consortium_erp_path');
    addToast("Session terminated. Navigated to secure login terminal.", "info");
  };

  const handlePasswordChanged = () => {
    api.clearAuthToken();
    sessionStorage.removeItem('consortium_erp_user');
    sessionStorage.removeItem('consortium_erp_path');
    localStorage.removeItem('consortium_erp_user');
    localStorage.removeItem('consortium_erp_path');
    clearChinaSession();
    setCurrentUser(null);
    setActiveGlobalTab('dashboard');
    setActiveLocalTab('dashboard');
    setAuthNotice({
      type: 'success',
      message: 'Password changed successfully. Please log in using your new administrator password.'
    });
  };

  const handleOpenCompanySettings = () => {
    if (currentUser?.role !== 'ADMIN') return;
    if (currentPath === 'local') {
      setActiveLocalTab('company_settings');
    } else {
      setActiveGlobalTab('company_settings');
    }
  };

  const handleCompanySettingsUpdated = (updatedData) => {
    if (!updatedData) return;
    const updateConfig = prev => ({
      ...prev,
      ...(updatedData.localConfig || {}),
      company: updatedData.company || prev.company,
      companyInfo: updatedData.company || prev.companyInfo,
      bank: updatedData.bank || prev.bank,
      bankInfo: updatedData.bank || prev.bankInfo,
      alertSettings: updatedData.alertSettings || prev.alertSettings
    });
    setLocalConfig(updateConfig);
    setDocumentConfig(prev => prev && updateConfig(prev));
    if (updatedData.globalConfig?.usdRate !== undefined) {
      setGlobalConfig(prev => ({ ...prev, usdRate: updatedData.globalConfig.usdRate }));
    }
  };

  async function printGlobalInvoice(saleOrId) {
    const sale = typeof saleOrId === 'string' ? globalSales.find(row => row.id === saleOrId) : saleOrId;
    if (!sale) return;
    const request = ++invoiceSequence.current;
    if (!sale.sourceOrderId) {
      setChinaInvoice(null);
      setGlobalTaxInvoiceData({ sale, machine: globalMachines.find(machine => machine.id === sale.machineId) });
      return;
    }
    if (currentUser?.role !== 'ADMIN' || !documentConfig) return;
    const token = api.getAuthToken();
    const response = await api.getChinaOrderInvoice(sale.sourceOrderId);
    if (request !== invoiceSequence.current || token !== api.getAuthToken()) return;
    if (response.success) setChinaInvoice(response.data);
    else addToast(response.error, 'error');
  }

  // ================= GLOBAL METRICS CALCULATIONS =================
  const globalMetrics = useMemo(() => {
    const usdRate = globalConfig.usdRate || 330;
    let totalRevenue = 0;
    let totalCost = 0;
    let totalTaxes = 0;
    let totalPaidRevenue = 0;
    let pendingReceivables = 0;
    const openInvoices = new Set();
    const invoiceIds = new Set();
    let totalUnitsSold = 0;

    let profitAnujaya = 0;
    let profitGlobal = 0;
    let profitShared5050 = 0;
    let profitGlobal100 = 0;
    let profitAnujaya100 = 0;

    const validSales = (globalSales || []).filter(s => !s.cancelled);
    const salesCount = validSales.length;

    validSales.forEach(s => {
      const machine = (globalMachines || []).find(m => m.id === s.machineId) || {};
      const { qty, totalRevenue: rev, totalCost: cost, netProfit: saleNetProfit, paidAmount: paid, receivable: due } =
        saleAmounts(s, machine, usdRate);
      totalRevenue += rev;
      totalCost += cost;
      totalTaxes += qty * Number(machine.taxLKR ?? 0);
      totalUnitsSold += qty;

      // Profit sharing allocation per transaction (supports item-linked ownership ratios or legacy split)
      const hasExplicitRatio = s.anujayaProfitShare !== null && s.anujayaProfitShare !== undefined && s.globalProfitShare !== null && s.globalProfitShare !== undefined;
      if (hasExplicitRatio) {
        const aShare = saleNetProfit * Number(s.anujayaProfitShare);
        const gShare = saleNetProfit * Number(s.globalProfitShare);
        profitAnujaya += aShare;
        profitGlobal += gShare;
        if (Number(s.globalProfitShare) === 1 && Number(s.anujayaProfitShare) === 0) {
          profitGlobal100 += saleNetProfit;
        } else if (Number(s.anujayaProfitShare) === 1 && Number(s.globalProfitShare) === 0) {
          profitAnujaya100 += saleNetProfit;
        } else {
          profitShared5050 += saleNetProfit;
        }
      } else if (s.profitAllocation === 'GLOBAL_100' || s.ownershipCategory === 'GLOBAL_EXCLUSIVE') {
        profitGlobal += saleNetProfit;
        profitGlobal100 += saleNetProfit;
      } else if (s.profitAllocation === 'ANUJAYA_100') {
        profitAnujaya += saleNetProfit;
        profitAnujaya100 += saleNetProfit;
      } else {
        // Standard 50/50 Consortium split
        profitAnujaya += saleNetProfit * 0.5;
        profitGlobal += saleNetProfit * 0.5;
        profitShared5050 += saleNetProfit;
      }

      totalPaidRevenue += paid;
      pendingReceivables += due;
      const invoiceId = s.orderInvoiceNo || s.id;
      invoiceIds.add(invoiceId);
      if (s.paymentStatus !== 'PAID' || due > 0) openInvoices.add(invoiceId);
    });

    const grossProfit = totalRevenue - totalCost;
    const operating = partnerExpenseTotals || expenseTotals(chinaExpenses);
    const netProfit = grossProfit - operating.incurred;
    profitAnujaya -= operating.anujaya;
    profitGlobal -= operating.global;
    const partnerShare = netProfit * 0.5;

    // Disbursements by partner (X = Anujaya, Y = Global)
    const drawAnujaya = (globalDisbursements || [])
      .filter(d => d.partner === 'X' || d.partner === 'ANUJAYA')
      .reduce((sum, d) => sum + (parseFloat(d.amount) || 0), 0);
    const drawGlobal = (globalDisbursements || [])
      .filter(d => d.partner === 'Y' || d.partner === 'GLOBAL')
      .reduce((sum, d) => sum + (parseFloat(d.amount) || 0), 0);
    const totalDisbursed = drawAnujaya + drawGlobal;

    const balAnujaya = profitAnujaya - drawAnujaya;
    const balGlobal = profitGlobal - drawGlobal;

    const totalBal = Math.max(0, balAnujaya) + Math.max(0, balGlobal);
    const balanceGaugeX = totalBal > 0 ? Math.round((Math.max(0, balAnujaya) / totalBal) * 100) : 50;
    const balanceGaugeY = 100 - balanceGaugeX;

    const retainedConsortiumCapital = netProfit - totalDisbursed;

    // Inventory Valuation & Capacity
    let remainingStockValuation = 0;
    let totalFleetCapacity = 0;
    let totalAvailableUnits = 0;

    globalStockRows(globalMachines, globalSales).forEach(machine => {
      const cost = (Number(machine.usdPrice ?? 0) * usdRate) + Number(machine.taxLKR ?? 0);
      totalFleetCapacity += machine.grossStock;
      totalAvailableUnits += machine.availableStock;
      remainingStockValuation += machine.availableStock * cost;
    });

    const inventoryValuation = remainingStockValuation;
    const marginPct = totalRevenue > 0 ? ((netProfit / totalRevenue) * 100).toFixed(1) : "0.0";
    const soldPct = totalFleetCapacity > 0 ? ((totalUnitsSold / totalFleetCapacity) * 100).toFixed(1) : "0.0";
    const cashReserve = (globalConfig.openingCapitalReserve || 15000000) + totalPaidRevenue - totalDisbursed - operating.cashPaid;

    return {
      grossRevenue: totalRevenue,
      totalRevenue,
      totalCOGS: totalCost,
      totalCost,
      totalTaxes,
      grossProfit,
      netProfit,
      partnerShare,
      profitAnujaya,
      profitGlobal,
      profitShared5050,
      profitGlobal100,
      profitAnujaya100,
      salesCount,
      totalUnitsSold,
      marginPct,
      totalFleetCapacity,
      totalAvailableUnits,
      soldPct,
      remainingStockValuation,
      inventoryValuation,
      totalReceivables: pendingReceivables,
      pendingReceivables,
      pendingInvoices: openInvoices.size,
      invoiceCount: invoiceIds.size,
      operating,
      drawAnujaya,
      drawGlobal,
      totalDisbursed,
      balAnujaya,
      balGlobal,
      balanceGaugeX,
      balanceGaugeY,
      retainedConsortiumCapital,
      skuCount: (globalMachines || []).length,
      cashReserve,
      totalPaidRevenue
    };
  }, [globalSales, globalMachines, globalConfig, globalDisbursements, chinaExpenses, partnerExpenseTotals]);

  const globalBrandBreakdown = useMemo(() => {
    const brands = new Map();
    for (const machine of globalStockRows(globalMachines, globalSales)) {
      const brand = (machine.brand || 'Other').toUpperCase();
      const row = brands.get(brand) || { brand, total: 0, available: 0 };
      row.total += machine.grossStock;
      row.available += machine.availableStock;
      brands.set(brand, row);
    }
    return [...brands.values()].map(row => ({
      ...row, pct: Math.round(row.available / Math.max(row.total, 1) * 100)
    })).sort((a, b) => b.total - a.total);
  }, [globalMachines, globalSales]);

  const enrichedRecentSales = useMemo(() => {
    return (globalSales || [])
      .filter(s => !s.cancelled)
      .slice(0, 8)
      .map(sale => {
        const machine = (globalMachines || []).find(m => m.id === sale.machineId);
        const qty = parseInt(sale.qty) || 1;
        const unitPrice = parseFloat(sale.unitPrice) || 0;
        return {
          ...sale,
          machineBrand: machine?.brand || 'JUKI',
          machineModel: machine?.model || sale.machineId,
          totalRevenue: qty * unitPrice
        };
      });
  }, [globalSales, globalMachines]);

  // ================= LOCAL METRICS CALCULATIONS =================
  const localMetrics = useMemo(() => {
    const activeMonth = viewedLocalMonth || localConfig.activeMonth || '2026-03';
    const allMonths = localConfig.allMonths || ['2026-01', '2026-02', '2026-03'];
    const activeYM = getYearMonth(activeMonth);
    const mIdx = allMonths.indexOf(activeMonth);

    let totalActiveMachines = 0;
    let activeClients = 0;
    let totalMonthlyIncome = 0;
    let totalArrears = 0;

    (localCustomers || []).filter(c => !c.isArchived).forEach(c => {
      const activeRentals = (c.rentals || []).filter(r => isMachineRentedInMonth(r, activeYM));
      if (activeRentals.length > 0) {
        activeClients += 1;
        totalActiveMachines += activeRentals.length;
      }

      const clientMonthlyRent = activeRentals.reduce((s, r) => s + getRentForMonth(r, activeYM), 0);
      totalMonthlyIncome += clientMonthlyRent;

      // Calculate past arrears
      let prevBal = Number(c.baseOpeningBalance || 0);
      if (mIdx > 0) {
        for (let i = 0; i < mIdx; i++) {
          const prevMonth = allMonths[i];
          const prevYM = getYearMonth(prevMonth);
          const prevRent = (c.rentals || []).filter(r => isMachineRentedInMonth(r, prevYM)).reduce((s, r) => s + getRentForMonth(r, prevYM), 0);
          const prevPaid = (localPayments || []).filter(p => p.customerId === c.id && paymentBelongsToYM(p, prevYM))
            .reduce((s, p) => s + (Number(p.amount) || 0), 0);
          prevBal = Math.max(0, prevBal + prevRent - prevPaid);
        }
      }
      totalArrears += prevBal;
    });

    const totalPaid = (localPayments || []).filter(p => paymentBelongsToYM(p, activeYM))
      .reduce((s, p) => s + (Number(p.amount) || 0), 0);

    const totalReceivables = Math.max(0, totalMonthlyIncome + totalArrears - totalPaid);
    const totalExpenses = (localExpenses || []).filter(expense => {
      const date = expense.date || expense.createdAt?.slice(0, 10);
      return date?.slice(0, 7) === `${activeYM.year}-${String(activeYM.month + 1).padStart(2, '0')}`;
    }).reduce((sum, expense) => sum + Number(expense.amount ?? 0), 0);
    const netProfit = totalPaid - totalExpenses;

    const totalPartnerPayables = (localPartners || []).reduce((s, p) => {
      const pur = (p.purchases || []).reduce((sum, i) => sum + (Number(i.qty || 1) * Number(i.unitPrice || 0)), 0);
      const ret = (p.returns || []).reduce((sum, i) => sum + (Number(i.qty || 1) * Number(i.unitPrice || 0)), 0);
      const paid = (p.payments || []).reduce((sum, pay) => sum + Number(pay.amount || 0), 0);
      return s + (Number(p.baseOpeningBalance || 0) + pur - ret - paid);
    }, 0);

    const totalDemand = totalMonthlyIncome + totalArrears;
    const collectionRate = totalDemand > 0 ? Math.round((totalPaid / totalDemand) * 100) : 0;

    return {
      totalActiveMachines,
      activeClients,
      totalMonthlyIncome,
      totalArrears,
      totalPaid,
      totalReceivables,
      totalExpenses,
      netProfit,
      totalPartnerPayables,
      collectionRate
    };
  }, [viewedLocalMonth, localCustomers, localPayments, localExpenses, localPartners, localConfig]);

  // ================= ACTION HANDLERS =================
  // Global: Change USD Rate
  const handleUsdRateChange = async (newRate) => {
    try {
      const res = await api.updateGlobalConfig({ usdRate: newRate });
      if (res.success) {
        setGlobalConfig(prev => ({ ...prev, usdRate: newRate }));
        addToast(`USD Spot Rate updated to ${newRate} LKR`, "success");
      } else addToast(res.error || "Failed to update USD rate", "error");
    } catch {
      addToast("Failed to update USD rate", "error");
    }
  };

  // Global: Reset Baseline
  // Global: Add/Edit Machine
  const handleSaveGlobalMachine = async (machineData) => {
    try {
      if (selectedGlobalMachine && selectedGlobalMachine.id) {
        const res = await api.updateGlobalMachine(selectedGlobalMachine.id, {
          ...machineData,
          updatedAt: selectedGlobalMachine.updatedAt,
          initialStock: machineData.initialStock === (selectedGlobalMachine.initialStock ?? selectedGlobalMachine.stock ?? 0)
            ? undefined : machineData.initialStock
        });
        if (res.success) {
          setGlobalMachines(prev => prev.map(m => m.id === selectedGlobalMachine.id ? res.data : m));
          addToast(`Machinery SKU ${res.data.id || selectedGlobalMachine.id} specs updated!`, "success");
          setIsGlobalMachineModalOpen(false);
          setSelectedGlobalMachine(null);
        } else {
          addToast(res.error || "Failed to update machinery specs", "error");
        }
      } else {
        const res = await api.addGlobalMachine(machineData);
        if (res.success) {
          setGlobalMachines(prev => {
            const exists = prev.some(m => m.id === res.data.id);
            if (exists) {
              return prev.map(m => m.id === res.data.id ? res.data : m);
            }
            return [res.data, ...prev];
          });
          addToast(`New machinery SKU ${res.data.id} registered into Global fleet!`, "success");
          setIsGlobalMachineModalOpen(false);
          setSelectedGlobalMachine(null);
        } else {
          addToast(res.error || "Failed to register global machine", "error");
        }
      }
    } catch (err) {
      addToast("Failed to save machine: " + err.message, "error");
    }
  };

  const handleDeleteGlobalMachine = async (id) => {
    if (!window.confirm("Are you sure you want to remove this model from the global inventory?")) return;
    try {
      const res = await api.deleteGlobalMachine(id);
      if (res.success) {
        setGlobalMachines(prev => prev.filter(m => m.id !== id));
        addToast("Machinery model removed from fleet.", "info");
      } else {
        addToast(res.error || "Failed to delete machine", "error");
      }
    } catch {
      addToast("Failed to delete machine", "error");
    }
  };

  // Global: Add/Edit Sale
  const handleSaveGlobalSale = async (saleData) => {
    try {
      if (selectedGlobalSale && selectedGlobalSale.id) {
        const res = await api.updateGlobalSale(selectedGlobalSale.id, { ...saleData, __v: selectedGlobalSale.__v ?? 0 });
        if (res.success) {
          setGlobalSales(prev => prev.map(s => s.id === selectedGlobalSale.id ? res.data : s));
          fetchAllData();
          addToast("Sale invoice updated successfully!", "success");
          setIsGlobalSaleModalOpen(false);
          setSelectedGlobalSale(null);
        } else {
          addToast(res.error || "Failed to update sale invoice", "error");
        }
      } else {
        const res = await api.addGlobalSale(saleData);
        if (res.success) {
          setGlobalSales(prev => [res.data, ...prev.filter(sale => sale.id !== res.data.id)]);
          fetchAllData();
          addToast(`Sale recorded! Invoice #${res.data.id || res.data.invoiceNo} generated.`, "success");

          // Preview generated Official Tax Invoice
          const machine = globalMachines.find(m => m.id === saleData.machineId);
          setGlobalTaxInvoiceData({ sale: res.data, machine });
          setIsGlobalSaleModalOpen(false);
          setSelectedGlobalSale(null);
        } else {
          addToast(res.error || "Failed to record sale", "error");
        }
      }
    } catch (err) {
      addToast("Failed to save sale: " + err.message, "error");
    }
  };

  const handleDeleteGlobalSale = async (id) => {
    try {
      const res = await api.updateGlobalSale(id, { cancelled: true });
      if (res.success) {
        setGlobalSales(prev => prev.map(s => s.id === id ? res.data : s));
        fetchAllData();
        addToast(`Sale #${id} cancelled and inventory restored to warehouse!`, "info");
      } else {
        addToast(res.error || "Failed to cancel sale", "error");
      }
    } catch {
      addToast("Failed to cancel sale", "error");
    }
  };

  const handleRestoreGlobalSale = async (id) => {
    try {
      const res = await api.updateGlobalSale(id, { cancelled: false });
      if (res.success) {
        setGlobalSales(prev => prev.map(s => s.id === id ? res.data : s));
        fetchAllData();
        addToast(`Sale #${id} restored to active sales ledger!`, "success");
      } else {
        addToast(res.error || "Failed to restore sale", "error");
      }
    } catch {
      addToast("Failed to restore sale", "error");
    }
  };

  const handlePermanentDeleteGlobalSale = async (id) => {
    try {
      const res = await api.deleteGlobalSale(id);
      if (res.success) {
        setGlobalSales(prev => prev.filter(s => s.id !== id));
        addToast(`Sale #${id} permanently purged from system.`, "info");
      } else {
        addToast(res.error || "Failed to delete sale", "error");
      }
    } catch {
      addToast("Failed to delete sale", "error");
    }
  };

  // Global: Settle / Mark Sale as Fully Paid
  const handleMarkGlobalSaleFullyPaid = async (sale) => {
    try {
      const { totalRevenue } = saleAmounts(sale);
      const updatedData = {
        __v: sale.__v ?? 0,
        paymentStatus: 'PAID',
        paidAmount: totalRevenue
      };
      const res = await api.updateGlobalSale(sale.id, updatedData);
      if (res.success) {
        setGlobalSales(prev => prev.map(s => s.id === sale.id ? res.data : s));
        addToast(`Invoice #${sale.id} marked as fully settled / paid!`, "success");
      } else addToast(res.error || "Failed to update payment status", "error");
    } catch {
      addToast("Failed to update payment status", "error");
    }
  };

  // Global: Add/Edit/Delete Apparel Client
  const handleSaveGlobalClient = async (clientData, mode) => {
    try {
      if (mode === 'EDIT' || (selectedGlobalClient && selectedGlobalClient.id)) {
        const targetId = selectedGlobalClient?.id || clientData.id;
        const res = await api.updateGlobalClient(targetId, clientData);
        if (res.success) {
          setGlobalClients(prev => prev.map(c => c.id === targetId ? res.data : c));
          addToast(`Client profile for ${res.data.name || clientData.name} updated!`, "success");
          setIsGlobalClientModalOpen(false);
          setSelectedGlobalClient(null);
        } else {
          addToast(res.error || "Failed to update apparel client", "error");
        }
      } else {
        const res = await api.addGlobalClient(clientData);
        if (res.success) {
          setGlobalClients(prev => [res.data, ...prev]);
          addToast(`Apparel client ${res.data.name} (${res.data.code}) registered!`, "success");
          setIsGlobalClientModalOpen(false);
          setSelectedGlobalClient(null);
        } else {
          addToast(res.error || "Failed to register apparel client", "error");
        }
      }
    } catch {
      addToast("Failed to save apparel client", "error");
    }
  };

  const handleDeleteGlobalClient = async (id) => {
    if (!window.confirm("Are you sure you want to remove this apparel client from master directory?")) return;
    try {
      const res = await api.deleteGlobalClient(id);
      if (res.success) {
        setGlobalClients(prev => prev.filter(c => c.id !== id));
        addToast("Client profile removed from master directory.", "info");
      } else addToast(res.error || "Failed to delete client", "error");
    } catch {
      addToast("Failed to delete client", "error");
    }
  };

  // Global: Add/Edit/Delete Disburse Funds
  const handleSaveGlobalDisbursement = async (data, mode) => {
    try {
      if (mode === 'EDIT' || (selectedGlobalDisbursement && selectedGlobalDisbursement.id)) {
        const targetId = selectedGlobalDisbursement?.id || data.id;
        const res = await api.updateGlobalDisbursement(targetId, data);
        if (res.success) {
          setGlobalDisbursements(prev => prev.map(d => d.id === targetId ? res.data : d));
          addToast(`Capital Draw #${targetId} updated successfully!`, "success");
          setIsGlobalDisburseModalOpen(false);
          setSelectedGlobalDisbursement(null);
        } else {
          addToast(res.error || "Failed to update disbursement", "error");
        }
      } else {
        const res = await api.addGlobalDisbursement(data);
        if (res.success) {
          setGlobalDisbursements(prev => [res.data, ...prev]);
          addToast(`Disbursement of LKR ${data.amount} recorded for ${data.partner === 'X' ? 'Anujaya' : 'Global'}!`, "success");
          setIsGlobalDisburseModalOpen(false);
          setSelectedGlobalDisbursement(null);
        } else {
          addToast(res.error || "Failed to record disbursement", "error");
        }
      }
    } catch {
      addToast("Failed to process disbursement", "error");
    }
  };

  const handleDeleteGlobalDisbursement = async (id) => {
    try {
      const res = await api.deleteGlobalDisbursement(id);
      if (res.success) {
        setGlobalDisbursements(prev => prev.filter(d => d.id !== id));
        addToast(`Capital draw #${id} deleted and partner balance restored.`, "info");
      } else {
        addToast(res.error || "Failed to delete disbursement", "error");
      }
    } catch {
      addToast("Failed to delete disbursement", "error");
    }
  };

  // ================= LOCAL ACTION HANDLERS =================
  // Local: Month Switch & Creation
  const handleSwitchLocalMonth = (newMonth) => {
    setViewedLocalMonth(newMonth);
  };

  const handleCreateNewLocalMonth = async () => {
    const { year, month } = getYearMonth(localConfig.activeMonth);
    const next = new Date(Date.UTC(year, month + 1, 1));
    if (!Number.isFinite(next.getTime())) return addToast('Select a valid active billing month.', 'error');
    const nextMonth = next.toISOString().slice(0, 7);
    const res = await api.updateLocalConfig({ activeMonth: nextMonth, allMonths: [nextMonth] });
    if (!res.success) return addToast(res.error || 'Failed to initialize the billing cycle.', 'error');
    setLocalConfig(prev => ({ ...prev, activeMonth: res.data.activeMonth, allMonths: res.data.allMonths }));
    setViewedLocalMonth(null);
    addToast(`Created and selected billing cycle ${nextMonth}`, 'success');
  };

  // Local: Alerts & Emails
  const handleSendSingleAlert = async (customerId) => {
    try {
      const res = await api.sendCustomerAlert(customerId);
      if (res.success) {
        addToast(`Automated alert email dispatched to ${res.data.customerName}!`, "success");
        // Refresh alerts and logs
        await retryModule(['alerts', 'alertLogs']);
      } else {
        addToast(res.error || "Failed to send alert email", "error");
      }
    } catch {
      addToast("SMTP delivery error while sending alert", "error");
    }
  };

  const handleSendBatchAlerts = async () => {
    try {
      const res = await api.sendBatchAlerts();
      if (res.success) {
        addToast(`Batch complete: Dispatched ${res.sentCount} alert emails!`, "success");
        await retryModule(['alerts', 'alertLogs']);
      } else {
        addToast(res.error || "Failed to send batch alerts", "error");
      }
    } catch {
      addToast("Batch alert delivery failed", "error");
    }
  };

  // Local: Yard Machine
  const handleSaveLocalYardMachine = async (machineData) => {
    try {
      if (selectedLocalYardMachine) {
        const res = await api.updateLocalMachine(selectedLocalYardMachine.id, { ...machineData, __v: selectedLocalYardMachine.__v ?? 0 });
        if (res.success) {
          setLocalMachines(prev => prev.map(m => m.id === selectedLocalYardMachine.id ? res.data : m));
          fetchAllData();
          addToast("Yard machinery unit updated successfully!", "success");
          setIsLocalYardMachineModalOpen(false);
          setSelectedLocalYardMachine(null);
        } else {
          addToast(res.error || "Failed to update yard machine", "error");
        }
      } else {
        const res = await api.addLocalMachine(machineData);
        if (res.success) {
          setLocalMachines(prev => [res.data, ...prev]);
          fetchAllData();
          addToast("New machine registered into Kosgama Yard Fleet!", "success");
          setIsLocalYardMachineModalOpen(false);
          setSelectedLocalYardMachine(null);
        } else {
          addToast(res.error || "Failed to register yard machine", "error");
        }
      }
    } catch (err) {
      addToast("Failed to save yard machine: " + err.message, "error");
    }
  };

  const handleDeleteLocalYardMachine = async (id) => {
    try {
      const res = await api.deleteLocalMachine(id);
      if (res.success) {
        setLocalMachines(prev => prev.filter(m => m.id !== id));
        fetchAllData();
        addToast("Machine removed from yard fleet.", "info");
      } else {
        addToast(res.error || "Failed to delete machine", "error");
      }
    } catch {
      addToast("Failed to delete machine", "error");
    }
  };

  // Local: Customer Add/Edit
  const handleSaveLocalCustomer = async (custData) => {
    try {
      if (localCustomerModalMode === 'EDIT' && selectedLocalCustomer) {
        const res = await api.updateLocalCustomer(selectedLocalCustomer.id, { ...custData, rentals: undefined, __v: selectedLocalCustomer.__v ?? 0 });
        if (res.success) {
          setLocalCustomers(prev => prev.map(c => c.id === selectedLocalCustomer.id ? res.data : c));
          fetchAllData();
          addToast("Client account & machinery allocations updated!", "success");
          setIsLocalCustomerModalOpen(false);
          setSelectedLocalCustomer(null);
        } else {
          addToast(res.error || "Failed to update customer", "error");
        }
      } else {
        const token = api.getAuthToken();
        const pending = pendingRegistration.current;
        const body = pending?.token === token && pending.body.id === custData.id ? pending.body : custData;
        const res = await api.addLocalCustomer(body);
        if (res.uncertain) pendingRegistration.current = { token, body };
        else if (res.success || res.status !== 503) pendingRegistration.current = null;
        if (res.success) {
          setLocalCustomers(prev => [res.data, ...prev.filter(customer => customer.id !== res.data.id)]);
          fetchAllData();
          addToast("New Garment Manufacturer registered!", "success");
          setIsLocalCustomerModalOpen(false);
          setSelectedLocalCustomer(null);
        } else {
          addToast(res.error || "Failed to register customer", "error");
        }
      }
    } catch (err) {
      addToast("Failed to save customer: " + err.message, "error");
    }
  };

  const handleToggleArchiveLocalCustomer = async (cust) => {
    try {
      const updated = { isArchived: !cust.isArchived, __v: cust.__v ?? 0 };
      const res = await api.updateLocalCustomer(cust.id, updated);
      if (res.success) {
        setLocalCustomers(prev => prev.map(c => c.id === cust.id ? res.data : c));
        addToast(cust.isArchived ? "Customer unarchived!" : "Customer archived.", "info");
      } else addToast(res.error || "Failed to archive customer", "error");
    } catch {
      addToast("Failed to archive customer", "error");
    }
  };

  const handleDeleteLocalCustomer = async (id) => {
    try {
      const res = await api.deleteLocalCustomer(id);
      if (res.success) {
        setLocalCustomers(prev => prev.filter(c => c.id !== id));
        addToast("Customer deleted from database.", "info");
      } else addToast(res.error || "Failed to delete customer", "error");
    } catch {
      addToast("Failed to delete customer", "error");
    }
  };

  const handleAssignCustomerMachine = async (customerId, newRental) => {
    try {
      const customer = localCustomers.find(c => c.id === customerId);
      if (!customer) return;
      const updatedRentals = [...(customer.rentals || []), newRental];
      const res = await api.updateLocalCustomer(customerId, { rentals: updatedRentals, __v: customer.__v ?? 0 });
      if (res.success) {
        setLocalCustomers(prev => prev.map(c => c.id === customerId ? res.data : c));
        fetchAllData();
        addToast(`Assigned ${newRental.model} (${newRental.serialNumber}) to ${customer.name}!`, "success");
        return true;
      }
      addToast(res.error || 'Failed to assign machine to client', 'error');
    } catch {
      addToast("Failed to assign machine to client", "error");
    }
  };

  const handleUpdateCustomerRental = async (customerId, updatedRental) => {
    try {
      const customer = localCustomers.find(c => c.id === customerId);
      if (!customer) return;
      const updatedRentals = (customer.rentals || []).map(r =>
        r.machineId === updatedRental.machineId ? updatedRental : r
      );
      const res = await api.updateLocalCustomer(customerId, { rentals: updatedRentals, __v: customer.__v ?? 0 });
      if (res.success) {
        setLocalCustomers(prev => prev.map(c => c.id === customerId ? res.data : c));
        fetchAllData();
        addToast(`Fleet item ${updatedRental.model || ''} updated!`, "success");
      } else addToast(res.error || "Failed to update fleet item", "error");
    } catch {
      addToast("Failed to update fleet item", "error");
    }
  };

  const handleDeleteCustomerRental = async (customerId, machineId) => {
    try {
      const customer = localCustomers.find(c => c.id === customerId);
      if (!customer) return;
      const deletedItem = (customer.rentals || []).find(r => r.machineId === machineId);
      const updatedRentals = (customer.rentals || []).filter(r => r.machineId !== machineId);
      const res = await api.updateLocalCustomer(customerId, { rentals: updatedRentals, __v: customer.__v ?? 0 });
      if (res.success) {
        setLocalCustomers(prev => prev.map(c => c.id === customerId ? res.data : c));
        fetchAllData();
        addToast(`Machinery ${deletedItem?.model || ''} removed from fleet & restocked to Central Yard!`, "info");
      } else addToast(res.error || "Failed to remove fleet machine", "error");
    } catch {
      addToast("Failed to remove fleet machine", "error");
    }
  };

  // Local: Payments
  const handleSaveLocalPayment = async (payData) => {
    try {
      if (localPaymentModalMode === 'EDIT' && selectedLocalPayment) {
        const res = await api.updateLocalPayment(selectedLocalPayment.id, { ...payData, __v: selectedLocalPayment.__v ?? 0 });
        if (res.success) {
          setLocalPayments(prev => prev.map(p => p.id === selectedLocalPayment.id ? res.data : p));
          addToast("Payment record updated!", "success");
          setIsLocalPaymentModalOpen(false);
          setSelectedLocalPayment(null);
          setPrefilledPaymentCustomer(null);
        } else {
          addToast(res.error || "Failed to update payment", "error");
        }
      } else {
        const res = await api.addLocalPayment(payData);
        if (res.success) {
          setLocalPayments(prev => [res.data, ...prev]);
          addToast(`Rent payment of LKR ${payData.amount} recorded!`, "success");
          setIsLocalPaymentModalOpen(false);
          setSelectedLocalPayment(null);
          setPrefilledPaymentCustomer(null);
        } else {
          addToast(res.error || "Failed to record payment", "error");
        }
      }
    } catch (err) {
      addToast("Failed to save payment: " + err.message, "error");
    }
  };

  const handleDeleteLocalPayment = async (id) => {
    if (!window.confirm("Rollback and delete this payment record?")) return;
    try {
      const res = await api.deleteLocalPayment(id);
      if (res.success) {
        setLocalPayments(prev => prev.filter(p => p.id !== id));
        addToast("Payment rolled back.", "info");
        fetchAllData();
      } else addToast(res.error || "Failed to delete payment", "error");
    } catch {
      addToast("Failed to delete payment", "error");
    }
  };

  // Local: Machine Returns
  const handleConfirmMachineReturn = async (returnData) => {
    try {
      const custId = returnData.customerId || returnData.customer?.id;
      const customer = localCustomers.find(c => c.id === custId);
      if (!customer) {
        addToast("Customer record not found for return", "error");
        return;
      }

      let mId = returnData.machineId || returnData.selectedMachineId;
      if (mId === 'CUSTOM') {
        const model = (returnData.model || '').trim().toLowerCase();
        const serial = (returnData.serialNumber || '').trim().toLowerCase();
        const matches = (customer.rentals || []).filter(item => serial && item.status === 'Active' &&
          item.model?.trim().toLowerCase() === model && item.serialNumber?.trim().toLowerCase() === serial);
        if (matches.length === 1) mId = matches[0].machineId;
      }
      const rental = customer.rentals?.find(item => item.machineId === mId);
      if (!rental) {
        addToast('Select an existing rental before recording a return.', 'error');
        return;
      }
      const token = api.getAuthToken();
      const pending = pendingReturn.current;
      const prior = pending?.token === token && pending.customerId === customer.id && pending.machineId === mId ? pending : null;
      if (rental.status !== 'Active' && !prior) {
        addToast('This rental has already been returned.', 'error');
        return;
      }
      const submitted = prior?.returnData || returnData;
      const updatedRentals = (customer.rentals || []).map(r => {
        if (r.machineId === mId) {
          return {
            ...r,
            status: 'Returned',
            returnDate: submitted.returnDate,
            returnDetails: {
              slipNo: submitted.slipNo, returnDate: submitted.returnDate,
              condition: submitted.condition, remarks: submitted.remarks,
              inspector: submitted.inspector, deductAmount: submitted.deductAmount
            }
          };
        }
        return r;
      });

      const body = prior?.body || { rentals: updatedRentals, __v: customer.__v ?? 0 };
      const res = await api.updateLocalCustomer(customer.id, body);
      if (res.uncertain) pendingReturn.current = { token, customerId: customer.id, machineId: mId, body, returnData: submitted };
      else if (res.success || res.status !== 503) pendingReturn.current = null;
      if (res.success) {
        setLocalCustomers(prev => prev.map(c => c.id === customer.id ? res.data : c));
        setIsLocalReturnModalOpen(false);
        setSelectedReturnCustomer(null);
        setPrefilledReturnRental(null);

        // Open official Return Note print modal automatically
        setLocalDocModalData({
          type: 'RETURN',
          customer,
          returnedMachines: [{
            model: rental.model,
            serialNumber: rental.serialNumber,
            rentRate: submitted.deductAmount
          }],
          meta: submitted
        });

        fetchAllData();
        addToast("Machine return recorded. Return Note generated!", "success");
      } else {
        addToast(res.error || "Failed to process machine return", "error");
      }
    } catch {
      addToast("Failed to process machine return", "error");
    }
  };

  const handleRollbackMachineReturn = async (customerId, machineId) => {
    try {
      const customer = localCustomers.find(c => c.id === customerId);
      if (!customer?.rentals?.some(rental => rental.machineId === machineId && rental.status === 'Returned')) {
        addToast("Select an existing returned rental.", "error");
        return;
      }

      const updatedRentals = (customer.rentals || []).map(r => {
        if (r.machineId === machineId) {
          return {
            ...r,
            status: 'Active',
            returnDate: null,
            returnDetails: null
          };
        }
        return r;
      });

      const res = await api.updateLocalCustomer(customer.id, { rentals: updatedRentals, __v: customer.__v ?? 0 });
      if (res.success) {
        setLocalCustomers(prev => prev.map(c => c.id === customer.id ? res.data : c));
        fetchAllData();
        addToast("Return rolled back! Machine is now Active on hire.", "info");
      } else addToast(res.error || "Failed to rollback return", "error");
    } catch {
      addToast("Failed to rollback return", "error");
    }
  };

  // Local: Partners
  const handleSaveLocalPartner = async (partnerData) => {
    try {
      if (selectedLocalPartner) {
        const res = await api.updateLocalPartner(selectedLocalPartner.id, partnerData);
        if (res.success) {
          setLocalPartners(prev => prev.map(p => p.id === selectedLocalPartner.id ? res.data : p));
          addToast("Partner account updated!", "success");
          setIsLocalPartnerModalOpen(false);
          setSelectedLocalPartner(null);
        } else {
          addToast(res.error || "Failed to update partner", "error");
        }
      } else {
        const res = await api.addLocalPartner(partnerData);
        if (res.success) {
          setLocalPartners(prev => [res.data, ...prev]);
          addToast("New sourcing partner registered!", "success");
          setIsLocalPartnerModalOpen(false);
          setSelectedLocalPartner(null);
        } else {
          addToast(res.error || "Failed to register partner", "error");
        }
      }
    } catch {
      addToast("Failed to save partner", "error");
    }
  };

  const handleDeleteLocalPartner = async (partnerOrId) => {
    const partnerId = typeof partnerOrId === 'object' && partnerOrId !== null
      ? (partnerOrId.id || partnerOrId._id)
      : partnerOrId;
    const partnerObj = typeof partnerOrId === 'object' && partnerOrId !== null
      ? partnerOrId
      : localPartners.find(p => p.id === partnerId || p._id === partnerId);
    if (partnerObj && partnerObj.name && !window.confirm(`Delete partner ${partnerObj.name}?`)) return;
    try {
      const res = await api.deleteLocalPartner(partnerId);
      if (res.success) {
        setLocalPartners(prev => prev.filter(p => p.id !== partnerId && p._id !== partnerId));
        addToast("Partner deleted.", "info");
      } else {
        addToast(res.error || "Failed to delete partner", "error");
      }
    } catch {
      addToast("Failed to delete partner", "error");
    }
  };

  // Local Partner Sub-Actions
  const handleSavePartnerPurchase = async (partnerId, purchaseData) => {
    try {
      const partner = localPartners.find(p => p.id === partnerId);
      if (!partner) return;
      const updatedPurchases = [
        ...(partner.purchases || []),
        { id: 'pur_' + Date.now(), ...purchaseData }
      ];
      const res = await api.updateLocalPartner(partnerId, { purchases: updatedPurchases, __v: partner.__v ?? 0 });
      if (res.success) {
        setLocalPartners(prev => prev.map(p => p.id === partnerId ? res.data : p));
        setIsLocalPurchaseModalOpen(false);
        addToast("Inward sourced purchase recorded!", "success");
      } else addToast(res.error || "Failed to record purchase", "error");
    } catch {
      addToast("Failed to record purchase", "error");
    }
  };

  const handleSavePartnerReturn = async (partnerId, returnData) => {
    try {
      const partner = localPartners.find(p => p.id === partnerId);
      if (!partner) return;
      const updatedReturns = [
        ...(partner.returns || []),
        { id: 'ret_' + Date.now(), ...returnData }
      ];
      const res = await api.updateLocalPartner(partnerId, { returns: updatedReturns, __v: partner.__v ?? 0 });
      if (res.success) {
        setLocalPartners(prev => prev.map(p => p.id === partnerId ? res.data : p));
        setIsLocalPartnerReturnModalOpen(false);
        addToast("Debit note return recorded!", "success");
      } else addToast(res.error || "Failed to record return", "error");
    } catch {
      addToast("Failed to record return", "error");
    }
  };

  const handleSavePartnerPayment = async (partnerId, paymentData) => {
    try {
      const partner = localPartners.find(p => p.id === partnerId);
      if (!partner) return;
      const updatedPayments = [
        ...(partner.payments || []),
        { id: 'pay_' + Date.now(), ...paymentData }
      ];
      const res = await api.updateLocalPartner(partnerId, { payments: updatedPayments, __v: partner.__v ?? 0 });
      if (res.success) {
        setLocalPartners(prev => prev.map(p => p.id === partnerId ? res.data : p));
        setIsLocalPartnerPaymentModalOpen(false);
        addToast("Partner payment voucher recorded!", "success");
      } else addToast(res.error || "Failed to record partner payment", "error");
    } catch {
      addToast("Failed to record partner payment", "error");
    }
  };

  const handleDeletePartnerPurchase = async (partnerId, purId) => {
    try {
      const partner = localPartners.find(p => p.id === partnerId);
      if (!partner) return;
      const updatedPurchases = (partner.purchases || []).filter(p => p.id !== purId);
      const res = await api.updateLocalPartner(partnerId, { purchases: updatedPurchases, __v: partner.__v ?? 0 });
      if (res.success) {
        setLocalPartners(prev => prev.map(p => p.id === partnerId ? res.data : p));
        addToast("Purchase removed.", "info");
      } else addToast(res.error || "Failed to remove purchase", "error");
    } catch {
      addToast("Failed to remove purchase", "error");
    }
  };

  const handleDeletePartnerReturn = async (partnerId, retId) => {
    try {
      const partner = localPartners.find(p => p.id === partnerId);
      if (!partner) return;
      const updatedReturns = (partner.returns || []).filter(r => r.id !== retId);
      const res = await api.updateLocalPartner(partnerId, { returns: updatedReturns, __v: partner.__v ?? 0 });
      if (res.success) {
        setLocalPartners(prev => prev.map(p => p.id === partnerId ? res.data : p));
        addToast("Return removed.", "info");
      } else addToast(res.error || "Failed to remove return", "error");
    } catch {
      addToast("Failed to remove return", "error");
    }
  };

  // Local: Expenses
  const handleSaveLocalExpense = async (expData) => {
    try {
      if (selectedLocalExpense) {
        const res = await api.updateLocalExpense(selectedLocalExpense.id, { ...expData, __v: selectedLocalExpense.__v ?? 0 });
        if (res.success) {
          setLocalExpenses(prev => prev.map(e => e.id === selectedLocalExpense.id ? res.data : e));
          addToast("Expense record updated!", "success");
          setIsLocalExpenseModalOpen(false);
          setSelectedLocalExpense(null);
        } else {
          addToast(res.error || "Failed to update expense", "error");
        }
      } else {
        const res = await api.addLocalExpense(expData);
        if (res.success) {
          setLocalExpenses(prev => [res.data, ...prev]);
          addToast("Yard expense recorded!", "success");
          setIsLocalExpenseModalOpen(false);
          setSelectedLocalExpense(null);
        } else {
          addToast(res.error || "Failed to record expense", "error");
        }
      }
    } catch (err) {
      addToast("Failed to save expense: " + err.message, "error");
    }
  };

  const handleDeleteLocalExpense = async (id) => {
    if (!window.confirm("Delete this expense item?")) return;
    try {
      const res = await api.deleteLocalExpense(id);
      if (res.success) {
        setLocalExpenses(prev => prev.filter(e => e.id !== id));
        addToast("Expense deleted.", "info");
      } else addToast(res.error || "Failed to delete expense", "error");
    } catch {
      addToast("Failed to delete expense", "error");
    }
  };

  // Master Audit Export
  const handleExportAudit = async () => {
    try {
      const res = await api.exportFullAudit();
      if (res.success) {
        const blob = new Blob([JSON.stringify(res.data, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `ANUJAYA_CONSORTIUM_FULL_AUDIT_${new Date().toISOString().slice(0, 10)}.json`;
        a.click();
        URL.revokeObjectURL(url);
        addToast("Master system audit export package downloaded!", "success");
      }
    } catch {
      addToast("Failed to export system audit", "error");
    }
  };

  // If user is not logged in, enforce LoginModal
  if (!currentUser) {
    return (
      <div className="min-h-screen bg-carbon-950 text-white flex items-center justify-center p-4">
        <LoginModal
          currentPath={currentPath}
          authNotice={authNotice}
          onClearNotice={() => setAuthNotice(null)}
          onLoginSuccess={handleLoginSuccess}
          onSpareLogin={onSpareLogin}
          onPathChange={handlePathChange}
        />
      </div>
    );
  }

  const isGlobal = currentPath === 'global';
  const verified = readiness?.token === api.getAuthToken() ? readiness : null;
  const globalReady = verified?.global;
  const localReady = localViewRequirements.dashboard.every(key => verified?.[key]);
  const activeLocalReady = localViewRequirements[activeLocalTab]?.every(key => verified?.[key]);
  const sparePartsView = !isGlobal && activeLocalTab === 'spare_parts' &&
    currentUser?.role === 'ADMIN' && verified?.role === 'ADMIN';
  const needsCompanyConfig = activeGlobalTab === 'china_import' || activeGlobalTab === 'company_settings';
  const viewReady = isGlobal ? globalReady && (!needsCompanyConfig || verified?.config)
    : activeLocalReady;
  const moduleName = isGlobal ? 'Global China ERP' : 'Local Rental ERP';

  return (
    <div className="min-h-screen bg-carbon-950 text-slate-100 flex flex-col font-sans selection:bg-sky-500 selection:text-white">
      {/* Toast Notifications */}
      <ToastContainer toasts={toasts} onCloseToast={removeToast} />

      {/* Top Consortium Header & Portal Switcher */}
      <Navbar
        currentPath={currentPath}
        onPathChange={handlePathChange}
        currentUser={currentUser}
        onLogout={handleLogout}
        currentLang={currentLang}
        onToggleLang={() => setCurrentLang(l => l === 'en' ? 'si' : 'en')}
        usdRate={globalConfig.usdRate || 330}
        showUsdRate={Boolean(globalReady)}
        onUsdRateChange={handleUsdRateChange}
        dbStatus={dbStatus}
        dataStale={dataStale}
        onExportAudit={handleExportAudit}
        onTriggerImport={() => addToast("Use server dual-persistence sync", "info")}
        onRecalculateStock={() => addToast("Stock valuation automatically refreshed against spot rate.", "info")}
        onOpenCompanySettings={currentUser?.role === 'ADMIN' ? handleOpenCompanySettings : undefined}
      />

      {/* Main Container with Vertical Sidebar */}
      <div className="flex-1 flex flex-col md:flex-row w-full max-w-[1920px] mx-auto min-h-[calc(100vh-73px)]">
        
        {/* ================= VERTICAL SIDEBAR ================= */}
        <aside className="w-full md:w-64 lg:w-72 shrink-0 bg-carbon-900/90 backdrop-blur-2xl border-r border-b md:border-b-0 border-carbon-800/80 p-4 lg:p-5 flex flex-col justify-between md:sticky md:top-[73px] md:h-[calc(100vh-73px)] overflow-y-auto no-print z-20 space-y-6">
          <div className="space-y-6">
            
            {/* Sidebar Header Section */}
            <div className="px-2 pt-1">
              <div className="flex items-center justify-between text-[11px] font-mono uppercase font-bold text-slate-400 tracking-wider pb-2 border-b border-carbon-800/80">
                <span className="flex items-center gap-2">
                  <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse"></span>
                  {isGlobal ? 'Consortium Fleet' : 'Central Rental Yard'}
                </span>
                <button
                  onClick={fetchAllData}
                  title="Refresh All Database Records"
                  className="p-1 rounded-lg hover:bg-carbon-800 text-slate-400 hover:text-sky-400 transition"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin text-sky-400' : ''}`} />
                </button>
              </div>
            </div>

            {/* Navigation Tabs - VERTICAL SIDEBAR */}
            <nav className="space-y-1 font-mono text-xs">
              {isGlobal ? (
                // ================= GLOBAL PATH VERTICAL SIDEBAR ITEMS =================
                <>
                  <button
                    onClick={() => setActiveGlobalTab('dashboard')}
                    className={`w-full px-3.5 py-3 rounded-xl font-bold transition flex items-center justify-between text-left group ${
                      activeGlobalTab === 'dashboard'
                        ? 'bg-gradient-to-r from-sky-600/30 to-emerald-600/20 text-white border-l-4 border-sky-400 shadow-md shadow-sky-950/40'
                        : 'text-slate-400 hover:text-white hover:bg-carbon-800/60 border-l-4 border-transparent'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <LayoutDashboard className={`w-4 h-4 ${activeGlobalTab === 'dashboard' ? 'text-sky-400' : 'text-slate-400 group-hover:text-sky-400'}`} />
                      <span>Executive Dashboard</span>
                    </div>
                  </button>

                  <button
                    onClick={() => setActiveGlobalTab('inventory')}
                    className={`w-full px-3.5 py-3 rounded-xl font-bold transition flex items-center justify-between text-left group ${
                      activeGlobalTab === 'inventory'
                        ? 'bg-gradient-to-r from-sky-600/30 to-emerald-600/20 text-white border-l-4 border-sky-400 shadow-md shadow-sky-950/40'
                        : 'text-slate-400 hover:text-white hover:bg-carbon-800/60 border-l-4 border-transparent'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <Boxes className={`w-4 h-4 ${activeGlobalTab === 'inventory' ? 'text-emerald-400' : 'text-slate-400 group-hover:text-emerald-400'}`} />
                      <span>Fleet Warehouse</span>
                    </div>
                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-carbon-800 border border-carbon-700 text-emerald-300 font-bold">
                      {globalReady ? globalMachines.length : '—'}
                    </span>
                  </button>

                  <button
                    onClick={() => setActiveGlobalTab('ledger')}
                    className={`w-full px-3.5 py-3 rounded-xl font-bold transition flex items-center justify-between text-left group ${
                      activeGlobalTab === 'ledger'
                        ? 'bg-gradient-to-r from-sky-600/30 to-emerald-600/20 text-white border-l-4 border-sky-400 shadow-md shadow-sky-950/40'
                        : 'text-slate-400 hover:text-white hover:bg-carbon-800/60 border-l-4 border-transparent'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <Receipt className={`w-4 h-4 ${activeGlobalTab === 'ledger' ? 'text-amber-400' : 'text-slate-400 group-hover:text-amber-400'}`} />
                      <span>Sales & Invoices</span>
                    </div>
                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-carbon-800 border border-carbon-700 text-amber-300 font-bold">
                      {globalMetrics.invoiceCount}
                    </span>
                  </button>

                  <button
                    onClick={() => setActiveGlobalTab('customers')}
                    className={`w-full px-3.5 py-3 rounded-xl font-bold transition flex items-center justify-between text-left group ${
                      activeGlobalTab === 'customers'
                        ? 'bg-gradient-to-r from-sky-600/30 to-emerald-600/20 text-white border-l-4 border-sky-400 shadow-md shadow-sky-950/40'
                        : 'text-slate-400 hover:text-white hover:bg-carbon-800/60 border-l-4 border-transparent'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <Users className={`w-4 h-4 ${activeGlobalTab === 'customers' ? 'text-purple-400' : 'text-slate-400 group-hover:text-purple-400'}`} />
                      <span>Apparel Clients</span>
                    </div>
                  </button>

                  <button
                    onClick={() => setActiveGlobalTab('settlement')}
                    className={`w-full px-3.5 py-3 rounded-xl font-bold transition flex items-center justify-between text-left group ${
                      activeGlobalTab === 'settlement'
                        ? 'bg-gradient-to-r from-sky-600/30 to-emerald-600/20 text-white border-l-4 border-sky-400 shadow-md shadow-sky-950/40'
                        : 'text-slate-400 hover:text-white hover:bg-carbon-800/60 border-l-4 border-transparent'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <Scale className={`w-4 h-4 ${activeGlobalTab === 'settlement' ? 'text-teal-400' : 'text-slate-400 group-hover:text-teal-400'}`} />
                      <span>50/50 Equity Audit</span>
                    </div>
                  </button>

                  {/* China Import & Financial Settlement - Visible to ADMIN only */}
                  {currentUser?.role === 'ADMIN' && (
                    <button
                      onClick={() => setActiveGlobalTab('china_import')}
                      className={`w-full px-3.5 py-3 rounded-xl font-bold transition flex items-center justify-between text-left group ${
                        activeGlobalTab === 'china_import'
                          ? 'bg-gradient-to-r from-indigo-600/30 to-sky-600/20 text-white border-l-4 border-indigo-400 shadow-md shadow-indigo-950/40'
                          : 'text-slate-400 hover:text-white hover:bg-carbon-800/60 border-l-4 border-transparent'
                      }`}
                    >
                      <div className="flex items-center gap-3">
                        <Ship className={`w-4 h-4 ${activeGlobalTab === 'china_import' ? 'text-indigo-400' : 'text-slate-400 group-hover:text-indigo-400'}`} />
                        <span>China Import & Finance</span>
                      </div>
                      <span className="text-[10px] px-2 py-0.5 rounded-full bg-carbon-800 border border-carbon-700 text-indigo-300 font-bold">
                        Admin
                      </span>
                    </button>
                  )}

                  {/* Company Settings - Visible to ADMIN only */}
                  {currentUser?.role === 'ADMIN' && (
                    <button
                      onClick={() => setActiveGlobalTab('company_settings')}
                      className={`w-full px-3.5 py-3 rounded-xl font-bold transition flex items-center justify-between text-left group ${
                        activeGlobalTab === 'company_settings'
                          ? 'bg-gradient-to-r from-emerald-600/30 to-sky-600/20 text-white border-l-4 border-emerald-400 shadow-md shadow-emerald-950/40'
                          : 'text-slate-400 hover:text-white hover:bg-carbon-800/60 border-l-4 border-transparent'
                      }`}
                    >
                      <div className="flex items-center gap-3">
                        <Settings className={`w-4 h-4 ${activeGlobalTab === 'company_settings' ? 'text-emerald-400' : 'text-slate-400 group-hover:text-emerald-400'}`} />
                        <span>Company Settings</span>
                      </div>
                      <span className="text-[10px] px-2 py-0.5 rounded-full bg-carbon-800 border border-carbon-700 text-emerald-300 font-bold">
                        Admin
                      </span>
                    </button>
                  )}
                </>
              ) : (
                // ================= LOCAL RENTAL VERTICAL SIDEBAR ITEMS =================
                <>
                  <button
                    onClick={() => setActiveLocalTab('dashboard')}
                    className={`w-full px-3.5 py-3 rounded-xl font-bold transition flex items-center justify-between text-left group ${
                      activeLocalTab === 'dashboard'
                        ? 'bg-gradient-to-r from-emerald-600/30 to-teal-600/20 text-white border-l-4 border-emerald-400 shadow-md'
                        : 'text-slate-400 hover:text-white hover:bg-carbon-800/60 border-l-4 border-transparent'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <LayoutDashboard className={`w-4 h-4 ${activeLocalTab === 'dashboard' ? 'text-emerald-400' : 'text-slate-400'}`} />
                      <span>Rental Operations</span>
                    </div>
                    {verified?.alerts && alertsData?.counts?.total > 0 && (
                      <span className="w-2 h-2 rounded-full bg-rose-500 animate-ping"></span>
                    )}
                  </button>

                  <button
                    onClick={() => setActiveLocalTab('yard_warehouse')}
                    className={`w-full px-3.5 py-3 rounded-xl font-bold transition flex items-center justify-between text-left group ${
                      activeLocalTab === 'yard_warehouse'
                        ? 'bg-gradient-to-r from-emerald-600/30 to-teal-600/20 text-white border-l-4 border-emerald-400 shadow-md'
                        : 'text-slate-400 hover:text-white hover:bg-carbon-800/60 border-l-4 border-transparent'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <Warehouse className={`w-4 h-4 ${activeLocalTab === 'yard_warehouse' ? 'text-teal-400' : 'text-slate-400'}`} />
                      <span>Kosgama Fleet</span>
                    </div>
                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-carbon-800 border border-carbon-700 text-teal-300 font-bold">
                      {localReady ? localMachines.length : '—'}
                    </span>
                  </button>

                  {currentUser?.role === 'ADMIN' && <button type="button" onClick={() => setActiveLocalTab('spare_parts')}
                    aria-pressed={activeLocalTab === 'spare_parts'}
                    className={`flex w-full items-center gap-3 rounded-xl px-3.5 py-3 text-left font-bold ${activeLocalTab === 'spare_parts' ? 'border-l-4 border-emerald-400 bg-emerald-700/30 text-white' : 'text-slate-400 hover:bg-carbon-800 hover:text-white'}`}>
                    <Warehouse className="h-4 w-4 shrink-0" /> Spare Parts Inventory
                  </button>}

                  <button
                    onClick={() => setActiveLocalTab('customers')}
                    className={`w-full px-3.5 py-3 rounded-xl font-bold transition flex items-center justify-between text-left group ${
                      activeLocalTab === 'customers'
                        ? 'bg-gradient-to-r from-emerald-600/30 to-teal-600/20 text-white border-l-4 border-emerald-400 shadow-md'
                        : 'text-slate-400 hover:text-white hover:bg-carbon-800/60 border-l-4 border-transparent'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <Users className={`w-4 h-4 ${activeLocalTab === 'customers' ? 'text-sky-400' : 'text-slate-400'}`} />
                      <span> Clients & Fleet Directory</span>
                    </div>
                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-carbon-800 border border-carbon-700 text-sky-300 font-bold">
                      {localReady ? localCustomers.length : '—'}
                    </span>
                  </button>

                  <button
                    onClick={() => setActiveLocalTab('payments')}
                    className={`w-full px-3.5 py-3 rounded-xl font-bold transition flex items-center justify-between text-left group ${
                      activeLocalTab === 'payments'
                        ? 'bg-gradient-to-r from-emerald-600/30 to-teal-600/20 text-white border-l-4 border-emerald-400 shadow-md'
                        : 'text-slate-400 hover:text-white hover:bg-carbon-800/60 border-l-4 border-transparent'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <CreditCard className={`w-4 h-4 ${activeLocalTab === 'payments' ? 'text-emerald-400' : 'text-slate-400'}`} />
                      <span>Collections Ledger</span>
                    </div>
                  </button>

                  <button
                    onClick={() => setActiveLocalTab('yard_returns')}
                    className={`w-full px-3.5 py-3 rounded-xl font-bold transition flex items-center justify-between text-left group ${
                      activeLocalTab === 'yard_returns'
                        ? 'bg-gradient-to-r from-emerald-600/30 to-teal-600/20 text-white border-l-4 border-emerald-400 shadow-md'
                        : 'text-slate-400 hover:text-white hover:bg-carbon-800/60 border-l-4 border-transparent'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <RotateCcw className={`w-4 h-4 ${activeLocalTab === 'yard_returns' ? 'text-amber-400' : 'text-slate-400'}`} />
                      <span>Equipment Returns</span>
                    </div>
                  </button>

                  <button
                    onClick={() => setActiveLocalTab('expenses')}
                    className={`w-full px-3.5 py-3 rounded-xl font-bold transition flex items-center justify-between text-left group ${
                      activeLocalTab === 'expenses'
                        ? 'bg-gradient-to-r from-emerald-600/30 to-teal-600/20 text-white border-l-4 border-emerald-400 shadow-md'
                        : 'text-slate-400 hover:text-white hover:bg-carbon-800/60 border-l-4 border-transparent'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <TrendingUp className={`w-4 h-4 ${activeLocalTab === 'expenses' ? 'text-purple-400' : 'text-slate-400'}`} />
                      <span>Operating Expenses</span>
                    </div>
                  </button>

                  <button
                    onClick={() => setActiveLocalTab('rental_partners')}
                    className={`w-full px-3.5 py-3 rounded-xl font-bold transition flex items-center justify-between text-left group ${
                      activeLocalTab === 'rental_partners'
                        ? 'bg-gradient-to-r from-amber-600/30 to-orange-600/20 text-white border-l-4 border-amber-400 shadow-md'
                        : 'text-slate-400 hover:text-white hover:bg-carbon-800/60 border-l-4 border-transparent'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <Handshake className={`w-4 h-4 ${activeLocalTab === 'rental_partners' ? 'text-amber-400' : 'text-slate-400'}`} />
                      <span>Renting Partners</span>
                    </div>
                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-carbon-800 border border-carbon-700 text-amber-300 font-bold">
                      {localPartners.length}
                    </span>
                  </button>

                  <button
                    onClick={() => setActiveLocalTab('reports')}
                    className={`w-full px-3.5 py-3 rounded-xl font-bold transition flex items-center justify-between text-left group ${
                      activeLocalTab === 'reports'
                        ? 'bg-gradient-to-r from-teal-600/30 to-emerald-600/20 text-white border-l-4 border-teal-400 shadow-md'
                        : 'text-slate-400 hover:text-white hover:bg-carbon-800/60 border-l-4 border-transparent'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <BarChart3 className={`w-4 h-4 ${activeLocalTab === 'reports' ? 'text-teal-400' : 'text-slate-400'}`} />
                      <span>Official Reports & Stats</span>
                    </div>
                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-carbon-800 border border-carbon-700 text-teal-300 font-bold">
                       6
                    </span>
                  </button>

                  {/* Company Settings - Visible to ADMIN only */}
                  {currentUser?.role === 'ADMIN' && (
                    <button
                      onClick={() => setActiveLocalTab('company_settings')}
                      className={`w-full px-3.5 py-3 rounded-xl font-bold transition flex items-center justify-between text-left group ${
                        activeLocalTab === 'company_settings'
                          ? 'bg-gradient-to-r from-emerald-600/30 to-sky-600/20 text-white border-l-4 border-emerald-400 shadow-md'
                          : 'text-slate-400 hover:text-white hover:bg-carbon-800/60 border-l-4 border-transparent'
                      }`}
                    >
                      <div className="flex items-center gap-3">
                        <Settings className={`w-4 h-4 ${activeLocalTab === 'company_settings' ? 'text-emerald-400' : 'text-slate-400 group-hover:text-emerald-400'}`} />
                        <span>Company Settings</span>
                      </div>
                      <span className="text-[10px] px-2 py-0.5 rounded-full bg-carbon-800 border border-carbon-700 text-emerald-300 font-bold">
                        Admin
                      </span>
                    </button>
                  )}
                </>
              )}
            </nav>

            {/* Quick Live Snapshot Widget in Sidebar */}
            {(isGlobal ? globalReady : localReady) && <div className="p-3.5 rounded-2xl bg-carbon-950/80 border border-carbon-800/80 space-y-2 font-mono text-xs">
              <span className="text-[10px] text-slate-500 uppercase tracking-wider block font-bold">
                {isGlobal ? 'Consortium Quick Status' : 'Yard Active Month'}
              </span>
              {isGlobal ? (
                <>
                  <div className="flex justify-between items-center text-slate-300">
                    <span className="text-[11px] text-slate-400">Total Models:</span>
                    <span className="font-bold text-white">{globalMachines.length} SKU</span>
                  </div>
                  <div className="flex justify-between items-center text-slate-300">
                    <span className="text-[11px] text-slate-400">Spot USD Rate:</span>
                    <span className="font-bold text-amber-300">{globalConfig.usdRate || 330} LKR</span>
                  </div>
                  <div className="flex justify-between items-center text-slate-300">
                    <span className="text-[11px] text-slate-400">Total Sold:</span>
                    <span className="font-bold text-emerald-400">{globalMetrics.totalUnitsSold || 0} Sets</span>
                  </div>
                </>
              ) : (
                <>
                  <div className="flex justify-between items-center text-slate-300">
                    <span className="text-[11px] text-slate-400">Billing Cycle:</span>
                    <span className="font-bold text-white">{viewedLocalMonth || localConfig.activeMonth || '2026-03'}</span>
                  </div>
                  <div className="flex justify-between items-center text-slate-300">
                    <span className="text-[11px] text-slate-400">Active Rentals:</span>
                    <span className="font-bold text-emerald-400">{localMetrics.totalActiveMachines || 0} Sets</span>
                  </div>
                </>
              )}
            </div>}
          </div>

          {/* Sidebar Footer */}
          <div className="pt-4 border-t border-carbon-800/80 text-[10px] font-mono text-slate-500 flex items-center justify-between">
            <span>Terminal: {currentUser?.role || 'Guest'}</span>
            <span className="text-emerald-400 font-bold">Active</span>
          </div>
        </aside>

        {/* ================= MAIN CONTENT VIEWPORT ================= */}
        <main className="flex-1 min-w-0 p-4 sm:p-6 lg:p-8 space-y-6 overflow-y-auto">
          {(dataStale || Object.values(snapshotErrors).some(Boolean)) && (
            <div role="status" className="rounded-xl border border-amber-700 bg-amber-950 p-3 text-sm text-amber-100">
              {dataStale && (viewReady || sparePartsView
                ? 'Cached data may be stale. Changes are disabled until the ERP reconnects and refreshes.'
                : `${loading ? 'Loading' : 'Waiting for'} ${moduleName} data.`)}
              <button type="button" disabled={loading} onClick={fetchAllData} className="ml-3 underline">
                {loading ? 'Refreshing...' : 'Retry now'}
              </button>
              {Object.entries(snapshotErrors).filter(([, message]) => message).map(([module, message]) => (
                <p key={module} className="mt-1">{module} · {message}{module !== 'Connection' && (
                  <button type="button" disabled={loading} onClick={() => retryModule(module)} className="ml-3 underline">
                    Retry {snapshotLabels[module]}
                  </button>
                )}</p>
              ))}
            </div>
          )}
          {sparePartsView && <SparePartsAdmin dataStale={dataStale} />}
          {viewReady && !sparePartsView && (isGlobal ? (
            // ================= GLOBAL PATH VIEWS =================
            <div>
              {activeGlobalTab === 'dashboard' && currentUser?.role === 'ADMIN' &&
                <ChinaProfitReport sales={globalSales} machines={globalMachines} expenses={chinaExpenses} rate={globalConfig.usdRate || 330} />}
              {activeGlobalTab === 'dashboard' && (
                <GlobalDashboard
                  metrics={globalMetrics}
                  recentSales={enrichedRecentSales}
                  brandBreakdown={globalBrandBreakdown}
                  onOpenSaleModal={() => { setSelectedGlobalSale(null); setIsGlobalSaleModalOpen(true); }}
                  onOpenMachineModal={() => { setSelectedGlobalMachine(null); setIsGlobalMachineModalOpen(true); }}
                  onPrintInvoice={printGlobalInvoice}
                  currentUser={currentUser}
                  currentLang={currentLang}
                  usdRate={globalConfig.usdRate || 330}
                />
              )}

              {activeGlobalTab === 'inventory' && (
                <GlobalMachineryMaster
                  machines={globalMachines}
                  sales={globalSales}
                  usdRate={globalConfig.usdRate || 330}
                  onOpenAddModal={() => { setSelectedGlobalMachine(null); setIsGlobalMachineModalOpen(true); }}
                  onOpenEditModal={(m) => { setSelectedGlobalMachine(m); setIsGlobalMachineModalOpen(true); }}
                  onDeleteMachine={handleDeleteGlobalMachine}
                  onPrefillSale={(m) => {
                    setSelectedGlobalSale({ machineId: m.id, unitPrice: m.wholesalePrice || m.retailPrice });
                    setIsGlobalSaleModalOpen(true);
                  }}
                  currentUser={currentUser}
                />
              )}

              {activeGlobalTab === 'ledger' && (
                <GlobalSalesLedger
                  sales={globalSales}
                  machines={globalMachines}
                  usdRate={globalConfig.usdRate || 330}
                  onOpenSaleModal={() => { setSelectedGlobalSale(null); setIsGlobalSaleModalOpen(true); }}
                  onOpenEditSaleModal={(s) => { setSelectedGlobalSale(s); setIsGlobalSaleModalOpen(true); }}
                  onDeleteSale={handleDeleteGlobalSale}
                  onRestoreSale={handleRestoreGlobalSale}
                  onPermanentDeleteSale={handlePermanentDeleteGlobalSale}
                  onMarkFullyPaid={handleMarkGlobalSaleFullyPaid}
                  onPrintInvoice={printGlobalInvoice}
                  currentUser={currentUser}
                  onViewOrder={currentUser?.role === 'ADMIN' ? (id) => {
                    setLinkedOrderId(id);
                    setActiveGlobalTab('china_import');
                  } : undefined}
                />
              )}

              {activeGlobalTab === 'customers' && (
                <GlobalApparelClients
                  clients={globalClients}
                  sales={globalSales}
                  onOpenAddClient={() => {
                    setSelectedGlobalClient(null);
                    setGlobalClientModalMode('ADD');
                    setIsGlobalClientModalOpen(true);
                  }}
                  onOpenEditClient={(c) => {
                    setSelectedGlobalClient(c);
                    setGlobalClientModalMode('EDIT');
                    setIsGlobalClientModalOpen(true);
                  }}
                  onDeleteClient={handleDeleteGlobalClient}
                  currentUser={currentUser}
                  onPrintInvoice={printGlobalInvoice}
                />
              )}

              {activeGlobalTab === 'settlement' && (
                <GlobalPartnerSettlement
                  metrics={globalMetrics}
                  disbursements={globalDisbursements}
                  onOpenDisburseModal={() => {
                    setSelectedGlobalDisbursement(null);
                    setGlobalDisburseModalMode('ADD');
                    setIsGlobalDisburseModalOpen(true);
                  }}
                  onEditDisbursement={(d) => {
                    setSelectedGlobalDisbursement(d);
                    setGlobalDisburseModalMode('EDIT');
                    setIsGlobalDisburseModalOpen(true);
                  }}
                  onDeleteDisbursement={handleDeleteGlobalDisbursement}
                  currentUser={currentUser}
                  usdRate={globalConfig.usdRate || 330}
                />
              )}

              {activeGlobalTab === 'china_import' && currentUser?.role === 'ADMIN' && (
                <ChinaImportModule
                  currentUser={currentUser}
                  addToast={addToast}
                  onRefreshGlobalMachines={fetchAllData}
                  dataStale={dataStale}
                  machines={globalMachines}
                  sales={globalSales}
                  clients={globalClients}
                  rate={globalConfig.usdRate || 330}
                  company={documentConfig}
                  expenses={chinaExpenses}
                  initialOrderId={linkedOrderId}
                  onOrderViewed={clearLinkedOrder}
                />
              )}

              {activeGlobalTab === 'company_settings' && currentUser?.role === 'ADMIN' && (
                <CompanySettings
                  currentUser={currentUser}
                  localConfig={documentConfig}
                  globalConfig={globalConfig}
                  onSettingsUpdated={handleCompanySettingsUpdated}
                  onPasswordChanged={handlePasswordChanged}
                  addToast={addToast}
                />
              )}
            </div>
          ) : (
            // ================= LOCAL RENTAL PATH VIEWS =================
            <div>
              {activeLocalTab === 'dashboard' && (
                <LocalDashboard
                  metrics={localMetrics}
                  alertsData={verified?.alerts && !snapshotErrors.alerts ? alertsData : null}
                  readOnly={dataStale}
                  onSendAlert={handleSendSingleAlert}
                  onSendBatchAlerts={handleSendBatchAlerts}
                  onOpenAlertLogs={verified?.alertLogs ? () => setIsLocalAlertLogsModalOpen(true) : undefined}
                  activeMonth={viewedLocalMonth || localConfig.activeMonth || '2026-03'}
                  allMonths={localConfig.allMonths || ['2026-01', '2026-02', '2026-03']}
                  onSwitchMonth={handleSwitchLocalMonth}
                  onCreateNewMonth={handleCreateNewLocalMonth}
                  onOpenNewCustomerModal={() => {
                    setLocalCustomerModalMode('ADD');
                    setSelectedLocalCustomer(null);
                    setIsLocalCustomerModalOpen(true);
                  }}
                  onOpenNewPaymentModal={() => {
                    setLocalPaymentModalMode('ADD');
                    setSelectedLocalPayment(null);
                    setPrefilledPaymentCustomer(null);
                    setIsLocalPaymentModalOpen(true);
                  }}
                  onOpenQuotationModal={() => setIsLocalQuotationModalOpen(true)}
                  systemLang={currentLang}
                />
              )}

              {activeLocalTab === 'yard_warehouse' && (
                <LocalMachineryMaster
                  machines={localMachines}
                  onOpenAddModal={() => { setSelectedLocalYardMachine(null); setIsLocalYardMachineModalOpen(true); }}
                  onOpenEditModal={(m) => { setSelectedLocalYardMachine(m); setIsLocalYardMachineModalOpen(true); }}
                  onDeleteMachine={handleDeleteLocalYardMachine}
                  onQuickAssignCustomer={() => {
                    setLocalCustomerModalMode('ADD');
                    setIsLocalCustomerModalOpen(true);
                  }}
                />
              )}

              {activeLocalTab === 'customers' && (
                <LocalCustomerDirectory
                  customers={localCustomers}
                  payments={localPayments}
                  machines={localMachines}
                  partners={localPartners}
                  activeMonth={viewedLocalMonth || localConfig.activeMonth || 'August 2026'}
                  allMonths={localConfig.allMonths || ['August 2026', 'September 2026', 'October 2026', 'November 2026']}
                  onSwitchMonth={handleSwitchLocalMonth}
                  onAssignMachine={handleAssignCustomerMachine}
                  readOnly={dataStale}
                  onUpdateRental={handleUpdateCustomerRental}
                  onDeleteRental={handleDeleteCustomerRental}
                  onOpenNewCustomer={() => {
                    setLocalCustomerModalMode('ADD');
                    setSelectedLocalCustomer(null);
                    setIsLocalCustomerModalOpen(true);
                  }}
                  onOpenEditCustomer={(c) => {
                    setLocalCustomerModalMode('EDIT');
                    setSelectedLocalCustomer(c);
                    setIsLocalCustomerModalOpen(true);
                  }}
                  onOpenPaymentModal={(c, monthOverride) => {
                    setLocalPaymentModalMode('ADD');
                    setPrefilledPaymentCustomer(c);
                    setSelectedLocalPayment(null);
                    setPaymentModalActiveMonth(monthOverride || viewedLocalMonth || localConfig.activeMonth || 'August 2026');
                    setIsLocalPaymentModalOpen(true);
                  }}
                  onOpenReturnModal={(c, r) => {
                    setSelectedReturnCustomer(c || null);
                    setPrefilledReturnRental(r || null);
                    setIsLocalReturnModalOpen(true);
                  }}
                  onRollbackReturn={handleRollbackMachineReturn}
                  onToggleArchive={handleToggleArchiveLocalCustomer}
                  onDeleteCustomer={handleDeleteLocalCustomer}
                  onOpenEditPayment={(pay) => {
                    setLocalPaymentModalMode('EDIT');
                    setSelectedLocalPayment(pay);
                    setIsLocalPaymentModalOpen(true);
                  }}
                  onDeletePayment={handleDeleteLocalPayment}
                  onPrintDoc={(docData) => setLocalDocModalData(docData)}
                />
              )}

              {activeLocalTab === 'payments' && (
                <LocalPaymentsLedger
                  payments={localPayments}
                  customers={localCustomers}
                  activeMonth={viewedLocalMonth || localConfig.activeMonth || 'October 2026'}
                  onSwitchMonth={handleSwitchLocalMonth}
                  onOpenNewPayment={() => {
                    setLocalPaymentModalMode('ADD');
                    setSelectedLocalPayment(null);
                    setPrefilledPaymentCustomer(null);
                    setIsLocalPaymentModalOpen(true);
                  }}
                  onOpenEditPayment={(pay) => {
                    setLocalPaymentModalMode('EDIT');
                    setSelectedLocalPayment(pay);
                    setIsLocalPaymentModalOpen(true);
                  }}
                  onDeletePayment={handleDeleteLocalPayment}
                  onPrintReceipt={(payOrDoc, cust) => {
                    if (payOrDoc?.type) {
                      setLocalDocModalData(payOrDoc);
                    } else {
                      setLocalDocModalData({
                        type: 'RECEIPT',
                        payment: payOrDoc,
                        customer: cust || localCustomers.find(c => c.id === payOrDoc?.customerId) || { name: payOrDoc?.customerName || 'Garment Client', code: 'CUST' }
                      });
                    }
                  }}
                />
              )}

              {activeLocalTab === 'yard_returns' && (
                <LocalReturnsWorkflow
                  customers={localCustomers}
                  activeMonth={viewedLocalMonth || localConfig.activeMonth || 'October 2026'}
                  onSwitchMonth={handleSwitchLocalMonth}
                  onOpenReturnModal={() => {
                    setSelectedReturnCustomer(null);
                    setPrefilledReturnRental(null);
                    setIsLocalReturnModalOpen(true);
                  }}
                  onRollbackReturn={handleRollbackMachineReturn}
                  onPrintReturnNote={(docData) => setLocalDocModalData(docData)}
                />
              )}

              {activeLocalTab === 'expenses' && (
                <LocalExpensesLedger
                  expenses={localExpenses}
                  activeMonth={viewedLocalMonth || localConfig.activeMonth || 'October 2026'}
                  onSwitchMonth={handleSwitchLocalMonth}
                  onOpenNewExpense={() => { setSelectedLocalExpense(null); setIsLocalExpenseModalOpen(true); }}
                  onOpenEditExpense={(e) => { setSelectedLocalExpense(e); setIsLocalExpenseModalOpen(true); }}
                  onDeleteExpense={handleDeleteLocalExpense}
                />
              )}

              {activeLocalTab === 'rental_partners' && (
                <LocalRentalPartners
                  partners={localPartners}
                  customers={localCustomers}
                  activeMonth={viewedLocalMonth || localConfig.activeMonth || 'October 2026'}
                  onSwitchMonth={handleSwitchLocalMonth}
                  onPrintDoc={(docData) => setLocalDocModalData(docData)}
                  onSavePartner={async (partnerData, mode) => {
                    try {
                      // mode is 'EDIT' or 'ADD' — passed by LocalRentalPartners.
                      // We CANNOT rely on partnerData.id because the modal always
                      // generates an id for new partners (e.g. "part_1234567890").
                      const isEdit = mode === 'EDIT';
                      if (isEdit && partnerData.id) {
                        const res = await api.updateLocalPartner(partnerData.id, partnerData);
                        if (res.success) {
                          setLocalPartners(prev => prev.map(p =>
                            (p.id === partnerData.id || p._id === partnerData.id) ? res.data : p
                          ));
                          addToast('Renting partner updated.', 'success');
                        } else throw new Error(res.error);
                      } else {
                        const res = await api.addLocalPartner(partnerData);
                        if (res.success) {
                          setLocalPartners(prev => [res.data, ...prev]);
                          addToast('Renting partner registered.', 'success');
                        } else throw new Error(res.error);
                      }
                    } catch (err) {
                      addToast('Failed to save renting partner: ' + (err.message || ''), 'error');
                    }
                  }}
                  onDeletePartner={async (partnerOrId) => {
                    try {
                      const partnerId = typeof partnerOrId === 'object' && partnerOrId !== null
                        ? (partnerOrId.id || partnerOrId._id)
                        : partnerOrId;
                      const res = await api.deleteLocalPartner(partnerId);
                      if (res.success) {
                        setLocalPartners(prev => prev.filter(p => p.id !== partnerId && p._id !== partnerId));
                        addToast('Renting partner deleted.', 'info');
                      } else throw new Error(res.error);
                    } catch (err) {
                      addToast('Failed to delete partner: ' + (err.message || ''), 'error');
                    }
                  }}
                  onRecordPartnerPayment={async (partnerId, paymentData) => {
                    try {
                      const partner = localPartners.find(p => p.id === partnerId);
                      if (!partner) return;
                      const updatedPayments = [...(partner.payments || []), { ...paymentData, id: 'pp_' + Date.now() }];
                      const res = await api.updateLocalPartner(partnerId, { payments: updatedPayments, __v: partner.__v ?? 0 });
                      if (res.success) {
                        setLocalPartners(prev => prev.map(p => p.id === partnerId ? res.data : p));
                        addToast('Payment to partner recorded.', 'success');
                      } else throw new Error(res.error);
                    } catch (err) {
                      addToast('Failed to record partner payment: ' + (err.message || ''), 'error');
                    }
                  }}
                  onDeletePartnerPayment={async (partnerId, paymentId) => {
                    try {
                      const partner = localPartners.find(p => p.id === partnerId);
                      if (!partner) return;
                      const updatedPayments = (partner.payments || []).filter(p => p.id !== paymentId);
                      const res = await api.updateLocalPartner(partnerId, { payments: updatedPayments, __v: partner.__v ?? 0 });
                      if (res.success) {
                        setLocalPartners(prev => prev.map(p => p.id === partnerId ? res.data : p));
                        addToast('Partner payment deleted.', 'info');
                      } else throw new Error(res.error);
                    } catch (err) {
                      addToast('Failed to delete partner payment: ' + (err.message || ''), 'error');
                    }
                  }}
                />
              )}

              {activeLocalTab === 'reports' && (
                <LocalReportsAnalytics
                  customers={localCustomers}
                  machines={localMachines}
                  payments={localPayments}
                  expenses={localExpenses}
                  partners={localPartners}
                  config={{ ...localConfig, activeMonth: viewedLocalMonth || localConfig.activeMonth }}
                  companyInfo={localConfig?.companyInfo}
                  bankInfo={localConfig?.bankInfo}
                />
              )}

              {activeLocalTab === 'company_settings' && currentUser?.role === 'ADMIN' && (
                <CompanySettings
                  showSpareAccounts
                  dataStale={dataStale}
                  currentUser={currentUser}
                  localConfig={localConfig}
                  globalConfig={globalConfig}
                  onSettingsUpdated={handleCompanySettingsUpdated}
                  onPasswordChanged={handlePasswordChanged}
                  addToast={addToast}
                />
              )}
            </div>
          ))}
        </main>
      </div>

      {/* ================= MODAL CONTAINERS ================= */}
      {/* Global Modals */}
      <GlobalSaleModal
        isOpen={isGlobalSaleModalOpen}
        readOnly={dataStale}
        initialData={selectedGlobalSale}
        sale={selectedGlobalSale}
        machines={globalStockRows(globalMachines, globalSales)}
        ownershipRules={machineOwnershipRules}
        clients={globalClients}
        usdRate={globalConfig.usdRate || 330}
        currentUser={currentUser}
        onClose={() => setIsGlobalSaleModalOpen(false)}
        onSave={handleSaveGlobalSale}
        onSubmit={handleSaveGlobalSale}
        onOpenAddClientModal={() => {
          setSelectedGlobalClient(null);
          setGlobalClientModalMode('ADD');
          setIsGlobalClientModalOpen(true);
        }}
      />

      <GlobalMachineModal
        isOpen={isGlobalMachineModalOpen}
        initialData={selectedGlobalMachine}
        machine={selectedGlobalMachine}
        machines={globalMachines}
        usdRate={globalConfig.usdRate || 330}
        onClose={() => setIsGlobalMachineModalOpen(false)}
        onSave={handleSaveGlobalMachine}
        onSubmit={handleSaveGlobalMachine}
      />

      <GlobalClientModal
        isOpen={isGlobalClientModalOpen}
        mode={globalClientModalMode}
        client={selectedGlobalClient}
        clients={globalClients}
        onClose={() => setIsGlobalClientModalOpen(false)}
        onSave={handleSaveGlobalClient}
      />

      <GlobalDisburseModal
        isOpen={isGlobalDisburseModalOpen}
        mode={globalDisburseModalMode}
        initialData={selectedGlobalDisbursement}
        disbursement={selectedGlobalDisbursement}
        metrics={globalMetrics}
        onClose={() => setIsGlobalDisburseModalOpen(false)}
        onSave={handleSaveGlobalDisbursement}
        onSubmit={handleSaveGlobalDisbursement}
      />

      {chinaInvoice && currentUser?.role === 'ADMIN' &&
        <ChinaOrderInvoice order={chinaInvoice} company={documentConfig} onClose={() => setChinaInvoice(null)} />}
      {globalTaxInvoiceData && (
        <GlobalTaxInvoiceModal
          sale={globalTaxInvoiceData.sale}
          machine={globalTaxInvoiceData.machine}
          usdRate={globalConfig.usdRate || 330}
          onClose={() => setGlobalTaxInvoiceData(null)}
        />
      )}

      {/* Local Modals */}
      <LocalYardMachineModal
        isOpen={isLocalYardMachineModalOpen}
        machine={selectedLocalYardMachine}
        onClose={() => setIsLocalYardMachineModalOpen(false)}
        onSave={handleSaveLocalYardMachine}
      />

      <LocalCustomerModal
        isOpen={isLocalCustomerModalOpen}
        mode={localCustomerModalMode}
        initialData={selectedLocalCustomer}
        onClose={() => setIsLocalCustomerModalOpen(false)}
        onSubmit={handleSaveLocalCustomer}
      />

      <LocalPaymentModal
        isOpen={isLocalPaymentModalOpen}
        customers={localCustomers}
        prefilledCustomer={prefilledPaymentCustomer}
        activeMonth={paymentModalActiveMonth || viewedLocalMonth || localConfig.activeMonth || 'August 2026'}
        initialData={selectedLocalPayment}
        mode={localPaymentModalMode}
        onClose={() => setIsLocalPaymentModalOpen(false)}
        onSubmit={handleSaveLocalPayment}
      />

      <LocalReturnModal
        isOpen={isLocalReturnModalOpen}
        customers={localCustomers}
        customer={selectedReturnCustomer}
        prefilledRental={prefilledReturnRental}
        onClose={() => setIsLocalReturnModalOpen(false)}
        onSubmit={handleConfirmMachineReturn}
      />

      <LocalPartnerModal
        isOpen={isLocalPartnerModalOpen}
        partner={selectedLocalPartner}
        onClose={() => setIsLocalPartnerModalOpen(false)}
        onSave={handleSaveLocalPartner}
      />

      <LocalPartnerPurchaseModal
        isOpen={isLocalPurchaseModalOpen}
        partner={selectedPartnerForPurchase}
        onClose={() => setIsLocalPurchaseModalOpen(false)}
        onSave={handleSavePartnerPurchase}
      />

      <LocalPartnerReturnModal
        isOpen={isLocalPartnerReturnModalOpen}
        partner={selectedPartnerForReturn}
        onClose={() => setIsLocalPartnerReturnModalOpen(false)}
        onSave={handleSavePartnerReturn}
      />

      <LocalPartnerPaymentModal
        isOpen={isLocalPartnerPaymentModalOpen}
        partner={selectedPartnerForPayment}
        onClose={() => setIsLocalPartnerPaymentModalOpen(false)}
        onSave={handleSavePartnerPayment}
      />

      <LocalExpenseModal
        isOpen={isLocalExpenseModalOpen}
        expense={selectedLocalExpense}
        onClose={() => setIsLocalExpenseModalOpen(false)}
        onSave={handleSaveLocalExpense}
      />

      <LocalAlertLogsModal
        isOpen={isLocalAlertLogsModalOpen}
        logs={alertLogs}
        onClose={() => setIsLocalAlertLogsModalOpen(false)}
      />

      <LocalQuotationModal
        isOpen={isLocalQuotationModalOpen}
        onClose={() => setIsLocalQuotationModalOpen(false)}
        onGenerateQuotation={(quotation) => {
          setIsLocalQuotationModalOpen(false);
          setLocalDocModalData({
            type: 'QUOTATION',
            quotation
          });
        }}
      />

      {/* 10 Documents Modal (Print Engine) */}
      <LocalDocumentsModal
        docData={localDocModalData}
        companyInfo={localConfig.companyInfo}
        bankInfo={localConfig.bankInfo}
        onClose={() => setLocalDocModalData(null)}
      />
    </div>
  );
}
