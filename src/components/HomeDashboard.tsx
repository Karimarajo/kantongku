import React, { useState, useMemo, useEffect } from 'react';
import { Pocket, Transaction, Notification, UserProfile, Category, Account, Budget, SharedPocketBundle, Reminder, Debt } from '../types';
import type { AppSettings } from './ProfileView';
import BrandLogo from './BrandLogo';
import { formatRupiah, formatDate, getCategoryColorHex } from '../utils';
import { totalWalletBalance } from '../lib/walletMath';
import { t as tr, getActiveLanguage } from '../i18n';
import { useHorizontalDragScroll } from '../hooks/useHorizontalDragScroll';
import CategoryIcon from './CategoryIcon';
import PushNotificationToggle from './PushNotificationToggle';
import QuickActionOrderModal, { QuickActionMeta } from './QuickActionOrderModal';
import PaymentConfirmModal from './PaymentConfirmModal';
import {
  Eye,
  EyeOff,
  RefreshCw,
  Bell,
  ArrowUpRight,
  ArrowDownLeft,
  Store,
  Plus,
  Send,
  Receipt,
  AlertTriangle,
  AlarmClock,
  Wallet,
  Sliders,
  Sparkles,
  Heart,
  PiggyBank,
  CreditCard,
  Coins,
  ShoppingBag,
  Home as HomeIcon,
  Car,
  Plane,
  Gamepad2,
  GraduationCap,
  Gift,
  X,
  TrendingDown,
  TrendingUp,
  Trash2,
  Coffee,
  Dumbbell,
  Briefcase,
  Utensils,
  Users,
  ChevronRight,
  Target,
  Tag,
  Settings2,
  Sun,
  Moon,
  CheckCircle2
} from 'lucide-react';

interface HomeDashboardProps {
  pockets: Pocket[];
  accounts: Account[];
  transactions: Transaction[];
  // Pocket Sharing (v11) — pockets OTHER people shared to me, shown in the
  // SAME carousel as my own pockets below (tagged "milik {owner}"), and
  // folded into the activity feed so they behave like any other pocket.
  sharedPockets?: SharedPocketBundle[];
  notifications: Notification[];
  userProfile: UserProfile;
  categories: Category[];
  budgets: Budget[];
  // Revisi: kartu Paylater/Kartu Kredit + Pengingat Terdekat di atas Target
  // & Limit — butuh reminders/debts + handler bayarnya (SAMA persis dipakai
  // ReminderModal.tsx/DebtManagerView.tsx, sekarang minta kantong/wallet/
  // kategori lewat PaymentConfirmModal, bukan lagi baca dari record-nya).
  reminders: Reminder[];
  debts: Debt[];
  onMarkReminderPaid: (id: string, pocketId: string, accountId: string, category: string) => void;
  onMarkDebtPaid: (id: string, pocketId: string, accountId: string, category: string) => void;
  // Task: urutan tombol Aksi Cepat (drag & drop, disimpan per-akun).
  appSettings: AppSettings;
  onSaveSettings: (settings: AppSettings) => void;
  onOpenAddModal: () => void;
  onDeleteTransaction: (id: string) => void;
  onTransferBetweenWallets: (fromAccountId: string, toAccountId: string, amount: number, note?: string) => void;
  onTopUpWallet: (accountId: string, amount: number, note?: string) => void;
  onChangeTab: (tab: string) => void;
  onOpenPocketManager: () => void;
  onOpenCategoryManager: () => void;
  onOpenBudgetModal: () => void;
  onOpenReminderModal: () => void;
  onEditTransactionSelect: (transaction: Transaction) => void;
  onMarkAllNotificationsRead: () => void;
  onOpenHistory: () => void;
  onOpenMonthlyDetail: () => void;
}

