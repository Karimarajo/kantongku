import React, { useState, useEffect, useLayoutEffect } from 'react';
import { Pocket, Transaction, Budget, Notification, UserProfile, Account, Category, Reminder, WalletTransferLog, ActivityLogEntry, PocketShare, SharedPocketBundle, Debt, DebtPayment } from './types';
import {
  INITIAL_POCKETS,
  INITIAL_TRANSACTIONS,
  INITIAL_BUDGETS,
  INITIAL_NOTIFICATIONS,
  INITIAL_ACCOUNTS,
  CATEGORIES,
  INITIAL_WALLET_TRANSFER_LOGS,
  INITIAL_ACTIVITY_LOG
} from './mockData';
import { getDefaultProfile, formatRupiah, setActiveCurrency, startOfLocalDay, endOfLocalDay } from './utils';
import { drainAllocations, shiftWallet, findNegative } from './lib/walletMath';
import { t as tr, setActiveLanguage } from './i18n';
import { disablePushNotifications } from './lib/pushNotifications';
import { installTrialGate, TRIAL_EXPIRED_EVENT } from './lib/trialGate';

// Import Views
import Login from './components/Login';
import HomeDashboard from './components/HomeDashboard';
import AccountView from './components/AccountView';
import BudgetModal from './components/BudgetModal';
import ProfileView from './components/ProfileView';
import { AppSettings } from './components/ProfileView';
import SettingsView from './components/SettingsView';
import CalendarView from './components/CalendarView';
import AddTransactionModal from './components/AddTransactionModal';
import BrandLogo from './components/BrandLogo';
import PocketManagerModal from './components/PocketManagerModal';
import CategoryManagerModal from './components/CategoryManagerModal';
import TransactionHistoryView from './components/TransactionHistoryView';
import TransactionHistoryPage from './components/TransactionHistoryPage';
import ReminderModal from './components/ReminderModal';
import ActivityLogView from './components/ActivityLogView';
import GuideView from './components/GuideView';
import { APP_VERSION } from './version';
import DebtManagerView from './components/DebtManagerView';
import MonthlyExpenseView from './components/MonthlyExpenseView';
import SharedPocketsView from './components/SharedPocketsView';

// Default category added retroactively for any account that predates the Top
// Up Wallet feature — kept in one place so App.tsx and mockData.ts stay in sync.
const TOPUP_CATEGORY: Category = { id: 'topup', name: 'Top Up Saldo', icon: 'piggy', color: 'teal' };

// Icons for navigation
import { Home, Wallet, PlusCircle, User, Receipt, Users, ChevronsLeft, ChevronsRight, LogOut, X, BookOpen, Tag, History, CreditCard, LifeBuoy, CalendarDays, Settings, Loader2 } from 'lucide-react';


// Task: pengingat/notifikasi push server-side harus mengikuti waktu
// PERANGKAT pengguna, bukan zona waktu tetap (server.ts sebelumnya
// hard-code WIB/UTC+7 untuk semua akun). Dibaca ulang setiap kali data
// disimpan (lihat pemakaian di persistUserData di bawah) — bukan sekali
// saat login — supaya tetap akurat kalau perangkat yang sama dipakai
// setelah pindah zona waktu (mis. traveling), tanpa perlu pengaturan manual.
function getDeviceTimezone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined; // Intl tidak tersedia — server.ts jatuh ke default WIB
  }
}

const getBudgetCategories = (b: Budget): string[] => {
  if (b.categories && Array.isArray(b.categories)) return b.categories;
  if (Array.isArray(b.category)) return b.category;
  return b.category ? [b.category as string] : [];
};

// Theme (dark/light, v11) — applied via a `data-theme` attribute on <html>,
// which src/index.css's light-theme token overrides key off. Cached in
// localStorage purely so the RIGHT theme can be painted before the account's
// real settings arrive from the server (avoids a dark->light flash on
// reload) — the server's `settings.theme` (loaded in loadSessionAndData)
// is always the source of truth once it arrives.
const THEME_STORAGE_KEY = 'kantongku_theme';
function applyTheme(theme: 'dark' | 'light') {
  document.documentElement.setAttribute('data-theme', theme);
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // localStorage unavailable (private mode, etc.) — theme still applies
    // for this session, just won't be cached for next time.
  }
}

const calculateBudgetSpent = (b: Budget, transactionsList: Transaction[]): number => {
  if (!b.startDate || !b.endDate) return 0;
  
  const sDate = startOfLocalDay(b.startDate);
  const eDate = endOfLocalDay(b.endDate);

  const categoriesList = getBudgetCategories(b);

  const filteredTrans = transactionsList.filter(t => {
    if (!categoriesList.includes(t.category)) return false;
    const tDate = new Date(t.date);
    return tDate >= sDate && tDate <= eDate;
  });

  return filteredTrans.reduce((sum, t) => sum + t.amount, 0);
};

