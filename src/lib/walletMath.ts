import type { Account } from '../types';

// Aturan dasar saldo (harus selalu benar):
//   untuk tiap wallet normal:  jumlah semua alokasi kantong == saldo wallet
//   saldo kantong            == jumlah alokasi kantong itu di semua wallet NORMAL
// Wallet Paylater/Kartu Kredit tidak punya alokasi dan tidak ikut total.

export type Allocations = Record<string, number>;

/**
 * Ambil `amount` dari alokasi sebuah wallet: kantong `preferredPocketId` dulu,
 * sisanya dari kantong lain (yang terbesar dulu). Tidak pernah memotong lebih
 * dari yang ada, dan mengembalikan rincian per kantong supaya wallet tujuan
 * (mis. pada transfer) bisa menerima di kantong yang sama.
 */
export function drainAllocations(alloc: Allocations, amount: number, preferredPocketId: string) {
  const next: Allocations = { ...alloc };
  const taken: Allocations = {};
  let remaining = Math.max(0, amount);

  const take = (id: string) => {
    if (remaining <= 0) return;
    const have = next[id] || 0;
    const t = Math.min(have, remaining);
    if (t > 0) {
      next[id] = have - t;
      taken[id] = (taken[id] || 0) + t;
      remaining -= t;
    }
  };

  take(preferredPocketId);
  Object.keys(next)
    .filter(k => k !== preferredPocketId)
    .sort((a, b) => (next[b] || 0) - (next[a] || 0))
    .forEach(take);

  return { next, taken, shortfall: remaining };
}

/**
 * Geser saldo wallet DAN alokasi satu kantong sebesar `delta` (boleh negatif),
 * tanpa pembatas 0. Hasil sementara boleh minus; panggil findNegative sesudah
 * semua perubahan diterapkan supaya perubahan yang tidak valid ditolak (bukan
 * diam-diam dipotong sehingga saldo dan alokasi saling berbeda).
 */
export function shiftWallet(accounts: Account[], accountId: string, pocketId: string, delta: number): Account[] {
  return accounts.map(a => {
    if (a.id !== accountId) return a;
    const alloc = a.allocations || {};
    return {
      ...a,
      balance: a.balance + delta,
      allocations: { ...alloc, [pocketId]: (alloc[pocketId] || 0) + delta },
    };
  });
}

/** 'balance' / 'pocket' kalau wallet itu (atau alokasi kantongnya) jadi minus, selain itu null. */
export function findNegative(accounts: Account[], accountId: string, pocketId: string): 'balance' | 'pocket' | null {
  const a = accounts.find(x => x.id === accountId);
  if (!a) return null;
  if (a.balance < 0) return 'balance';
  if (((a.allocations || {})[pocketId] || 0) < 0) return 'pocket';
  return null;
}

/** Total saldo seluruh wallet normal (tanpa Paylater) — angka "Total Saldo" di dashboard. */
export function totalWalletBalance(accounts: Account[]): number {
  return accounts.reduce((sum, a) => sum + (a.type === 'paylater' ? 0 : a.balance), 0);
}