export default function HomeDashboard({
  pockets,
  accounts,
  transactions,
  sharedPockets = [],
  notifications,
  userProfile,
  categories,
  budgets,
  reminders,
  debts,
  onMarkReminderPaid,
  onMarkDebtPaid,
  appSettings,
  onSaveSettings,
  onOpenAddModal,
  onDeleteTransaction,
  onTransferBetweenWallets,
  onTopUpWallet,
  onChangeTab,
  onOpenPocketManager,
  onOpenCategoryManager,
  onOpenBudgetModal,
  onOpenReminderModal,
  onEditTransactionSelect,
  onMarkAllNotificationsRead,
  onOpenHistory,
  onOpenMonthlyDetail
}: HomeDashboardProps) {
  const [selectedPocketId, setSelectedPocketId] = useState<string | null>(null);
  // Task: Aksi Cepat — cuma 5 teratas tampil, sisanya di balik "Lihat
  // Semua"; urutannya diatur lewat QuickActionOrderModal (drag & drop).
  const [showAllActions, setShowAllActions] = useState(false);
  const [isOrderModalOpen, setIsOrderModalOpen] = useState(false);
  const [isNotifOpen, setIsNotifOpen] = useState(false);
  // Task 5: sorotan sesaat pada transaksi yang dituju dari klik notifikasi.
  const [highlightedTransactionId, setHighlightedTransactionId] = useState<string | null>(null);
  // Task: klik-geser + roda-mouse-ke-horizontal untuk carousel kantong di
  // bawah — mouse desktop biasa sebelumnya tidak bisa menggeser baris ini
  // sama sekali (lihat useHorizontalDragScroll).
  const pocketScrollHandlers = useHorizontalDragScroll<HTMLDivElement>();

  // Revisi (tampilan desktop): jam & tanggal live di header, khusus desktop
  // (lihat markup header di bawah). Update tiap 30 detik — cukup untuk jam
  // yang tidak butuh presisi detik, tidak perlu re-render berlebihan.
  const [now, setNow] = useState(() => new Date());

  // Sembunyikan/tampilkan saldo (ikon mata di kartu Total Saldo). Hanya
  // tampilan — nilai saldo tidak berubah. Pilihan diingat di perangkat ini.
  const [hideBalance, setHideBalance] = useState<boolean>(() => {
    try { return window.localStorage.getItem('kantongku_hide_balance') === '1'; } catch { return false; }
  });
  const toggleHideBalance = () => {
    setHideBalance(prev => {
      const next = !prev;
      try { window.localStorage.setItem('kantongku_hide_balance', next ? '1' : '0'); } catch { /* abaikan */ }
      return next;
    });
  };
  const maskedRupiah = 'Rp ••••••••';
  const showRupiah = (n: number) => (hideBalance ? maskedRupiah : formatRupiah(n));
  useEffect(() => {
    const interval = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(interval);
  }, []);
  const headerDateString = now.toLocaleDateString(getActiveLanguage() === 'en' ? 'en-US' : 'id-ID', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  // Revisi: versi mobile juga menampilkan jam/hari/tanggal, tapi format
  // penuh di atas ("Rabu, 9 September 2026") kepanjangan untuk layar
  // sempit — dipendekkan (hari & bulan disingkat, tahun dihilangkan) khusus
  // untuk breakpoint mobile, lihat pemakaian <span> md:hidden/hidden md:inline
  // di header di bawah.
  const headerDateStringMobile = now.toLocaleDateString(getActiveLanguage() === 'en' ? 'en-US' : 'id-ID', { weekday: 'short', day: 'numeric', month: 'short' });
  const headerTimeString = now.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', hour12: false }).replace(':', '.');

  const [transferModalOpen, setTransferModalOpen] = useState(false);
  const [transferFromAcc, setTransferFromAcc] = useState<string>('');
  const [transferToAcc, setTransferToAcc] = useState<string>('');
  const [transferAmount, setTransferAmount] = useState<number>(0);
  const [transferAmountDisplay, setTransferAmountDisplay] = useState<string>('');
  const [transferNote, setTransferNote] = useState<string>('');

  const [topUpModalOpen, setTopUpModalOpen] = useState(false);
  const [topUpAccountId, setTopUpAccountId] = useState<string>('');
  const [topUpAmount, setTopUpAmount] = useState<number>(0);
  const [topUpAmountDisplay, setTopUpAmountDisplay] = useState<string>('');
  const [topUpNote, setTopUpNote] = useState<string>('');

  // Pocket Sharing (v11): my own transactions + everything in pockets
  // shared to me, merged into one feed so a shared pocket's activity shows
  // up in "Aktivitas Terakhir"/pocket-filtered view exactly like any of my
  // own pockets — not a separate, easy-to-miss section.
  const combinedTransactions = useMemo(
    () => [...transactions, ...sharedPockets.flatMap(sp => sp.transactions)]
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()),
    [transactions, sharedPockets]
  );

  // Per-transaction-id lookup of {which Pocket to show as its label, which
  // key to filter by when a card is selected} — built once here instead of
  // scanning `pockets`/`sharedPockets` by raw pocketId at render time,
  // because a shared pocket's raw pocket_id can collide with one of my own
  // pocket ids (see the shareId-based selection above). Transaction ids
  // themselves are effectively globally unique, so keying by transaction id
  // sidesteps the collision entirely.
  const txDisplayContext = useMemo(() => {
    const map = new Map<string, { pocket?: Pocket; filterKey: string }>();
    transactions.forEach(t => {
      map.set(t.id, { pocket: pockets.find(p => p.id === t.pocketId), filterKey: t.pocketId });
    });
    sharedPockets.forEach(sp => {
      sp.transactions.forEach(t => {
        map.set(t.id, { pocket: sp.pocket, filterKey: sp.shareId });
      });
    });
    return map;
  }, [transactions, pockets, sharedPockets]);

  // Revisi: wallet Paylater/Kartu Kredit yang sudah dibuat (Account.type ===
  // 'paylater') — ditampilkan sebagai kartu ringkas di atas Target & Limit.
  const paylaterAccounts = useMemo(() => accounts.filter(a => a.type === 'paylater'), [accounts]);

  // Revisi: kartu "Pengingat Terdekat" — cari SATU reminder/cicilan yang
  // paling dekat jatuh temponya, dari `reminders` (cicilan sudah otomatis
  // punya reminder every_month sendiri lewat handleAddDebt di App.tsx, jadi
  // ini otomatis mencakup cicilan juga tanpa logic terpisah). Heuristik
  // "hari lagi" ini sengaja sederhana (dipakai cuma untuk sorting kartu
  // mana yang paling relevan ditonjolkan, bukan mesin penjadwalan presisi)
  // — cukup konsisten dengan matching pattern yang sudah dipakai checkAlarms
  // di App.tsx (dayOfWeek/dayOfMonth literal, tidak menangani edge-case
  // akhir bulan mis. dayOfMonth 31 di bulan 30 hari).
  const daysUntilNext = (reminder: Reminder): number => {
    const now = new Date();
    const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    if (reminder.repeatType === 'once') {
      if (!reminder.targetDate) return Infinity;
      const target = new Date(`${reminder.targetDate}T00:00:00`);
      return Math.round((target.getTime() - todayMidnight.getTime()) / 86400000);
    }
    if (reminder.repeatType === 'every_day') return 0;
    if (reminder.repeatType === 'every_week') {
      return (reminder.dayOfWeek - todayMidnight.getDay() + 7) % 7;
    }
    // every_month
    const currentDay = todayMidnight.getDate();
    if (reminder.dayOfMonth >= currentDay) return reminder.dayOfMonth - currentDay;
    const daysInMonth = new Date(todayMidnight.getFullYear(), todayMidnight.getMonth() + 1, 0).getDate();
    return (daysInMonth - currentDay) + reminder.dayOfMonth;
  };

  // NOTE: pakai Date.now() baru langsung di sini, BUKAN state `now` di atas
  // (itu punya nama sama tapi tujuannya beda — jam header, di-update tiap
  // 30 detik lewat setInterval) untuk menghindari redeclare variabel di
  // scope yang sama.
  const todayDateStr = (() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  })();

  const nearestPayable = useMemo(() => {
    const debtByReminderId = new Map(
      debts.filter(d => d.reminderId && d.status === 'active').map(d => [d.reminderId as string, d])
    );
    const eligible = reminders
      .filter(r => {
        if (!r.isActive || r.lastTriggeredDate === todayDateStr) return false;
        // Debt-linked reminder (handleAddDebt di App.tsx) TIDAK PERNAH
        // punya amount sendiri — nominalnya diambil dari
        // debt.monthlyInstallment di bawah, jadi di sini cukup pastikan
        // debt-nya masih aktif (sudah difilter di debtByReminderId).
        // Reminder biasa (bukan cicilan) tetap butuh amount-nya sendiri.
        return debtByReminderId.has(r.id) || !!r.amount;
      })
      .map(r => {
        const debt = debtByReminderId.get(r.id);
        return { reminder: r, debt, amount: debt ? debt.monthlyInstallment : r.amount!, daysUntil: daysUntilNext(r) };
      })
      .sort((a, b) => a.daysUntil - b.daysUntil);
    return eligible[0];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reminders, debts, todayDateStr]);

  // Revisi: id item (reminder ATAU debt) yang lagi dalam proses konfirmasi
  // bayar dari kartu "Pengingat Terdekat" — PaymentConfirmModal-nya dirender
  // di akhir file, routing ke onMarkReminderPaid/onMarkDebtPaid tergantung
  // apakah reminder terdekat itu ternyata terhubung ke sebuah Debt.
  const [payingNearest, setPayingNearest] = useState(false);

  // Keep the transfer wallet selections valid as `accounts` changes — the
  // destination always excludes whichever wallet is currently the source.
  React.useEffect(() => {
    if (accounts.length === 0) return;
    if (!transferFromAcc || !accounts.some(a => a.id === transferFromAcc)) {
      setTransferFromAcc(accounts[0].id);
      return;
    }
    if (!transferToAcc || !accounts.some(a => a.id === transferToAcc) || transferToAcc === transferFromAcc) {
      const alt = accounts.find(a => a.id !== transferFromAcc);
      setTransferToAcc(alt ? alt.id : accounts[0].id);
    }
  }, [accounts, transferFromAcc, transferToAcc]);

  // Keep the top up wallet selection valid as `accounts` changes.
  React.useEffect(() => {
    if (accounts.length > 0 && (!topUpAccountId || !accounts.some(a => a.id === topUpAccountId))) {
      setTopUpAccountId(accounts[0].id);
    }
  }, [accounts, topUpAccountId]);

  // Calculate dynamic totals
  // Total Saldo = jumlah saldo asli semua wallet (tanpa Paylater), sama persis dengan
  // yang tampil di menu Wallet — bukan jumlah saldo kantong yang bisa melenceng.
  const totalBalance = totalWalletBalance(accounts);

  // Total Pengeluaran Bulan Ini (Task 6) — sum of every 'outgoing'
  // transaction in the current calendar month/year, the entry point into
  // MonthlyExpenseView.tsx.
  const monthlyExpenseTotal = (() => {
    const now = new Date();
    return transactions
      .filter(t => {
        if (t.type !== 'outgoing') return false;
        const d = new Date(t.date);
        return d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear();
      })
      .reduce((sum, t) => sum + t.amount, 0);
  })();

  // Calculate trend percentage over the last 30 days
  const getTrendPercentage = () => {
    if (transactions.length === 0) return 0;

    const now = new Date();
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

    const recentTrans = transactions.filter(t => new Date(t.date) >= thirtyDaysAgo);
    
    const recentChange = recentTrans.reduce((sum, t) => {
      const delta = t.type === 'incoming' ? t.amount : -t.amount;
      return sum + delta;
    }, 0);

    const balanceBefore30Days = totalBalance - recentChange;
    if (balanceBefore30Days <= 0) {
      return balanceBefore30Days === 0 && totalBalance > 0 ? 100 : 0;
    }

    return Number(((recentChange / balanceBefore30Days) * 100).toFixed(1));
  };

  const trendPercent = getTrendPercentage();
  const unreadNotifCount = notifications.filter(n => !n.isRead).length;

  const getCategoryIcon = (category: string) => {
    const cat = categories.find(c => c.id === category);
    if (!cat) return <Receipt className="w-5 h-5 text-zinc-400" />;
    const colorHex = getCategoryColorHex(cat.color);
    return <CategoryIcon name={cat.icon} className="w-5 h-5" style={{ color: colorHex }} />;
  };

  const getPocketIconComponent = (iconName: string) => {
    switch (iconName) {
      case 'group': return Users;
      case 'storefront': return Store;
      case 'coffee': return Coffee;
      case 'heart': return Heart;
      case 'sparkles': return Sparkles;
      case 'piggy': return PiggyBank;
      case 'creditcard': return CreditCard;
      case 'coins': return Coins;
      case 'shopping': return ShoppingBag;
      case 'home': return HomeIcon;
      case 'car': return Car;
      case 'plane': return Plane;
      case 'game': return Gamepad2;
      case 'education': return GraduationCap;
      case 'food': return Utensils;
      case 'gift': return Gift;
      case 'briefcase': return Briefcase;
      default: return Wallet;
    }
  };

  const getPocketColorHexAndTextClass = (colorName: string) => {
    switch (colorName) {
      case 'indigo': return { hex: '#3B82F6', textClass: 'text-blue-400' };
      case 'amber': return { hex: '#F59E0B', textClass: 'text-amber-400' };
      case 'rose': return { hex: '#EF4444', textClass: 'text-rose-400' };
      case 'purple': return { hex: '#8B5CF6', textClass: 'text-purple-400' };
      case 'teal': return { hex: '#14B8A6', textClass: 'text-teal-400' };
      case 'orange': return { hex: '#F97316', textClass: 'text-orange-400' };
      case 'cyan': return { hex: '#06B6D4', textClass: 'text-cyan-400' };
      case 'pink': return { hex: '#EC4899', textClass: 'text-pink-400' };
      case 'yellow': return { hex: '#EAB308', textClass: 'text-yellow-400' };
      case 'sky': return { hex: '#0EA5E9', textClass: 'text-sky-400' };
      case 'lime': return { hex: '#84CC16', textClass: 'text-lime-400' };
      default: return { hex: '#10B981', textClass: 'text-emerald-400' };
    }
  };

  const handleTransferSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (transferFromAcc === transferToAcc) {
      alert('Wallet asal dan tujuan harus berbeda');
      return;
    }
    if (transferAmount <= 0) {
      alert('Ketik nominal transfer yang valid');
      return;
    }
    onTransferBetweenWallets(transferFromAcc, transferToAcc, transferAmount, transferNote.trim() || undefined);
    setTransferAmount(0);
    setTransferAmountDisplay('');
    setTransferNote('');
    setTransferModalOpen(false);
  };

  const handleTopUpSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!topUpAccountId) return;
    if (topUpAmount <= 0) {
      alert('Ketik nominal top up yang valid');
      return;
    }
    onTopUpWallet(topUpAccountId, topUpAmount, topUpNote.trim() || undefined);
    setTopUpAmount(0);
    setTopUpAmountDisplay('');
    setTopUpNote('');
    setTopUpModalOpen(false);
  };

  // Task: SETIAP notifikasi (bukan cuma sebagian, dan bukan bar "pengingat
  // aktif" terpisah) bisa diklik dan diarahkan ke asalnya — transaksi
  // (Pencatatan Berhasil, atau hasil "Bayar" Pengingat/Cicilan), Pengingat
  // (alarm reminder biasa), Cicilan/Hutang (alarm reminder yang tertaut
  // Debt), atau Target & Limit (peringatan/pencapaian anggaran).
  const handleNotificationClick = (notif: Notification) => {
    if (!notif.link) return;
    setIsNotifOpen(false);
    if (notif.link.type === 'transaction') {
      const targetId = notif.link.transactionId;
      setSelectedPocketId(null); // pastikan tidak sedang difilter kantong lain
      setHighlightedTransactionId(targetId);
      // Tunggu satu tick render (filter kantong baru saja direset) sebelum scroll.
      requestAnimationFrame(() => {
        document.getElementById(`transaksi-${targetId}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
      setTimeout(() => setHighlightedTransactionId(null), 2500);
    } else if (notif.link.type === 'reminder') {
      onOpenReminderModal();
    } else if (notif.link.type === 'debt') {
      onChangeTab('debts');
    } else if (notif.link.type === 'budget') {
      onOpenBudgetModal();
    } else if (notif.link.type === 'app-update') {
      window.location.reload();
    }
  };

  // Task: daftar lengkap Aksi Cepat — Panduan Pengguna & Bantuan/Dukungan
  // sengaja TIDAK diikutkan (tetap di Profil saja), begitu juga Reset Data/
  // Hapus Akun (aksi destruktif, sengaja tidak dijadikan tombol satu-tap).
  type QuickActionEntry = QuickActionMeta & { onClick: () => void };
  const ALL_ACTIONS: QuickActionEntry[] = useMemo(() => [
    // Task revisi v6.8: "Add Dana" (Top Up Wallet) diganti jadi "Add
    // Transaksi" — fungsinya sama persis dengan tombol "+" mengambang di
    // bottom nav mobile (buka AddTransactionModal / sheet "Catat
    // Pengeluaran"), lewat onOpenAddModal yang sudah di-passing dari
    // App.tsx untuk tombol itu juga. id tetap 'add-dana' supaya urutan
    // Aksi Cepat yang sudah di-custom user tidak berubah posisinya.
    { id: 'add-dana', label: tr('Add Transaksi'), icon: Plus, onClick: onOpenAddModal },
    { id: 'transfer', label: tr('Transfer'), icon: Send, onClick: () => setTransferModalOpen(true) },
    { id: 'target-limit', label: tr('Target & Limit'), icon: Receipt, onClick: onOpenBudgetModal },
    { id: 'pengingat', label: tr('Pengingat'), icon: AlarmClock, onClick: onOpenReminderModal },
    { id: 'kelola-kantong', label: tr('Kelola Kantong'), icon: Sliders, onClick: onOpenPocketManager },
    { id: 'kantong-bersama', label: tr('Kantong Bersama'), icon: Users, onClick: () => onChangeTab('shared-pockets') },
    { id: 'kelola-kategori', label: tr('Kelola Kategori'), icon: Tag, onClick: onOpenCategoryManager },
    { id: 'riwayat-transaksi', label: tr('Riwayat Transaksi'), icon: Receipt, onClick: onOpenHistory },
    { id: 'cicilan-hutang', label: tr('Cicilan/Hutang'), icon: CreditCard, onClick: () => onChangeTab('debts') },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    // Task (revisi, poin 11): appSettings.language ditambahkan ke deps
    // (selain deps lain yang sengaja tetap di-skip via eslint-disable di
    // atas) supaya label ikut update saat toggle bahasa — tanpa ini,
    // useMemo([]) sebelumnya bikin label "beku" di bahasa saat render
    // pertama selamanya, tidak pernah ikut berganti walau appSettings
    // berubah.
  ], [appSettings.language]);

  // Urutan tersimpan (appSettings.quickActionOrder) diikuti; id yang belum
  // pernah tersimpan (aksi baru) ditambahkan di akhir; id tersimpan yang
  // sudah tidak ada lagi (aksi yang dihapus) diabaikan begitu saja.
  const orderedActions = useMemo(() => {
    const savedOrder = appSettings.quickActionOrder;
    if (!savedOrder || savedOrder.length === 0) return ALL_ACTIONS;
    const byId = new Map(ALL_ACTIONS.map(a => [a.id, a]));
    const ordered = savedOrder.map(id => byId.get(id)).filter((a): a is QuickActionEntry => !!a);
    const missing = ALL_ACTIONS.filter(a => !savedOrder.includes(a.id));
    return [...ordered, ...missing];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appSettings.quickActionOrder]);

  const visibleActions = showAllActions ? orderedActions : orderedActions.slice(0, 5);

  const handleSaveQuickActionOrder = (orderedIds: string[]) => {
    onSaveSettings({ ...appSettings, quickActionOrder: orderedIds });
  };

  return (
    <div className="flex flex-col gap-5 relative select-none">
      
      {/* HEADER BAR — Revisi (tampilan desktop): sebelumnya blok avatar/nama
          disembunyikan total di desktop (md:hidden) dan header cuma berisi
          lonceng, rata kanan (md:justify-end). Sekarang avatar+nama tetap
          tampil di kedua ukuran layar, dengan baris tanggal+jam live
          KHUSUS desktop menggantikan caption "Welcome back," (yang tetap
          dipakai di mobile) — plus toggle mode gelap/terang baru di
          sebelah lonceng, khusus desktop juga (mobile masih lewat menu
          Profil seperti biasa). */}
      <header className="flex justify-between items-center w-full bg-transparent z-40 relative pt-1 pb-1 md:pt-0">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-full overflow-hidden border-2 border-white/70 md:border md:border-overlay/10 flex-shrink-0">
            <img
              alt="User Avatar"
              className="w-full h-full object-cover"
              src={userProfile.avatarUrl}
            />
          </div>
          <div>
            <p className="font-label-caps text-[10px] text-white/80 uppercase tracking-widest md:hidden">
              {tr('Welcome back,')}
            </p>
            <p className="text-[11px] text-white/80 md:text-on-surface-variant font-mono-data">
              <span className="md:hidden">{headerDateStringMobile} • {headerTimeString}</span>
              <span className="hidden md:inline">{headerDateString} • {headerTimeString}</span>
            </p>
            <h1 className="font-headline-sm text-white md:text-on-surface text-base font-bold leading-tight">
              {tr('Halo,')} {userProfile.name}
            </h1>
          </div>
        </div>

        <div className="flex items-center gap-2.5">
          {/* TOGGLE MODE GELAP/TERANG — desktop only */}
          <button
            onClick={() => onSaveSettings({ ...appSettings, theme: appSettings.theme === 'light' ? 'dark' : 'light' })}
            title={appSettings.theme === 'light' ? tr('Mode Terang') : tr('Mode Gelap')}
            className="hidden md:flex w-10 h-10 rounded-full bg-surface-variant border border-overlay/10 items-center justify-center text-primary hover:bg-overlay/5 transition-colors"
          >
            {appSettings.theme === 'light' ? <Sun className="w-5 h-5" /> : <Moon className="w-5 h-5" />}
          </button>

          {/* NOTIFICATION BUTTON */}
          <div className="relative">
          <button
            onClick={() => {
              const newOpen = !isNotifOpen;
              setIsNotifOpen(newOpen);
              if (newOpen) {
                onMarkAllNotificationsRead();
              }
            }}
            className="w-10 h-10 rounded-full bg-white/15 text-white md:bg-surface-variant md:text-primary border border-white/25 md:border-overlay/10 flex items-center justify-center hover:bg-white/25 md:hover:bg-overlay/5 transition-colors relative"
          >
            <Bell className="w-5 h-5" />
            {unreadNotifCount > 0 && (
              <span className="absolute top-2 right-2 w-2.5 h-2.5 bg-[#f5871f] rounded-full border border-white/80 animate-pulse" />
            )}
          </button>

          {/* NOTIFICATION PANEL DRAWER */}
          {isNotifOpen && (
            <div className="absolute right-0 mt-3 w-80 glass-card notif-panel-solid rounded-2xl p-4 z-50 border border-overlay/10 shadow-2xl flex flex-col gap-3">
              <div className="flex justify-between items-center border-b border-overlay/5 pb-2">
                <span className="font-label-caps text-xs text-primary uppercase">{tr('Notifikasi')}</span>
                <span className="text-[10px] text-on-surface-variant font-mono-data">{unreadNotifCount} {tr('baru')}</span>
              </div>
              <PushNotificationToggle />
              <div className="flex flex-col gap-2 max-h-60 overflow-y-auto no-scrollbar">
                {notifications.length === 0 ? (
                  <p className="text-xs text-on-surface-variant/40 py-4 text-center">{tr('Tidak ada notifikasi baru')}</p>
                ) : (
                  notifications.map(notif => (
                    <div
                      key={notif.id}
                      onClick={() => handleNotificationClick(notif)}
                      className={`p-2.5 rounded-lg text-xs flex flex-col gap-1 ${notif.type === 'warning' ? 'notif-warning-solid border-l-2' : 'bg-primary/5 border-l-2 border-l-primary'} ${notif.link ? 'cursor-pointer hover:opacity-90 transition-opacity' : ''}`}
                    >
                      <div className="flex justify-between items-center">
                        <span className={`font-bold flex items-center gap-1 ${notif.type === 'warning' ? 'notif-warning-text' : 'text-on-surface'}`}>
                          {notif.type === 'warning' && <AlertTriangle className={`w-3.5 h-3.5 ${notif.type === 'warning' ? 'notif-warning-text' : 'text-amber-500'}`} />}
                          {notif.title}
                        </span>
                        <span className={`text-[9px] ${notif.type === 'warning' ? 'notif-warning-text opacity-70' : 'text-on-surface-variant/50'}`}>{notif.time}</span>
                      </div>
                      <p className={`text-[11px] leading-relaxed ${notif.type === 'warning' ? 'notif-warning-text opacity-90' : 'text-on-surface-variant'}`}>{notif.message}</p>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}
          </div>
        </div>
      </header>

      {/* ROW 1 — full width (Task: kartu saldo/pengeluaran/kantong/tombol
          aksi cepat melebar sampai ujung kanan, tidak lagi terkurung di
          kolom kiri sempit berdampingan dengan Aktivitas Terakhir). Target &
          Limit + Aktivitas Terakhir pindah jadi baris terpisah DI BAWAH,
          lihat grid ROW 2 setelah section ini ditutup. */}
      <div className="flex flex-col gap-6 w-full min-w-0">

          {/* Hero Section: Total Balance */}
          <section className="glass-card rounded-3xl p-card_padding glow-primary relative overflow-hidden flex flex-col gap-2">
            <div className="absolute -top-10 -right-10 w-32 h-32 bg-primary/10 rounded-full blur-3xl pointer-events-none" />
            <div className="flex items-center justify-between gap-3">
              <p className="font-label-caps text-on-surface-variant uppercase flex items-center gap-[12px]">
                <Wallet className="w-5 h-5 text-primary" />
                {tr("Total Saldo Seluruhnya")}
              </p>
              <button
                type="button"
                onClick={toggleHideBalance}
                aria-label={hideBalance ? tr('Tampilkan saldo') : tr('Sembunyikan saldo')}
                title={hideBalance ? tr('Tampilkan saldo') : tr('Sembunyikan saldo')}
                className="relative z-10 w-9 h-9 -mr-1 rounded-full flex items-center justify-center text-on-surface-variant hover:bg-white/15 active:scale-90 transition-all"
              >
                {hideBalance ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
              </button>
            </div>
            <h2 className="font-display-lg text-primary tracking-tight glow-text-primary text-2xl font-bold">
              {showRupiah(totalBalance)}
            </h2>
            <div className="flex items-center gap-2 mt-1">
              {trendPercent > 0 && (
                <span className="px-2 py-0.5 bg-primary/10 text-primary rounded font-mono-data text-xs flex items-center gap-1 border border-primary/20">
                  <TrendingUp className="w-3 h-3" /> +{trendPercent}%
                </span>
              )}
              {trendPercent < 0 && (
                <span className="px-2 py-0.5 bg-rose-500/10 text-rose-400 rounded font-mono-data text-xs flex items-center gap-1 border border-rose-500/20">
                  <TrendingDown className="w-3 h-3" /> {trendPercent}%
                </span>
              )}
              {trendPercent === 0 && (
                <span className="px-2 py-0.5 bg-overlay/5 text-on-surface-variant rounded font-mono-data text-xs flex items-center gap-1 border border-overlay/10">
                  0.0%
                </span>
              )}
              <span className="text-on-surface-variant text-xs">{tr("dari bulan lalu")}</span>
            </div>
          </section>

          {/* Total Pengeluaran Bulan Ini — entry point ke drill-down bulanan (Task 6) */}
          <button
            onClick={onOpenMonthlyDetail}
            className="glass-card rounded-2xl p-4 flex items-center justify-between gap-3 text-left hover:bg-overlay/5 transition-all border border-overlay/5 group"
          >
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-10 h-10 rounded-full bg-rose-500/10 border border-rose-500/20 flex items-center justify-center shrink-0">
                <TrendingDown className="w-4 h-4 text-rose-400" />
              </div>
              <div className="min-w-0">
                <p className="text-[10px] font-label-caps text-on-surface-variant uppercase tracking-wider">{tr("Total Pengeluaran Bulan Ini")}</p>
                <p className="font-mono-data text-on-surface font-bold text-base truncate">{formatRupiah(monthlyExpenseTotal)}</p>
              </div>
            </div>
            <span className="flex items-center gap-0.5 text-[11px] text-primary font-label-caps shrink-0 group-hover:underline">
              {tr("Lihat Detail")} <ChevronRight className="w-3.5 h-3.5" />
            </span>
          </button>

          {/* Sub Pockets Carousel */}
          <div
            {...pocketScrollHandlers}
            className="w-full overflow-x-auto pb-2 pt-1 flex gap-3 no-scrollbar scroll-smooth snap-x cursor-grab active:cursor-grabbing"
          >
            {pockets.map(p => {
              const IconComponent = getPocketIconComponent(p.icon);
              const { hex: colorHex, textClass: colorTextClass } = getPocketColorHexAndTextClass(p.color);
              const isSelected = selectedPocketId === p.id;
              
              let activeRingClass = 'ring-2 ring-offset-2 ring-offset-[#0B111E] ring-[#10B981]';
              if (p.color === 'indigo') activeRingClass = 'ring-2 ring-offset-2 ring-offset-[#0B111E] ring-[#3B82F6]';
              else if (p.color === 'amber') activeRingClass = 'ring-2 ring-offset-2 ring-offset-[#0B111E] ring-[#F59E0B]';
              else if (p.color === 'rose') activeRingClass = 'ring-2 ring-offset-2 ring-offset-[#0B111E] ring-[#EF4444]';
              else if (p.color === 'purple') activeRingClass = 'ring-2 ring-offset-2 ring-offset-[#0B111E] ring-[#8B5CF6]';
              else if (p.color === 'teal') activeRingClass = 'ring-2 ring-offset-2 ring-offset-[#0B111E] ring-[#14B8A6]';
              else if (p.color === 'orange') activeRingClass = 'ring-2 ring-offset-2 ring-offset-[#0B111E] ring-[#F97316]';
              else if (p.color === 'cyan') activeRingClass = 'ring-2 ring-offset-2 ring-offset-[#0B111E] ring-[#06B6D4]';
              else if (p.color === 'pink') activeRingClass = 'ring-2 ring-offset-2 ring-offset-[#0B111E] ring-[#EC4899]';
              else if (p.color === 'yellow') activeRingClass = 'ring-2 ring-offset-2 ring-offset-[#0B111E] ring-[#EAB308]';
              else if (p.color === 'sky') activeRingClass = 'ring-2 ring-offset-2 ring-offset-[#0B111E] ring-[#0EA5E9]';
              else if (p.color === 'lime') activeRingClass = 'ring-2 ring-offset-2 ring-offset-[#0B111E] ring-[#84CC16]';

              return (
                <div 
                  key={p.id} 
                  onClick={() => setSelectedPocketId(isSelected ? null : p.id)}
                  className={`glass-card pocket-color-card rounded-xl p-3.5 flex flex-col gap-0.5 border-l-2 shrink-0 w-[155px] sm:w-[175px] relative snap-start hover:bg-overlay/5 cursor-pointer transition-all duration-200 select-none ${isSelected ? activeRingClass : 'border-overlay/5'}`}
                  style={{ borderLeftColor: colorHex, ['--pocket-color' as any]: colorHex }}
                >
                  <div className="absolute top-3.5 right-3.5" style={{ color: colorHex + 'd1' }}>
                    {p.logoUrl ? <img src={p.logoUrl} alt="" className="w-4 h-4 rounded-full object-cover" /> : <IconComponent className="w-4 h-4" />}
                  </div>
                  <p className={`text-[10px] font-bold uppercase tracking-wider truncate pr-6 ${colorTextClass}`}>
                    {p.name}
                  </p>
                  <p className="text-md font-bold text-on-surface font-mono mt-0.5">{showRupiah(p.balance)}</p>
                  <span className="text-[9px] text-on-surface-variant/50 italic truncate mt-0.5 block">{p.tag}</span>
                </div>
              );
            })}

            {/* Pocket Sharing (v11): pockets shared TO me by others, same
                card style, tagged "milik {owner}" so it's never ambiguous
                whose data this is — same carousel, same click-to-filter
                activity behavior as my own pockets above. */}
            {sharedPockets.map(sp => {
              const p = sp.pocket;
              const IconComponent = getPocketIconComponent(p.icon);
              const { hex: colorHex, textClass: colorTextClass } = getPocketColorHexAndTextClass(p.color);
              // Selected/keyed by shareId (globally unique), NOT p.id — the
              // raw pocket_id could collide with one of my own pocket ids
              // (e.g. mockData.ts's default "bisnis"/"pribadi" ids).
              const isSelected = selectedPocketId === sp.shareId;
              return (
                <div
                  key={sp.shareId}
                  onClick={() => setSelectedPocketId(isSelected ? null : sp.shareId)}
                  className={`glass-card pocket-color-card rounded-xl p-3.5 flex flex-col gap-0.5 border-l-2 shrink-0 w-[155px] sm:w-[175px] relative snap-start hover:bg-overlay/5 cursor-pointer transition-all duration-200 select-none ${isSelected ? 'ring-2 ring-offset-2 ring-offset-[#0B111E] ring-indigo-400' : 'border-overlay/5'}`}
                  style={{ borderLeftColor: colorHex, ['--pocket-color' as any]: colorHex }}
                >
                  <div className="absolute top-3.5 right-3.5" style={{ color: colorHex + 'd1' }}>
                    {p.logoUrl ? <img src={p.logoUrl} alt="" className="w-4 h-4 rounded-full object-cover" /> : <IconComponent className="w-4 h-4" />}
                  </div>
                  <p className={`text-[10px] font-bold uppercase tracking-wider truncate pr-6 ${colorTextClass}`}>
                    {p.name}
                  </p>
                  <p className="text-md font-bold text-on-surface font-mono mt-0.5">{showRupiah(p.balance)}</p>
                  <span className="text-[9px] text-indigo-300/70 truncate mt-0.5 block">Milik {sp.ownerName || 'orang lain'}</span>
                </div>
              );
            })}
          </div>

          {/* Aksi Cepat — Task: dipadatkan jadi 5 kolom, cuma 5 teratas
              tampil (sisanya di balik "Lihat Semua"), urutan diatur lewat
              QuickActionOrderModal (drag & drop / panah). Fitur-fitur yang
              sebelumnya cuma ada di menu Profil/Pengaturan ikut masuk sini
              — kecuali Panduan Pengguna & Bantuan/Dukungan (tetap di Profil
              saja) dan aksi destruktif (Reset Data/Hapus Akun). */}
          <section className="py-2">
            <div className="flex justify-between items-center mb-2.5">
              <span className="font-label-caps text-[10px] text-on-surface-variant/60 uppercase tracking-wider">{tr('Aksi Cepat')}</span>
              <button
                onClick={() => setIsOrderModalOpen(true)}
                className="flex items-center gap-1 text-[10px] text-on-surface-variant/60 hover:text-primary transition-colors"
                title="Atur urutan Aksi Cepat"
              >
                <Settings2 className="w-3 h-3" /> {tr('Atur')}
              </button>
            </div>
            <div className="grid grid-cols-5 gap-1.5 w-full">
              {visibleActions.map((action) => {
                const Icon = action.icon;
                return (
                  <button
                    key={action.id}
                    onClick={action.onClick}
                    className="flex flex-col items-center gap-1.5 group w-full"
                  >
                    {/* Revisi: warna tombol Aksi Cepat disamakan dengan kartu
                        Total Saldo (.glow-primary, sekarang #5bffb9 —
                        hardcoded, sama persis di dark & light mode, lihat
                        index.css), ikon jadi hitam #0e141f menggantikan
                        bg-surface-variant + text-primary sebelumnya. */}
                    <div className="quick-tile group-hover:opacity-90 group-active:scale-95 transition-all">
                      <Icon className="w-5 h-5" />
                    </div>
                    <span className="font-label-caps text-on-surface-variant text-center text-[9px] leading-tight">{action.label}</span>
                  </button>
                );
              })}
            </div>
            {orderedActions.length > 5 && (
              <button
                onClick={() => setShowAllActions(v => !v)}
                className="w-full text-center text-[11px] text-primary hover:underline mt-3"
              >
                {showAllActions ? tr('Sembunyikan') : `${tr('Lihat Semua')} (${orderedActions.length})`}
              </button>
            )}
          </section>

      </div>

      {/* Revisi: ROW 1.5 — kartu Paylater/Kartu Kredit (kiri) + Pengingat
          Terdekat (kanan), DI ATAS Target & Limit. Masing-masing render
          sendiri-sendiri (bisa satu, bisa dua-duanya, bisa tidak sama
          sekali kalau tidak ada data) — baris ini sendiri hilang total
          kalau keduanya kosong. */}
      {(paylaterAccounts.length > 0 || nearestPayable) && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start w-full min-w-0">
          {paylaterAccounts.length > 0 && (
            <section className="flex flex-col gap-3">
              <div className="flex justify-between items-center border-b border-overlay/5 pb-2">
                <h3 className="font-headline-sm text-lg text-on-surface flex items-center gap-1.5">
                  <CreditCard className="w-4 h-4 text-primary" /> {tr('Paylater & Kartu Kredit')}
                </h3>
                <button
                  onClick={() => onChangeTab('wallet')}
                  className="font-label-caps text-xs text-primary hover:opacity-80 transition-opacity shrink-0"
                >
                  {tr('Lihat Semua')}
                </button>
              </div>
              <div className="flex flex-col gap-2.5">
                {paylaterAccounts.map((acc) => {
                  const limit = acc.limit || 0;
                  const outstanding = acc.balance || 0;
                  const percentage = limit > 0 ? Math.min(100, Math.max(0, (outstanding / limit) * 100)) : 0;
                  return (
                    <button
                      key={acc.id}
                      onClick={() => onChangeTab('wallet')}
                      className="glass-card rounded-2xl p-3.5 flex flex-col gap-2 border border-overlay/5 hover:bg-overlay/5 transition-all text-left"
                    >
                      <div className="flex justify-between items-center gap-2">
                        <span className="text-xs font-semibold text-on-surface truncate flex items-center gap-2">
                          {acc.logoUrl ? (
                            <img src={acc.logoUrl} alt="" className="w-5 h-5 rounded-full object-cover shrink-0" />
                          ) : (
                            <CreditCard className="w-4 h-4 text-primary shrink-0" />
                          )}
                          {acc.name}
                        </span>
                        <span className="text-[10px] font-mono-data text-on-surface-variant shrink-0">
                          {formatRupiah(outstanding, false)} / {formatRupiah(limit, false)}
                        </span>
                      </div>
                      <div className="w-full h-1.5 bg-overlay/5 rounded-full overflow-hidden">
                        <div
                          className={`h-full rounded-full transition-all duration-500 ${percentage >= 90 ? 'bg-rose-500' : percentage >= 70 ? 'bg-amber-500' : 'bg-primary'}`}
                          style={{ width: `${percentage}%` }}
                        />
                      </div>
                      <span className="text-[10px] text-on-surface-variant/70">
                        {Math.round(percentage)}% {tr('dari limit')}
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          {nearestPayable && (
            <section className="flex flex-col gap-3">
              <div className="flex justify-between items-center border-b border-overlay/5 pb-2">
                <h3 className="font-headline-sm text-lg text-on-surface flex items-center gap-1.5">
                  <AlarmClock className="w-4 h-4 text-primary" /> {tr('Pengingat Terdekat')}
                </h3>
              </div>
              <div className="glass-card rounded-2xl p-3.5 flex flex-col gap-2.5 border border-overlay/5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-on-surface truncate">{nearestPayable.reminder.title}</span>
                  <span className="font-mono-data text-sm text-primary shrink-0">{formatRupiah(nearestPayable.amount, false)}</span>
                </div>
                <span className="text-[11px] text-on-surface-variant/70">
                  {nearestPayable.daysUntil < 0
                    ? tr('Terlewat')
                    : nearestPayable.daysUntil === 0
                    ? tr('Jatuh tempo hari ini')
                    : `${nearestPayable.daysUntil} ${tr('hari')} ${tr('lagi')}`}
                </span>
                <button
                  type="button"
                  onClick={() => setPayingNearest(true)}
                  className="h-9 w-full rounded-lg bg-primary text-on-primary text-xs font-bold flex items-center justify-center gap-1.5 hover:opacity-90 active:scale-[0.98] transition-all"
                >
                  <CheckCircle2 className="w-4 h-4" /> {tr('Bayar')}
                </button>
              </div>
            </section>
          )}
        </div>
      )}

      {/* ROW 2 — Target & Limit (kiri) + Aktivitas Terakhir (kanan), di
          BAWAH Row 1 (Task 2). */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start w-full min-w-0">

        {/* LEFT COLUMN: Target & Limit */}
        <div className="lg:col-span-7 flex flex-col gap-6 w-full min-w-0">

          {/* Ringkasan Target & Limit aktif — biar user langsung tahu progresnya
              tanpa buka modal Target & Limit. Pakai budget.spent/sisaPercent
              yang sudah di-maintain live di App.tsx setiap transaksi berubah,
              bukan dihitung ulang di sini. */}
          {budgets.length > 0 && (
            <section className="flex flex-col gap-3">
              <div className="flex justify-between items-center border-b border-overlay/5 pb-2">
                <h3 className="font-headline-sm text-lg text-on-surface flex items-center gap-1.5">
                  <Target className="w-4 h-4 text-primary" /> {tr('Target & Limit')}
                </h3>
                <button
                  onClick={onOpenBudgetModal}
                  className="font-label-caps text-xs text-primary hover:opacity-80 transition-opacity shrink-0"
                >
                  {tr('Lihat Semua')}
                </button>
              </div>

              <div className="flex flex-col gap-2.5">
                {budgets.slice(0, 3).map((budget) => {
                  const percentage = budget.limit > 0 ? Math.min(100, Math.max(0, (budget.spent / budget.limit) * 100)) : 0;
                  const isOver = budget.type === 'expense_limit' && budget.spent >= budget.limit;
                  const isDone = budget.type === 'target_funding' && budget.spent >= budget.limit;
                  const barColor = budget.type === 'expense_limit'
                    ? (isOver ? 'bg-rose-500' : percentage >= 70 ? 'bg-amber-500' : 'bg-emerald-400')
                    : (isDone ? 'bg-blue-500' : 'bg-sky-400');

                  return (
                    <button
                      key={budget.id}
                      onClick={onOpenBudgetModal}
                      className="glass-card rounded-2xl p-3.5 flex flex-col gap-2 border border-overlay/5 hover:bg-overlay/5 transition-all text-left"
                    >
                      <div className="flex justify-between items-center gap-2">
                        <span className="text-xs font-semibold text-on-surface truncate">{budget.title}</span>
                        <span className="text-[10px] font-mono-data text-on-surface-variant shrink-0">
                          {formatRupiah(budget.spent, false)} / {formatRupiah(budget.limit, false)}
                        </span>
                      </div>
                      <div className="w-full h-1.5 bg-overlay/5 rounded-full overflow-hidden">
                        <div className={`h-full rounded-full transition-all duration-500 ${barColor}`} style={{ width: `${percentage}%` }} />
                      </div>
                      <span className="text-[10px] text-on-surface-variant/70">
                        {budget.type === 'expense_limit'
                          ? (isOver ? tr('Sudah melebihi limit') : `${tr('Sisa')} ${budget.sisaPercent}% ${tr('dari limit')}`)
                          : (isDone ? tr('Target tercapai 🎉') : `${tr('Terkumpul')} ${Math.round(percentage)}% ${tr('dari target')}`)}
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
          )}

        </div>

        {/* RIGHT COLUMN: Recent Transactions */}
        <div className="lg:col-span-5 flex flex-col gap-6 w-full min-w-0">
          <section className="flex flex-col gap-3">
            <div className="flex justify-between items-center border-b border-overlay/5 pb-2">
              <div className="flex items-center gap-2 max-w-[70%]">
                <h3 className="font-headline-sm text-lg text-on-surface truncate">
                  {selectedPocketId ? tr('Aktivitas Kantong') : tr('Aktivitas Terakhir')}
                </h3>
                {selectedPocketId && (
                  <button
                    onClick={() => setSelectedPocketId(null)}
                    className="px-2 py-0.5 bg-primary/10 border border-primary/20 text-primary text-[10.5px] rounded-full flex items-center gap-1 hover:bg-primary/20 transition-all font-semibold font-sans active:scale-95 shrink-0"
                    title="Hapus filter"
                  >
                    <span className="truncate max-w-[80px]">
                      {pockets.find(p => p.id === selectedPocketId)?.name
                        || sharedPockets.find(sp => sp.shareId === selectedPocketId)?.pocket.name}
                    </span>
                    <X className="w-3 h-3 text-primary shrink-0" />
                  </button>
                )}
              </div>
              <button 
                onClick={onOpenHistory}
                className="font-label-caps text-xs text-primary hover:opacity-80 transition-opacity shrink-0"
              >
                {tr('Lihat Semua')}
              </button>
            </div>

            {/* Revisi: Aktivitas Terakhir sekarang menampilkan SEMUA transaksi
                BULAN INI (bukan cuma 5 teratas / bukan lagi tanpa batas
                tanggal), dalam satu kotak scroll tetap (mobile MAUPUN
                desktop) — sebelumnya desktop tanpa batas tinggi/tanggal
                (bisa memanjangkan halaman tak terhingga) sementara mobile
                dibatasi 5 teratas lintas-bulan. */}
            <div className="flex flex-col gap-3 select-none max-h-[480px] overflow-y-auto no-scrollbar">
              {(() => {
                // Pocket Sharing (v11): pockets shared to me behave like any
                // other pocket in this feed — their transactions are folded
                // in here too, not just my own.
                const now = new Date();
                const thisMonthTransactions = combinedTransactions.filter(t => {
                  const d = new Date(t.date);
                  return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
                });
                // Filter by the collision-safe key (own pocket's raw id, or
                // a shared pocket's shareId) — see txDisplayContext above,
                // NOT the raw t.pocketId directly.
                const filteredTrans = selectedPocketId
                  ? thisMonthTransactions.filter(t => txDisplayContext.get(t.id)?.filterKey === selectedPocketId)
                  : thisMonthTransactions;
                const displayedTrans = filteredTrans;

                if (filteredTrans.length === 0) {
                  return (
                    <div className="text-center py-12 text-on-surface-variant/40 flex flex-col items-center gap-2">
                      <Receipt className="w-10 h-10 text-on-surface-variant/30" />
                      <p className="text-xs">Tidak ada riwayat transaksi di kantong ini</p>
                    </div>
                  );
                }

                return displayedTrans.map(t => {
                  const sign = t.type === 'incoming' ? '+' : '-';
                  const isExpense = t.type === 'outgoing';
                  const pocket = txDisplayContext.get(t.id)?.pocket;
                  const pocketLabel = pocket ? pocket.name : 'Kantong Lainnya';
                  // Revisi: nominal transaksi "Masuk" (incoming) sekarang biru
                  // (text-secondary — token biru yang sudah ada), bukan hijau
                  // text-primary lagi; "Keluar" tetap text-danger.
                  const catColorClass = isExpense ? 'text-danger' : 'text-secondary';

                  return (
                    <div
                      key={t.id}
                      id={`transaksi-${t.id}`}
                      onClick={() => onEditTransactionSelect(t)}
                      className={`glass-card rounded-2xl p-3 flex justify-between items-center hover:bg-overlay/5 transition-all group relative cursor-pointer border ${highlightedTransactionId === t.id ? 'border-primary ring-2 ring-primary/40' : 'border-overlay/5'}`}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
                        <div className="w-10 h-10 rounded-full bg-overlay/10 flex items-center justify-center text-on-surface-variant group-hover:scale-105 transition-transform shrink-0">
                          {getCategoryIcon(t.category)}
                        </div>
                        <div>
                          <p className="font-body-md text-on-surface font-medium">{t.title}</p>
                          <p className="text-[11px] text-on-surface-variant">
                            {pocketLabel} • <span className="font-mono-data text-[10px]">{formatDate(t.date)}</span>
                          </p>
                        </div>
                      </div>

                      <div className="flex items-center gap-3">
                        <span className={`font-mono-data font-bold ${catColorClass}`}>
                          {sign}{formatRupiah(t.amount, false)}
                        </span>
                        <button 
                          onClick={(e) => {
                            e.stopPropagation();
                            if ((window as any).hapusDataPermanen) {
                              (window as any).hapusDataPermanen('Daftar_Transaksi', t.id, `transaksi-${t.id}`);
                            } else {
                              if (confirm(`Apakah Anda yakin ingin menghapus transaksi "${t.title}"?`)) {
                                onDeleteTransaction(t.id);
                              }
                            }
                          }}
                          className="p-1 text-on-surface-variant/50 hover:text-danger transition-all"
                          title="Hapus transaksi"
                        >
                          <Trash2 className="w-[18px] h-[18px]" />
                        </button>
                      </div>
                    </div>
                  );
                });
              })()}
            </div>
          </section>
        </div>

      </div>

      {/* TRANSFER ANTAR WALLET MODAL DIALOG */}
      {transferModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-6">
          <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={() => setTransferModalOpen(false)} />
          <div className="relative glass-card rounded-3xl p-card_padding w-full max-w-sm border border-overlay/10 z-10">
            <h3 className="font-headline-sm text-on-surface mb-4 flex items-center gap-2">
              <Send className="w-5 h-5 text-primary" />
              {tr('Transfer Antar Wallet')}
            </h3>

            <form onSubmit={handleTransferSubmit} className="flex flex-col gap-4">
              <div className="flex justify-between items-center gap-2">
                <div className="flex flex-col gap-1 w-full">
                  <label className="text-[10px] font-label-caps text-on-surface-variant uppercase">{tr('Dari')}</label>
                  <select
                    value={transferFromAcc}
                    onChange={(e) => setTransferFromAcc(e.target.value)}
                    className="h-10 bg-body-bg rounded-lg text-xs text-on-surface border border-overlay/10 focus:outline-none focus:border-primary px-2"
                  >
                    {accounts.map(a => (
                      <option key={a.id} value={a.id}>{a.name}</option>
                    ))}
                  </select>
                </div>

                <span className="text-on-surface-variant/35 mt-4">➔</span>

                <div className="flex flex-col gap-1 w-full">
                  <label className="text-[10px] font-label-caps text-on-surface-variant uppercase">{tr('Ke')}</label>
                  <select
                    value={transferToAcc}
                    onChange={(e) => setTransferToAcc(e.target.value)}
                    className="h-10 bg-body-bg rounded-lg text-xs text-on-surface border border-overlay/10 focus:outline-none focus:border-primary px-2"
                  >
                    {accounts.filter(a => a.id !== transferFromAcc).map(a => (
                      <option key={a.id} value={a.id}>{a.name}</option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <label className="text-xs font-label-caps text-on-surface-variant uppercase">{tr('Nominal Transfer')}</label>
                <div className="relative flex items-center">
                  <span className="absolute left-3.5 font-bold text-primary font-mono-data text-xs">Rp</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    placeholder="0"
                    required
                    value={transferAmountDisplay}
                    onChange={(e) => {
                      const raw = e.target.value.replace(/\D/g, '');
                      setTransferAmount(raw ? Number(raw) : 0);
                      setTransferAmountDisplay(raw ? new Intl.NumberFormat('id-ID').format(Number(raw)) : '');
                    }}
                    className="h-10 bg-surface rounded-lg w-full text-xs text-on-surface border border-overlay/10 focus:outline-none focus:border-primary pl-9 pr-2 font-mono-data"
                  />
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <label className="text-xs font-label-caps text-on-surface-variant uppercase">{tr('Catatan (Opsional)')}</label>
                <input
                  type="text"
                  placeholder={tr('Contoh: Isi ulang GoPay')}
                  value={transferNote}
                  onChange={(e) => setTransferNote(e.target.value)}
                  className="h-10 bg-surface rounded-lg w-full text-xs text-on-surface border border-overlay/10 focus:outline-none focus:border-primary px-3"
                />
              </div>

              <div className="flex gap-2.5 mt-2">
                <button
                  type="button"
                  onClick={() => setTransferModalOpen(false)}
                  className="w-full h-10 rounded-lg text-xs font-label-caps bg-overlay/5 border border-overlay/10 text-on-surface-variant hover:text-on-surface"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  className="w-full h-10 rounded-lg text-xs font-label-caps bg-primary text-on-primary font-bold shadow-[0_2px_10px_rgba(10,92,168,0.2)]"
                >
                  Transfer
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* TOP UP WALLET MODAL DIALOG */}
      {topUpModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-6">
          <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={() => setTopUpModalOpen(false)} />
          <div className="relative glass-card rounded-3xl p-card_padding w-full max-w-sm border border-overlay/10 z-10">
            <h3 className="font-headline-sm text-on-surface mb-4 flex items-center gap-2">
              <PiggyBank className="w-5 h-5 text-primary" />
              {tr('Top Up Wallet')}
            </h3>

            <form onSubmit={handleTopUpSubmit} className="flex flex-col gap-4">
              <div className="flex flex-col gap-1">
                <label className="text-[10px] font-label-caps text-on-surface-variant uppercase">{tr('Wallet Tujuan')}</label>
                <select
                  value={topUpAccountId}
                  onChange={(e) => setTopUpAccountId(e.target.value)}
                  className="h-10 bg-body-bg rounded-lg text-xs text-on-surface border border-overlay/10 focus:outline-none focus:border-primary px-2"
                >
                  {accounts.map(a => (
                    <option key={a.id} value={a.id}>{a.name}</option>
                  ))}
                </select>
              </div>

              <div className="flex flex-col gap-1.5">
                <label className="text-xs font-label-caps text-on-surface-variant uppercase">{tr('Nominal Top Up')}</label>
                <div className="relative flex items-center">
                  <span className="absolute left-3.5 font-bold text-primary font-mono-data text-xs">Rp</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    placeholder="0"
                    required
                    value={topUpAmountDisplay}
                    onChange={(e) => {
                      const raw = e.target.value.replace(/\D/g, '');
                      setTopUpAmount(raw ? Number(raw) : 0);
                      setTopUpAmountDisplay(raw ? new Intl.NumberFormat('id-ID').format(Number(raw)) : '');
                    }}
                    className="h-10 bg-surface rounded-lg w-full text-xs text-on-surface border border-overlay/10 focus:outline-none focus:border-primary pl-9 pr-2 font-mono-data"
                  />
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <label className="text-xs font-label-caps text-on-surface-variant uppercase">{tr('Catatan (Opsional)')}</label>
                <input
                  type="text"
                  placeholder={tr('Contoh: Setor tunai dari ATM')}
                  value={topUpNote}
                  onChange={(e) => setTopUpNote(e.target.value)}
                  className="h-10 bg-surface rounded-lg w-full text-xs text-on-surface border border-overlay/10 focus:outline-none focus:border-primary px-3"
                />
              </div>

              <div className="flex gap-2.5 mt-2">
                <button
                  type="button"
                  onClick={() => setTopUpModalOpen(false)}
                  className="w-full h-10 rounded-lg text-xs font-label-caps bg-overlay/5 border border-overlay/10 text-on-surface-variant hover:text-on-surface"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  className="w-full h-10 rounded-lg text-xs font-label-caps bg-primary text-on-primary font-bold shadow-[0_2px_10px_rgba(10,92,168,0.2)]"
                >
                  Top Up
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <QuickActionOrderModal
        isOpen={isOrderModalOpen}
        onClose={() => setIsOrderModalOpen(false)}
        actions={orderedActions}
        onSave={handleSaveQuickActionOrder}
      />

      {/* Revisi: popup konfirmasi bayar dari kartu "Pengingat Terdekat" —
          routing ke onMarkDebtPaid kalau reminder terdekat itu ternyata
          terhubung ke sebuah Debt, kalau tidak ya onMarkReminderPaid biasa. */}
      {payingNearest && nearestPayable && (
        <PaymentConfirmModal
          title={nearestPayable.reminder.title}
          amount={nearestPayable.amount}
          pockets={pockets}
          accounts={accounts}
          categories={categories}
          defaultPocketId={(nearestPayable.debt || nearestPayable.reminder).pocketId}
          defaultAccountId={(nearestPayable.debt || nearestPayable.reminder).accountId}
          defaultCategory={(nearestPayable.debt || nearestPayable.reminder).category}
          onConfirm={(pId, aId, cat) => {
            if (nearestPayable.debt) {
              onMarkDebtPaid(nearestPayable.debt.id, pId, aId, cat);
            } else {
              onMarkReminderPaid(nearestPayable.reminder.id, pId, aId, cat);
            }
            setPayingNearest(false);
          }}
          onClose={() => setPayingNearest(false)}
        />
      )}
    </div>
  );
}