export default function App() {
  const [currentUser, setCurrentUser] = useState<UserProfile | null>(null);
  const [checkingSession, setCheckingSession] = useState<boolean>(true);
  // Trial feature — set the moment ANY fetch anywhere in the app (see
  // src/lib/trialGate.ts) comes back 403 TRIAL_EXPIRED, whether that's the
  // very first /api/data on boot or a save mid-session once the trial
  // expires while the tab is already open. Revised behavior (per explicit
  // request): rather than locking the UI in place while staying "logged
  // in", the account is auto-logged-out immediately (see the trial-gate
  // effect below) and this holds the email across that logout purely so
  // Login.tsx can still show "trial habis untuk <email>" + a link to
  // /bayar?email=... on the resulting login screen. Cleared by
  // resetToDefaults() on any OTHER (voluntary) logout so it never leaks
  // into an unrelated future session on the same tab.
  const [trialExpiredEmail, setTrialExpiredEmail] = useState<string | null>(null);
  const [pockets, setPockets] = useState<Pocket[]>(INITIAL_POCKETS);
  const [transactions, setTransactions] = useState<Transaction[]>(INITIAL_TRANSACTIONS);
  const [budgets, setBudgets] = useState<Budget[]>(INITIAL_BUDGETS);
  const [notifications, setNotifications] = useState<Notification[]>(INITIAL_NOTIFICATIONS);
  const [accounts, setAccounts] = useState<Account[]>(INITIAL_ACCOUNTS);
  const [categories, setCategories] = useState<Category[]>(CATEGORIES);
  const [reminders, setReminders] = useState<Reminder[]>([]);
  const [walletTransferLogs, setWalletTransferLogs] = useState<WalletTransferLog[]>(INITIAL_WALLET_TRANSFER_LOGS);
  const [activityLog, setActivityLog] = useState<ActivityLogEntry[]>(INITIAL_ACTIVITY_LOG);
  // Kelola Cicilan/Hutang (Task 3) — same JSONB-blob persistence pattern as
  // everything else above (see the comment on the Debt/DebtPayment types).
  const [debts, setDebts] = useState<Debt[]>([]);
  const [debtPayments, setDebtPayments] = useState<DebtPayment[]>([]);

  // Pocket Sharing (v11, replaces the old whole-account "Collaborator"
  // concept). Three independent lists:
  // - sharedPockets: pockets OTHER people shared WITH me, returned directly
  //   by GET /api/data (server-computed, read-only slice of their data).
  // - pendingInvitations: invites addressed to my email, awaiting my
  //   accept/decline.
  // - myShares: pockets I (as owner) have shared out to others, for
  //   management (see who has access, disconnect them).
  const [sharedPockets, setSharedPockets] = useState<SharedPocketBundle[]>([]);
  const [pendingInvitations, setPendingInvitations] = useState<any[]>([]);
  const [myShares, setMyShares] = useState<PocketShare[]>([]);

  const [activeTab, setActiveTab] = useState<string>('home');

  // Task: "kembali" dari Kantong Bersama/Cicilan/Hutang/Detail Bulanan harus
  // menuju tab tempat tombolnya ditekan (Home ATAU Profil, bisa dari
  // keduanya sekarang) — bukan tujuan tetap. Dicatat HANYA saat berpindah
  // KE salah satu dari 3 sub-halaman ini, lewat navigateTo di bawah;
  // dipakai sebagai target onBack ketiganya (lihat render masing-masing).
  // Revisi (sidebar desktop): activity-log & guide ditambahkan ke daftar
  // ini juga — sekarang keduanya punya entry langsung di sidebar (bukan
  // cuma lewat Profil), jadi onBack-nya juga perlu ikut ke halaman asal,
  // bukan selalu hardcoded balik ke 'profile'.
  const [returnTab, setReturnTab] = useState<string>('home');
  const SUB_VIEWS_WITH_BACK = ['shared-pockets', 'debts', 'monthly-detail', 'activity-log', 'guide'];
  const navigateTo = (tab: string) => {
    if (SUB_VIEWS_WITH_BACK.includes(tab) && activeTab !== tab) {
      setReturnTab(activeTab);
    }
    setActiveTab(tab);
  };

  // Task: sidebar desktop bisa diciutkan — device-local (localStorage), sama
  // seperti THEME_STORAGE_KEY di atas: preferensi tampilan per-browser, bukan
  // per-akun, jadi tidak perlu ikut disimpan ke server lewat /api/data.
  const SIDEBAR_COLLAPSED_STORAGE_KEY = 'kantongku_sidebar_collapsed';
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const toggleSidebarCollapsed = () => {
    setIsSidebarCollapsed(prev => {
      const next = !prev;
      try {
        window.localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, next ? '1' : '0');
      } catch {
        // localStorage unavailable — preference just won't survive reload, harmless.
      }
      return next;
    });
  };

  // Badge "ada update baru" di menu Panduan Pengguna — device-local by
  // design (localStorage, bukan disinkron ke server): membandingkan
  // APP_VERSION saat ini terhadap versi terakhir yang pernah dibuka user DI
  // BROWSER INI. Sengaja tidak nge-poll server untuk cek versi baru — commit
  // yang menaikkan APP_VERSION sudah otomatis membuat setiap sesi baru
  // (setelah reload pasca-deploy) melihat versi yang berbeda dari yang
  // tersimpan, itulah "otomatis terdeteksi ada push baru" yang dimaksud.
  const GUIDE_VERSION_STORAGE_KEY = 'kantongku_last_seen_guide_version';
  const [hasUnseenGuideUpdate, setHasUnseenGuideUpdate] = useState<boolean>(false);

  // Task (revisi): DI LUAR mekanisme badge di atas — ini yang benar-benar
  // nge-poll GET /api/app-version supaya setiap user AKTIF (tab masih
  // terbuka) dapat notifikasi + banner "Muat Ulang" begitu server sudah
  // di-deploy ulang dengan APP_VERSION baru, tanpa harus reload dulu untuk
  // "menyadarinya". Satu notifikasi per versi baru (dedup via localStorage,
  // device-local — sengaja BUKAN disimpan ke akun, supaya tiap device yang
  // masih menjalankan versi lama tetap kebagian notifnya sendiri).
  const UPDATE_NOTIFIED_VERSION_KEY = 'kantongku_last_notified_update_version';
  const [updateAvailableVersion, setUpdateAvailableVersion] = useState<string | null>(null);
  const [updateBannerDismissed, setUpdateBannerDismissed] = useState(false);

  // Paint the cached theme BEFORE the browser's first paint (useLayoutEffect,
  // not useEffect) so there's no dark->light flash while loadSessionAndData
  // is still fetching the account's real settings. Defaults to dark if
  // nothing's cached yet (first-ever visit, or localStorage unavailable) —
  // matches DEFAULT_SETTINGS.theme above.
  useLayoutEffect(() => {
    try {
      const cached = window.localStorage.getItem(THEME_STORAGE_KEY);
      document.documentElement.setAttribute('data-theme', cached === 'dark' ? 'dark' : 'light');
    } catch {
      document.documentElement.setAttribute('data-theme', 'light');
    }
  }, []);

  useEffect(() => {
    try {
      const lastSeen = window.localStorage.getItem(GUIDE_VERSION_STORAGE_KEY);
      setHasUnseenGuideUpdate(lastSeen !== APP_VERSION);
    } catch {
      // localStorage bisa saja diblokir (mode privat dsb) — badge cukup
      // default ke "tidak ada update", bukan hal yang layak mem-block UI.
    }
  }, []);
  const handleNavigateGuide = () => {
    navigateTo('guide');
    try {
      window.localStorage.setItem(GUIDE_VERSION_STORAGE_KEY, APP_VERSION);
    } catch {
      // Sama seperti di atas — best-effort, gagal simpan bukan hal fatal.
    }
    setHasUnseenGuideUpdate(false);
  };

  const [isAddModalOpen, setIsAddModalOpen] = useState<boolean>(false);
  const [editingTransaction, setEditingTransaction] = useState<Transaction | null>(null);
  const [isPocketManagerOpen, setIsPocketManagerOpen] = useState<boolean>(false);
  const [isBudgetModalOpen, setIsBudgetModalOpen] = useState<boolean>(false);
  const [isCategoryManagerOpen, setIsCategoryManagerOpen] = useState<boolean>(false);
  const [isReminderModalOpen, setIsReminderModalOpen] = useState<boolean>(false);
  const [historyInitialFilter, setHistoryInitialFilter] = useState<{ category?: string } | undefined>(undefined);

  const DEFAULT_SETTINGS: AppSettings = { currency: 'IDR', theme: 'light', alarmRem: true, language: 'id' };
  const [appSettings, setAppSettings] = useState<AppSettings>(DEFAULT_SETTINGS);

  // Clear in-memory state back to the mockup defaults (used on logout / forced
  // session invalidation so no data from the previous account lingers on screen).
  const resetToDefaults = () => {
    setCurrentUser(null);
    // Trial feature: clear a stale "trial habis" prompt so a DIFFERENT (or
    // the same, now-paid) account signing back in and later logging out
    // again within the same tab session doesn't inherit this tab's leftover
    // trialExpiredEmail from whoever was logged in before. The trial-expiry
    // handler below sets it again AFTER calling this function, so this
    // never fights that call.
    setTrialExpiredEmail(null);
    setPockets(INITIAL_POCKETS);
    setTransactions(INITIAL_TRANSACTIONS);
    setAccounts(INITIAL_ACCOUNTS);
    setCategories(CATEGORIES);
    setBudgets(INITIAL_BUDGETS);
    setNotifications(INITIAL_NOTIFICATIONS);
    setReminders([]);
    setWalletTransferLogs(INITIAL_WALLET_TRANSFER_LOGS);
    setActivityLog(INITIAL_ACTIVITY_LOG);
    setAppSettings(DEFAULT_SETTINGS);
    setActiveCurrency(DEFAULT_SETTINGS.currency);
    setActiveLanguage(DEFAULT_SETTINGS.language || 'id');
    setSharedPockets([]);
    setPendingInvitations([]);
    setMyShares([]);
    setDebts([]);
    setDebtPayments([]);
  };

  // Load the authenticated session (server-verified, httpOnly cookie) and hydrate
  // all app state from the account's saved data in Postgres. Called on boot and
  // right after a successful Google login — this is what makes data follow the
  // account across devices instead of being pinned to one browser's localStorage.
  const loadSessionAndData = async () => {
    try {
      // Task 8: these two used to run one-after-another (await /api/me, THEN
      // await /api/data) even though /api/data doesn't need anything from
      // /api/me's response — both only need the session cookie, which the
      // browser already sends on every request. Firing them together turns
      // two sequential round-trips into one round-trip's worth of wall time
      // on every app open. /api/data still requires a valid session
      // server-side (requireSession) — if /api/me comes back 401, we just
      // discard whatever /api/data returned instead of using it.
      const [meRes, dataRes] = await Promise.all([
        fetch('/api/me', { credentials: 'include' }),
        fetch('/api/data', { credentials: 'include' }),
      ]);
      if (!meRes.ok) {
        setCurrentUser(null);
        return;
      }
      const me = await meRes.json();
      const fallback = getDefaultProfile(me.email);
      let profile: UserProfile = {
        email: me.email,
        name: me.name || fallback.name,
        avatarUrl: me.avatarUrl || fallback.avatarUrl,
        joinedAt: me.joinedAt || fallback.joinedAt,
      };
      if (dataRes.ok) {
        const data = await dataRes.json();
        setSharedPockets(data.sharedPockets ?? []);
        if (data.profile) {
          profile = { ...profile, ...data.profile, email: me.email };
        }

        const loadedPockets: Pocket[] = data.pockets ?? INITIAL_POCKETS;
        const loadedAccounts: Account[] = data.accounts ?? INITIAL_ACCOUNTS;
        const defaultPocketId = loadedPockets[0]?.id || 'pribadi';

        // Wallet Paylater tidak punya alokasi (sisa alokasi lama dibuang agar tidak
        // ikut terhitung di saldo kantong); saldo kantong selalu dihitung ulang dari
        // alokasi wallet normal supaya tidak ada angka basi dari penyimpanan.
        const normalizedAccounts: Account[] = loadedAccounts.map((a: Account) => {
          if (a.type === 'paylater') {
            const { allocations: _unused, ...rest } = a;
            return rest as Account;
          }
          return { ...a, allocations: a.allocations || { [defaultPocketId]: a.balance } };
        });
        setPockets(loadedPockets.map((p: Pocket) => ({
          ...p,
          balance: normalizedAccounts.reduce((sum, a) => sum + (a.type === 'paylater' ? 0 : (a.allocations?.[p.id] || 0)), 0),
        })));
        setTransactions(data.transactions ?? INITIAL_TRANSACTIONS);
        setAccounts(normalizedAccounts);

        // Retrofit: accounts created before the Top Up Wallet feature won't
        // have the 'topup' category saved yet — add it once, transparently.
        const loadedCategories: Category[] = data.categories ?? CATEGORIES;
        const categoriesWithTopup = loadedCategories.some((c: Category) => c.id === 'topup')
          ? loadedCategories
          : [...loadedCategories, TOPUP_CATEGORY];

        setCategories(categoriesWithTopup);
        setBudgets(data.budgets ?? INITIAL_BUDGETS);
        setNotifications(data.notifications ?? INITIAL_NOTIFICATIONS);
        setReminders(data.reminders ?? []);
        setWalletTransferLogs(data.walletTransferLogs ?? INITIAL_WALLET_TRANSFER_LOGS);
        setActivityLog(data.activityLog ?? INITIAL_ACTIVITY_LOG);
        const loadedSettings: AppSettings = data.settings ?? DEFAULT_SETTINGS;
        setAppSettings(loadedSettings);
        applyTheme(loadedSettings.theme);
        setActiveCurrency(loadedSettings.currency);
        setActiveLanguage(loadedSettings.language || 'id');
        setDebts(data.debts ?? []);
        setDebtPayments(data.debtPayments ?? []);
      }

      setCurrentUser(profile);
      setActiveTab('home');
      loadPocketShareState();
    } catch (err) {
      console.error('Gagal memuat sesi/data akun:', err);
      setCurrentUser(null);
    } finally {
      setCheckingSession(false);
    }
  };

  // Persist a snapshot of app state to the account's row in Postgres. Any caller
  // can pass just the slices it changed — the rest falls back to current state.
  const persistUserData = async (overrides: Partial<{
    pockets: Pocket[];
    transactions: Transaction[];
    budgets: Budget[];
    notifications: Notification[];
    accounts: Account[];
    categories: Category[];
    reminders: Reminder[];
    profile: UserProfile | null;
    settings: AppSettings;
    walletTransferLogs: WalletTransferLog[];
    activityLog: ActivityLogEntry[];
    debts: Debt[];
    debtPayments: DebtPayment[];
  }>) => {
    const payload = {
      pockets: overrides.pockets ?? pockets,
      transactions: overrides.transactions ?? transactions,
      budgets: overrides.budgets ?? budgets,
      notifications: overrides.notifications ?? notifications,
      accounts: overrides.accounts ?? accounts,
      categories: overrides.categories ?? categories,
      reminders: overrides.reminders ?? reminders,
      profile: overrides.profile ?? currentUser,
      settings: { ...(overrides.settings ?? appSettings), timezone: getDeviceTimezone() },
      walletTransferLogs: overrides.walletTransferLogs ?? walletTransferLogs,
      activityLog: overrides.activityLog ?? activityLog,
      debts: overrides.debts ?? debts,
      debtPayments: overrides.debtPayments ?? debtPayments,
    };

    try {
      const res = await fetch('/api/data', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(payload),
      });
      if (res.status === 401) {
        // Session was invalidated server-side (e.g. logged in from another device).
        resetToDefaults();
        return;
      }
      if (!res.ok) {
        console.error('Gagal menyimpan data ke server:', await res.text().catch(() => res.statusText));
      }
    } catch (err) {
      console.error('Gagal menyimpan data ke server:', err);
    }
  };

  // Load session + data once on boot.
  useEffect(() => {
    loadSessionAndData();
  }, []);

  // Trial feature — install the global fetch patch once, and listen for its
  // broadcast. Deliberately a DOM event (not React state passed down)
  // because the patch lives in a plain module with zero React dependency —
  // see src/lib/trialGate.ts for why. Covers every fetch anywhere in the app,
  // including the very /api/data call inside loadSessionAndData() above.
  //
  // Revised behavior (per explicit request) — auto-logout instead of an
  // in-place lock screen: capture the email BEFORE clearing anything, fire
  // the same best-effort logout steps handleLogout below uses (push
  // unsubscribe + POST /api/auth/logout, neither awaited — this must never
  // block the login screen from appearing), then resetToDefaults() and only
  // AFTER that set trialExpiredEmail (resetToDefaults itself clears it, so
  // order matters). Re-subscribes whenever currentUser changes so the
  // handler always closes over the CURRENT user's email, never a stale one.
  useEffect(() => {
    installTrialGate();
    const handleTrialExpired = () => {
      const expiredEmail = currentUser?.email || null;
      disablePushNotifications().catch(() => {});
      fetch('/api/auth/logout', { method: 'POST', credentials: 'include' }).catch(() => {});
      resetToDefaults();
      setTrialExpiredEmail(expiredEmail);
    };
    window.addEventListener(TRIAL_EXPIRED_EVENT, handleTrialExpired);
    return () => window.removeEventListener(TRIAL_EXPIRED_EVENT, handleTrialExpired);
  }, [currentUser]);

  // Periodically re-check session validity so a device gets logged out reasonably
  // promptly after another device of the SAME type logs into the same account
  // (server enforces 1 active session per device type — desktop/mobile/tablet —
  // via current_session_id_desktop/_mobile/_tablet, see server.ts).
  useEffect(() => {
    if (!currentUser) return;

    const intervalId = setInterval(async () => {
      try {
        const res = await fetch('/api/me', { credentials: 'include' });
        if (res.status === 401) {
          resetToDefaults();
        }
      } catch {
        // Ignore transient network errors; next tick will retry.
      }
      // Task (revisi Kantong Bersama): ajakan berbagi kantong baru sebelumnya
      // cuma muncul setelah reload manual (loadPocketShareState() aslinya
      // cuma dipanggil sekali saat login + di titik aksi seperti terima/
      // tolak/putus). Ditumpangkan di interval yang sudah ada ini (bukan
      // interval baru) supaya undangan baru & status share ikut nongol tanpa
      // perlu refresh, dengan latensi maksimal ~45 detik.
      loadPocketShareState();
    }, 45000);

    return () => clearInterval(intervalId);
  }, [currentUser]);

  // Task 5 (prompt-admin-console-perbaikan.md) — silent app-open ping for
  // the Admin Console's per-user location/time history. Fires on mount AND
  // every time the tab/PWA comes back from background (visibilitychange →
  // 'visible', which by definition only fires on an actual hidden→visible
  // transition) — the whole point is catching a PWA resume, not just a cold
  // login. Debounced via sessionStorage (survives a reload within the same
  // tab, unlike a plain module variable) so rapid tab-switching or an
  // immediate reload right after opening doesn't spam a fresh row each time.
  useEffect(() => {
    if (!currentUser) return;

    const APP_OPEN_DEBOUNCE_MS = 2 * 60 * 1000;
    const pingAppOpen = () => {
      try {
        const last = Number(sessionStorage.getItem('kk_last_app_open_ping') || '0');
        if (Date.now() - last < APP_OPEN_DEBOUNCE_MS) return;
        sessionStorage.setItem('kk_last_app_open_ping', String(Date.now()));
      } catch {
        // sessionStorage unavailable (private-mode edge case) — fall through
        // and send anyway; worst case a slightly noisier log, never worth
        // failing this silent, best-effort ping over.
      }
      fetch('/api/app-open', { method: 'POST', credentials: 'include' }).catch(() => {});
    };

    pingAppOpen();

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') pingAppOpen();
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, [currentUser]);

  // Expose global firebase simpanTransaksiKeFirebase function as requested by guidelines
  useEffect(() => {
    (window as any).simpanTransaksiKeFirebase = (jsonParsed: any) => {
      console.log("[Firebase Simulator] simpanTransaksiKeFirebase called:", jsonParsed);
      if (!jsonParsed) return;

      const nominal = Number(jsonParsed.nominal || 0);
      const catatan = jsonParsed.catatan || 'Transaksi Baru';
      const kategoriRaw = String(jsonParsed.kategori || '').toLowerCase();
      const tipeRaw = String(jsonParsed.tipe || 'pengeluaran').toLowerCase();
      
      // Ambil parameter baru hasil analisis cerdas server.ts
      const sumberDanaRaw = String(jsonParsed.sumber_dana || 'Cash').toLowerCase();
      const kepemilikanRaw = String(jsonParsed.kepemilikan || 'Uangku').toLowerCase();

      // 1. Tentukan KANTONG (Pocket) berdasarkan Kepemilikan dari AI
      let pocketId = pockets[0]?.id || 'pribadi';
      if (kepemilikanRaw.includes('bisnis')) {
        pocketId = pockets.find(p => p.id === 'bisnis' || p.name.toLowerCase().includes('bisnis'))?.id || pocketId;
      } else if (kepemilikanRaw.includes('orang') || kepemilikanRaw.includes('grup') || kepemilikanRaw.includes('kas')) {
        pocketId = pockets.find(p => p.id === 'kas' || p.name.toLowerCase().includes('kas'))?.id || pocketId;
      }

      // 2. Tentukan REKENING (Account) berdasarkan Sumber Dana dari AI
      let accountId = accounts[0]?.id || 'acc-bca';
      if (sumberDanaRaw.includes('cash') || sumberDanaRaw.includes('tunai')) {
        const cashAcc = accounts.find(a => a.icon === 'cash' || a.id.toLowerCase().includes('cash'));
        if (cashAcc) accountId = cashAcc.id;
      } else if (sumberDanaRaw.includes('dana')) {
        const danaAcc = accounts.find(a => a.id.toLowerCase().includes('dana') || a.name.toLowerCase().includes('dana'));
        if (danaAcc) accountId = danaAcc.id;
      } else if (sumberDanaRaw.includes('gopay')) {
        const gopayAcc = accounts.find(a => a.id.toLowerCase().includes('gopay') || a.name.toLowerCase().includes('gopay'));
        if (gopayAcc) accountId = gopayAcc.id;
      } else if (sumberDanaRaw.includes('bca')) {
        const bcaAcc = accounts.find(a => a.id.toLowerCase().includes('bca') || a.name.toLowerCase().includes('bca'));
        if (bcaAcc) accountId = bcaAcc.id;
      }

      // 3. Tentukan KATEGORI secara dinamis
      let category = categories[categories.length - 1]?.id || 'lainnya';
      const matchedCategory = categories.find(cat => 
        kategoriRaw.includes(cat.name.toLowerCase()) || 
        cat.name.toLowerCase().includes(kategoriRaw) ||
        kategoriRaw.includes(cat.id.toLowerCase())
      );
      if (matchedCategory) {
        category = matchedCategory.id;
      } else {
        if (kategoriRaw.includes('makan') || kategoriRaw.includes('culinary')) {
          category = categories.find(c => c.id === 'makan' || c.name.toLowerCase().includes('makan'))?.id || category;
        } else if (kategoriRaw.includes('belanja') || kategoriRaw.includes('grosir')) {
          category = categories.find(c => c.id === 'belanja' || c.name.toLowerCase().includes('belanja'))?.id || category;
        } else if (kategoriRaw.includes('kopi') || kategoriRaw.includes('minum') || kategoriRaw.includes('jajan')) {
          category = categories.find(c => c.id === 'kopi' || c.name.toLowerCase().includes('kopi') || c.name.toLowerCase().includes('jajan'))?.id || category;
        } else if (kategoriRaw.includes('gaji') || kategoriRaw.includes('pendapatan')) {
          category = categories.find(c => c.id === 'pendapatan' || c.name.toLowerCase().includes('pendapatan'))?.id || category;
        }
      }

      // 4. Tentukan Tipe Transaksi
      let type: 'incoming' | 'outgoing' = tipeRaw === 'pemasukan' ? 'incoming' : 'outgoing';

      const savedTransaction = handleAddTransaction({
        title: catatan,
        amount: nominal,
        pocketId,
        accountId,
        category,
        type,
        notes: `Dianalisis AI via Suara/Media: ${catatan}`
      });
      // Kalau ditolak (mis. saldo akun tidak cukup), handleAddTransaction
      // sudah menampilkan alert-nya sendiri — jangan timpa dengan "Sukses".
      if (!savedTransaction) return;

      alert(`Sukses Menyimpan ke Perangkat!\nTransaksi: "${catatan}" senilai Rp ${nominal.toLocaleString('id-ID')} masuk ke Kantong ${pocketId.toUpperCase()} & Rekening ${accountId.toUpperCase()}.`);
    };

    // Bind React data deletion helpers globally so index.html Script can update state as well
    (window as any).handleDeleteTransaction = handleDeleteTransaction;
    (window as any).handleDeleteBudget = handleDeleteBudget;
    (window as any).hitungUlangTotalSaldo = () => {
      console.log("[React] hitungUlangTotalSaldo triggered.");
    };

    return () => {
      delete (window as any).simpanTransaksiKeFirebase;
      delete (window as any).handleDeleteTransaction;
      delete (window as any).handleDeleteBudget;
      delete (window as any).hitungUlangTotalSaldo;
    };
  }, [pockets, transactions, budgets, notifications, accounts]);

  // Expose kirimKeGeminiAI globally to meet requested specification with secure server-side proxy.
  // NOTE: this only PARSES the media and returns the result — it deliberately does
  // NOT auto-save the transaction. The caller (AddTransactionModal) pre-fills the
  // manual form with the result so the user reviews/confirms every detail before
  // it's actually saved; auto-saving here would both skip that confirmation and
  // double-save once the user also submits the pre-filled form.
  useEffect(() => {
    (window as any).kirimKeGeminiAI = async function (mediaData: string, tipeMedia: string) {
      console.log("[AI Channel] kirimKeGeminiAI invoked for format:", tipeMedia);

      try {
        // Primary route: Secure full-stack server proxy so private API Keys aren't sent to the browser.
        // Context (the user's actual pockets/accounts/categories + current time) lets the AI map the
        // transaction to precise IDs instead of guessing from a fixed keyword list.
        const response = await fetch('/api/parse-media', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            mediaData,
            tipeMedia,
            context: {
              categories: categories.map(c => ({ id: c.id, name: c.name })),
              pockets: pockets.map(p => ({ id: p.id, name: p.name })),
              accounts: accounts.map(a => ({ id: a.id, name: a.name })),
              now: new Date().toISOString(),
            },
          }),
        });

        if (!response.ok) {
          const errData = await response.json().catch(() => ({}));
          throw new Error(errData.error || 'Gagal menghubungi asisten AI');
        }

        const jsonParsed = await response.json();
        console.log("[AI Channel] JSON parsed safely:", jsonParsed);
        return jsonParsed;
      } catch (err: any) {
        console.error("[AI Channel] Error:", err.message);
        throw err;
      }
    };

    return () => {
      delete (window as any).kirimKeGeminiAI;
    };
  }, [categories, pockets, accounts]);

  // `extra` bundles reminders/debts/debtPayments changes that must land in
  // the SAME persist call as a transaction add/edit/delete — e.g. Reminder/
  // Debt "Sudah Bayar" both create a Transaction AND touch their own state
  // in one user action. Two separate persistUserData calls in the same tick
  // would race: the second call's payload falls back to the CLOSURE value
  // for every field it doesn't explicitly override, and React state setters
  // don't update that closure until the next render — so a second call
  // would silently overwrite the first call's freshly-saved
  // transactions/pockets/accounts with stale pre-update ones. Bundling
  // everything into one updateStateAndStorage call sidesteps that entirely.
  const updateStateAndStorage = (
    newTransactions: Transaction[],
    newPockets: Pocket[],
    newAccounts: Account[],
    newBudgets: Budget[] = budgets,
    newNotifications: Notification[] = notifications,
    newCategories: Category[] = categories,
    newWalletTransferLogs: WalletTransferLog[] = walletTransferLogs,
    newActivityLog: ActivityLogEntry[] = activityLog,
    extra?: { reminders?: Reminder[]; debts?: Debt[]; debtPayments?: DebtPayment[] }
  ) => {
    setPockets(newPockets);
    setAccounts(newAccounts);
    setTransactions(newTransactions);
    setBudgets(newBudgets);
    setNotifications(newNotifications);
    setCategories(newCategories);
    setWalletTransferLogs(newWalletTransferLogs);
    setActivityLog(newActivityLog);
    if (extra?.reminders) setReminders(extra.reminders);
    if (extra?.debts) setDebts(extra.debts);
    if (extra?.debtPayments) setDebtPayments(extra.debtPayments);
    saveStateToStorage(newPockets, newTransactions, newBudgets, newNotifications, newAccounts, newCategories, newWalletTransferLogs, newActivityLog, extra);
  };

  // Sync state mutations to the account's row in Postgres (via persistUserData).
  const saveStateToStorage = (
    updatedPockets: Pocket[],
    updatedTransactions: Transaction[],
    updatedBudgets: Budget[],
    updatedNotifications: Notification[],
    updatedAccounts: Account[],
    updatedCategories: Category[] = categories,
    updatedWalletTransferLogs: WalletTransferLog[] = walletTransferLogs,
    updatedActivityLog: ActivityLogEntry[] = activityLog,
    extra?: { reminders?: Reminder[]; debts?: Debt[]; debtPayments?: DebtPayment[] }
  ) => {
    persistUserData({
      pockets: updatedPockets,
      transactions: updatedTransactions,
      budgets: updatedBudgets,
      notifications: updatedNotifications,
      accounts: updatedAccounts,
      categories: updatedCategories,
      walletTransferLogs: updatedWalletTransferLogs,
      activityLog: updatedActivityLog,
      ...(extra?.reminders ? { reminders: extra.reminders } : {}),
      ...(extra?.debts ? { debts: extra.debts } : {}),
      ...(extra?.debtPayments ? { debtPayments: extra.debtPayments } : {}),
    });
  };

  // Centralized, purely-textual activity feed. Must NEVER affect balance/report
  // calculations, and a logging failure must never block the caller's main
  // action — hence the try/catch that silently falls back to the current log.
  //
  // Actor prefix (cicilan-ai-notifikasi Task 2): currentUser always reflects
  // the ACTUAL logged-in identity — /api/me returns the real session's own
  // email/name even when that session is a collaborator viewing an owner's
  // data (see loadSessionAndData/collaboratorOwnerEmail above), so no
  // separate "am I a collaborator" branch is needed here: prefixing with
  // currentUser's own name/email is already correct for both the owner and
  // a collaborator, with zero effect on any balance/data calculation.
  const logActivity = (message: string, category?: string, icon?: string): ActivityLogEntry[] => {
    try {
      const actor = currentUser?.name || currentUser?.email;
      const entry: ActivityLogEntry = {
        id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        message: actor ? `[${actor}] ${message}` : message,
        timestamp: new Date().toISOString(),
        category,
        icon,
      };
      const nextLog = [entry, ...activityLog];
      setActivityLog(nextLog);
      return nextLog;
    } catch (err) {
      console.error('Gagal mencatat activity log (diabaikan, tidak memengaruhi aksi utama):', err);
      return activityLog;
    }
  };

  const handleClearActivityLog = () => {
    setActivityLog([]);
    persistUserData({ activityLog: [] });
  };

  // Called by Login.tsx after the server has already verified Google login and set
  // the session cookie — just (re)hydrate everything from the account's saved data.
  const handleLogin = (_email: string) => {
    loadSessionAndData();
  };

  const handleLogout = async () => {
    // Task 7: unsubscribe from push BEFORE clearing the session — it needs
    // the still-valid session cookie (POST /api/push/unsubscribe requires
    // requireSession, same as subscribe). Best-effort by design, like every
    // other step here: a failure must never block the actual logout.
    await disablePushNotifications();
    try {
      await fetch('/api/auth/logout', { method: 'POST', credentials: 'include' });
    } catch (err) {
      console.error("Logout request failed:", err);
    }
    resetToDefaults();
  };

  const handleResetData = () => {
    const defaultPocketId = INITIAL_POCKETS[0]?.id || 'pribadi';
    const initializedAccounts = INITIAL_ACCOUNTS.map((a: Account) => ({
      ...a,
      allocations: a.allocations || { [defaultPocketId]: a.balance }
    }));

    setPockets(INITIAL_POCKETS);
    setTransactions(INITIAL_TRANSACTIONS);
    setBudgets(INITIAL_BUDGETS);
    setNotifications(INITIAL_NOTIFICATIONS);
    setAccounts(initializedAccounts);
    setCategories(CATEGORIES);
    setReminders([]);
    setWalletTransferLogs(INITIAL_WALLET_TRANSFER_LOGS);
    setActivityLog(INITIAL_ACTIVITY_LOG);
    setDebts([]);
    setDebtPayments([]);
    persistUserData({
      pockets: INITIAL_POCKETS,
      transactions: INITIAL_TRANSACTIONS,
      budgets: INITIAL_BUDGETS,
      notifications: INITIAL_NOTIFICATIONS,
      accounts: initializedAccounts,
      categories: CATEGORIES,
      reminders: [],
      walletTransferLogs: INITIAL_WALLET_TRANSFER_LOGS,
      activityLog: INITIAL_ACTIVITY_LOG,
      debts: [],
      debtPayments: [],
    });
    alert('Asisten KantongKu berhasil dikembalikan ke data mockup awal.');
  };

  // Mark all notifications as read
  const handleMarkAllNotificationsRead = () => {
    const updatedNotifications = notifications.map((n) => ({ ...n, isRead: true }));
    updateStateAndStorage(transactions, pockets, accounts, budgets, updatedNotifications, categories);
  };

  // Add transaction logic with reactive wallet & budget computations.
  // `extra` — see updateStateAndStorage above — lets a caller like Reminder/
  // Debt "Sudah Bayar" bundle their own state changes (reminders/debts/
  // debtPayments) into this SAME persist call; `extra.activityNote` appends
  // a short suffix to this transaction's own activity-log line (e.g.
  // "(cicilan lunas)") instead of logging a second, separately-raced entry.
  // `newTransData.id` lets a caller pre-generate the id (needed when it must
  // also reference that id itself, e.g. DebtPayment.transactionId, before
  // this function would otherwise generate one internally).
  const handleAddTransaction = (
    newTransData: Omit<Transaction, 'id' | 'date'> & { id?: string; date?: string },
    extra?: { reminders?: Reminder[]; debts?: Debt[]; debtPayments?: DebtPayment[]; activityNote?: string }
  ): Transaction | null => {
    const newTransaction: Transaction = {
      ...newTransData,
      id: newTransData.id || `t-${Date.now()}`,
      date: newTransData.date || new Date().toISOString(),
      // "Siapa yang input" (Riwayat Transaksi export) — the owner's own
      // transactions are always attributed to themselves. Shared-pocket
      // transactions from an invitee are stamped server-side instead (see
      // POST /api/pocket-shares/:id/transactions in server.ts), never here.
      inputBy: newTransData.inputBy || currentUser?.email,
    };

    // Task: "pengeluaran tidak boleh melebihi saldo akun" — sebelumnya
    // Math.max(0, ...) di bawah cuma meng-clamp hasil negatif ke 0 tanpa
    // pernah menolak transaksinya, jadi selisihnya hilang permanen. Efeknya
    // baru kelihatan pas transaksi itu dihapus/diedit: reversal-nya
    // menjumlahkan balik dari angka yang SUDAH ke-clamp (0), bukan dari
    // saldo asli sebelum transaksi salah itu — makanya saldo bisa melambung
    // jadi angka yang aneh. Solusinya: tolak dari awal SEBELUM state apa pun
    // berubah, supaya kondisi negatif itu sendiri tidak akan pernah tercipta.
    const sourceAccount = accounts.find(a => a.id === newTransaction.accountId);
    const isPaylaterAccount = sourceAccount?.type === 'paylater';

    // Task (revisi, poin 10): wallet Paylater/Kartu Kredit punya logic
    // sendiri sama sekali — lihat komentar Account.balance/limit &
    // Transaction.paylaterStatus di types.ts. Dicek SEBELUM validasi
    // saldo/alokasi wallet biasa di bawah supaya tidak ikut divalidasi
    // dengan aturan yang salah.
    if (isPaylaterAccount) {
      if (newTransaction.type !== 'outgoing') {
        alert(`Wallet Paylater/Kartu Kredit ("${sourceAccount!.name}") hanya untuk mencatat pengeluaran.`);
        return null;
      }
      const availableCredit = (sourceAccount!.limit || 0) - sourceAccount!.balance;
      if (newTransaction.amount > availableCredit) {
        alert(`Limit kredit "${sourceAccount!.name}" tidak cukup.\nTersedia: ${formatRupiah(availableCredit)}\nDibutuhkan: ${formatRupiah(newTransaction.amount)}`);
        return null;
      }
      newTransaction.paylaterStatus = 'unpaid';
    } else if (newTransaction.type === 'outgoing') {
      if (sourceAccount && newTransaction.amount > sourceAccount.balance) {
        alert(`Saldo di akun "${sourceAccount.name}" tidak cukup.\nSaldo tersedia: ${formatRupiah(sourceAccount.balance)}\nDibutuhkan: ${formatRupiah(newTransaction.amount)}`);
        return null;
      }

      // Task: "wallet & kantong harus terintegrasi" — bug yang dilaporkan:
      // wallet BCA sudah alokasikan 1jt ke kantong Bisnis, tapi transaksi
      // Bisnis 100rb via wallet BRI (yang TIDAK punya alokasi ke Bisnis
      // sama sekali) tetap diterima — pocket.balance ikut berkurang padahal
      // BRI-nya sendiri tidak (dan tidak bisa, alokasinya 0) berkurang,
      // datanya jadi tidak sinkron. Sekarang wallet yang dipakai WAJIB
      // sudah punya alokasi ke kantong itu (>= nominal transaksi) —
      // ditolak dengan info jelas kalau belum, mengarahkan ke Atur Alokasi
      // Saldo di menu Wallet, bukan diam-diam membuat alokasi baru dari 0.
      if (sourceAccount) {
        const allocatedToPocket = (sourceAccount.allocations || {})[newTransaction.pocketId] || 0;
        if (newTransaction.amount > allocatedToPocket) {
          const pocketLabel = pockets.find(p => p.id === newTransaction.pocketId)?.name || newTransaction.pocketId;
          alert(`Wallet "${sourceAccount.name}" tidak memiliki dana yang dialokasikan untuk kantong "${pocketLabel}".\nAlokasi saat ini: ${formatRupiah(allocatedToPocket)}\nDibutuhkan: ${formatRupiah(newTransaction.amount)}\n\nLakukan alokasi dana dari menu Wallet ("Atur Alokasi Saldo") terlebih dahulu.`);
          return null;
        }
      }
    }

    const nextTransactions = [newTransaction, ...transactions].sort(
      (a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()
    );

    const delta = newTransaction.type === 'incoming' ? newTransaction.amount : -newTransaction.amount;

    // Update account balance and pocket allocation directly
    const nextAccounts = accounts.map(a => {
      if (a.id === newTransaction.accountId) {
        if (isPaylaterAccount) {
          // Paylater: HANYA naikkan tagihan berjalan (outstanding) sendiri —
          // TIDAK menyentuh allocations sama sekali, jadi pocket.balance
          // (direkomputasi dari allocations di bawah) dan Total Saldo tidak
          // ikut berubah sampai transaksi ini benar-benar dibayar nanti.
          return { ...a, balance: a.balance + newTransaction.amount };
        }
        const currentAllocations = a.allocations || {};
        const pocketAlloc = currentAllocations[newTransaction.pocketId] || 0;
        return {
          ...a,
          balance: Math.max(0, a.balance + delta),
          allocations: {
            ...currentAllocations,
            [newTransaction.pocketId]: Math.max(0, pocketAlloc + delta)
          }
        };
      }
      return a;
    });

    // Task: pocket.balance sekarang SELALU direkomputasi sebagai total
    // sungguhan dari account.allocations di seluruh wallet (persis logika
    // handleSaveAllocations di bawah), BUKAN delta terpisah seperti
    // sebelumnya — itulah sumber drift-nya: dua mekanisme berbeda menjaga
    // angka yang seharusnya sama, dan bisa saling tidak sinkron begitu ada
    // wallet dengan alokasi 0 yang ke-clamp. Direkomputasi dari nextAccounts
    // (bukan pockets lama), jadi pocket.balance tidak akan pernah bisa
    // berbeda dari sum(allocations)-nya lagi.
    const nextPockets = pockets.map(p => ({
      ...p,
      balance: nextAccounts.reduce((sum, a) => sum + ((a.type === 'paylater' ? 0 : (a.allocations?.[p.id] || 0))), 0),
    }));

    // Increment budget spending if it matches categories
    const nextBudgets = budgets.map((b) => {
      const cats = getBudgetCategories(b);
      const isMatch = cats.includes(newTransaction.category);
      if (isMatch) {
        const nextSpent = calculateBudgetSpent(b, nextTransactions);
        const remaining = b.limit - nextSpent;
        const nextPercent = Math.max(0, Math.round((remaining / b.limit) * 100));
        return {
          ...b,
          spent: nextSpent,
          sisaPercent: nextPercent
        };
      }
      return b;
    });

    // Fire dynamic alarm notifications
    let nextNotifications = [...notifications];
    
    // Helper function for dynamic time formatting
    const dapatkanWaktuSekarangString = (): string => {
      const sekarang = new Date();
      const opsiTanggal: Intl.DateTimeFormatOptions = { 
        weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' 
      };
      const tanggalFormat = sekarang.toLocaleDateString('id-ID', opsiTanggal);
      const jamFormat = sekarang.toLocaleTimeString('id-ID', { 
        hour: '2-digit', minute: '2-digit', hour12: false 
      }).replace(':', '.');

      return `${tanggalFormat} - Pukul ${jamFormat}`;
    };

    const waktuSekarang = dapatkanWaktuSekarangString();
    
    // Automatic success notification for transaction creation
    const typeLabel = newTransaction.type === 'incoming' ? 'Pemasukan' : 'Pengeluaran';
    const amountFormatted = new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', minimumFractionDigits: 0 }).format(newTransaction.amount);
    
    const successNotif: Notification = {
      id: `n-success-${Date.now()}`,
      title: 'Pencatatan Berhasil',
      message: `Pencatatan berhasil: ${typeLabel} '${newTransaction.title}' sebesar ${amountFormatted} telah disimpan.`,
      time: waktuSekarang,
      isRead: false,
      type: 'success',
      link: { type: 'transaction', transactionId: newTransaction.id }
    };
    nextNotifications = [successNotif, ...nextNotifications];

    // Check if target limits have been surpassed or reached warning zone
    const matchedBudgets = nextBudgets.filter(b => {
      return getBudgetCategories(b).includes(newTransaction.category);
    });

    matchedBudgets.forEach(targetBudgetObj => {
      // 1. HITUNG PERSENTASE SEBELUM TRANSAKSI BARU MASUK
      const oldSpent = calculateBudgetSpent(targetBudgetObj, transactions);
      const oldProgressPercent = Math.round((oldSpent / targetBudgetObj.limit) * 100);
      const oldSisaPercent = Math.max(0, Math.round(((targetBudgetObj.limit - oldSpent) / targetBudgetObj.limit) * 100));
      
      // 2. HITUNG PERSENTASE SETELAH TRANSAKSI BARU MASUK
      const progressPercent = Math.round((targetBudgetObj.spent / targetBudgetObj.limit) * 100);
      const newSisaPercent = targetBudgetObj.sisaPercent;

      // ==========================================
      // JALUR A: EXPENSE LIMIT (Sisa Anggaran Turun)
      // Aturan Pengingat Milestone: 50%, 30%, 15%, 0% sisa anggaran
      // ==========================================
      if (targetBudgetObj.type === 'expense_limit' && newTransaction.type === 'outgoing') {
        // Milestone 50%
        if (oldSisaPercent > 50 && newSisaPercent <= 50 && newSisaPercent > 30) {
          const warningNotif: Notification = {
            id: `n-warn-50-${Date.now()}-${targetBudgetObj.id}`,
            title: 'Peringatan Anggaran',
            message: `⚠️ Peringatan: Sisa anggaran "${targetBudgetObj.title}" kurang dari 50% (${newSisaPercent}% tersisa).`,
            time: waktuSekarang,
            isRead: false,
            type: 'warning',
            link: { type: 'budget' }
          };
          nextNotifications = [warningNotif, ...nextNotifications];
        }

        // Milestone 30%
        if (oldSisaPercent > 30 && newSisaPercent <= 30 && newSisaPercent > 15) {
          const warningNotif: Notification = {
            id: `n-warn-30-${Date.now()}-${targetBudgetObj.id}`,
            title: 'Peringatan Anggaran',
            message: `⚠️ Peringatan: Sisa anggaran "${targetBudgetObj.title}" kurang dari 30% (${newSisaPercent}% tersisa).`,
            time: waktuSekarang,
            isRead: false,
            type: 'warning',
            link: { type: 'budget' }
          };
          nextNotifications = [warningNotif, ...nextNotifications];
        }

        // Milestone 15%
        if (oldSisaPercent > 15 && newSisaPercent <= 15 && newSisaPercent > 0) {
          const criticalNotif: Notification = {
            id: `n-warn-15-${Date.now()}-${targetBudgetObj.id}`,
            title: 'Peringatan Kritis Anggaran',
            message: `⚠️ Peringatan Kritis: Sisa anggaran "${targetBudgetObj.title}" kurang dari 15% (${newSisaPercent}% tersisa). Batasi pengeluaran Anda!`,
            time: waktuSekarang,
            isRead: false,
            type: 'warning',
            link: { type: 'budget' }
          };
          nextNotifications = [criticalNotif, ...nextNotifications];
        }

        // Milestone 0%
        if (oldSisaPercent > 0 && newSisaPercent === 0) {
          const criticalNotif: Notification = {
            id: `n-warn-0-${Date.now()}-${targetBudgetObj.id}`,
            title: 'Batas Anggaran Tercapai',
            message: `🚨 Peringatan Kritis: Anggaran "${targetBudgetObj.title}" telah habis terpakai (0% tersisa).`,
            time: waktuSekarang,
            isRead: false,
            type: 'warning',
            link: { type: 'budget' }
          };
          nextNotifications = [criticalNotif, ...nextNotifications];
        }
      }

      // ==========================================
      // JALUR B: TARGET FUNDING (Tabungan Naik)
      // ==========================================
      else if (targetBudgetObj.type === 'target_funding') {
        const savingMilestones = [25, 50, 70, 85, 100];

        // Cari milestone yang baru saja dilompati ke atas oleh tabungan ini
        const triggeredMilestone = savingMilestones.find(m => oldProgressPercent < m && progressPercent >= m);

        if (triggeredMilestone !== undefined) {
          let msg = `Mantap! Tabungan "${targetBudgetObj.title}" Anda sudah mencapai progress ${progressPercent}%. Terus konsisten!`;

          if (progressPercent >= 100) {
            msg = `🎉 Selamat! Target Tabungan "${targetBudgetObj.title}" Anda telah tercapai 100%. Luar biasa!`;
          }

          const alertNotif: Notification = {
            id: `n-sav-${Date.now()}-${triggeredMilestone}-${targetBudgetObj.id}`,
            title: 'Target Celengan',
            message: msg,
            time: waktuSekarang,
            isRead: false,
            type: 'info',
            link: { type: 'budget' }
          };

          nextNotifications = [alertNotif, ...nextNotifications];
        }
      }
    });

    const typeSign = newTransaction.type === 'incoming' ? '+' : '-';
    const nextLog = logActivity(
      `Menambahkan transaksi '${newTransaction.title}' ${typeSign}${formatRupiah(newTransaction.amount)}${extra?.activityNote ? ` (${extra.activityNote})` : ''}`,
      'transaction',
      'receipt'
    );

    updateStateAndStorage(nextTransactions, nextPockets, nextAccounts, nextBudgets, nextNotifications, undefined, undefined, nextLog, extra);
    return newTransaction;
  };

  // Input banyak transaksi sekaligus (modal "Banyak Sekaligus"). Tidak bisa
  // dibuat dengan memanggil handleAddTransaction berulang: tiap panggilan
  // membaca state closure yang sama, jadi hasil panggilan sebelumnya akan
  // tertimpa. Di sini seluruh batch divalidasi terhadap salinan saldo yang
  // terus diperbarui, lalu disimpan SEKALI — semua berhasil atau tidak ada
  // yang tersimpan (dengan daftar alasan per baris).
  const handleAddTransactionsBulk = (
    items: Array<Omit<Transaction, 'id' | 'date'> & { date: string }>,
    dryRun = false
  ): { ok: true; count: number } | { ok: false; errors: string[] } => {
    if (items.length === 0) return { ok: false, errors: ['Tidak ada transaksi untuk disimpan.'] };

    const errors: string[] = [];
    let workAccounts = accounts;
    const created: Transaction[] = [];
    const stamp = Date.now();

    items.forEach((item, i) => {
      const label = `Baris ${i + 1} ("${item.title}")`;
      const src = workAccounts.find(a => a.id === item.accountId);
      if (!src) { errors.push(`${label}: wallet tidak ditemukan.`); return; }
      if (!(item.amount > 0)) { errors.push(`${label}: nominal harus lebih dari 0.`); return; }
      if (!pockets.some(p => p.id === item.pocketId)) { errors.push(`${label}: kantong tidak ditemukan.`); return; }

      const isPaylater = src.type === 'paylater';
      const tx: Transaction = {
        ...item,
        id: `t-${stamp}-${i}`,
        inputBy: currentUser?.email,
      };

      if (isPaylater) {
        if (item.type !== 'outgoing') { errors.push(`${label}: wallet Paylater "${src.name}" hanya untuk pengeluaran.`); return; }
        const available = (src.limit || 0) - src.balance;
        if (item.amount > available) { errors.push(`${label}: limit kredit "${src.name}" tidak cukup (tersedia ${formatRupiah(available)}).`); return; }
        tx.paylaterStatus = 'unpaid';
      } else if (item.type === 'outgoing') {
        if (item.amount > src.balance) { errors.push(`${label}: saldo "${src.name}" tidak cukup (tersedia ${formatRupiah(src.balance)}).`); return; }
        const allocated = (src.allocations || {})[item.pocketId] || 0;
        if (item.amount > allocated) {
          const pocketLabel = pockets.find(p => p.id === item.pocketId)?.name || item.pocketId;
          errors.push(`${label}: alokasi "${src.name}" ke kantong "${pocketLabel}" tidak cukup (tersedia ${formatRupiah(allocated)}).`);
          return;
        }
      }

      const delta = item.type === 'incoming' ? item.amount : -item.amount;
      workAccounts = workAccounts.map(a => {
        if (a.id !== item.accountId) return a;
        if (isPaylater) return { ...a, balance: a.balance + item.amount };
        const alloc = a.allocations || {};
        return {
          ...a,
          balance: Math.max(0, a.balance + delta),
          allocations: { ...alloc, [item.pocketId]: Math.max(0, (alloc[item.pocketId] || 0) + delta) },
        };
      });
      created.push(tx);
    });

    if (errors.length > 0) return { ok: false, errors };
    if (dryRun) return { ok: true, count: created.length };

    const nextTransactions = [...created, ...transactions].sort(
      (a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()
    );
    const nextPockets = pockets.map(p => ({
      ...p,
      balance: workAccounts.reduce((sum, a) => sum + ((a.type === 'paylater' ? 0 : (a.allocations?.[p.id] || 0))), 0),
    }));
    const touchedCategories = new Set(created.map(t => t.category));
    const nextBudgets = budgets.map(b => {
      if (!getBudgetCategories(b).some(c => touchedCategories.has(c))) return b;
      const nextSpent = calculateBudgetSpent(b, nextTransactions);
      return { ...b, spent: nextSpent, sisaPercent: Math.max(0, Math.round(((b.limit - nextSpent) / b.limit) * 100)) };
    });

    const total = created.reduce((sum, t) => sum + (t.type === 'incoming' ? t.amount : -t.amount), 0);
    const successNotif: Notification = {
      id: `n-success-${stamp}`,
      title: 'Pencatatan Berhasil',
      message: `${created.length} transaksi sekaligus telah disimpan (total ${total < 0 ? '-' : '+'}${formatRupiah(Math.abs(total))}).`,
      time: new Date().toLocaleString('id-ID', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }),
      isRead: false,
      type: 'success',
      link: { type: 'transaction', transactionId: created[0].id },
    };
    const nextLog = logActivity(
      `Menambahkan ${created.length} transaksi sekaligus (${total < 0 ? '-' : '+'}${formatRupiah(Math.abs(total))})`,
      'transaction',
      'receipt'
    );

    updateStateAndStorage(nextTransactions, nextPockets, workAccounts, nextBudgets, [successNotif, ...notifications], undefined, undefined, nextLog);
    return { ok: true, count: created.length };
  };

  // Delete transaction operation
  const handleDeleteTransaction = (id: string) => {
    const target = transactions.find(t => t.id === id);
    if (!target) {
      // Not one of my own transactions — check whether it belongs to a
      // pocket someone shared to me before giving up (see
      // findSharedPocketTransactionContext above).
      const shared = findSharedPocketTransactionContext(id);
      if (shared) handleDeleteSharedPocketTransaction(shared.shareId, id);
      return;
    }

    // Task (revisi Kantong Bersama, poin 9): transaksi ini hidup di blob
    // SAYA SENDIRI (pemilik kantong), tapi bisa saja dibuat rekan lewat
    // kantong bersama (inputBy = email rekan). "Transaksi yang dibuat Y
    // hanya bisa dihapus Y" berlaku SIMETRIS — saya (pemilik) pun tidak
    // boleh menghapus transaksi rekan sendiri lewat jalur biasa ini.
    if (target.inputBy && currentUser?.email && target.inputBy !== currentUser.email) {
      alert(`Transaksi ini dibuat oleh ${target.inputBy} — hanya yang bersangkutan yang bisa menghapusnya.`);
      return;
    }

    const nextTransactions = transactions.filter(t => t.id !== id);

    // Batalkan efek transaksi pada wallet: saldo dan alokasi kantong bergeser SAMA
    // besar. Kalau dana dari pemasukan ini sudah terpakai/dipindahkan sehingga saldo
    // atau alokasi jadi minus, hapus ditolak (dulu diam-diam dipotong ke 0 yang
    // membuat saldo wallet dan total dashboard berbeda).
    let nextAccounts = accounts;
    if (target.paylaterStatus === 'unpaid') {
      // Transaksi paylater 'unpaid' tidak pernah menyentuh alokasi — cuma menurunkan outstanding.
      nextAccounts = accounts.map(a => a.id === target.accountId ? { ...a, balance: Math.max(0, a.balance - target.amount) } : a);
    } else {
      nextAccounts = shiftWallet(accounts, target.accountId, target.pocketId, target.type === 'incoming' ? -target.amount : target.amount);
      const bad = findNegative(nextAccounts, target.accountId, target.pocketId);
      if (bad) {
        const accName = accounts.find(a => a.id === target.accountId)?.name || target.accountId;
        const pocketLabel = pockets.find(p => p.id === target.pocketId)?.name || target.pocketId;
        alert(`Transaksi tidak bisa dihapus: dana dari pemasukan ini sudah terpakai atau dipindahkan, sehingga ${bad === 'balance' ? `saldo wallet "${accName}"` : `alokasi kantong "${pocketLabel}" di wallet "${accName}"`} akan menjadi minus.\n\nKembalikan atau alokasikan ulang dananya dari menu Wallet terlebih dahulu.`);
        return;
      }
    }

    // pocket.balance direkomputasi dari nextAccounts — lihat komentar sama
    // di handleAddTransaction.
    const nextPockets = pockets.map(p => ({
      ...p,
      balance: nextAccounts.reduce((sum, a) => sum + ((a.type === 'paylater' ? 0 : (a.allocations?.[p.id] || 0))), 0),
    }));

    // Rollback budget spent counters
    const nextBudgets = budgets.map((b) => {
      const cats = getBudgetCategories(b);
      if (cats.includes(target.category)) {
        const nextSpent = calculateBudgetSpent(b, nextTransactions);
        const remaining = b.limit - nextSpent;
        const nextPercent = Math.max(0, Math.round((remaining / b.limit) * 100));
        return { ...b, spent: nextSpent, sisaPercent: nextPercent };
      }
      return b;
    });

    const typeSign = target.type === 'incoming' ? '+' : '-';
    const nextLog = logActivity(
      `Menghapus transaksi '${target.title}' ${typeSign}${formatRupiah(target.amount)}`,
      'transaction',
      'receipt'
    );

    // Task 3: keep Kelola Cicilan/Hutang in sync automatically, regardless
    // of WHERE the delete was triggered from (History, Home, or the Debt
    // Manager's own "riwayat pembayaran" list all call this same function)
    // — never leaves an orphaned DebtPayment pointing at a deleted
    // transaction, and correctly reverts a debt from 'paid_off' back to
    // 'active' if the deleted payment was what completed it.
    const linkedPayment = debtPayments.find(p => p.transactionId === id);
    let nextDebtPaymentsAfterDelete: DebtPayment[] | undefined;
    let nextDebtsAfterDelete: Debt[] | undefined;
    if (linkedPayment) {
      nextDebtPaymentsAfterDelete = debtPayments.filter(p => p.id !== linkedPayment.id);
      const linkedDebt = debts.find(d => d.id === linkedPayment.debtId);
      if (linkedDebt) {
        const paidCount = nextDebtPaymentsAfterDelete.filter(p => p.debtId === linkedDebt.id).length;
        nextDebtsAfterDelete = debts.map(d => d.id === linkedDebt.id
          ? { ...d, status: (paidCount >= linkedDebt.tenorMonths ? 'paid_off' : 'active') as Debt['status'] }
          : d);
      }
    }

    updateStateAndStorage(nextTransactions, nextPockets, nextAccounts, nextBudgets, undefined, undefined, undefined, nextLog, {
      debtPayments: nextDebtPaymentsAfterDelete,
      debts: nextDebtsAfterDelete,
    });
  };

  const handleEditTransactionSelect = (t: Transaction) => {
    setEditingTransaction(t);
    setIsAddModalOpen(true);
  };

  const handleEditTransaction = (editedTrans: Transaction): boolean => {
    const originalTrans = transactions.find(t => t.id === editedTrans.id);
    if (!originalTrans) {
      const shared = findSharedPocketTransactionContext(editedTrans.id);
      if (shared) handleEditSharedPocketTransaction(shared.shareId, editedTrans);
      return true;
    }

    // Task (revisi Kantong Bersama, poin 9): sama seperti handleDeleteTransaction
    // di atas — simetris, pemilik kantong pun tidak boleh mengedit transaksi
    // yang dibuat rekannya sendiri.
    if (originalTrans.inputBy && currentUser?.email && originalTrans.inputBy !== currentUser.email) {
      alert(`Transaksi ini dibuat oleh ${originalTrans.inputBy} — hanya yang bersangkutan yang bisa mengeditnya.`);
      return false;
    }

    // Task (revisi, poin 10): transaksi paylater 'unpaid' dikelola lewat
    // jalur sendiri — hanya nominal/judul/tanggal/kategori yang bisa
    // diedit, wallet-nya tetap wallet paylater yang sama (pindah wallet
    // hanya lewat alur "Bayar Tagihan"). Divalidasi terhadap SISA LIMIT
    // (bukan alokasi kantong — paylater tidak pakai alokasi sama sekali).
    if (originalTrans.paylaterStatus === 'unpaid') {
      const paylaterAcc = accounts.find(a => a.id === originalTrans.accountId);
      if (!paylaterAcc) return false;
      const outstandingAfterRevert = Math.max(0, paylaterAcc.balance - originalTrans.amount);
      const availableCredit = (paylaterAcc.limit || 0) - outstandingAfterRevert;
      if (editedTrans.amount > availableCredit) {
        alert(`Limit kredit "${paylaterAcc.name}" tidak cukup untuk perubahan ini.\nTersedia: ${formatRupiah(availableCredit)}\nDibutuhkan: ${formatRupiah(editedTrans.amount)}`);
        return false;
      }
      const finalEditedTrans: Transaction = { ...editedTrans, accountId: paylaterAcc.id, paylaterStatus: 'unpaid' };
      const nextAccounts = accounts.map(a => a.id === paylaterAcc.id ? { ...a, balance: outstandingAfterRevert + editedTrans.amount } : a);
      const nextTransactions = transactions.map(t => t.id === finalEditedTrans.id ? finalEditedTrans : t).sort(
        (a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()
      );
      // Task 6 (prompt-admin-console-perbaikan.md) — sertakan nominal
      // lama→baru di Log Aktivitas kalau memang berubah, bukan sekadar
      // "mengedit transaksi" yang tidak informatif.
      const amountNoteP = originalTrans.amount !== editedTrans.amount
        ? ` dari ${formatRupiah(originalTrans.amount)} menjadi ${formatRupiah(editedTrans.amount)}`
        : '';
      const editLog = logActivity(`Mengedit transaksi paylater '${finalEditedTrans.title}'${amountNoteP}`, 'transaction', 'receipt');
      updateStateAndStorage(nextTransactions, pockets, nextAccounts, budgets, notifications, undefined, undefined, editLog);
      setEditingTransaction(null);
      return true;
    }

    // 1. Batalkan efek transaksi asli (tanpa pembatas 0 — hasil sementara boleh minus,
    //    dicek di akhir setelah efek baru diterapkan).
    let nextAccounts = shiftWallet(
      accounts, originalTrans.accountId, originalTrans.pocketId,
      originalTrans.type === 'incoming' ? -originalTrans.amount : originalTrans.amount
    );

    // Sama seperti handleAddTransaction: tolak kalau saldo akun TUJUAN tidak
    // cukup — dicek terhadap nextAccounts yang SUDAH di-revert dari efek
    // transaksi asli (bukan saldo saat ini), supaya edit transaksi yang sama
    // tanpa mengubah nominal/akunnya sendiri tidak salah ikut ditolak.
    if (editedTrans.type === 'outgoing') {
      const targetAccountAfterRevert = nextAccounts.find(a => a.id === editedTrans.accountId);
      if (targetAccountAfterRevert && editedTrans.amount > targetAccountAfterRevert.balance) {
        alert(`Saldo di akun "${targetAccountAfterRevert.name}" tidak cukup untuk perubahan ini.\nSaldo tersedia: ${formatRupiah(targetAccountAfterRevert.balance)}\nDibutuhkan: ${formatRupiah(editedTrans.amount)}`);
        return false;
      }
      // Task: sama seperti handleAddTransaction — wallet tujuan wajib
      // sudah punya alokasi ke kantong tujuan (dicek terhadap alokasi yang
      // SUDAH di-revert, bukan alokasi saat ini).
      if (targetAccountAfterRevert) {
        const allocatedToPocket = (targetAccountAfterRevert.allocations || {})[editedTrans.pocketId] || 0;
        if (editedTrans.amount > allocatedToPocket) {
          const pocketLabel = pockets.find(p => p.id === editedTrans.pocketId)?.name || editedTrans.pocketId;
          alert(`Wallet "${targetAccountAfterRevert.name}" tidak memiliki dana yang dialokasikan untuk kantong "${pocketLabel}".\nAlokasi saat ini: ${formatRupiah(allocatedToPocket)}\nDibutuhkan: ${formatRupiah(editedTrans.amount)}\n\nLakukan alokasi dana dari menu Wallet ("Atur Alokasi Saldo") terlebih dahulu.`);
          return false;
        }
      }
    }

    // 2. Terapkan efek transaksi hasil edit, lalu pastikan tidak ada saldo/alokasi yang minus.
    nextAccounts = shiftWallet(
      nextAccounts, editedTrans.accountId, editedTrans.pocketId,
      editedTrans.type === 'incoming' ? editedTrans.amount : -editedTrans.amount
    );
    const badSpot = ([
      [originalTrans.accountId, originalTrans.pocketId],
      [editedTrans.accountId, editedTrans.pocketId],
    ] as Array<[string, string]>)
      .map(([accId, pocketId]) => ({ accId, pocketId, bad: findNegative(nextAccounts, accId, pocketId) }))
      .find(x => x.bad);
    if (badSpot) {
      const accName = accounts.find(a => a.id === badSpot.accId)?.name || badSpot.accId;
      const pocketLabel = pockets.find(p => p.id === badSpot.pocketId)?.name || badSpot.pocketId;
      alert(`Perubahan tidak bisa disimpan: dana dari transaksi ini sudah terpakai atau dipindahkan, sehingga ${badSpot.bad === 'balance' ? `saldo wallet "${accName}"` : `alokasi kantong "${pocketLabel}" di wallet "${accName}"`} akan menjadi minus.\n\nKembalikan atau alokasikan ulang dananya dari menu Wallet terlebih dahulu.`);
      return false;
    }

    // pocket.balance direkomputasi dari nextAccounts — lihat komentar sama
    // di handleAddTransaction.
    const nextPockets = pockets.map(p => ({
      ...p,
      balance: nextAccounts.reduce((sum, a) => sum + ((a.type === 'paylater' ? 0 : (a.allocations?.[p.id] || 0))), 0),
    }));

    // Update the transaction in the list
    const nextTransactions = transactions.map(t => t.id === editedTrans.id ? editedTrans : t).sort(
      (a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()
    );

    // Recompute matching budgets' spent counters
    const nextBudgets = budgets.map((b) => {
      const cats = getBudgetCategories(b);
      if (cats.includes(originalTrans.category) || cats.includes(editedTrans.category)) {
        const nextSpent = calculateBudgetSpent(b, nextTransactions);
        const remaining = b.limit - nextSpent;
        const nextPercent = Math.max(0, Math.round((remaining / b.limit) * 100));
        return { ...b, spent: nextSpent, sisaPercent: nextPercent };
      }
      return b;
    });

    // Fire dynamic alarm notifications on edit
    let nextNotifications = [...notifications];
    const matchedBudgets = nextBudgets.filter(b => getBudgetCategories(b).includes(editedTrans.category));
    
    // Helper function for dynamic time formatting
    const dapatkanWaktuSekarangString = (): string => {
      const sekarang = new Date();
      const opsiTanggal: Intl.DateTimeFormatOptions = { 
        weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' 
      };
      const tanggalFormat = sekarang.toLocaleDateString('id-ID', opsiTanggal);
      const jamFormat = sekarang.toLocaleTimeString('id-ID', { 
        hour: '2-digit', minute: '2-digit', hour12: false 
      }).replace(':', '.');

      return `${tanggalFormat} - Pukul ${jamFormat}`;
    };

    const waktuSekarang = dapatkanWaktuSekarangString();

    matchedBudgets.forEach(targetBudgetObj => {
      const oldSpent = calculateBudgetSpent(targetBudgetObj, transactions);
      const oldSisaPercent = Math.max(0, Math.round(((targetBudgetObj.limit - oldSpent) / targetBudgetObj.limit) * 100));
      
      const newSisaPercent = targetBudgetObj.sisaPercent;

      if (targetBudgetObj.type === 'expense_limit' && editedTrans.type === 'outgoing') {
        // Milestone 50%
        if (oldSisaPercent > 50 && newSisaPercent <= 50 && newSisaPercent > 30) {
          const warningNotif: Notification = {
            id: `n-warn-50-${Date.now()}-${targetBudgetObj.id}`,
            title: 'Peringatan Anggaran',
            message: `⚠️ Peringatan: Sisa anggaran "${targetBudgetObj.title}" kurang dari 50% (${newSisaPercent}% tersisa).`,
            time: waktuSekarang,
            isRead: false,
            type: 'warning',
            link: { type: 'budget' }
          };
          nextNotifications = [warningNotif, ...nextNotifications];
        }

        // Milestone 30%
        if (oldSisaPercent > 30 && newSisaPercent <= 30 && newSisaPercent > 15) {
          const warningNotif: Notification = {
            id: `n-warn-30-${Date.now()}-${targetBudgetObj.id}`,
            title: 'Peringatan Anggaran',
            message: `⚠️ Peringatan: Sisa anggaran "${targetBudgetObj.title}" kurang dari 30% (${newSisaPercent}% tersisa).`,
            time: waktuSekarang,
            isRead: false,
            type: 'warning',
            link: { type: 'budget' }
          };
          nextNotifications = [warningNotif, ...nextNotifications];
        }

        // Milestone 15%
        if (oldSisaPercent > 15 && newSisaPercent <= 15 && newSisaPercent > 0) {
          const criticalNotif: Notification = {
            id: `n-warn-15-${Date.now()}-${targetBudgetObj.id}`,
            title: 'Peringatan Kritis Anggaran',
            message: `⚠️ Peringatan Kritis: Sisa anggaran "${targetBudgetObj.title}" kurang dari 15% (${newSisaPercent}% tersisa). Batasi pengeluaran Anda!`,
            time: waktuSekarang,
            isRead: false,
            type: 'warning',
            link: { type: 'budget' }
          };
          nextNotifications = [criticalNotif, ...nextNotifications];
        }

        // Milestone 0%
        if (oldSisaPercent > 0 && newSisaPercent === 0) {
          const criticalNotif: Notification = {
            id: `n-warn-0-${Date.now()}-${targetBudgetObj.id}`,
            title: 'Batas Anggaran Tercapai',
            message: `🚨 Peringatan Kritis: Anggaran "${targetBudgetObj.title}" telah habis terpakai (0% tersisa).`,
            time: waktuSekarang,
            isRead: false,
            type: 'warning',
            link: { type: 'budget' }
          };
          nextNotifications = [criticalNotif, ...nextNotifications];
        }
      }
    });

    // Task 6 (prompt-admin-console-perbaikan.md) — same nominal old→new
    // note as the paylater edit path above.
    const amountNote = originalTrans.amount !== editedTrans.amount
      ? ` dari ${formatRupiah(originalTrans.amount)} menjadi ${formatRupiah(editedTrans.amount)}`
      : '';
    const editLog = logActivity(`Mengedit transaksi '${editedTrans.title}'${amountNote}`, 'transaction', 'receipt');

    // Task 3: if this transaction is a Cicilan/Hutang payment (created via
    // "Sudah Bayar", or a pre-existing one that already had transactionId
    // linked), keep that DebtPayment's paidAmount/paidAt mirroring whatever
    // was just edited — works no matter where the edit was triggered from
    // (History, Home, or the Debt Manager's own payment-history row all
    // funnel through this same function).
    const linkedPayment = debtPayments.find(p => p.transactionId === editedTrans.id);
    const nextDebtPaymentsAfterEdit = linkedPayment
      ? debtPayments.map(p => p.id === linkedPayment.id ? { ...p, paidAmount: editedTrans.amount, paidAt: editedTrans.date } : p)
      : undefined;

    updateStateAndStorage(nextTransactions, nextPockets, nextAccounts, nextBudgets, nextNotifications, undefined, undefined, editLog, {
      debtPayments: nextDebtPaymentsAfterEdit,
    });
    setEditingTransaction(null);
    return true;
  };

  // Task (revisi, poin 10): "Bayar Tagihan" — melunasi sebagian/seluruh
  // transaksi 'unpaid' di satu wallet Paylater/Kartu Kredit sekaligus,
  // dibayar dari SATU wallet biasa. Setiap transaksi terpilih "berpindah
  // kepemilikan" dari wallet paylater ke wallet pembayar (accountId diganti,
  // paylaterStatus dihapus) — dari titik ini baru benar-benar memotong
  // saldo/alokasi wallet pembayar & baru masuk hitungan Total Saldo/pocket,
  // persis seperti transaksi biasa. Wallet pembayar tetap wajib sudah
  // punya alokasi ke pocket masing-masing transaksi (poin 5) — dicek PER
  // KANTONG karena transaksi yang dipilih bisa berasal dari kantong
  // berbeda-beda.
  const handlePayPaylaterTransactions = (
    paylaterAccountId: string,
    transactionIds: string[],
    payingAccountId: string
  ): boolean => {
    const paylaterAcc = accounts.find(a => a.id === paylaterAccountId);
    const payingAcc = accounts.find(a => a.id === payingAccountId);
    if (!paylaterAcc || !payingAcc || transactionIds.length === 0) return false;

    const targets = transactions.filter(
      t => t.accountId === paylaterAccountId && t.paylaterStatus === 'unpaid' && transactionIds.includes(t.id)
    );
    if (targets.length === 0) return false;

    const totalAmount = targets.reduce((sum, t) => sum + t.amount, 0);
    if (totalAmount > payingAcc.balance) {
      alert(`Saldo di akun "${payingAcc.name}" tidak cukup.\nSaldo tersedia: ${formatRupiah(payingAcc.balance)}\nDibutuhkan: ${formatRupiah(totalAmount)}`);
      return false;
    }

    // Cek alokasi per-kantong (poin 5) — jumlahkan dulu per pocketId, satu
    // transaksi paylater X bisa saja dari kantong yang sama sebagai
    // transaksi paylater Y, jangan double-check terpisah.
    const amountByPocket = new Map<string, number>();
    targets.forEach(t => amountByPocket.set(t.pocketId, (amountByPocket.get(t.pocketId) || 0) + t.amount));
    for (const [pocketId, amountNeeded] of amountByPocket) {
      const allocated = (payingAcc.allocations || {})[pocketId] || 0;
      if (amountNeeded > allocated) {
        const pocketLabel = pockets.find(p => p.id === pocketId)?.name || pocketId;
        alert(`Wallet "${payingAcc.name}" tidak memiliki dana yang dialokasikan untuk kantong "${pocketLabel}".\nAlokasi saat ini: ${formatRupiah(allocated)}\nDibutuhkan: ${formatRupiah(amountNeeded)}\n\nLakukan alokasi dana dari menu Wallet ("Atur Alokasi Saldo") terlebih dahulu.`);
        return false;
      }
    }

    const targetIds = new Set(targets.map(t => t.id));
    const nextTransactions = transactions.map(t => {
      if (!targetIds.has(t.id)) return t;
      const { paylaterStatus, ...rest } = t;
      return { ...rest, accountId: payingAccountId };
    }).sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

    const nextAccounts = accounts.map(a => {
      if (a.id === paylaterAccountId) {
        return { ...a, balance: Math.max(0, a.balance - totalAmount) };
      }
      if (a.id === payingAccountId) {
        const currentAllocations = a.allocations || {};
        const nextAllocations = { ...currentAllocations };
        amountByPocket.forEach((amountNeeded, pocketId) => {
          nextAllocations[pocketId] = Math.max(0, (nextAllocations[pocketId] || 0) - amountNeeded);
        });
        return { ...a, balance: a.balance - totalAmount, allocations: nextAllocations };
      }
      return a;
    });

    const nextPockets = pockets.map(p => ({
      ...p,
      balance: nextAccounts.reduce((sum, a) => sum + ((a.type === 'paylater' ? 0 : (a.allocations?.[p.id] || 0))), 0),
    }));

    const nextBudgets = budgets.map((b) => {
      const cats = getBudgetCategories(b);
      const affected = targets.some(t => cats.includes(t.category));
      if (!affected) return b;
      const nextSpent = calculateBudgetSpent(b, nextTransactions);
      const remaining = b.limit - nextSpent;
      return { ...b, spent: nextSpent, sisaPercent: Math.max(0, Math.round((remaining / b.limit) * 100)) };
    });

    const nextLog = logActivity(
      `Membayar ${targets.length} transaksi tagihan '${paylaterAcc.name}' (${formatRupiah(totalAmount)}) dari '${payingAcc.name}'`,
      'transaction',
      'receipt'
    );
    updateStateAndStorage(nextTransactions, nextPockets, nextAccounts, nextBudgets, notifications, undefined, undefined, nextLog);
    return true;
  };

  // Core add budget target logic
  const handleAddBudget = (newBudData: any) => {
    const remaining = (newBudData.limit || 0) - (newBudData.spent || 0);
    const initialPercent = Math.max(0, Math.round((remaining / (newBudData.limit || 1)) * 100));
    
    const newBudget: Budget = {
      ...newBudData,
      id: `b-${Date.now()}`,
      sisaPercent: initialPercent
    };

    const updatedBudgets = [newBudget, ...budgets];
    setBudgets(updatedBudgets);
    saveStateToStorage(pockets, transactions, updatedBudgets, notifications, accounts);
  };

  const handleDeleteBudget = (id: string) => {
    const updatedBudgets = budgets.filter(b => b.id !== id);
    setBudgets(updatedBudgets);
    saveStateToStorage(pockets, transactions, updatedBudgets, notifications, accounts);
  };

  // CRUD Handlers for Pockets
  // CRUD Handlers for Pockets
  const handleAddPocket = (newPocData: Omit<Pocket, 'balance'> & { initialBalance: number }) => {
    const newPocket: Pocket = {
      id: newPocData.id,
      name: newPocData.name,
      balance: 0,
      icon: newPocData.icon,
      logoUrl: newPocData.logoUrl,
      tag: newPocData.tag,
      color: newPocData.color
    };

    const nextPockets = [...pockets, newPocket];

    // If initialBalance > 0, generate an incoming transaction to history
    let nextTransactions = transactions;
    if (newPocData.initialBalance > 0) {
      const primaryAccId = accounts[0]?.id || 'acc-bca';
      const initialTrans: Transaction = {
        id: `t-init-${Date.now()}`,
        title: `Saldo Awal ${newPocData.name}`,
        amount: newPocData.initialBalance,
        type: 'incoming',
        pocketId: newPocData.id,
        accountId: primaryAccId,
        category: 'pendapatan',
        date: new Date().toISOString(),
        inputBy: currentUser?.email,
      };
      nextTransactions = [initialTrans, ...transactions];
    }

    const addPocketLog = logActivity(`Kantong '${newPocket.name}' ditambahkan`, 'pocket', 'wallet');
    updateStateAndStorage(nextTransactions, nextPockets, accounts, undefined, undefined, undefined, undefined, addPocketLog);
  };

  const handleEditPocket = (updatedPocket: Pocket) => {
    const nextPockets = pockets.map(p => p.id === updatedPocket.id ? updatedPocket : p);
    const editPocketLog = logActivity(`Kantong '${updatedPocket.name}' diperbarui`, 'pocket', 'wallet');
    updateStateAndStorage(transactions, nextPockets, accounts, undefined, undefined, undefined, undefined, editPocketLog);
  };

  const handleDeletePocket = (id: string) => {
    if (id === 'pribadi') {
      alert("Kantong Pribadi tidak dapat dihapus!");
      return;
    }
    const pocketToDelete = pockets.find(p => p.id === id);
    // 1. Find all transactions associated with this pocket
    const targetTrans = transactions.filter(t => t.pocketId === id);
    const targetTransIds = new Set(targetTrans.map(t => t.id));

    // 2. Rollback budgets spent counter
    const nextBudgets = budgets.map((b) => {
      // Find deleted outgoing transactions matching this budget's category
      const budgetDeletedTrans = targetTrans.filter(t => t.category === b.category && t.type === 'outgoing');
      const totalAmount = budgetDeletedTrans.reduce((sum, t) => sum + t.amount, 0);
      const nextSpent = Math.max(0, b.spent - totalAmount);
      const remaining = b.limit - nextSpent;
      const nextPercent = Math.max(0, Math.round((remaining / b.limit) * 100));
      return {
        ...b,
        spent: nextSpent,
        sisaPercent: nextPercent
      };
    });

    // 3. Filter out transactions
    const nextTransactions = transactions.filter(t => !targetTransIds.has(t.id));

    // 4. Delete pocket
    const nextPockets = pockets.filter(p => p.id !== id);

    const deletePocketLog = logActivity(`Kantong '${pocketToDelete?.name || id}' dihapus`, 'pocket', 'wallet');
    updateStateAndStorage(nextTransactions, nextPockets, accounts, nextBudgets, undefined, undefined, undefined, deletePocketLog);
  };

  const handleReorderPockets = (reorderedPockets: Pocket[]) => {
    updateStateAndStorage(transactions, reorderedPockets, accounts);
  };

  // Move balance between two Accounts (wallets) — a purely internal movement of
  // money the user already has. Deliberately NOT recorded as a Transaction (that
  // would double-count as income/expense in reports); recorded instead as a
  // WalletTransferLog plus a textual activity-log entry.
  const handleTransferBetweenWallets = (fromAccountId: string, toAccountId: string, amount: number, note?: string) => {
    if (fromAccountId === toAccountId) {
      alert('Wallet sumber dan tujuan tidak boleh sama.');
      return;
    }
    if (!amount || amount <= 0) {
      alert('Nominal transfer harus lebih dari 0.');
      return;
    }

    const sourceAccount = accounts.find(a => a.id === fromAccountId);
    const destAccount = accounts.find(a => a.id === toAccountId);
    if (!sourceAccount || !destAccount) return;

    if (sourceAccount.balance < amount) {
      alert('Saldo di wallet sumber tidak mencukupi untuk melakukan transfer ini.');
      return;
    }

    const defaultPocketId = pockets[0]?.id || 'pribadi';

    // Shift both balance and the default-pocket allocation bucket together
    // (mirrors handleEditAccount's balance-difference pattern) so every
    // pocket's aggregate total stays mathematically unchanged.
    // Dana diambil dari kantong utama dulu, sisanya dari kantong lain pada wallet
    // sumber, lalu masuk ke wallet tujuan di kantong YANG SAMA. Saldo wallet dan
    // alokasi bergerak sama besar, total tiap kantong tidak berubah.
    const drained = drainAllocations(sourceAccount.allocations || {}, amount, defaultPocketId);
    const nextAccounts = accounts.map(a => {
      if (a.id === fromAccountId) {
        return { ...a, balance: a.balance - amount, allocations: drained.next };
      }
      if (a.id === toAccountId) {
        const nextAlloc: Record<string, number> = { ...(a.allocations || {}) };
        Object.entries(drained.taken).forEach(([pid, v]) => { nextAlloc[pid] = (nextAlloc[pid] || 0) + v; });
        if (drained.shortfall > 0) nextAlloc[defaultPocketId] = (nextAlloc[defaultPocketId] || 0) + drained.shortfall;
        return { ...a, balance: a.balance + amount, allocations: nextAlloc };
      }
      return a;
    });

    const nextPockets = pockets.map(p => {
      const totalBalance = nextAccounts.reduce((sum, a) => sum + ((a.type === 'paylater' ? 0 : (a.allocations?.[p.id] || 0))), 0);
      return { ...p, balance: totalBalance };
    });

    const transferLog: WalletTransferLog = {
      id: `wt-${Date.now()}`,
      fromAccountId,
      toAccountId,
      amount,
      note: note?.trim() || undefined,
      date: new Date().toISOString(),
    };
    const nextWalletTransferLogs = [transferLog, ...walletTransferLogs];

    const nextLog = logActivity(
      `Transfer ${formatRupiah(amount)} dari ${sourceAccount.name} ke ${destAccount.name}`,
      'transfer',
      'send'
    );

    setPockets(nextPockets);
    setAccounts(nextAccounts);
    setWalletTransferLogs(nextWalletTransferLogs);
    saveStateToStorage(nextPockets, transactions, budgets, notifications, nextAccounts, categories, nextWalletTransferLogs, nextLog);
  };

  // Top up a wallet's balance from an outside source (e.g. cash deposit, salary).
  // UNLIKE a wallet transfer, this IS recorded as a normal incoming Transaction
  // (dedicated 'topup' category) so it counts correctly in income reports.
  const handleTopUpWallet = (accountId: string, amount: number, note?: string) => {
    if (!amount || amount <= 0) {
      alert('Nominal top up harus lebih dari 0.');
      return;
    }
    const targetAccount = accounts.find(a => a.id === accountId);
    if (!targetAccount) return;

    const defaultPocketId = pockets[0]?.id || 'pribadi';

    // Retrofit safety net: make sure the 'topup' category exists even if this
    // account somehow predates the load-time retrofit in loadSessionAndData.
    const nextCategories = categories.some(c => c.id === 'topup')
      ? categories
      : [...categories, TOPUP_CATEGORY];

    const topUpTransaction: Transaction = {
      id: `t-topup-${Date.now()}`,
      title: note?.trim() || `Top Up ${targetAccount.name}`,
      amount,
      type: 'incoming',
      pocketId: defaultPocketId,
      accountId,
      category: 'topup',
      date: new Date().toISOString(),
      notes: note?.trim() || undefined,
      inputBy: currentUser?.email,
    };
    const nextTransactions = [topUpTransaction, ...transactions].sort(
      (a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()
    );

    const nextAccounts = accounts.map(a => {
      if (a.id === accountId) {
        const currentAllocations = a.allocations || {};
        const oldAlloc = currentAllocations[defaultPocketId] || 0;
        return {
          ...a,
          balance: a.balance + amount,
          allocations: { ...currentAllocations, [defaultPocketId]: oldAlloc + amount }
        };
      }
      return a;
    });

    const nextPockets = pockets.map(p => {
      if (p.id === defaultPocketId) {
        return { ...p, balance: p.balance + amount };
      }
      return p;
    });

    const nextLog = logActivity(
      `Top up ${formatRupiah(amount)} ke wallet ${targetAccount.name}`,
      'topup',
      'piggy'
    );

    updateStateAndStorage(nextTransactions, nextPockets, nextAccounts, budgets, notifications, nextCategories, walletTransferLogs, nextLog);
  };

  // CRUD Handlers for Accounts (Rekening)
  const handleAddAccount = (newAccData: Omit<Account, 'balance'> & { initialBalance: number }) => {
    // Task (revisi, poin 10): wallet Paylater/Kartu Kredit TIDAK punya
    // alokasi pocket sama sekali (lihat komentar Account.balance di
    // types.ts) — balance mulai dari 0 (belum ada tagihan), `limit` dari
    // form (dikirim lewat field initialBalance yang sama, direlabel di UI).
    if (newAccData.type === 'paylater') {
      const newAccount: Account = {
        id: newAccData.id,
        name: newAccData.name,
        balance: 0,
        icon: newAccData.icon,
        logoUrl: newAccData.logoUrl,
        color: newAccData.color,
        type: 'paylater',
        limit: newAccData.initialBalance || 0,
      };
      const nextAccounts = [...accounts, newAccount];
      const addAccountLog = logActivity(`Wallet Paylater '${newAccount.name}' ditambahkan`, 'wallet', 'wallet');
      setAccounts(nextAccounts);
      saveStateToStorage(pockets, transactions, budgets, notifications, nextAccounts, categories, undefined, addAccountLog);
      return;
    }

    const defaultPocketId = pockets[0]?.id || 'pribadi';
    const newAccount: Account = {
      id: newAccData.id,
      name: newAccData.name,
      balance: newAccData.initialBalance || 0,
      icon: newAccData.icon,
      logoUrl: newAccData.logoUrl,
      color: newAccData.color,
      accountNumber: newAccData.accountNumber,
      ownerName: newAccData.ownerName,
      allocations: {
        [defaultPocketId]: newAccData.initialBalance || 0
      }
    };

    const nextAccounts = [...accounts, newAccount];

    // Update default pocket balance directly
    const nextPockets = pockets.map(p => {
      if (p.id === defaultPocketId) {
        return { ...p, balance: p.balance + (newAccData.initialBalance || 0) };
      }
      return p;
    });

    const addAccountLog = logActivity(`Wallet '${newAccount.name}' ditambahkan`, 'wallet', 'wallet');
    setPockets(nextPockets);
    setAccounts(nextAccounts);
    saveStateToStorage(nextPockets, transactions, budgets, notifications, nextAccounts, categories, undefined, addAccountLog);
  };

  const handleEditAccount = (updatedAccount: Account, balanceDifference?: number) => {
    // Task (revisi, poin 10): wallet Paylater — cuma field non-finansial +
    // limit yang bisa diedit di sini. Outstanding (balance) TIDAK disentuh
    // (murni hasil dari transaksi paylater yang sudah tercatat), dan tidak
    // ada alokasi pocket untuk direkonsiliasi sama sekali.
    if (updatedAccount.type === 'paylater') {
      const nextAccounts = accounts.map(a => a.id === updatedAccount.id ? { ...updatedAccount, balance: a.balance } : a);
      const editAccountLog = logActivity(`Wallet Paylater '${updatedAccount.name}' diperbarui`, 'wallet', 'wallet');
      setAccounts(nextAccounts);
      saveStateToStorage(pockets, transactions, budgets, notifications, nextAccounts, categories, undefined, editAccountLog);
      return;
    }

    const diff = balanceDifference || 0;
    const defaultPocketId = pockets[0]?.id || 'pribadi';

    const nextAccounts = accounts.map(a => {
      if (a.id === updatedAccount.id) {
        const currentAllocations = a.allocations || {};
        // Saldo dikurangi: ambil dari kantong utama dulu, lalu kantong lain (tidak ada
        // lagi pemotongan ke 0 yang membuat alokasi lebih besar dari saldo).
        const nextAllocations = diff < 0
          ? drainAllocations(currentAllocations, -diff, defaultPocketId).next
          : { ...currentAllocations, [defaultPocketId]: (currentAllocations[defaultPocketId] || 0) + diff };

        return {
          ...updatedAccount,
          balance: a.balance + diff,
          allocations: nextAllocations
        };
      }
      return a;
    });

    const nextPockets = pockets.map(p => ({
      ...p,
      balance: nextAccounts.reduce((sum, a) => sum + (a.type === 'paylater' ? 0 : (a.allocations?.[p.id] || 0)), 0),
    }));

    const editAccountLog = logActivity(`Wallet '${updatedAccount.name}' diperbarui`, 'wallet', 'wallet');
    setPockets(nextPockets);
    setAccounts(nextAccounts);
    saveStateToStorage(nextPockets, transactions, budgets, notifications, nextAccounts, categories, undefined, editAccountLog);
  };

  const handleDeleteAccount = (id: string) => {
    const accountToDelete = accounts.find(a => a.id === id);
    if (!accountToDelete) return;

    // Remove wallet
    const nextAccounts = accounts.filter(a => a.id !== id);

    // Saldo kantong dihitung ulang dari alokasi wallet yang tersisa.
    const nextPockets = pockets.map(p => ({
      ...p,
      balance: nextAccounts.reduce((sum, a) => sum + (a.type === 'paylater' ? 0 : (a.allocations?.[p.id] || 0)), 0),
    }));

    // Keep transaction history completely untouched!
    const deleteAccountLog = logActivity(`Wallet '${accountToDelete.name}' dihapus`, 'wallet', 'wallet');
    setPockets(nextPockets);
    setAccounts(nextAccounts);
    saveStateToStorage(nextPockets, transactions, budgets, notifications, nextAccounts, categories, undefined, deleteAccountLog);
  };

  // Reorder wallet cards (long-press drag & drop in AccountView) and persist the
  // new order the same way every other account mutation is saved.
  const handleReorderAccounts = (newOrderIds: string[]) => {
    const accountMap = new Map(accounts.map(a => [a.id, a]));
    const reordered = newOrderIds
      .map(id => accountMap.get(id))
      .filter((a): a is Account => !!a);
    // Safety net: keep any account missing from newOrderIds instead of dropping it.
    const missing = accounts.filter(a => !newOrderIds.includes(a.id));
    const nextAccounts = [...reordered, ...missing];

    setAccounts(nextAccounts);
    saveStateToStorage(pockets, transactions, budgets, notifications, nextAccounts, categories);
  };

  const handleSaveAllocations = (accountId: string, allocations: Record<string, number>) => {
    const account = accounts.find(a => a.id === accountId);
    if (!account) return;

    const nextAccounts = accounts.map(a => {
      if (a.id === accountId) {
        return { ...a, allocations };
      }
      return a;
    });

    // Recompute pocket balances by summing up allocations across all accounts
    const nextPockets = pockets.map(p => {
      const totalBalance = nextAccounts.reduce((sum, a) => {
        return sum + ((a.type === 'paylater' ? 0 : (a.allocations?.[p.id] || 0)));
      }, 0);
      return { ...p, balance: totalBalance };
    });

    setPockets(nextPockets);
    setAccounts(nextAccounts);
    saveStateToStorage(nextPockets, transactions, budgets, notifications, nextAccounts, categories);
  };

  const handleAddCategory = (newCat: Omit<Category, 'id'>) => {
    const newCategory: Category = {
      ...newCat,
      id: `cat-${Date.now()}`
    };
    const nextCategories = [...categories, newCategory];
    const addCatLog = logActivity(`Kategori '${newCategory.name}' ditambahkan`, 'category', 'tag');
    updateStateAndStorage(transactions, pockets, accounts, budgets, notifications, nextCategories, undefined, addCatLog);
  };

  const handleEditCategory = (updatedCat: Category) => {
    const nextCategories = categories.map(c => c.id === updatedCat.id ? updatedCat : c);
    const editCatLog = logActivity(`Kategori '${updatedCat.name}' diperbarui`, 'category', 'tag');
    updateStateAndStorage(transactions, pockets, accounts, budgets, notifications, nextCategories, undefined, editCatLog);
  };

  const handleDeleteCategory = (id: string) => {
    const categoryToDelete = categories.find(c => c.id === id);
    const nextCategories = categories.filter(c => c.id !== id);

    // Cascade delete: remove all transactions and budgets associated with this category
    const nextTransactions = transactions.filter(t => t.category !== id);
    const nextBudgets = budgets.filter(b => b.category !== id);

    const deleteCatLog = logActivity(`Kategori '${categoryToDelete?.name || id}' dihapus`, 'category', 'tag');
    updateStateAndStorage(nextTransactions, pockets, accounts, nextBudgets, notifications, nextCategories, undefined, deleteCatLog);
  };

  const handleReorderCategories = (reordered: Category[]) => {
    setCategories(reordered);
    saveStateToStorage(pockets, transactions, budgets, notifications, accounts, reordered);
  };

  const handleEditBudget = (updated: Budget) => {
    const nextBudgets = budgets.map(b => b.id === updated.id ? updated : b);
    updateStateAndStorage(transactions, pockets, accounts, nextBudgets, notifications, categories);
  };

  const handleReorderBudgets = (reordered: Budget[]) => {
    setBudgets(reordered);
    saveStateToStorage(pockets, transactions, reordered, notifications, accounts, categories);
  };

  const handleOpenHistory = (filter?: { category?: string }) => {
    setHistoryInitialFilter(filter);
    setActiveTab('history');
  };

  const handleSaveProfile = async (name: string, avatarUrl: string) => {
    if (!currentUser) return;
    const updated = { ...currentUser, name, avatarUrl };
    setCurrentUser(updated);
    persistUserData({ profile: updated });
  };

  const handleSaveSettings = (settings: AppSettings) => {
    setAppSettings(settings);
    persistUserData({ settings });
    applyTheme(settings.theme);
    setActiveCurrency(settings.currency);
    setActiveLanguage(settings.language || 'id');
  };

  // CRUD Handlers for Reminders (Pengingat)
  // CRUD Handlers for Pocket Sharing (v11) — replaces the old whole-account
  // Collaboration handlers. Free (no order/payment), per-pocket, and the
  // invitee must already be a registered+active KantongKu user (server-enforced).
  const loadPocketShareState = async () => {
    try {
      const [invRes, sharesRes] = await Promise.all([
        fetch('/api/pocket-shares/invitations', { credentials: 'include' }),
        fetch('/api/pocket-shares/owned', { credentials: 'include' }),
      ]);
      if (invRes.ok) setPendingInvitations(await invRes.json());
      if (sharesRes.ok) setMyShares(await sharesRes.json());
    } catch (err) {
      console.error('Gagal memuat status berbagi kantong:', err);
    }
  };

  const handleInvitePocketShare = async (
    pocketId: string,
    email: string
  ): Promise<{ ok: true } | { ok: false; error: string }> => {
    try {
      const res = await fetch('/api/pocket-shares/invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ pocketId, email }),
      });
      const data = await res.json();
      if (!res.ok) return { ok: false, error: data.error || 'Gagal membagikan kantong' };
      await loadPocketShareState();
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err.message || 'Gagal membagikan kantong' };
    }
  };

  const handleAcceptPocketInvitation = async (id: string) => {
    try {
      const res = await fetch(`/api/pocket-shares/${id}/accept`, { method: 'POST', credentials: 'include' });
      if (res.ok) {
        await loadPocketShareState();
        // The newly-accepted pocket's data only shows up via GET /api/data —
        // reload once so it appears immediately instead of after the next refresh.
        await loadSessionAndData();
      }
    } catch (err) {
      console.error('Gagal menerima undangan kantong:', err);
    }
  };

  const handleDeclinePocketInvitation = async (id: string) => {
    try {
      const res = await fetch(`/api/pocket-shares/${id}/decline`, { method: 'POST', credentials: 'include' });
      if (res.ok) await loadPocketShareState();
    } catch (err) {
      console.error('Gagal menolak undangan kantong:', err);
    }
  };

  // Either side can call this: the owner disconnecting an invitee, or the
  // invitee leaving a pocket shared to them.
  const handleDisconnectPocketShare = async (id: string) => {
    try {
      const res = await fetch(`/api/pocket-shares/${id}/disconnect`, { method: 'POST', credentials: 'include' });
      if (res.ok) {
        await loadPocketShareState();
        await loadSessionAndData();
      }
    } catch (err) {
      console.error('Gagal memutus berbagi kantong:', err);
    }
  };

  // Task (revisi): hapus permanen satu baris riwayat "Diputus" dari
  // myShares (bukan disconnect lagi — itu sudah terjadi). "Sambungkan
  // Kembali" TIDAK perlu handler baru — cukup panggil ulang
  // handleInvitePocketShare dengan pocket_id + invited_email yang sama,
  // endpoint invite-nya sudah upsert (ON CONFLICT -> balik ke 'pending').
  const handleDeletePocketShare = async (id: string) => {
    try {
      const res = await fetch(`/api/pocket-shares/${id}`, { method: 'DELETE', credentials: 'include' });
      if (res.ok) await loadPocketShareState();
    } catch (err) {
      console.error('Gagal menghapus data berbagi kantong:', err);
    }
  };

  // Add/edit/delete a transaction INSIDE a pocket shared to me — routed to
  // the owner's data server-side (see POST/PATCH/DELETE
  // /api/pocket-shares/:id/transactions* in server.ts), never through
  // persistUserData/PUT /api/data (that would try to overwrite MY OWN blob,
  // not the owner's). Reloads sharedPockets afterward so the balances shown
  // reflect the owner's freshly-updated wallet.
  const handleAddSharedPocketTransaction = async (
    shareId: string,
    tx: { title: string; amount: number; type: 'incoming' | 'outgoing'; accountId: string; category: string; date?: string; notes?: string }
  ): Promise<{ ok: true } | { ok: false; error: string }> => {
    try {
      const res = await fetch(`/api/pocket-shares/${shareId}/transactions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(tx),
      });
      const data = await res.json();
      if (!res.ok) return { ok: false, error: data.error || 'Gagal menambah transaksi' };
      await loadSessionAndData();
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err.message || 'Gagal menambah transaksi' };
    }
  };

  const handleEditSharedPocketTransaction = async (shareId: string, transaction: Transaction): Promise<boolean> => {
    try {
      const res = await fetch(`/api/pocket-shares/${shareId}/transactions/${transaction.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(transaction),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        // Task: surface alasan penolakan (kontribusi tidak cukup / bukan
        // pembuat transaksi ini) ke user, sama seperti handleEditTransaction
        // biasa — bukan cuma di-console.error diam-diam.
        alert(data.error || 'Gagal mengubah transaksi kantong bersama');
        return false;
      }
      await loadSessionAndData();
      return true;
    } catch (err: any) {
      alert(err.message || 'Gagal mengubah transaksi kantong bersama');
      return false;
    }
  };

  // Task (revisi Kantong Bersama, poin 9): saya (invitee) menyetor dana dari
  // salah satu wallet SAYA SENDIRI ke kantong bersama ini — wajib dilakukan
  // sebelum bisa mencatat transaksi di sana (lihat POST .../transactions di
  // server.ts, yang sekarang menolak accountId milik owner sama sekali).
  const handleContributeToSharedPocket = async (
    shareId: string,
    accountId: string,
    amount: number
  ): Promise<{ ok: true } | { ok: false; error: string }> => {
    try {
      const res = await fetch(`/api/pocket-shares/${shareId}/my-allocation`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ accountId, amount }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { ok: false, error: data.error || 'Gagal menyetor dana' };
      await loadSessionAndData();
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err.message || 'Gagal menyetor dana' };
    }
  };

  const handleDeleteSharedPocketTransaction = async (shareId: string, txId: string) => {
    try {
      const res = await fetch(`/api/pocket-shares/${shareId}/transactions/${txId}`, {
        method: 'DELETE',
        credentials: 'include',
      });
      if (res.ok) await loadSessionAndData();
    } catch (err) {
      console.error('Gagal menghapus transaksi kantong bersama:', err);
    }
  };

  // Both handleDeleteTransaction and handleEditTransaction below are "mine
  // first, shared second": an id that isn't in MY OWN transactions[] might
  // still be a transaction inside a pocket someone else shared to me — this
  // helper finds which share (if any) owns it, so those two handlers can
  // route there instead of silently no-op-ing (the pre-Pocket-Sharing
  // behavior, back when every transaction id was necessarily mine).
  const findSharedPocketTransactionContext = (transactionId: string) => {
    return sharedPockets.find(sp => sp.transactions.some(t => t.id === transactionId)) || null;
  };

  const handleAddReminder = (newReminder: Reminder) => {
    const nextReminders = [...reminders, newReminder];
    setReminders(nextReminders);
    persistUserData({ reminders: nextReminders });
  };

  const handleEditReminder = (updated: Reminder) => {
    const nextReminders = reminders.map(r => r.id === updated.id ? updated : r);
    setReminders(nextReminders);
    persistUserData({ reminders: nextReminders });
  };

  const handleToggleReminder = (id: string) => {
    const nextReminders = reminders.map(r => r.id === id ? { ...r, isActive: !r.isActive } : r);
    setReminders(nextReminders);
    persistUserData({ reminders: nextReminders });
  };

  const handleDeleteReminder = (id: string) => {
    const nextReminders = reminders.filter(r => r.id !== id);
    setReminders(nextReminders);
    persistUserData({ reminders: nextReminders });
  };

  // Task: tombol "Bayar" di Pengingat — membuat transaksi otomatis dari
  // nominal yang sudah diisi saat reminder ini dibuat/diedit, LALU menandai
  // reminder ini "sudah selesai untuk siklus ini" via lastTriggeredDate =
  // tanggal hari ini — EXACT mekanisme yang sama yang sudah dipakai
  // checkAlarms di bawah untuk mem-suppress alarm sampai kemunculan
  // berikutnya (minggu/bulan depan, tergantung repeatType), jadi tidak
  // perlu state/flag baru: begitu tanggal berputar ke siklus berikutnya,
  // lastTriggeredDate otomatis tidak match lagi dan reminder ini aktif
  // kembali dengan sendirinya. Reminder 'once' langsung nonaktif permanen,
  // sama seperti saat alarm 'once' benar-benar berbunyi sendiri.
  //
  // Revisi: kantong/wallet/kategori TIDAK LAGI dibaca dari reminder.pocketId/
  // accountId/category (dulu wajib diisi saat reminder dibuat) — sekarang
  // jadi PARAMETER, diisi user lewat PaymentConfirmModal SAAT tombol "Bayar"
  // ditekan (lihat ReminderModal.tsx). Ketiganya lalu ditulis BALIK ke
  // reminder ini sebagai "terakhir dipakai" — jadi default yang sudah
  // ke-pre-fill di PaymentConfirmModal kali berikutnya, tanpa memaksa
  // dipakai lagi (murni hint, bisa diganti user kapan saja).
  const handleMarkReminderPaid = (reminderId: string, pocketId: string, accountId: string, category: string) => {
    const reminder = reminders.find(r => r.id === reminderId);
    if (!reminder || !reminder.isActive) return;
    if (!reminder.amount) return; // tombol seharusnya disembunyikan kalau ini terjadi

    const now = new Date();
    const currentDateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const nextReminders = reminders.map(r => r.id === reminderId ? {
      ...r,
      lastTriggeredDate: currentDateStr,
      isActive: r.repeatType === 'once' ? false : r.isActive,
      pocketId,
      accountId,
      category,
    } : r);

    handleAddTransaction(
      {
        title: reminder.title,
        amount: reminder.amount,
        type: 'outgoing',
        pocketId,
        accountId,
        category,
        notes: 'Ditandai sudah bayar dari Pengingat',
      },
      { reminders: nextReminders, activityNote: 'dari Pengingat' }
    );
  };

  // Kelola Cicilan/Hutang (cicilan-ai-notifikasi Task 3) — reuses the
  // EXISTING reminder mechanism instead of building a parallel one: adding a
  // debt auto-creates a normal 'every_month' Reminder tied to its dueDay, so
  // the same background alarm-check effect above (and, once wired, Task 5's
  // push notifications) picks it up with zero extra code. The reminder's id
  // is kept on the Debt row so deleting the debt can clean it up too.
  const handleAddDebt = (input: Omit<Debt, 'id' | 'createdAt' | 'status' | 'reminderId'>) => {
    const debtId = `debt-${Date.now()}`;
    const reminderId = `rem-debt-${debtId}`;

    const newDebt: Debt = {
      ...input,
      id: debtId,
      status: 'active',
      createdAt: new Date().toISOString(),
      reminderId,
    };

    const newReminder: Reminder = {
      id: reminderId,
      title: `Cicilan/Hutang: ${input.name}`,
      time: '09:00',
      repeatType: 'every_month',
      isActive: true,
      createdAt: new Date().toISOString(),
      dayOfWeek: 0,
      dayOfMonth: input.dueDay,
    };

    const nextDebts = [...debts, newDebt];
    const nextReminders = [...reminders, newReminder];
    setDebts(nextDebts);
    setReminders(nextReminders);
    const nextLog = logActivity(`Menambahkan cicilan/hutang '${input.name}'`, 'debt', 'wallet');
    persistUserData({ debts: nextDebts, reminders: nextReminders, activityLog: nextLog });
  };

  // Task: edit cicilan/hutang — juga dipakai untuk mengisi/mengubah
  // wallet+kategori pada cicilan LAMA (dibuat sebelum field ini ada), yang
  // wajib terisi sebelum "Sudah Bayar" bisa dipakai. Menjaga judul/tanggal
  // reminder bulanan otomatisnya tetap sinkron kalau nama/dueDay berubah.
  const handleEditDebt = (debtId: string, input: Omit<Debt, 'id' | 'createdAt' | 'status' | 'reminderId'>) => {
    const debt = debts.find(d => d.id === debtId);
    if (!debt) return;
    const nextDebts = debts.map(d => d.id === debtId ? { ...d, ...input } : d);
    const nextReminders = debt.reminderId
      ? reminders.map(r => r.id === debt.reminderId ? { ...r, dayOfMonth: input.dueDay, title: `Cicilan/Hutang: ${input.name}` } : r)
      : reminders;
    setDebts(nextDebts);
    setReminders(nextReminders);
    // Task 6 (prompt-admin-console-perbaikan.md) — sertakan nominal cicilan
    // per bulan lama→baru kalau berubah, sama seperti edit transaksi.
    const installmentNote = debt.monthlyInstallment !== input.monthlyInstallment
      ? ` (cicilan/bulan dari ${formatRupiah(debt.monthlyInstallment)} menjadi ${formatRupiah(input.monthlyInstallment)})`
      : '';
    const nextLog = logActivity(`Mengedit cicilan/hutang '${input.name}'${installmentNote}`, 'debt', 'wallet');
    persistUserData({ debts: nextDebts, reminders: nextReminders, activityLog: nextLog });
  };

  // Records a debt_payments-equivalent entry and auto-flips status to
  // 'paid_off' once the number of recorded payments reaches the tenor —
  // mirrors the SQL version's "COUNT(*) >= tenor_months" check the prompt
  // described, just evaluated over the JSONB array instead of a table.
  //
  // Task: also creates a real Transaction (via handleAddTransaction) and
  // suppresses the debt's linked monthly reminder for this cycle
  // (lastTriggeredDate = today) — paying early shouldn't still fire a
  // "jatuh tempo" alarm/push later this same month. transactionId is
  // generated HERE (not left to handleAddTransaction's default) so it can
  // be stored on the DebtPayment record up front, in the SAME atomic
  // persist (see updateStateAndStorage's `extra` — two separate persist
  // calls in one tick would race).
  //
  // Revisi: kantong/wallet/kategori TIDAK LAGI dibaca dari debt.pocketId/
  // accountId/category (dulu wajib diisi lewat Edit sebelum bisa "Sudah
  // Bayar") — sekarang jadi PARAMETER, diisi user lewat PaymentConfirmModal
  // SAAT tombol "Sudah Bayar Bulan Ini" ditekan (lihat DebtManagerView.tsx).
  // Ketiganya ditulis BALIK ke debt ini sebagai "terakhir dipakai", sama
  // pola dengan handleMarkReminderPaid di atas.
  const handleMarkDebtPaid = (debtId: string, pocketId: string, accountId: string, category: string) => {
    const debt = debts.find(d => d.id === debtId);
    if (!debt || debt.status === 'paid_off') return;

    const transactionId = `t-${Date.now()}`;
    const newPayment: DebtPayment = {
      id: `debtpay-${Date.now()}`,
      debtId,
      paidAmount: debt.monthlyInstallment,
      paidAt: new Date().toISOString(),
      transactionId,
    };
    const nextPayments = [...debtPayments, newPayment];
    const paidCount = nextPayments.filter(p => p.debtId === debtId).length;
    const isNowPaidOff = paidCount >= debt.tenorMonths;
    const nextDebts = debts.map(d => d.id === debtId ? {
      ...d,
      status: (isNowPaidOff ? 'paid_off' : d.status) as Debt['status'],
      pocketId,
      accountId,
      category,
    } : d);

    let nextReminders: Reminder[] | undefined;
    if (debt.reminderId) {
      const now = new Date();
      const currentDateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
      nextReminders = reminders.map(r => r.id === debt.reminderId ? { ...r, lastTriggeredDate: currentDateStr } : r);
    }

    handleAddTransaction(
      {
        id: transactionId,
        title: debt.name,
        amount: debt.monthlyInstallment,
        type: 'outgoing',
        pocketId,
        accountId,
        category,
        notes: 'Pembayaran cicilan/hutang',
      },
      { debts: nextDebts, debtPayments: nextPayments, reminders: nextReminders, activityNote: isNowPaidOff ? 'cicilan lunas' : 'cicilan' }
    );
  };

  // Task: hapus SATU baris riwayat pembayaran (mis. salah pencet) — kalau
  // ada transaksi tertaut, hapus lewat handleDeleteTransaction supaya
  // saldo/anggaran ikut ter-rollback dengan benar (fungsi itu sendiri yang
  // menghapus DebtPayment-nya, lihat komentar di sana); kalau tidak ada
  // (pembayaran lama dari sebelum linkage ini ada), hapus record-nya saja.
  const handleDeleteDebtPayment = (paymentId: string) => {
    const payment = debtPayments.find(p => p.id === paymentId);
    if (!payment) return;
    if (payment.transactionId && transactions.some(t => t.id === payment.transactionId)) {
      handleDeleteTransaction(payment.transactionId);
      return;
    }
    const nextPayments = debtPayments.filter(p => p.id !== paymentId);
    const debt = debts.find(d => d.id === payment.debtId);
    const nextDebts = debt
      ? debts.map(d => d.id === debt.id
          ? { ...d, status: (nextPayments.filter(p => p.debtId === debt.id).length >= d.tenorMonths ? 'paid_off' : 'active') as Debt['status'] }
          : d)
      : debts;
    setDebtPayments(nextPayments);
    setDebts(nextDebts);
    persistUserData({ debtPayments: nextPayments, debts: nextDebts });
  };

  const handleDeleteDebt = (debtId: string) => {
    const debt = debts.find(d => d.id === debtId);
    if (!debt) return;
    const nextDebts = debts.filter(d => d.id !== debtId);
    const nextPayments = debtPayments.filter(p => p.debtId !== debtId);
    // Clean up the linked monthly reminder too, otherwise it keeps firing for
    // a debt that no longer exists.
    const nextReminders = debt.reminderId ? reminders.filter(r => r.id !== debt.reminderId) : reminders;
    setDebts(nextDebts);
    setDebtPayments(nextPayments);
    setReminders(nextReminders);
    const nextLog = logActivity(`Menghapus cicilan/hutang '${debt.name}'`, 'debt', 'wallet');
    persistUserData({ debts: nextDebts, debtPayments: nextPayments, reminders: nextReminders, activityLog: nextLog });
  };

  // Background check effect for active alarm reminders
  useEffect(() => {
    if (!currentUser) return;

    const checkAlarms = () => {
      const now = new Date();
      // Local calendar date, NOT now.toISOString()'s UTC date — every other
      // field here (currentHour/Minute/DayOfWeek/DayOfMonth below) is already
      // local, so a UTC date string would silently disagree with them for
      // roughly the first 7 hours of each WIB day (a WIB user's UTC date is
      // still "yesterday" until ~07:00 local), causing lastTriggeredDate to
      // mismatch the server's WIB-based sweep (see getWibDateParts in
      // server.ts) and risking a duplicate push notification for alarms
      // timed in that window.
      const currentDateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
      const currentHour = String(now.getHours()).padStart(2, '0');
      const currentMinute = String(now.getMinutes()).padStart(2, '0');
      const currentTimeStr = `${currentHour}:${currentMinute}`;
      const currentDayOfWeek = now.getDay();
      const currentDayOfMonth = now.getDate();

      let hasUpdates = false;
      let updatedReminders = [...reminders];
      let newNotifs: Notification[] = [];

      updatedReminders = updatedReminders.map(r => {
        if (!r.isActive) return r;
        if (r.time !== currentTimeStr) return r;
        if (r.lastTriggeredDate === currentDateStr) return r;

        // Match repetition pattern
        let matches = false;
        if (r.repeatType === 'once' || r.repeatType === 'every_day') {
          matches = true;
        } else if (r.repeatType === 'every_week') {
          matches = r.dayOfWeek === currentDayOfWeek;
        } else if (r.repeatType === 'every_month') {
          matches = r.dayOfMonth === currentDayOfMonth;
        }

        if (matches) {
          hasUpdates = true;

          const opsiTanggal: Intl.DateTimeFormatOptions = { 
            weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' 
          };
          const tanggalFormat = now.toLocaleDateString('id-ID', opsiTanggal);
          const jamFormat = now.toLocaleTimeString('id-ID', { 
            hour: '2-digit', minute: '2-digit', hour12: false 
          }).replace(':', '.');
          const waktuSekarang = `${tanggalFormat} - Pukul ${jamFormat}`;

          newNotifs.push({
            id: `n-alarm-${Date.now()}-${r.id}`,
            title: 'Alarm Pengingat',
            message: `⏰ Pengingat: "${r.title}"! Waktu terjadwal: ${r.time}.`,
            time: waktuSekarang,
            isRead: false,
            type: 'success',
            // Task 5: klik notifikasi ini diarahkan ke Cicilan/Hutang kalau
            // reminder ini auto-dibuat oleh sebuah Debt, kalau bukan ya ke
            // modal Pengingat biasa.
            link: debts.some(d => d.reminderId === r.id) ? { type: 'debt' } : { type: 'reminder' }
          });

          return {
            ...r,
            lastTriggeredDate: currentDateStr,
            isActive: r.repeatType === 'once' ? false : r.isActive
          };
        }
        return r;
      });

      if (hasUpdates) {
        const nextNotifs = [...newNotifs, ...notifications];
        setReminders(updatedReminders);
        setNotifications(nextNotifs);
        persistUserData({ reminders: updatedReminders, notifications: nextNotifs });
      }
    };

    // Check immediately on mount/state update
    checkAlarms();

    const intervalId = setInterval(checkAlarms, 20000);
    return () => clearInterval(intervalId);
  }, [currentUser, reminders, notifications, debts]);

  // Task (revisi): deteksi update versi baru dari server, tanpa perlu
  // refresh manual — lihat komentar UPDATE_NOTIFIED_VERSION_KEY di atas.
  useEffect(() => {
    if (!currentUser) return;

    const checkAppVersion = async () => {
      try {
        const res = await fetch('/api/app-version');
        if (!res.ok) return;
        const data = await res.json();
        const liveVersion: string | undefined = data?.version;
        if (!liveVersion || liveVersion === APP_VERSION) return;

        setUpdateAvailableVersion(liveVersion);

        let alreadyNotified = false;
        try {
          alreadyNotified = window.localStorage.getItem(UPDATE_NOTIFIED_VERSION_KEY) === liveVersion;
        } catch {
          // localStorage terblokir — anggap belum pernah dinotif, cukup
          // best-effort (worst case: notif yang sama muncul lagi sesekali).
        }
        if (alreadyNotified) return;

        const now = new Date();
        const waktuSekarang = `${now.toLocaleDateString('id-ID', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })} - Pukul ${now.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', hour12: false }).replace(':', '.')}`;
        const updateNotif: Notification = {
          id: `n-update-${liveVersion}`,
          title: 'Update Tersedia',
          message: `KantongKu versi ${liveVersion} sudah tersedia. Ketuk untuk muat ulang dan dapatkan pembaruan terbaru.`,
          time: waktuSekarang,
          isRead: false,
          type: 'info',
          link: { type: 'app-update' },
        };
        const nextNotifs = [updateNotif, ...notifications];
        setNotifications(nextNotifs);
        persistUserData({ notifications: nextNotifs });
        try {
          window.localStorage.setItem(UPDATE_NOTIFIED_VERSION_KEY, liveVersion);
        } catch {
          // Best-effort — gagal simpan cuma berarti notif yang sama bisa
          // muncul lagi nanti, bukan hal fatal.
        }
      } catch {
        // Jaringan gagal — coba lagi tick berikutnya.
      }
    };

    checkAppVersion();
    // 5 menit — update versi jarang terjadi, tidak perlu granularitas tinggi
    // seperti polling sesi/undangan kantong (yang perlu terasa "langsung").
    const intervalId = setInterval(checkAppVersion, 5 * 60 * 1000);
    return () => clearInterval(intervalId);
  }, [currentUser, notifications]);

  // Guard routing view: wait for the initial session check before deciding
  // between the app and the login screen, so we don't flash Login for a split
  // second while GET /api/me is still in flight.
  if (checkingSession) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-body-bg text-on-surface-variant text-sm gap-2">
        <Loader2 className="w-5 h-5 animate-spin" /> Memuat...
      </div>
    );
  }

  if (!currentUser) {
    // Trial feature — trialExpiredEmail is null on any normal logged-out
    // visit and only ever populated right after the auto-logout in the
    // trial-gate effect above; Login.tsx shows its "trial habis" prompt
    // exactly when this is non-null, the plain sign-in screen otherwise.
    return <Login onLogin={handleLogin} trialExpiredEmail={trialExpiredEmail} />;
  }

  return (
    <div className="min-h-screen text-on-surface relative font-body-md antialiased overflow-x-hidden select-none bg-body-bg flex flex-col md:flex-row">
      
      {/* Background Ambient Glow Layout */}
      <div className="fixed inset-0 pointer-events-none z-0">
        <div className="absolute top-0 left-[-10%] w-[350px] h-[350px] rounded-full bg-primary/5 blur-[120px]" />
        <div className="absolute bottom-0 right-[-10%] w-[350px] h-[350px] rounded-full bg-secondary/5 blur-[120px]" />
      </div>

      {/* Banner "Update Tersedia" — cara yang lebih efektif daripada
          menjelaskan force-close/hard-refresh per platform: satu tombol,
          langsung muat ulang. Notifikasi yang sama juga ada di lonceng
          notifikasi (persisten sampai user muat ulang), banner ini cuma
          pengingat visual yang lebih kentara & bisa ditutup sendiri. */}
      {updateAvailableVersion && !updateBannerDismissed && (
        <div className="fixed top-0 left-0 right-0 z-[70] flex justify-center px-3 pt-3 pointer-events-none">
          <div className="pointer-events-auto max-w-md w-full bg-primary text-on-primary rounded-xl shadow-2xl px-4 py-3 flex items-center gap-3">
            <span className="text-xs font-semibold flex-1">
              Versi {updateAvailableVersion} sudah tersedia
            </span>
            <button
              onClick={() => window.location.reload()}
              className="text-xs font-bold bg-on-primary/15 hover:bg-on-primary/25 px-3 py-1.5 rounded-lg transition-colors shrink-0"
            >
              Muat Ulang
            </button>
            <button
              onClick={() => setUpdateBannerDismissed(true)}
              className="text-on-primary/70 hover:text-on-primary shrink-0"
              title="Tutup"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* DESKTOP SIDEBAR NAVIGATION — fixed (not sticky): a sticky element
          only stays put as long as no ancestor's overflow/height computation
          accidentally creates a nested scroll container; fixed pins it to
          the viewport unconditionally, which is what "menu tidak boleh ikut
          bergerak saat scroll" actually needs. Taken out of flow, so the
          main content column below carries a matching md:ml-64 offset. */}
      <aside className={`hidden md:flex flex-col ${isSidebarCollapsed ? 'w-20' : 'w-64'} border-r border-overlay/5 bg-surface/40 backdrop-blur-2xl p-6 h-screen fixed left-0 top-0 shrink-0 z-40 transition-[width] duration-200`}>
        {/* Brand / Logo + tombol ciutkan sidebar */}
        <div className={`mb-8 flex items-center ${isSidebarCollapsed ? 'flex-col gap-3 px-0' : 'justify-between px-2'}`}>
          <div className="flex items-center gap-2 min-w-0">
            <BrandLogo className="w-8 h-8 text-primary shrink-0" glow={false} />
            {!isSidebarCollapsed && (
              <span className="font-headline-md text-2xl font-bold text-primary tracking-tight glow-text-primary truncate">
                KantongKu
              </span>
            )}
          </div>
          <button
            onClick={toggleSidebarCollapsed}
            className="p-1.5 rounded-lg text-on-surface-variant/60 hover:text-primary hover:bg-overlay/5 transition-colors shrink-0 focus:outline-none"
            title={isSidebarCollapsed ? 'Perluas sidebar' : 'Ciutkan sidebar'}
          >
            {isSidebarCollapsed ? <ChevronsRight className="w-4 h-4" /> : <ChevronsLeft className="w-4 h-4" />}
          </button>
        </div>

        {/* Tambah Transaksi — desktop punya sidebar tetap (bukan bottom nav
            seperti mobile), jadi FAB "+" mobile tidak pernah terlihat di
            layar ini; tombol ini adalah satu-satunya cara desktop untuk
            memicu Tambah Transaksi. */}
        <button
          onClick={() => setIsAddModalOpen(true)}
          title="Tambah Transaksi"
          className={`flex items-center justify-center gap-2 mb-4 rounded-xl bg-primary text-on-primary font-bold text-sm shadow-[0_4px_16px_rgba(10,92,168,0.25)] hover:opacity-90 active:scale-[0.98] transition-all ${isSidebarCollapsed ? 'w-11 h-11 mx-auto' : 'w-full px-4 py-3'}`}
        >
          <PlusCircle className="w-5 h-5 shrink-0" />
          {!isSidebarCollapsed && 'Tambah Transaksi'}
        </button>

        {/* Navigation Menu — Task: menu "Analisis" dihapus, grafiknya pindah
            ke tab Riwayat (lihat TransactionHistoryPage.tsx). */}
        {/* Revisi (sidebar desktop): dulu cuma 4 tab utama (Home/Wallet/
            Riwayat/Profil) — seluruh menu Pengaturan (sebelumnya HANYA bisa
            diakses lewat Profil) sekarang juga langsung ada di sini, jadi
            `overflow-y-auto` ditambahkan supaya sidebar bisa discroll kalau
            kontennya lebih tinggi dari layar (mis. layar pendek/zoom besar),
            footer profil tetap menempel di bawah. */}
        <nav className="flex flex-col gap-2 flex-grow overflow-y-auto no-scrollbar">
          {/* TAB: Home */}
          <button
            onClick={() => setActiveTab('home')}
            title="Home"
            className={`flex items-center gap-3 px-4 py-3 rounded-xl transition-all focus:outline-none ${isSidebarCollapsed ? 'justify-center px-0' : ''} ${activeTab === 'home' ? 'bg-primary/10 text-primary font-bold border border-primary/20' : 'text-on-surface-variant/70 hover:text-on-surface hover:bg-overlay/5'}`}
          >
            <Home className="w-5 h-5 shrink-0" />
            {!isSidebarCollapsed && <span className="text-sm font-semibold">{tr("Home")}</span>}
          </button>

          {/* TAB: Wallet */}
          <button
            onClick={() => setActiveTab('wallet')}
            title="Wallet"
            className={`flex items-center gap-3 px-4 py-3 rounded-xl transition-all focus:outline-none ${isSidebarCollapsed ? 'justify-center px-0' : ''} ${activeTab === 'wallet' ? 'bg-primary/10 text-primary font-bold border border-primary/20' : 'text-on-surface-variant/70 hover:text-on-surface hover:bg-overlay/5'}`}
          >
            <Wallet className="w-5 h-5 shrink-0" />
            {!isSidebarCollapsed && <span className="text-sm font-semibold">{tr("Wallet")}</span>}
          </button>

          {/* TAB: Kalender */}
          <button
            onClick={() => setActiveTab('calendar')}
            title="Kalender"
            className={`flex items-center gap-3 px-4 py-3 rounded-xl transition-all focus:outline-none ${isSidebarCollapsed ? 'justify-center px-0' : ''} ${activeTab === 'calendar' ? 'bg-primary/10 text-primary font-bold border border-primary/20' : 'text-on-surface-variant/70 hover:text-on-surface hover:bg-overlay/5'}`}
          >
            <CalendarDays className="w-5 h-5 shrink-0" />
            {!isSidebarCollapsed && <span className="text-sm font-semibold">{tr("Kalender")}</span>}
          </button>

          {/* TAB: Riwayat / History (termasuk grafik & analisis) */}
          <button
            onClick={() => setActiveTab('history')}
            title="Riwayat"
            className={`flex items-center gap-3 px-4 py-3 rounded-xl transition-all focus:outline-none ${isSidebarCollapsed ? 'justify-center px-0' : ''} ${activeTab === 'history' ? 'bg-primary/10 text-primary font-bold border border-primary/20' : 'text-on-surface-variant/70 hover:text-on-surface hover:bg-overlay/5'}`}
          >
            <Receipt className="w-5 h-5 shrink-0" />
            {!isSidebarCollapsed && <span className="text-sm font-semibold">{tr("Riwayat")}</span>}
          </button>

          {/* TAB: Profile Settings */}
          <button
            onClick={() => setActiveTab('profile')}
            title="Profil"
            className={`flex items-center gap-3 px-4 py-3 rounded-xl transition-all focus:outline-none ${isSidebarCollapsed ? 'justify-center px-0' : ''} ${activeTab === 'profile' ? 'bg-primary/10 text-primary font-bold border border-primary/20' : 'text-on-surface-variant/70 hover:text-on-surface hover:bg-overlay/5'}`}
          >
            <User className="w-5 h-5 shrink-0" />
            {!isSidebarCollapsed && <span className="text-sm font-semibold">{tr("Profil")}</span>}
          </button>

          {/* Revisi (sidebar desktop): seluruh menu "Pengaturan" yang tadinya
              cuma ada di dalam halaman Profil (lihat ProfileView.tsx) —
              KECUALI "Riwayat Transaksi" karena itu tujuan yang SAMA persis
              dengan tab "Riwayat" di atas (onNavigateHistory juga cuma
              setActiveTab('history')), jadi tidak diduplikasi. */}
          {!isSidebarCollapsed && (
            <div className="text-[10px] font-label-caps text-on-surface-variant/50 uppercase tracking-wider px-4 mt-4 mb-1">
              {tr('Pengaturan')}
            </div>
          )}
          {isSidebarCollapsed && <div className="border-t border-overlay/5 my-2" />}

          <button
            onClick={handleNavigateGuide}
            title="Panduan Pengguna"
            className={`flex items-center gap-3 px-4 py-3 rounded-xl transition-all focus:outline-none relative ${isSidebarCollapsed ? 'justify-center px-0' : ''} ${activeTab === 'guide' ? 'bg-primary/10 text-primary font-bold border border-primary/20' : 'text-on-surface-variant/70 hover:text-on-surface hover:bg-overlay/5'}`}
          >
            <BookOpen className="w-5 h-5 shrink-0" />
            {!isSidebarCollapsed && <span className="text-sm font-semibold">{tr('Panduan Pengguna')}</span>}
            {hasUnseenGuideUpdate && (
              <span className={`w-1.5 h-1.5 rounded-full bg-rose-500 ${isSidebarCollapsed ? 'absolute top-2 right-2' : ''}`} />
            )}
          </button>

          <button
            onClick={() => setIsPocketManagerOpen(true)}
            title="Kelola Kantong"
            className={`flex items-center gap-3 px-4 py-3 rounded-xl transition-all focus:outline-none ${isSidebarCollapsed ? 'justify-center px-0' : ''} text-on-surface-variant/70 hover:text-on-surface hover:bg-overlay/5`}
          >
            <Wallet className="w-5 h-5 shrink-0" />
            {!isSidebarCollapsed && <span className="text-sm font-semibold">{tr('Kelola Kantong')}</span>}
          </button>

          <button
            onClick={() => navigateTo('shared-pockets')}
            title="Kantong Bersama"
            className={`flex items-center gap-3 px-4 py-3 rounded-xl transition-all focus:outline-none relative ${isSidebarCollapsed ? 'justify-center px-0' : ''} ${activeTab === 'shared-pockets' ? 'bg-primary/10 text-primary font-bold border border-primary/20' : 'text-on-surface-variant/70 hover:text-on-surface hover:bg-overlay/5'}`}
          >
            <Users className="w-5 h-5 shrink-0" />
            {!isSidebarCollapsed && <span className="text-sm font-semibold">{tr('Kantong Bersama')}</span>}
            {pendingInvitations.length > 0 && (
              <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-rose-500 text-white leading-none ${isSidebarCollapsed ? 'absolute top-1.5 right-1.5' : 'ml-auto'}`}>{pendingInvitations.length}</span>
            )}
          </button>

          <button
            onClick={() => setIsCategoryManagerOpen(true)}
            title="Kelola Kategori"
            className={`flex items-center gap-3 px-4 py-3 rounded-xl transition-all focus:outline-none ${isSidebarCollapsed ? 'justify-center px-0' : ''} text-on-surface-variant/70 hover:text-on-surface hover:bg-overlay/5`}
          >
            <Tag className="w-5 h-5 shrink-0" />
            {!isSidebarCollapsed && <span className="text-sm font-semibold">{tr('Kelola Kategori')}</span>}
          </button>

          <button
            onClick={() => navigateTo('activity-log')}
            title="Log Activity"
            className={`flex items-center gap-3 px-4 py-3 rounded-xl transition-all focus:outline-none ${isSidebarCollapsed ? 'justify-center px-0' : ''} ${activeTab === 'activity-log' ? 'bg-primary/10 text-primary font-bold border border-primary/20' : 'text-on-surface-variant/70 hover:text-on-surface hover:bg-overlay/5'}`}
          >
            <History className="w-5 h-5 shrink-0" />
            {!isSidebarCollapsed && <span className="text-sm font-semibold">{tr('Log Activity')}</span>}
          </button>

          <button
            onClick={() => navigateTo('debts')}
            title="Cicilan/Hutang"
            className={`flex items-center gap-3 px-4 py-3 rounded-xl transition-all focus:outline-none ${isSidebarCollapsed ? 'justify-center px-0' : ''} ${activeTab === 'debts' ? 'bg-primary/10 text-primary font-bold border border-primary/20' : 'text-on-surface-variant/70 hover:text-on-surface hover:bg-overlay/5'}`}
          >
            <CreditCard className="w-5 h-5 shrink-0" />
            {!isSidebarCollapsed && <span className="text-sm font-semibold">{tr('Cicilan/Hutang')}</span>}
          </button>

          {/* Bukan modal/tab in-app — sama seperti di ProfileView, diarahkan
              ke halaman Bantuan & Saran di situs utama (target=_blank supaya
              sesi & tab aktif di app ini tidak hilang). */}
          <a
            href="https://kantongku.site/support"
            target="_blank"
            rel="noopener noreferrer"
            title="Bantuan & Dukungan"
            className={`flex items-center gap-3 px-4 py-3 rounded-xl transition-all focus:outline-none ${isSidebarCollapsed ? 'justify-center px-0' : ''} text-on-surface-variant/70 hover:text-on-surface hover:bg-overlay/5`}
          >
            <LifeBuoy className="w-5 h-5 shrink-0" />
            {!isSidebarCollapsed && <span className="text-sm font-semibold">{tr('Bantuan & Dukungan')}</span>}
          </a>
        </nav>

        {/* User profile section at the bottom of sidebar */}
        <div className={`border-t border-overlay/5 pt-4 flex items-center ${isSidebarCollapsed ? 'flex-col gap-2.5' : 'justify-between'}`}>
          <div className={`flex items-center gap-2.5 min-w-0 ${isSidebarCollapsed ? 'flex-col' : ''}`}>
            <img
              alt="User Avatar"
              className="w-8 h-8 rounded-full border border-overlay/10 shrink-0 object-cover"
              src={currentUser?.avatarUrl}
            />
            {!isSidebarCollapsed && (
              <span className="text-xs font-semibold text-on-surface truncate max-w-[100px]">{currentUser?.name}</span>
            )}
          </div>
          {isSidebarCollapsed ? (
            <button
              onClick={handleLogout}
              title="Logout"
              className="p-2 rounded-lg text-rose-400 hover:text-rose-300 bg-rose-500/10 border border-rose-500/20 transition-colors"
            >
              <LogOut className="w-3.5 h-3.5" />
            </button>
          ) : (
            <button
              onClick={handleLogout}
              className="text-[10px] uppercase font-label-caps tracking-wider text-rose-400 hover:text-rose-300 font-bold px-2.5 py-1 bg-rose-500/10 border border-rose-500/20 rounded-lg transition-colors"
            >
              Logout
            </button>
          )}
        </div>
      </aside>

      {/* Main View Container — md:ml-64/md:ml-20 makes up for the sidebar now
          being `fixed` (out of normal flow) instead of an in-flow flex
          sibling, matching whichever width it currently has. */}
      <div className={`flex-grow min-h-screen pb-28 md:pb-8 flex flex-col relative z-10 w-full min-w-0 ${isSidebarCollapsed ? 'md:ml-20' : 'md:ml-64'} transition-[margin] duration-200`}>
        <div className="max-w-md md:max-w-5xl w-full mx-auto pt-4 md:pt-10 px-4 md:px-8">
          {/* Mobile persistent header */}
          <div className={`app-band md:hidden -mx-4 -mt-4 px-4 pt-5 flex justify-center items-center gap-2 ${activeTab === 'home' && pendingInvitations.length === 0 ? 'pb-[172px] -mb-[156px]' : 'pb-5 mb-4'}`}>
            <BrandLogo className="w-7 h-7 text-white shrink-0" glow={false} />
            <span className="font-headline-md text-2xl font-extrabold text-white tracking-tight">
              KantongKu
            </span>
          </div>

          {/* Pocket Sharing (v11): visible on every tab whenever there's a
              pending invitation waiting on this account, so it's never
              missed just because the user doesn't happen to open Profile. */}
          {pendingInvitations.length > 0 && (
            <button
              onClick={() => navigateTo('shared-pockets')}
              className="w-full flex items-center gap-2.5 px-4 py-2.5 mb-4 rounded-xl bg-indigo-500/10 border border-indigo-500/20 text-indigo-300 text-xs text-left hover:bg-indigo-500/15 transition-colors"
            >
              <Users className="w-4 h-4 shrink-0" />
              <span>
                Ada <span className="font-mono-data font-semibold text-on-surface">{pendingInvitations.length}</span> undangan kantong bersama menunggu — ketuk untuk lihat.
              </span>
            </button>
          )}

          {activeTab === 'home' && (
            <HomeDashboard
              pockets={pockets}
              accounts={accounts}
              transactions={transactions}
              sharedPockets={sharedPockets}
              notifications={notifications}
              userProfile={currentUser}
              categories={categories}
              budgets={budgets}
              reminders={reminders}
              debts={debts}
              onMarkReminderPaid={handleMarkReminderPaid}
              onMarkDebtPaid={handleMarkDebtPaid}
              onOpenAddModal={() => setIsAddModalOpen(true)}
              onDeleteTransaction={handleDeleteTransaction}
              onTransferBetweenWallets={handleTransferBetweenWallets}
              onTopUpWallet={handleTopUpWallet}
              onChangeTab={navigateTo}
              onOpenPocketManager={() => setIsPocketManagerOpen(true)}
              onOpenCategoryManager={() => setIsCategoryManagerOpen(true)}
              onOpenBudgetModal={() => setIsBudgetModalOpen(true)}
              onOpenReminderModal={() => setIsReminderModalOpen(true)}
              onEditTransactionSelect={handleEditTransactionSelect}
              onMarkAllNotificationsRead={handleMarkAllNotificationsRead}
              onOpenHistory={handleOpenHistory}
              onOpenMonthlyDetail={() => navigateTo('monthly-detail')}
              appSettings={appSettings}
              onSaveSettings={handleSaveSettings}
            />
          )}

          {activeTab === 'wallet' && (
            <AccountView 
              accounts={accounts}
              pockets={pockets}
              transactions={transactions}
              onAddAccount={handleAddAccount}
              onEditAccount={handleEditAccount}
              onDeleteAccount={handleDeleteAccount}
              onSaveAllocations={handleSaveAllocations}
              onReorderAccounts={handleReorderAccounts}
              onPayPaylaterTransactions={handlePayPaylaterTransactions}
            />
          )}

          {activeTab === 'monthly-detail' && (
            <MonthlyExpenseView
              transactions={transactions}
              categories={categories}
              onEditTransactionSelect={handleEditTransactionSelect}
              onDeleteTransaction={handleDeleteTransaction}
              onBack={() => setActiveTab(returnTab)}
            />
          )}

          {activeTab === 'history' && (
            <TransactionHistoryPage
              transactions={transactions}
              pockets={pockets}
              accounts={accounts}
              categories={categories}
              walletTransferLogs={walletTransferLogs}
              initialFilter={historyInitialFilter}
              currentUserEmail={currentUser?.email}
              currentUserName={currentUser?.name}
              onEditTransactionSelect={handleEditTransactionSelect}
              onDeleteTransaction={handleDeleteTransaction}
              onBack={() => setActiveTab('home')}
              onOpenMonthlyDetail={() => navigateTo('monthly-detail')}
            />
          )}

          {activeTab === 'profile' && (
            <ProfileView
              userProfile={currentUser}
              onLogout={handleLogout}
              onResetData={handleResetData}
              onSaveProfile={handleSaveProfile}
            />
          )}

          {/* Revisi: "Setting" jadi tab tersendiri di bottom nav (mobile) —
              menampung semua yang tadinya ada di Profil kecuali identitas &
              Tindakan Keamanan (lihat SettingsView.tsx untuk alasan
              pemisahannya). Di desktop menu-menu ini sudah langsung ada di
              sidebar (lihat section Pengaturan di <aside> di bawah), jadi
              tab ini murni untuk mobile. */}
          {activeTab === 'settings' && (
            <SettingsView
              appSettings={appSettings}
              onSaveSettings={handleSaveSettings}
              onOpenPocketManager={() => setIsPocketManagerOpen(true)}
              onOpenCategoryManager={() => setIsCategoryManagerOpen(true)}
              onNavigateHistory={() => setActiveTab('history')}
              onNavigateActivityLog={() => navigateTo('activity-log')}
              onNavigateDebtManager={() => navigateTo('debts')}
              onNavigateGuide={handleNavigateGuide}
              hasUnseenGuideUpdate={hasUnseenGuideUpdate}
              onNavigateSharedPockets={() => navigateTo('shared-pockets')}
              pendingInvitationCount={pendingInvitations.length}
            />
          )}

          {/* Revisi: Kalender — lihat pemasukan/pengeluaran per tanggal,
              tap tanggal untuk rincian transaksinya. */}
          {activeTab === 'calendar' && (
            <CalendarView
              transactions={transactions}
              categories={categories}
              onEditTransactionSelect={handleEditTransactionSelect}
              onDeleteTransaction={handleDeleteTransaction}
            />
          )}

          {activeTab === 'shared-pockets' && (
            <SharedPocketsView
              pockets={pockets}
              sharedPockets={sharedPockets}
              myAccounts={accounts}
              pendingInvitations={pendingInvitations}
              myShares={myShares}
              onBack={() => setActiveTab(returnTab)}
              onInvite={handleInvitePocketShare}
              onAcceptInvitation={handleAcceptPocketInvitation}
              onDeclineInvitation={handleDeclinePocketInvitation}
              onDisconnectShare={handleDisconnectPocketShare}
              onDeleteShare={handleDeletePocketShare}
              onContribute={handleContributeToSharedPocket}
            />
          )}

          {activeTab === 'activity-log' && (
            <ActivityLogView
              activityLog={activityLog}
              onBack={() => setActiveTab(returnTab)}
              onClearLog={handleClearActivityLog}
            />
          )}

          {activeTab === 'guide' && (
            <GuideView onBack={() => setActiveTab(returnTab)} />
          )}

          {activeTab === 'debts' && (
            <DebtManagerView
              debts={debts}
              debtPayments={debtPayments}
              transactions={transactions}
              pockets={pockets}
              accounts={accounts}
              categories={categories}
              onBack={() => setActiveTab(returnTab)}
              onAddDebt={handleAddDebt}
              onEditDebt={handleEditDebt}
              onMarkPaid={handleMarkDebtPaid}
              onDeleteDebt={handleDeleteDebt}
              onDeleteDebtPayment={handleDeleteDebtPayment}
              onEditTransactionSelect={handleEditTransactionSelect}
            />
          )}
        </div>
      </div>

      {/* Global Add Floating modal panel bottom sheet */}
      <AddTransactionModal 
        isOpen={isAddModalOpen}
        onClose={() => {
          setIsAddModalOpen(false);
          setEditingTransaction(null);
        }}
        onAddTransaction={handleAddTransaction}
        onAddTransactionsBulk={handleAddTransactionsBulk}
        editingTransaction={editingTransaction}
        onEditTransaction={handleEditTransaction}
        pockets={pockets}
        accounts={accounts}
        categories={categories}
        sharedPockets={sharedPockets}
        onAddSharedTransaction={handleAddSharedPocketTransaction}
        onEditSharedTransaction={handleEditSharedPocketTransaction}
        // Task 3: keep AddTransactionModal mounted (don't close/clear it)
        // while CategoryManagerModal opens on top (it already renders at a
        // higher z-index, z-[70] vs z-[60] — designed to stack, not
        // replace). Closing/unmounting it here used to reset its internal
        // `currentView` and wipe whatever the user had already typed in the
        // manual/parser detail view, landing back on 'options' (effectively
        // the dashboard) instead of returning to the in-progress input.
        onOpenCategoryManager={() => setIsCategoryManagerOpen(true)}
      />

      {/* Budget Modal */}
      <BudgetModal 
        isOpen={isBudgetModalOpen}
        onClose={() => setIsBudgetModalOpen(false)}
        budgets={budgets}
        transactions={transactions}
        onAddBudget={handleAddBudget}
        onEditBudget={handleEditBudget}
        onDeleteBudget={handleDeleteBudget}
        onReorderBudgets={handleReorderBudgets}
        categories={categories}
      />

      {/* Pocket Manager Modal */}
      <PocketManagerModal
        isOpen={isPocketManagerOpen}
        onClose={() => setIsPocketManagerOpen(false)}
        pockets={pockets}
        transactions={transactions}
        onAddPocket={handleAddPocket}
        onEditPocket={handleEditPocket}
        onDeletePocket={handleDeletePocket}
        onReorderPockets={handleReorderPockets}
      />

      {/* Category Manager Modal */}
      <CategoryManagerModal
        isOpen={isCategoryManagerOpen}
        onClose={() => setIsCategoryManagerOpen(false)}
        categories={categories}
        transactions={transactions}
        onAddCategory={handleAddCategory}
        onEditCategory={handleEditCategory}
        onDeleteCategory={handleDeleteCategory}
        onReorderCategories={handleReorderCategories}
      />

      {/* Reminder Modal */}
      <ReminderModal
        isOpen={isReminderModalOpen}
        onClose={() => setIsReminderModalOpen(false)}
        reminders={reminders}
        debts={debts}
        pockets={pockets}
        accounts={accounts}
        categories={categories}
        onAddReminder={handleAddReminder}
        onEditReminder={handleEditReminder}
        onToggleReminder={handleToggleReminder}
        onDeleteReminder={handleDeleteReminder}
        onMarkPaid={handleMarkReminderPaid}
      />


      {/* FIXED BOTTOM HUD NAVIGATION (Verbatim mockups layout) */}
      <nav className="bottom-nav-bar md:hidden fixed bottom-0 left-1/2 -translate-x-1/2 w-full max-w-md z-50 rounded-t-[24px] px-4 pt-2.5 pb-5 shadow-[0_-6px_24px_rgba(8,50,110,0.28)]">
        <div className="flex justify-between items-center relative">
          
          {/* TAB: Home */}
          <button 
            onClick={() => setActiveTab('home')}
            className={`flex flex-col items-center gap-1.5 focus:outline-none transition-all active:scale-95 duration-100 ${activeTab === 'home' ? 'text-white' : 'text-white/55 hover:text-white'}`}
          >
            <Home className="w-5 h-5" />
            <span className="text-[10px] font-semibold tracking-normal">{tr("Home")}</span>
          </button>

          {/* TAB: Wallet */}
          <button
            onClick={() => setActiveTab('wallet')}
            className={`flex flex-col items-center gap-1.5 focus:outline-none transition-all active:scale-95 duration-100 ${activeTab === 'wallet' ? 'text-white' : 'text-white/55 hover:text-white'}`}
          >
            <Wallet className="w-5 h-5" />
            <span className="text-[10px] font-semibold tracking-normal">{tr("Wallet")}</span>
          </button>

          {/* TAB: Kalender */}
          <button
            onClick={() => setActiveTab('calendar')}
            className={`flex flex-col items-center gap-1.5 focus:outline-none transition-all active:scale-95 duration-100 ${activeTab === 'calendar' ? 'text-white' : 'text-white/55 hover:text-white'}`}
          >
            <CalendarDays className="w-5 h-5" />
            <span className="text-[10px] font-semibold tracking-normal">{tr("Kalender")}</span>
          </button>

          {/* TAB ACTION EMBED: Add Float trigger — Revisi: warna disamakan
              dengan kartu Total Saldo & tombol Aksi Cepat (#5bffb9 bg,
              #0e141f ikon — hardcoded, sama persis di dark & light mode),
              menggantikan bg-primary/text-on-primary yang sebelumnya ikut
              tema. Revisi lagi: diperkecil & dilepas dari posisi mengambang
              (-top-7) — sekarang sejajar satu baris dengan tombol lain,
              `items-center` di kontainer induk yang menjaga pusatnya tetap
              rata meski tombol ini tidak punya label teks di bawahnya. */}
          <div className="w-16 flex justify-center">
            <button
              onClick={() => setIsAddModalOpen(true)}
              className="nav-fab transition-all font-bold group"
              title="Catat Baru"
            >
              <PlusCircle className="w-6 h-6 text-white stroke-[2.2]" />
            </button>
          </div>

          {/* TAB: Riwayat — Task: menggantikan menu "Analisis" lama, grafik
              analisisnya sekarang tampil langsung di dalam Riwayat. */}
          <button
            onClick={() => setActiveTab('history')}
            className={`flex flex-col items-center gap-1.5 focus:outline-none transition-all active:scale-95 duration-100 ${activeTab === 'history' ? 'text-white' : 'text-white/55 hover:text-white'}`}
          >
            <Receipt className="w-5 h-5" />
            <span className="text-[10px] font-semibold tracking-normal">{tr("Riwayat")}</span>
          </button>

          {/* TAB: Profile */}
          <button
            onClick={() => setActiveTab('profile')}
            className={`flex flex-col items-center gap-1.5 focus:outline-none transition-all active:scale-95 duration-100 ${activeTab === 'profile' ? 'text-white' : 'text-white/55 hover:text-white'}`}
          >
            <User className="w-5 h-5" />
            <span className="text-[10px] font-semibold tracking-normal">{tr("Profil")}</span>
          </button>

          {/* TAB: Setting — lihat SettingsView.tsx untuk daftar lengkap menu
              yang dipindah kesini dari Profil. */}
          <button
            onClick={() => setActiveTab('settings')}
            className={`flex flex-col items-center gap-1.5 focus:outline-none transition-all active:scale-95 duration-100 relative ${activeTab === 'settings' ? 'text-white' : 'text-white/55 hover:text-white'}`}
          >
            <Settings className="w-5 h-5" />
            <span className="text-[10px] font-semibold tracking-normal">{tr("Setting")}</span>
            {pendingInvitations.length > 0 && (
              <span className="absolute top-0 right-0.5 w-2 h-2 rounded-full bg-rose-500 border border-background" />
            )}
          </button>

        </div>
      </nav>
    </div>
  );
}

