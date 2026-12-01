import express from "express";
import path from "path";
import fs from "fs";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI } from "@google/genai";
import dotenv from "dotenv";
import { Pool } from "pg";
import cookieParser from "cookie-parser";
import crypto from "crypto";
import { OAuth2Client } from "google-auth-library";
import { sendEmail } from "./lib/email";
import { sendMetaCapiEvent } from "./lib/metaCapi";
import { PRODUCT_PRICE_IDR } from "./lib/constants";
import { parseUserAgent } from "./lib/userAgent";
import { createCheckoutPayment, verifyDokuNotificationSignature } from "./lib/doku";
import { isPushConfigured, sendPushToSubscriptions } from "./lib/push";
import { APP_VERSION } from "./src/version";

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT) || 3000;

// `verify` captures the exact raw request bytes into req.rawBody for every
// JSON request — needed by the Doku webhook (POST /api/payment/doku/notification)
// to recompute its signature digest, since Doku's digest is sensitive to the
// exact bytes received (re-serializing req.body after JSON.parse can reorder
// keys/whitespace and produce a different digest). Cheap for every other
// route — just an extra Buffer reference, no added parsing work.
app.use(express.json({
  limit: "50mb",
  verify: (req, _res, buf) => {
    (req as any).rawBody = buf;
  },
}));
app.use(express.urlencoded({ limit: "50mb", extended: true }));
app.use(cookieParser(process.env.SESSION_COOKIE_SECRET));

// PostgreSQL connection pool
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

// Google OAuth verifier client
const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

// ==========================================
// Session Middleware
// ==========================================

// v12: one active session per DEVICE TYPE (desktop/mobile/tablet) instead of
// one global session — see the comment on these columns in db/schema.sql.
// Whitelisted (not built from user input) so it's always a safe literal
// column name to interpolate into SQL below.
type DeviceSessionType = "desktop" | "mobile" | "tablet";
function sessionColumnFor(deviceType: DeviceSessionType): string {
  return `current_session_id_${deviceType}`;
}

// Starts a new session for `userId` in ONLY that device type's slot — the
// other two device types' sessions (if any) are left untouched, which is
// the entire point of v12 (1 device active per TYPE, not 1 device total).
// Logging in twice on the SAME device type still invalidates the earlier
// one, same as before.
async function setUserSession(userId: string, sessionId: string, deviceType: DeviceSessionType): Promise<void> {
  const column = sessionColumnFor(deviceType);
  await pool.query(`UPDATE users SET ${column} = $2 WHERE id = $1`, [userId, sessionId]);
}

// Attaches req.user when a valid session cookie is present; 401 otherwise.
async function requireSession(req: express.Request, res: express.Response, next: express.NextFunction) {
  try {
    const sessionId = req.signedCookies?.session_id;
    if (!sessionId) {
      return res.status(401).json({ error: "Tidak ada sesi aktif" });
    }
    // Matches whichever of the 3 device-type slots holds this cookie's
    // session id — a session cookie only ever lives in exactly one slot at
    // a time (see setUserSession below), so this is never ambiguous.
    const result = await pool.query(
      `SELECT * FROM users
       WHERE current_session_id_desktop = $1 OR current_session_id_mobile = $1 OR current_session_id_tablet = $1`,
      [sessionId]
    );
    const user = result.rows[0];
    if (!user) {
      return res.status(401).json({ error: "Sesi tidak valid atau sudah kedaluwarsa" });
    }
    (req as any).user = user;

    // Collaboration (Task 2): if this logged-in email is an ACTIVE
    // collaborator on someone else's account, every data read/write for this
    // request must resolve to the OWNER's row, not this user's own — that's
    // the whole point of "full access to the same data as the owner". This
    // must be awaited (not fire-and-forget like last_active_at below) since
    // it's correctness-critical for data isolation, not just cosmetic.
    //
    // requireSession is the single choke point every data-bearing route goes
    // through, so resolving it once here (as req.effectiveUserId) means
    // /api/data and friends never need to know about collaboration at all —
    // they just read/write req.effectiveUserId instead of req.user.id.
    const collabResult = await pool.query(
      `SELECT c.owner_user_id, o.email AS owner_email
       FROM collaborators c
       JOIN users o ON o.id = c.owner_user_id
       WHERE c.email = $1 AND c.status = 'active'`,
      [user.email]
    );
    const collab = collabResult.rows[0];
    (req as any).effectiveUserId = collab ? collab.owner_user_id : user.id;
    (req as any).collaboratorOwnerEmail = collab ? collab.owner_email : null;

    // Best-effort "terakhir aktif" tracking for the Admin Console — this is the
    // busiest authenticated choke point (hit by /api/me and every /api/data
    // call), so it's representative without needing its own middleware on
    // every route. Fire-and-forget: never awaited, has its own .catch(), so a
    // slow/failed UPDATE can never add latency to (let alone fail) the actual
    // request the user is waiting on.
    pool
      .query(`UPDATE users SET last_active_at = now() WHERE id = $1`, [user.id])
      .catch((err: any) => {
        console.error("Gagal memperbarui last_active_at:", err.message);
      });

    next();
  } catch (error: any) {
    console.error("Gagal memeriksa sesi:", error);
    res.status(500).json({ error: "Gagal memeriksa sesi" });
  }
}

// Requires req.user (set by requireSession) to have status 'active'; 403 otherwise.
function requireActiveStatus(req: express.Request, res: express.Response, next: express.NextFunction) {
  const user = (req as any).user;
  // A pure collaborator's OWN users.status is deliberately left at 'pending'
  // (never persisted as 'active' — see resolveLoginAccess in server.ts), so
  // req.collaboratorOwnerEmail (set by requireSession, re-checked fresh every
  // request) is what proves they're allowed through here instead.
  const isActiveCollaborator = !!(req as any).collaboratorOwnerEmail;

  // Trial feature: checked BEFORE the generic reject below, and entirely
  // separate from the `user.status === "active"` path right after it — an
  // 'active' user (real paying customer) never touches this branch at all,
  // not even a single extra comparison changes for them.
  if (user && user.status === "trial") {
    if (user.trial_ends_at && new Date(user.trial_ends_at).getTime() > Date.now()) {
      return next(); // still within the 3-day window — treat like 'active' for this request only, never written back to the DB.
    }
    // Distinct error shape (not the generic "Akun belum aktif" below) so the
    // frontend can tell "never had access" apart from "had it, now expired"
    // and show the pay-to-unlock lock-screen instead of just bouncing to login.
    return res.status(403).json({ error: "Masa coba gratis sudah berakhir", code: "TRIAL_EXPIRED" });
  }

  if (!user || (user.status !== "active" && !isActiveCollaborator)) {
    return res.status(403).json({ error: "Akun belum aktif" });
  }
  next();
}

// Checks the separate admin_session cookie (not tied to the `users` table at
// all). The cookie is signed with SESSION_COOKIE_SECRET via cookie-parser, so
// its mere presence (with a valid signature) is proof of a prior successful
// /api/admin/login — there is no server-side admin session store to look up.
function requireAdmin(req: express.Request, res: express.Response, next: express.NextFunction) {
  const adminSession = req.signedCookies?.admin_session;
  if (!adminSession) {
    return res.status(401).json({ error: "Sesi admin tidak valid" });
  }
  next();
}

// Initialize Gemini SDK with telemetry User-Agent
const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    }
  }
});

// Robust helper with retries and fallback models for high demand or transient API failures
async function generateContentWithRetry(aiInstance: any, options: any, maxRetries = 2) {
  let attempt = 0;
  // options.model is the caller's requested model (now "gemini-3.5-flash-lite"
  // everywhere it's called below) — if that 404s/isn't available on this API
  // key's project yet, fall back to the previous-gen models rather than
  // taking the AI features down entirely.
  const modelsToTry = [options.model, "gemini-2.5-flash-lite", "gemini-2.5-flash"];
  
  while (true) {
    try {
      const currentModel = modelsToTry[Math.min(attempt, modelsToTry.length - 1)];
      console.log(`[Gemini API] Attempt ${attempt + 1}: calling model ${currentModel}`);
      
      const response = await aiInstance.models.generateContent({
        ...options,
        model: currentModel
      });
      return response;
    } catch (error: any) {
      attempt++;
      const isTransient = error.message?.includes("503") || 
                          error.message?.includes("UNAVAILABLE") || 
                          error.message?.includes("high demand") ||
                          error.message?.includes("Rate limit") ||
                          error.status === 503;
                          
      if (attempt <= maxRetries && isTransient) {
        console.warn(`[Gemini API] Transient error (attempt ${attempt}): ${error.message}. Retrying in 1s...`);
        await new Promise((resolve) => setTimeout(resolve, 1000));
        continue;
      }
      
      if (attempt < modelsToTry.length) {
        console.warn(`[Gemini API] Error on model call. Trying fallback model: ${modelsToTry[attempt]}`);
        await new Promise((resolve) => setTimeout(resolve, 500));
        continue;
      }
      
      throw error;
    }
  }
}

// Shared by /api/parse and /api/parse-media: makes the AI map a transaction to
// the requesting user's OWN pockets/accounts/categories (by exact id) instead of
// guessing from a fixed keyword list, and resolves relative time ("hari ini",
// "kemarin") against the client's current clock instead of leaving it unset.
interface ParseContext {
  categories?: { id: string; name: string }[];
  pockets?: { id: string; name: string }[];
  accounts?: { id: string; name: string }[];
  now?: string;
}

function buildTransactionSystemInstruction(context: ParseContext): string {
  const now = context.now || new Date().toISOString();
  const categories = context.categories || [];
  const pockets = context.pockets || [];
  const accounts = context.accounts || [];

  return `Kamu adalah mesin parser transaksi keuangan untuk aplikasi KantongKu. Ubah input pengguna (teks ucapan, transkrip suara, atau foto struk) menjadi data transaksi terstruktur dalam bentuk JSON mentah yang valid.

ATURAN WAJIB:
1. JANGAN mengarang data. Untuk field wajib (nominal, catatan, tipe) yang tidak bisa dipastikan dari input: nominal=0, catatan="Tidak terdeteksi", tipe="pengeluaran".
2. Untuk category_id, pocket_id, account_id, dan waktu: HANYA isi jika informasinya SECARA EKSPLISIT disebutkan atau bisa disimpulkan kuat dari input. Kalau tidak disebutkan sama sekali di input, kembalikan string kosong "" — JANGAN menebak atau memilih default begitu saja.
3. Kalau disebutkan, WAJIB pilih salah satu id PERSIS (bukan bikin id atau nama baru) dari daftar milik pengguna ini:
   - Kategori tersedia: ${JSON.stringify(categories)}
   - Kantong tersedia: ${JSON.stringify(pockets)}
   - Rekening/dompet tersedia: ${JSON.stringify(accounts)}
4. Field "waktu": isi tanggal-waktu transaksi dalam format ISO 8601 lengkap, hasil resolusi dari kata waktu di input (mis. "hari ini", "kemarin", "tadi pagi", tanggal spesifik) RELATIF terhadap waktu sekarang: ${now}. Kalau input sama sekali tidak menyebut waktu, isi dengan waktu sekarang (${now}).`;
}

const TRANSACTION_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    nominal: { type: "INTEGER", description: "Jumlah uang dalam bentuk angka integer. Jika tidak ada, isi 0." },
    catatan: { type: "STRING", description: "Keterangan singkat tentang transaksi. Jika tidak jelas, tulis 'Tidak terdeteksi'." },
    tipe: { type: "STRING", description: "Pilih wajib antara: 'pemasukan' atau 'pengeluaran'." },
    waktu: { type: "STRING", description: "Tanggal-waktu transaksi format ISO 8601, hasil resolusi kata waktu relatif di input. Isi waktu sekarang jika input tidak menyebut waktu." },
    category_id: { type: "STRING", description: "ID kategori PERSIS dari daftar kategori yang diberikan, hanya jika disebutkan/tersirat di input. String kosong jika tidak disebutkan." },
    pocket_id: { type: "STRING", description: "ID kantong PERSIS dari daftar kantong yang diberikan, hanya jika disebutkan/tersirat di input. String kosong jika tidak disebutkan." },
    account_id: { type: "STRING", description: "ID rekening/dompet PERSIS dari daftar rekening yang diberikan, hanya jika disebutkan/tersirat di input. String kosong jika tidak disebutkan." }
  },
  required: ["nominal", "catatan", "tipe"]
};

// API Routes
app.post("/api/parse", async (req, res) => {
  try {
    const { prompt, context } = req.body;
    if (!prompt) {
      return res.status(400).json({ error: "Input teks tidak boleh kosong" });
    }

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(500).json({ error: "Layanan AI belum dikonfigurasi di server. Hubungi admin." });
    }
    const aiInstance = new GoogleGenAI({
      apiKey: apiKey as string,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        }
      }
    });

    // PERBAIKAN: Struktur parameter 'contents' disesuaikan dengan aturan @google/genai terbaru
    const response = await generateContentWithRetry(aiInstance, {
      model: "gemini-3.5-flash-lite",
      contents: [
        {
          role: "user",
          parts: [{ text: `Parse input berikut: "${prompt}"` }]
        }
      ],
      config: {
        systemInstruction: buildTransactionSystemInstruction(context || {}),
        responseMimeType: "application/json",
        responseSchema: TRANSACTION_RESPONSE_SCHEMA
      }
    });

    const textResult = response.text || "{}";
    const parsedData = JSON.parse(textResult);
    res.json(parsedData);
  } catch (error: any) {
    console.error("Gagal melakukan parse:", error);
    res.status(500).json({ error: error.message || "Gagal memproses input dengan AI" });
  }
});

// Bulk text parser: satu kalimat bebas ("beli a, b, c tanggal 25, masing-masing
// 20rb, pakai BCA, kategori makan") -> BANYAK transaksi. Hasilnya hanya usulan;
// klien menampilkan layar tinjau dan user yang menyimpan.
function buildBulkSystemInstruction(context: { categories?: any[]; pockets?: any[]; accounts?: any[]; today?: string }): string {
  const today = /^\d{4}-\d{2}-\d{2}$/.test(context.today || "") ? context.today : new Date().toISOString().slice(0, 10);
  return `Kamu adalah mesin parser transaksi keuangan untuk aplikasi KantongKu. Pengguna menulis SATU kalimat/paragraf bebas yang berisi BANYAK transaksi sekaligus. Pecah menjadi daftar transaksi terstruktur dalam JSON.

ATURAN WAJIB:
1. Satu barang/pos yang disebut = satu item. Contoh "beli nasi, kopi, bensin" = 3 item.
2. Atribut yang disebut SEKALI untuk semua (tanggal, rekening, kategori, kantong, tipe) berlaku untuk SEMUA item, kecuali item tertentu disebut punya atribut sendiri.
3. Nominal: "masing-masing 20rb" = 20000 per item; kalau tiap item punya harga sendiri, pakai harga itu; kalau hanya satu TOTAL disebut tanpa rincian, bagi rata ke semua item (pembulatan ke bilangan bulat, sisa ke item pertama). Kalau tidak bisa dipastikan: nominal=0. Angka: "rb/ribu"=x1000, "jt/juta"=x1.000.000, "k"=x1000.
4. JANGAN mengarang. category_id, pocket_id, account_id HANYA diisi jika disebut/tersirat kuat; kalau tidak, string kosong "". Kalau diisi WAJIB id PERSIS dari daftar milik pengguna:
   - Kategori: ${JSON.stringify(context.categories || [])}
   - Kantong: ${JSON.stringify(context.pockets || [])}
   - Rekening/dompet: ${JSON.stringify(context.accounts || [])}
   Kategori boleh berbeda per item bila masuk akal (mis. bensin -> transportasi) HANYA jika pengguna tidak menyebut satu kategori untuk semua.
5. "tanggal": format YYYY-MM-DD, hasil resolusi RELATIF terhadap hari ini = ${today} ("kemarin", "lusa", "tanggal 25" tanpa bulan = tanggal 25 pada bulan/tahun terdekat yang tidak melewati hari ini). Kalau tidak disebut: string kosong "".
6. "tipe": 'pengeluaran' kecuali jelas pemasukan (gaji, terima, dapat, jual).
7. "catatan": nama singkat item, huruf awal kapital, tanpa angka/harga. Output hanya JSON valid sesuai skema.
8. Jika pengguna melampirkan BERKAS (foto struk/nota, tangkapan layar mutasi/riwayat transaksi, PDF rekening koran, rekaman suara, atau file teks/CSV), baca isinya dan jadikan tiap baris/barang yang tertera sebagai satu item. Struk belanja: satu item per barang bila harga per barang terbaca; kalau tidak terbaca jelas, satu item untuk total struk dengan nama toko sebagai catatan. Mutasi/rekening koran: uang masuk/kredit = 'pemasukan', uang keluar/debit = 'pengeluaran'. Ambil tanggal dari berkas bila tertera. Teks pengguna (bila ada) adalah instruksi tambahan dan menang jika bertentangan. Jangan mengarang baris yang tidak terbaca.`;
}

const BULK_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    items: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          catatan: { type: "STRING" },
          nominal: { type: "INTEGER" },
          tipe: { type: "STRING", description: "'pemasukan' atau 'pengeluaran'" },
          tanggal: { type: "STRING", description: "YYYY-MM-DD atau string kosong" },
          category_id: { type: "STRING" },
          pocket_id: { type: "STRING" },
          account_id: { type: "STRING" },
        },
        required: ["catatan", "nominal", "tipe"],
      },
    },
  },
  required: ["items"],
};

app.post("/api/parse-bulk", requireSession, requireActiveStatus, async (req, res) => {
  try {
    const { context } = req.body || {};
    const prompt: string = typeof req.body?.prompt === "string" ? req.body.prompt : "";
    // Lampiran opsional: { mimeType, data(base64) } — struk, mutasi, PDF, suara, teks/CSV.
    const fileIn = req.body?.file;
    let filePart: { inlineData: { mimeType: string; data: string } } | null = null;
    if (fileIn) {
      const mime = String(fileIn.mimeType || "");
      let b64 = typeof fileIn.data === "string" ? fileIn.data : "";
      if (b64.includes(";base64,")) b64 = b64.split(";base64,")[1];
      const okMime = /^(image\/(png|jpe?g|webp|heic|heif)|audio\/.+|application\/pdf|text\/(plain|csv))$/i.test(mime);
      if (!okMime) {
        return res.status(400).json({ error: "Jenis berkas tidak didukung. Gunakan foto (JPG/PNG/WebP), PDF, audio, atau file teks/CSV." });
      }
      if (!b64 || b64.length > 20 * 1024 * 1024) {
        return res.status(400).json({ error: "Berkas kosong atau terlalu besar (maks sekitar 14 MB)." });
      }
      filePart = { inlineData: { mimeType: mime.toLowerCase(), data: b64 } };
    }
    if (!filePart && !prompt.trim()) {
      return res.status(400).json({ error: "Input teks tidak boleh kosong" });
    }
    if (prompt.length > 4000) {
      return res.status(400).json({ error: "Teks terlalu panjang (maks 4000 karakter). Pecah jadi beberapa kali input." });
    }
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(500).json({ error: "Layanan AI belum dikonfigurasi di server. Hubungi admin." });
    }
    const aiInstance = new GoogleGenAI({ apiKey: apiKey as string, httpOptions: { headers: { 'User-Agent': 'aistudio-build' } } });
    const response = await generateContentWithRetry(aiInstance, {
      model: "gemini-3.5-flash-lite",
      contents: [{
        role: "user",
        parts: [
          { text: filePart
              ? `Baca berkas terlampir dan uraikan menjadi banyak transaksi.${prompt.trim() ? ` Instruksi tambahan dari pengguna: "${prompt}"` : ""}`
              : `Parse input berikut menjadi banyak transaksi: "${prompt}"` },
          ...(filePart ? [filePart] : []),
        ],
      }],
      config: {
        systemInstruction: buildBulkSystemInstruction(context || {}),
        responseMimeType: "application/json",
        responseSchema: BULK_RESPONSE_SCHEMA,
      },
    });
    const parsed = JSON.parse(response.text || "{}");
    const items = Array.isArray(parsed.items) ? parsed.items.slice(0, 50) : [];
    res.json({ items });
  } catch (error: any) {
    console.error("Gagal melakukan parse-bulk:", error);
    res.status(500).json({ error: error.message || "Gagal memproses input dengan AI" });
  }
});

// Parse Media (Image/Audio Base64) Secure Proxy Route
app.post("/api/parse-media", async (req, res) => {
  try {
    const { mediaData, tipeMedia, context } = req.body;
    if (!mediaData || !tipeMedia) {
      return res.status(400).json({ error: "Data media dan tipeMedia wajib disertakan" });
    }

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(500).json({ error: "Layanan AI belum dikonfigurasi di server. Hubungi admin." });
    }
    const aiInstance = new GoogleGenAI({
      apiKey: apiKey as string,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        }
      }
    });

    if (tipeMedia === "text/json") {
      const payloadObj = JSON.parse(mediaData);
      const promptLengkap = `${payloadObj.instruksi}\n\nData Transaksi Terfilter:\n${JSON.stringify(payloadObj.data_transaksi, null, 2)}`;

      const response = await generateContentWithRetry(aiInstance, {
        model: "gemini-3.5-flash-lite",
        contents: promptLengkap
      });

      return res.json({ analisis_laporan_wa: response.text || "" });
    }

    let cleanBase64 = mediaData;
    if (mediaData.includes(";base64,")) {
      cleanBase64 = mediaData.split(";base64,")[1];
    }

    // PERBAIKAN: Menggunakan model stabil 'gemini-3.5-flash-lite' dan skema tipe string
    const response = await generateContentWithRetry(aiInstance, {
      model: "gemini-3.5-flash-lite",
      contents: [
        {
          role: "user",
          parts: [
            { text: "Bongkar input ini menjadi data JSON transaksi keuangan sesuai instruksi sistem." },
            {
              inlineData: {
                mimeType: tipeMedia,
                data: cleanBase64
              }
            }
          ]
        }
      ],
      config: {
        systemInstruction: buildTransactionSystemInstruction(context || {}),
        responseMimeType: "application/json",
        responseSchema: TRANSACTION_RESPONSE_SCHEMA
      }
    });

    const textResult = response.text || "{}";
    const parsedData = JSON.parse(textResult);
    res.json(parsedData);
  } catch (error: any) {
    console.error("Gagal melakukan parse media:", error);
    res.status(500).json({ error: error.message || "Gagal memproses struk/suara via AI" });
  }
});

// ==========================================
// Push Notification (PWA) — cicilan-ai-notifikasi Task 5
// ==========================================
// Fully additive/non-blocking by design: every route here degrades
// gracefully (empty publicKey, 200-with-a-no-op, etc.) when VAPID isn't
// configured, and the reminder-scanning cron below only ever ADDS a push
// send on top of the EXISTING client-side reminder mechanism — it never
// replaces it, so reminders still work exactly as before even if push was
// never enabled by a given user.

app.get("/api/push/vapid-public-key", (req, res) => {
  res.json({ publicKey: isPushConfigured() ? process.env.VAPID_PUBLIC_KEY : null });
});

// Save (or refresh) a browser's push subscription. Keyed by effectiveUserId
// — the OWNER's id, same as every other piece of per-account data in this
// app (see the comment on the push_subscriptions table in db/schema.sql) —
// so a collaborator's own device also gets notified about the owner's
// reminders, consistent with a collaborator already seeing all that data.
app.post("/api/push/subscribe", requireSession, requireActiveStatus, async (req, res) => {
  try {
    const effectiveUserId = (req as any).effectiveUserId;
    const { endpoint, keys } = req.body || {};
    if (!endpoint || !keys?.p256dh || !keys?.auth) {
      return res.status(400).json({ error: "Data subscription tidak lengkap" });
    }
    await pool.query(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, endpoint) DO UPDATE SET p256dh = $3, auth = $4`,
      [effectiveUserId, String(endpoint), String(keys.p256dh), String(keys.auth)]
    );
    res.json({ success: true });
  } catch (error: any) {
    console.error("Gagal menyimpan push subscription:", error);
    res.status(500).json({ error: error.message || "Gagal menyimpan subscription notifikasi" });
  }
});

// Best-effort cleanup when a user explicitly turns notifications back off
// client-side — not required for correctness (the cron below already
// self-heals expired subscriptions on send failure) but avoids leaving a
// stale row around indefinitely if the user disables it well before it
// would ever naturally expire.
app.post("/api/push/unsubscribe", requireSession, requireActiveStatus, async (req, res) => {
  try {
    const effectiveUserId = (req as any).effectiveUserId;
    const { endpoint } = req.body || {};
    if (!endpoint) return res.status(400).json({ error: "endpoint wajib diisi" });
    await pool.query(`DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2`, [effectiveUserId, String(endpoint)]);
    res.json({ success: true });
  } catch (error: any) {
    console.error("Gagal menghapus push subscription:", error);
    res.status(500).json({ error: error.message || "Gagal menghapus subscription notifikasi" });
  }
});

// ==========================================
// Admin Push Notifications (Task 7, prompt-admin-console-perbaikan.md)
// ==========================================
// Reuses the exact same lib/push.ts + sw.js + GET /api/push/vapid-public-key
// infra as the customer reminder push above — only the subscription table
// differs (admin_push_subscriptions, see db/schema.sql for why: admin auth
// is a shared password behind a signed cookie, no users-table row to hang a
// user_id off of). Every subscribed admin device gets every admin push —
// there's no per-admin identity to target individually.

app.post("/api/admin/push/subscribe", requireAdmin, async (req, res) => {
  try {
    const { endpoint, keys } = req.body || {};
    if (!endpoint || !keys?.p256dh || !keys?.auth) {
      return res.status(400).json({ error: "Data subscription tidak lengkap" });
    }
    await pool.query(
      `INSERT INTO admin_push_subscriptions (endpoint, p256dh, auth)
       VALUES ($1, $2, $3)
       ON CONFLICT (endpoint) DO UPDATE SET p256dh = $2, auth = $3`,
      [String(endpoint), String(keys.p256dh), String(keys.auth)]
    );
    res.json({ success: true });
  } catch (error: any) {
    console.error("Gagal menyimpan admin push subscription:", error);
    res.status(500).json({ error: error.message || "Gagal menyimpan subscription notifikasi admin" });
  }
});

app.post("/api/admin/push/unsubscribe", requireAdmin, async (req, res) => {
  try {
    const { endpoint } = req.body || {};
    if (!endpoint) return res.status(400).json({ error: "endpoint wajib diisi" });
    await pool.query(`DELETE FROM admin_push_subscriptions WHERE endpoint = $1`, [String(endpoint)]);
    res.json({ success: true });
  } catch (error: any) {
    console.error("Gagal menghapus admin push subscription:", error);
    res.status(500).json({ error: error.message || "Gagal menghapus subscription notifikasi admin" });
  }
});

// Fire-and-forget by design, same footing as every other push call in this
// file — an admin notification failing/being slow must never affect the
// order/email flow that triggered it. Deliberately NOT awaited by callers.
async function notifyAdminPush(title: string, body: string): Promise<void> {
  if (!isPushConfigured()) return;
  try {
    const subRows = await pool.query(`SELECT id, endpoint, p256dh, auth FROM admin_push_subscriptions`);
    if (subRows.rows.length === 0) return;
    const { expiredIds } = await sendPushToSubscriptions(subRows.rows, { title, body, icon: "/logo.png" });
    if (expiredIds.length > 0) {
      await pool.query(`DELETE FROM admin_push_subscriptions WHERE id = ANY($1::uuid[])`, [expiredIds]);
    }
  } catch (err: any) {
    console.error("Gagal mengirim push notification ke admin:", err.message);
  }
}

// Same due-reminder matching semantics as the client-side checkAlarms effect
// in App.tsx, just coarser (a poll tick, not an exact-minute match) since
// this runs on a multi-minute server interval, not a live browser clock. Once
// a reminder's time-of-day has passed today AND today's date pattern
// matches AND it hasn't already fired today, it's due.
function isReminderDueForPush(reminder: any, now: Date, timeZone: string): boolean {
  if (!reminder?.isActive) return false;
  const { dateStr: currentDateStr, hour, minute, dayOfWeek, dayOfMonth } = getDatePartsInTimeZone(now, timeZone);
  if (reminder.lastTriggeredDate === currentDateStr) return false;

  const [rh, rm] = String(reminder.time || "00:00").split(":").map((n: string) => parseInt(n, 10) || 0);
  const reminderMinutes = rh * 60 + rm;
  const nowMinutes = hour * 60 + minute;
  if (nowMinutes < reminderMinutes) return false;

  if (reminder.repeatType === "once" || reminder.repeatType === "every_day") return true;
  if (reminder.repeatType === "every_week") return reminder.dayOfWeek === dayOfWeek;
  if (reminder.repeatType === "every_month") return reminder.dayOfMonth === dayOfMonth;
  return false;
}

// Server-side trigger (Task 5): periodically scans every account's
// reminders — this ALREADY covers Task 3's debt reminders too, since a debt
// auto-creates a normal entry in the same `reminders` array (see
// handleAddDebt in App.tsx) rather than a parallel mechanism. Runs
// independently of any browser being open, which is the whole point of a
// "background" push notification.
//
// Known limitation, inherited from this app's existing whole-blob-overwrite
// persistence (GET/PUT /api/data has no field-level merge, see above): if a
// client happens to PUT /api/data at the exact same moment this cron writes
// back an updated `lastTriggeredDate`, one write can clobber the other. This
// is the same last-write-wins tradeoff every other field in this JSONB blob
// already has, not a new risk introduced here — acceptable at this app's
// scale, and worst case is a reminder firing/not firing once, never data loss.
const REMINDER_PUSH_INTERVAL_MS = 5 * 60 * 1000;

async function runReminderPushSweep() {
  if (!isPushConfigured()) return; // nothing to do, no VAPID keys configured

  try {
    const now = new Date();
    const [dataRows, subRows] = await Promise.all([
      pool.query(`SELECT user_id, data FROM user_app_data`),
      pool.query(`SELECT id, user_id, endpoint, p256dh, auth FROM push_subscriptions`),
    ]);

    const subsByUser = new Map<string, { id: string; endpoint: string; p256dh: string; auth: string }[]>();
    for (const row of subRows.rows) {
      const list = subsByUser.get(row.user_id) || [];
      list.push(row);
      subsByUser.set(row.user_id, list);
    }

    for (const row of dataRows.rows) {
      const data = row.data || {};
      const reminders: any[] = Array.isArray(data.reminders) ? data.reminders : [];
      if (reminders.length === 0) continue;

      const timeZone = data.settings?.timezone || DEFAULT_REMINDER_TIMEZONE;
      const subs = subsByUser.get(row.user_id);
      let anyDue = false;
      const currentDateStr = getDatePartsInTimeZone(now, timeZone).dateStr;
      const nextReminders = reminders.map((r) => {
        if (!isReminderDueForPush(r, now, timeZone)) return r;
        anyDue = true;
        return { ...r, lastTriggeredDate: currentDateStr, isActive: r.repeatType === "once" ? false : r.isActive };
      });
      if (!anyDue) continue;

      // Persist the updated lastTriggeredDate/isActive back — otherwise this
      // sweep would re-fire the same reminder every 5 minutes all day.
      await pool.query(
        `UPDATE user_app_data SET data = $2, updated_at = now() WHERE user_id = $1`,
        [row.user_id, JSON.stringify({ ...data, reminders: nextReminders })]
      );

      if (!subs || subs.length === 0) continue; // no device subscribed for this account
      const dueTitles = nextReminders.filter((r, i) => reminders[i].lastTriggeredDate !== r.lastTriggeredDate).map((r) => r.title);
      for (const title of dueTitles) {
        const { expiredIds } = await sendPushToSubscriptions(subs, {
          title: "Pengingat KantongKu",
          body: title,
          icon: "/logo.png",
        });
        if (expiredIds.length > 0) {
          await pool.query(`DELETE FROM push_subscriptions WHERE id = ANY($1::uuid[])`, [expiredIds]);
          // Also drop them from this tick's in-memory list so a second due
          // reminder in the same sweep doesn't retry the same dead subscriptions.
          const stillValid = subs.filter((s) => !expiredIds.includes(s.id));
          subsByUser.set(row.user_id, stillValid);
        }
      }
    }
  } catch (error: any) {
    // Best-effort by design — a failed sweep must never crash the server or
    // block the next tick.
    console.error("Reminder push sweep gagal (akan dicoba lagi tick berikutnya):", error.message);
  }
}

// ==========================================
// Analisis Kesehatan Keuangan AI (cicilan-ai-notifikasi Task 4)
// ==========================================
//
// Decision write-up (prompt explicitly asked for this to be documented):
// history storage was left OPTIONAL by the prompt ("kalau scope-nya
// kebesaran untuk sekarang, cukup tampilkan hasil real-time... TULISKAN
// keputusan mana yang diambil"). Given Task 3/4/5 of this same prompt are
// each already large on their own, this endpoint is REAL-TIME ONLY — no new
// `financial_health_analyses` table, nothing persisted server-side. Every
// call recomputes fresh from the current user_app_data snapshot. Revisit
// later if trend-over-time actually becomes a requested feature.

const FINANCIAL_HEALTH_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    category: { type: "STRING", enum: ["Sehat", "Cukup Sehat", "Perlu Perhatian"], description: "Klasifikasi kondisi keuangan berdasarkan 3 rasio yang diberikan." },
    narrative: { type: "STRING", description: "Penjelasan naratif personal (2-4 kalimat) yang merujuk ke angka rasio & rupiah nyata milik user ini, bukan generik." },
    suggestions: { type: "ARRAY", items: { type: "STRING" }, description: "2-3 saran actionable, spesifik ke kondisi user ini." }
  },
  required: ["category", "narrative", "suggestions"]
};

function buildFinancialHealthSystemInstruction(): string {
  return `Kamu adalah asisten analisis kesehatan keuangan pribadi untuk aplikasi KantongKu, mengacu ke kerangka 3 rasio keuangan pribadi standar Indonesia (sumber: OJK Sikapi Uangmu & QM Financial). JANGAN mengarang ambang batas lain selain berikut:
1. Rasio Cicilan/Utang (total cicilan bulanan ÷ total pemasukan bulanan) — sehat maksimal 30%.
2. Rasio Menabung/Investasi (setoran tabungan bulanan ÷ total pemasukan bulanan) — sehat minimal 10%.
3. Rasio Likuiditas/Dana Darurat (saldo wallet likuid ÷ rata-rata pengeluaran bulanan) — sehat idealnya 3x-6x pengeluaran bulanan.

Berdasarkan angka rasio yang diberikan user (sudah dihitung oleh server, kamu TIDAK perlu menghitung ulang), klasifikasikan ke salah satu: "Sehat" (semua/mayoritas rasio dalam ambang sehat), "Cukup Sehat" (sebagian rasio sehat, sebagian mendekati/sedikit di luar ambang), atau "Perlu Perhatian" (mayoritas rasio jauh dari ambang sehat, mis. cicilan >50% pemasukan atau dana darurat nyaris kosong).

Tulis narasi personal berbahasa Indonesia santai (2-4 kalimat) yang MERUJUK ANGKA NYATA yang diberikan (persentase & rupiah), bukan kalimat generik yang bisa berlaku untuk siapa saja. Beri 2-3 saran actionable yang spesifik ke kondisi rasio user ini (misal: rasio cicilan tinggi → saran soal itu; dana darurat tipis → saran soal itu), bukan saran umum "rajin menabung" tanpa konteks.`;
}

// Rule-based fallback classification — used both as a starting hint for the
// AI prompt and, more importantly, as the fallback result when the Gemini
// call itself fails, so this endpoint never just errors out with nothing
// useful (constraint: AI stays best-effort, never blocks the feature).
function classifyRatiosLocally(debtRatioPercent: number, savingsRatioPercent: number, liquidityRatioX: number | null): 'Sehat' | 'Cukup Sehat' | 'Perlu Perhatian' {
  const debtOk = debtRatioPercent <= 30;
  const savingsOk = savingsRatioPercent >= 10;
  const liquidityOk = liquidityRatioX !== null && liquidityRatioX >= 3;
  const okCount = [debtOk, savingsOk, liquidityOk].filter(Boolean).length;
  if (okCount === 3) return 'Sehat';
  if (okCount >= 1) return 'Cukup Sehat';
  return 'Perlu Perhatian';
}

// Awal/akhir hari (YYYY-MM-DD) di zona waktu IANA tertentu, sebagai instan UTC.
// `new Date("2026-10-28")` dibaca UTC dan menggeser batas hari di zona non-UTC.
function zonedDayBoundary(dateKey: string, timeZone: string, end: boolean): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateKey || "");
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const wall = end ? Date.UTC(y, mo - 1, d, 23, 59, 59, 999) : Date.UTC(y, mo - 1, d, 0, 0, 0, 0);
  const offsetAt = (ts: number): number => {
    try {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit",
      }).formatToParts(new Date(ts));
      const g = (t: string) => Number(parts.find((p) => p.type === t)?.value);
      return Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute"), g("second")) - Math.floor(ts / 1000) * 1000;
    } catch {
      return 7 * 3600 * 1000; // zona tidak valid -> WIB
    }
  };
  let ts = wall - offsetAt(wall);
  ts = wall - offsetAt(ts); // koreksi kedua untuk batas DST
  return new Date(ts);
}

app.post("/api/analysis/financial-health", requireSession, requireActiveStatus, async (req, res) => {
  try {
    const effectiveUserId = (req as any).effectiveUserId;
    const { startDate, endDate } = req.body || {};

    const dataResult = await pool.query(`SELECT data FROM user_app_data WHERE user_id = $1`, [effectiveUserId]);
    const appData = dataResult.rows[0]?.data || {};
    const transactions: any[] = Array.isArray(appData.transactions) ? appData.transactions : [];
    const accounts: any[] = Array.isArray(appData.accounts) ? appData.accounts : [];
    const debts: any[] = Array.isArray(appData.debts) ? appData.debts : [];

    // Default range: last 1 month, per the prompt's own spec.
    const userTz: string = appData.settings?.timezone || DEFAULT_REMINDER_TIMEZONE;
    const rangeEnd = (endDate && zonedDayBoundary(endDate, userTz, true)) || new Date();
    const rangeStart = (startDate && zonedDayBoundary(startDate, userTz, false)) || new Date(rangeEnd.getTime() - 30 * 24 * 60 * 60 * 1000);
    if (isNaN(rangeStart.getTime()) || isNaN(rangeEnd.getTime()) || rangeStart > rangeEnd) {
      return res.status(400).json({ error: "Rentang tanggal tidak valid" });
    }

    const inRange = transactions.filter((t) => {
      const d = new Date(t.date);
      return !isNaN(d.getTime()) && d >= rangeStart && d <= rangeEnd;
    });
    const rangeDays = Math.max(1, (rangeEnd.getTime() - rangeStart.getTime()) / (1000 * 60 * 60 * 24));
    const normalizeToMonthly = (total: number) => total * (30 / rangeDays);

    const totalIncome = inRange.filter((t) => t.type === "incoming").reduce((s, t) => s + (Number(t.amount) || 0), 0);
    const totalExpense = inRange.filter((t) => t.type === "outgoing").reduce((s, t) => s + (Number(t.amount) || 0), 0);
    const monthlyIncome = normalizeToMonthly(totalIncome);
    const monthlyExpense = normalizeToMonthly(totalExpense);

    // Rasio 1 — Cicilan/Utang: cicilan aktif dari fitur Kelola Cicilan/Hutang.
    const totalMonthlyInstallments = debts.filter((d) => d.status === "active").reduce((s, d) => s + (Number(d.monthlyInstallment) || 0), 0);
    const debtRatioPercent = monthlyIncome > 0 ? (totalMonthlyInstallments / monthlyIncome) * 100 : (totalMonthlyInstallments > 0 ? 100 : 0);

    // Rasio 2 — Menabung/Investasi: proxy dari transaksi pemasukan berkategori
    // 'topup' ("Top Up Saldo" — satu-satunya kategori setoran dana eksplisit
    // yang ada di data model saat ini; app ini belum punya penanda transaksi
    // "setoran tabungan" yang terpisah dari top-up wallet biasa).
    const topupIncome = inRange.filter((t) => t.type === "incoming" && t.category === "topup").reduce((s, t) => s + (Number(t.amount) || 0), 0);
    const monthlyTopupIncome = normalizeToMonthly(topupIncome);
    const savingsRatioPercent = monthlyIncome > 0 ? (monthlyTopupIncome / monthlyIncome) * 100 : 0;

    // Rasio 3 — Likuiditas/Dana Darurat: seluruh saldo rekening/wallet
    // (aplikasi ini belum membedakan aset likuid vs tidak likuid — semua
    // Account yang ada, mis. Bank/GoPay/Cash, sudah likuid by definition).
    const liquidBalance = accounts.reduce((s, a) => s + (Number(a.balance) || 0), 0);
    const liquidityRatioX = monthlyExpense > 0 ? liquidBalance / monthlyExpense : null;

    const ratios = {
      debt: { percent: Math.round(debtRatioPercent * 10) / 10, healthyThreshold: "maksimal 30%" },
      savings: { percent: Math.round(savingsRatioPercent * 10) / 10, healthyThreshold: "minimal 10%" },
      liquidity: { multiplier: liquidityRatioX !== null ? Math.round(liquidityRatioX * 10) / 10 : null, healthyThreshold: "idealnya 3x-6x pengeluaran bulanan" },
    };

    // Ringkasan AGGREGATE dikirim ke Gemini — privasi: total per kategori,
    // BUKAN judul/catatan transaksi individual.
    const categoryTotals: Record<string, number> = {};
    inRange.filter((t) => t.type === "outgoing").forEach((t) => {
      const cat = String(t.category || "lainnya");
      categoryTotals[cat] = (categoryTotals[cat] || 0) + (Number(t.amount) || 0);
    });

    const localCategory = classifyRatiosLocally(debtRatioPercent, savingsRatioPercent, liquidityRatioX);

    const summaryForAi = {
      periode: { dari: startDate || rangeStart.toISOString().slice(0, 10), sampai: endDate || rangeEnd.toISOString().slice(0, 10) },
      rasio_cicilan_utang_persen: ratios.debt.percent,
      rasio_menabung_persen: ratios.savings.percent,
      rasio_likuiditas_kali_pengeluaran: ratios.liquidity.multiplier,
      total_pemasukan_bulanan_rp: Math.round(monthlyIncome),
      total_pengeluaran_bulanan_rp: Math.round(monthlyExpense),
      total_cicilan_bulanan_rp: Math.round(totalMonthlyInstallments),
      saldo_likuid_rp: Math.round(liquidBalance),
      ringkasan_pengeluaran_per_kategori: categoryTotals,
    };

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      // Best-effort: AI belum dikonfigurasi — tetap kembalikan hasil
      // berbasis rasio (fallback rule-based), jangan gagalkan seluruh fitur.
      return res.json({
        category: localCategory,
        ratios,
        narrative: "Analisis AI belum tersedia (API key belum dikonfigurasi di server) — klasifikasi di atas dihitung langsung dari ambang batas rasio standar.",
        suggestions: [],
        aiUnavailable: true,
      });
    }

    try {
      const aiInstance = new GoogleGenAI({
        apiKey: apiKey as string,
        httpOptions: { headers: { "User-Agent": "aistudio-build" } },
      });
      const response = await generateContentWithRetry(aiInstance, {
        model: "gemini-3.5-flash-lite",
        contents: [{ role: "user", parts: [{ text: `Data rasio & ringkasan keuangan user:\n${JSON.stringify(summaryForAi, null, 2)}` }] }],
        config: {
          systemInstruction: buildFinancialHealthSystemInstruction(),
          responseMimeType: "application/json",
          responseSchema: FINANCIAL_HEALTH_RESPONSE_SCHEMA,
        },
      });
      const parsed = JSON.parse(response.text || "{}");
      res.json({
        category: parsed.category || localCategory,
        ratios,
        narrative: parsed.narrative || "",
        suggestions: Array.isArray(parsed.suggestions) ? parsed.suggestions : [],
      });
    } catch (aiError: any) {
      console.error("Analisis kesehatan keuangan: panggilan Gemini gagal (fallback ke rule-based):", aiError.message);
      res.json({
        category: localCategory,
        ratios,
        narrative: "AI sedang tidak bisa dihubungi saat ini — klasifikasi di atas dihitung langsung dari ambang batas rasio standar, tanpa narasi personal AI.",
        suggestions: [],
        aiUnavailable: true,
      });
    }
  } catch (error: any) {
    console.error("Gagal menghitung analisis kesehatan keuangan:", error);
    res.status(500).json({ error: error.message || "Gagal menghitung analisis kesehatan keuangan" });
  }
});

// ==========================================
// Payment Routes (Doku Checkout/Invoice — automatic payment link)
// ==========================================

// Price for a collaborator seat order (Task 2 revision) — deliberately NOT
// PRICE_AMOUNT (that's the main license, defaults Rp49.000, a different
// product). Override via env if needed; 17900 is the agreed default.
const COLLABORATOR_PRICE_AMOUNT = Number(process.env.COLLABORATOR_PRICE_AMOUNT) || 17900;

// Public, non-secret payment config for the frontend (price only — no secrets)
app.get("/api/payment/config", (req, res) => {
  const amount = Number(process.env.PRICE_AMOUNT);
  res.json({
    amount: Number.isFinite(amount) ? amount : 0,
    label: process.env.PRICE_LABEL || "",
    collaboratorAmount: COLLABORATOR_PRICE_AMOUNT,
  });
});

// Short, human-readable order reference, e.g. "KK-20260809-4F2A". Sent to
// Doku as order.invoice_number (the external reference we match the
// webhook notification back against), not just a display code.
function generateOrderCode(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  const rand = crypto.randomBytes(2).toString("hex").toUpperCase();
  return `KK-${y}${m}${d}-${rand}`;
}

interface CreateOrderParams {
  name: string;
  email: string;
  whatsapp?: string | null;
  baseAmount: number;
  orderType: "license" | "collaborator";
  collaboratorOwnerUserId?: string | null;
  collaboratorEmail?: string | null;
  utm?: {
    source?: string | null; medium?: string | null; campaign?: string | null;
    content?: string | null; term?: string | null; fbclid?: string | null;
    fbp?: string | null; fbc?: string | null;
  };
  requestIp?: string;
  requestUserAgent?: string;
  requestReferer?: string;
}

interface CreateOrderResult {
  order_code: string;
  total_amount: number;
  paymentUrl: string;
}

// Shared by POST /api/payment/create (license) and POST /api/collaborators/invite
// (collaborator seat) — order_code generator, orders row insert, Doku
// Checkout payment link, admin notification email, customer pending-payment
// email. Meta CAPI ("Lead") is fired ONLY for license orders — a
// collaborator invite isn't part of the ad-funnel being tracked.
//
// Full-replace of the old manual QRIS-statis + admin-confirm flow: channel
// is always 'doku', unique_code is always 0 (no more manual-matching
// trick — Doku's own transaction reference does that job now), and there
// is NO fallback if Doku is unreachable/misconfigured — createCheckoutPayment
// throwing here fails order creation itself (the route handler's catch
// turns it into a normal error response), rather than silently handing the
// customer a pending order with no way to actually pay.
async function createOrderRecord(params: CreateOrderParams): Promise<CreateOrderResult> {
  const { name, email, baseAmount, orderType } = params;
  if (!baseAmount || baseAmount <= 0) {
    throw Object.assign(new Error("Konfigurasi harga belum diatur di server"), { statusCode: 500 });
  }

  const totalAmount = baseAmount;
  const utm = params.utm || {};

  let orderCode = "";
  let orderId = "";
  let inserted = false;
  for (let attempt = 0; attempt < 5 && !inserted; attempt++) {
    orderCode = generateOrderCode();
    try {
      const insertResult = await pool.query(
        `INSERT INTO orders (
           order_code, name, email, channel, base_amount, unique_code, total_amount, status, expires_at,
           utm_source, utm_medium, utm_campaign, utm_content, utm_term, fbclid, fbp, fbc,
           order_type, collaborator_owner_user_id, collaborator_email, whatsapp
         )
         VALUES ($1, $2, $3, 'doku', $4, 0, $5, 'pending', now() + interval '24 hours', $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
         RETURNING id`,
        [
          orderCode, name, email, baseAmount, totalAmount,
          utm.source || null, utm.medium || null, utm.campaign || null, utm.content || null,
          utm.term || null, utm.fbclid || null, utm.fbp || null, utm.fbc || null,
          orderType, params.collaboratorOwnerUserId || null, params.collaboratorEmail || null,
          params.whatsapp || null,
        ]
      );
      orderId = insertResult.rows[0].id;
      inserted = true;
    } catch (err: any) {
      if (err.code !== "23505") throw err; // not a unique_violation on order_code, rethrow
    }
  }
  if (!inserted) {
    throw Object.assign(new Error("Gagal membuat kode order, coba lagi"), { statusCode: 503 });
  }

  // Doku Checkout — AWAITED (unlike the fire-and-forget side effects below)
  // because its result (the payment URL) IS the response the customer
  // needs; there's no fallback payment method to hand back if this fails,
  // so a failure here propagates up and fails the whole order-create
  // request. The order row above stays as an orphaned 'pending' row with
  // doku_reference/doku_payment_url left null — harmless, it just expires
  // in 24h like any other unpaid order, and is a fine audit trail of the
  // failed attempt.
  let paymentUrl: string;
  try {
    const doku = await createCheckoutPayment({ orderCode, amount: totalAmount });
    paymentUrl = doku.paymentUrl;
    await pool.query(
      `UPDATE orders SET doku_reference = $2, doku_payment_url = $3 WHERE id = $1`,
      [orderId, doku.tokenId, doku.paymentUrl]
    );
    console.log(`[Doku] Payment link dibuat untuk order ${orderCode} (token ${doku.tokenId}).`);
  } catch (err: any) {
    console.error(`[Doku] Gagal membuat payment link untuk order ${orderCode}:`, err.message);
    throw Object.assign(new Error("Gagal membuat link pembayaran, silakan coba lagi"), { statusCode: 502 });
  }

  // --- Best-effort side effects below: Meta CAPI event + admin notification
  // email + customer pending-payment email. Fired-and-forgotten on purpose —
  // NOT awaited — so a slow/failed network call to Meta or a hanging SMTP
  // connection can never add latency to (let alone fail) the order response
  // the customer is waiting on. Unlike the Doku call above, these are pure
  // notifications, not something the customer's response depends on.
  if (orderType === "license") {
    // value/currency use the shared PRODUCT_PRICE_IDR constant (not
    // totalAmount) — see lib/constants.ts. Meta's diagnostics flagged 37% of
    // Lead events arriving with no value/currency at all; a request-time
    // amount going momentarily undefined/stale silently drops the whole
    // custom_data object in sendMetaCapiEvent, a fixed constant can't.
    sendMetaCapiEvent("Lead", orderCode, {
      value: PRODUCT_PRICE_IDR,
      currency: "IDR",
      eventSourceUrl: params.requestReferer,
      userData: {
        email,
        phone: params.whatsapp || undefined,
        clientIpAddress: params.requestIp || undefined,
        clientUserAgent: params.requestUserAgent,
        fbp: utm.fbp || undefined,
        fbc: utm.fbc || undefined,
      },
    }).catch((err: any) => {
      console.error("Gagal mengirim event Meta CAPI (Lead):", err.message);
    });
  }

  // Task 2 (prompt-admin-console-perbaikan.md): admin notifications moved
  // entirely from email to push (Task 7, item 1) — no more email to
  // ADMIN_NOTIFY_EMAIL here. The env var itself is left alone (still read
  // as a fallback for the CUSTOMER-facing "from" address in some paths;
  // just no longer used to address an email TO the admin).
  notifyAdminPush(
    `Order Baru${orderType === "collaborator" ? " (Kolaborator)" : ""}: ${orderCode}`,
    `${name} — Rp${totalAmount.toLocaleString("id-ID")}`
  );

  // Customer-facing counterpart to the admin notification above — order
  // confirmation + how much to pay + the Doku payment link. See
  // sendOrderPendingPaymentEmail for details.
  sendOrderPendingPaymentEmail({ name, email, orderType, orderCode, totalAmount, paymentUrl });

  return {
    order_code: orderCode,
    total_amount: totalAmount,
    paymentUrl,
  };
}

// Create a pending order for the MAIN LICENSE, paid via a Doku Checkout
// payment link (createOrderRecord awaits Doku and fails the request if it
// can't get a link — no manual-payment fallback anymore).
app.post("/api/payment/create", async (req, res) => {
  try {
    const {
      name,
      email,
      whatsapp,
      utm_source,
      utm_medium,
      utm_campaign,
      utm_content,
      utm_term,
      fbclid,
      fbp,
      fbc,
    } = req.body;
    if (!name || !email) {
      return res.status(400).json({ error: "Nama dan email wajib diisi" });
    }
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return res.status(400).json({ error: "Format email tidak valid" });
    }

    const baseAmount = Number(process.env.PRICE_AMOUNT);
    if (!baseAmount || baseAmount <= 0) {
      return res.status(500).json({ error: "Konfigurasi harga (PRICE_AMOUNT) belum diatur di server" });
    }

    // Fallback ke cookie first-party (termasuk yang baru saja di-set oleh
    // /api/track/pageview untuk pengunjung ber-Pixel-blokir) kalau client
    // tidak mengirim fbp/fbc sama sekali — biar order dari pengunjung itu
    // juga ikut punya fbp/fbc terisi, bukan cuma PageView-nya saja.
    const resolvedFbp = (typeof fbp === "string" && fbp) || (req.cookies?._fbp as string | undefined) || undefined;
    const resolvedFbc = (typeof fbc === "string" && fbc) || (req.cookies?._fbc as string | undefined) || undefined;

    const forwardedFor = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    const result = await createOrderRecord({
      name, email, whatsapp, baseAmount, orderType: "license",
      utm: { source: utm_source, medium: utm_medium, campaign: utm_campaign, content: utm_content, term: utm_term, fbclid, fbp: resolvedFbp, fbc: resolvedFbc },
      requestIp: forwardedFor || req.socket.remoteAddress || undefined,
      requestUserAgent: req.headers["user-agent"] as string | undefined,
      requestReferer: req.headers.referer as string | undefined,
    });
    res.json(result);
  } catch (error: any) {
    console.error("Gagal membuat order pembayaran:", error);
    res.status(error.statusCode || 500).json({ error: error.message || "Gagal membuat order pembayaran" });
  }
});

// Task 7 — manual registration form on the landing page's "Daftar Gratis"
// section (Task 9). Payload shape mirrors /api/payment/create above
// (name/email/whatsapp + the same utm_*/fbclid/fbp/fbc attribution fields),
// but this is NOT a payment/order — no `orders` row, no Doku, no "Lead"
// event. It grants the SAME 3-day trial provisionTrialUser gives a
// first-time Google sign-in (see resolveLoginAccess above — this endpoint
// is the second, and only other, caller of that same helper, by design).
app.post("/api/trial/register", async (req, res) => {
  try {
    // utm_source/medium/campaign/content/term/fbclid are accepted in the
    // payload (mirrors /api/payment/create) but deliberately UNUSED here —
    // there's no `orders` row for this non-payment endpoint to attribute
    // them to, and per the task spec they must not be force-persisted onto
    // `users`. Only fbp/fbc actually matter here (forwarded to Meta CAPI
    // below) — fbclid itself is never sent as its own Meta CAPI field, it's
    // already embedded inside fbc by the fallback-cookie mechanism.
    const { name, email, whatsapp, fbp, fbc } = req.body;

    // Same validation as Landing.tsx's own handleSubmit (client-side) —
    // duplicated here because this endpoint must also be safe to call
    // directly, not just from a form that already validated.
    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: "Harap masukkan nama Anda" });
    }
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!email || !emailRegex.test(email)) {
      return res.status(400).json({ error: "Format email tidak valid" });
    }
    const whatsappDigits = String(whatsapp || "").replace(/[^0-9]/g, "");
    if (whatsappDigits.length < 9) {
      return res.status(400).json({ error: "Nomor WhatsApp tidak valid" });
    }

    const existingResult = await pool.query(`SELECT * FROM users WHERE email = $1`, [email]);
    const existing = existingResult.rows[0];

    if (existing) {
      if (existing.status === "active") {
        // Already a paying customer — nothing to provision, just remind
        // them they already have full access. Not an error: the form
        // doesn't know their status ahead of time, this is a normal outcome.
        return res.json({
          status: "already_active",
          message: "Kamu sudah punya akses penuh, cek email untuk link masuk.",
        });
      }
      if (existing.status === "trial") {
        // Anti-abuse (explicit constraint): re-submitting the form must NEVER
        // reset/extend trial_started_at/trial_ends_at — only refresh
        // name/whatsapp if they changed, and resend the SAME access email.
        // Idempotent by design: safe to call this branch any number of times.
        await pool.query(
          `UPDATE users SET name = COALESCE($2, name), whatsapp = COALESCE($3, whatsapp) WHERE id = $1`,
          [existing.id, name || null, whatsapp || null]
        );
        sendTrialAccessEmail({ name: name || existing.name, email, isResend: true });
        return res.json({
          status: "trial_resent",
          message: "Kamu sudah terdaftar, kami kirim ulang email akses ke inbox kamu.",
        });
      }
      // status === 'pending' or 'suspended' — an old/blocked account from
      // before this trial feature existed. Per the explicit product
      // decision: NOT retroactively granted a trial, rejected with a clear
      // reason instead of a generic error.
      return res.status(403).json({
        status: "blocked",
        error: "Akun ini sudah terdaftar sebelumnya. Silakan hubungi support kami untuk bantuan.",
      });
    }

    // Genuinely brand-new email — SAME helper resolveLoginAccess uses for a
    // first-time Google sign-in, see its own comment for why this must stay
    // the one and only place that decides what "start a trial" means.
    const user = await provisionTrialUser(email, { name, whatsapp });
    sendTrialAccessEmail({ name, email });

    // Meta CAPI counterpart to the client-side `fbq('track',
    // 'CompleteRegistration', ...)` call (Landing.tsx) — same event_id
    // (this new user's id) on both sides so Meta dedupes them into one
    // event, same pattern as "Lead"/orderCode above. Deliberately no
    // value/currency: this isn't a transaction. Fire-and-forget, same
    // footing as every other Meta CAPI call in this file — a failed send
    // must never fail the registration response.
    const forwardedFor = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    const resolvedFbp = (typeof fbp === "string" && fbp) || (req.cookies?._fbp as string | undefined) || undefined;
    const resolvedFbc = (typeof fbc === "string" && fbc) || (req.cookies?._fbc as string | undefined) || undefined;
    sendMetaCapiEvent("CompleteRegistration", user.id, {
      eventSourceUrl: req.headers.referer as string | undefined,
      userData: {
        email,
        phone: whatsapp || undefined,
        clientIpAddress: resolveVisitorIp(req) || forwardedFor || req.socket.remoteAddress || undefined,
        clientUserAgent: req.headers["user-agent"] as string | undefined,
        fbp: resolvedFbp,
        fbc: resolvedFbc,
      },
    }).catch((err: any) => {
      console.error("Gagal mengirim event Meta CAPI (CompleteRegistration):", err.message);
    });

    notifyAdminPush(`Trial Baru: ${email}`, name || "");

    res.json({
      status: "trial_started",
      userId: user.id,
      message: "Trial 3 hari kamu sudah aktif! Cek email kamu untuk link masuk ke aplikasi.",
    });
  } catch (error: any) {
    console.error("Gagal mendaftarkan trial:", error);
    res.status(500).json({ error: error.message || "Gagal mendaftarkan trial" });
  }
});

// Poll order status from the landing page. Lazily flips a stale pending order to
// 'expired' the moment it's checked past its expires_at — no cron job needed.
app.get("/api/payment/status/:order_code", async (req, res) => {
  try {
    const { order_code } = req.params;
    const result = await pool.query(`SELECT * FROM orders WHERE order_code = $1`, [order_code]);
    let order = result.rows[0];
    if (!order) {
      return res.status(404).json({ error: "Order tidak ditemukan" });
    }

    if (order.status === "pending" && new Date(order.expires_at).getTime() < Date.now()) {
      const updateResult = await pool.query(
        `UPDATE orders SET status = 'expired' WHERE order_code = $1 AND status = 'pending' RETURNING *`,
        [order_code]
      );
      order = updateResult.rows[0] || order;
    }

    res.json({
      order_code: order.order_code,
      status: order.status,
      channel: order.channel,
      total_amount: Number(order.total_amount),
    });
  } catch (error: any) {
    console.error("Gagal mengambil status order:", error);
    res.status(500).json({ error: error.message || "Gagal mengambil status order" });
  }
});

// ==========================================
// Doku Checkout (Non-SNAP) — automatic payment webhook
// ==========================================
// Doku POSTs here after a customer completes payment on their hosted
// checkout page (VA/QRIS/e-wallet/card — whatever method the customer
// picked there). This is what makes activation automatic now — there is NO
// manual admin-confirm fallback anymore (full-replace), so this webhook
// (or the customer/admin re-checking status after paying, which just polls
// the same order row this updates) is the only way an order ever reaches
// 'settlement'.
//
// PUBLIC endpoint (no auth) — signature verification below is therefore
// load-bearing, not defense-in-depth: anyone who could POST an unsigned/
// forged "SUCCESS" notification here would be able to activate any order
// (i.e. any account) for free. Reject BEFORE touching req.body for
// anything beyond what verification itself needs.
app.post("/api/payment/doku/notification", async (req, res) => {
  const requestTarget = "/api/payment/doku/notification";
  try {
    // Needs the EXACT raw bytes Doku sent (see the express.json `verify`
    // callback near the top of this file) — re-serializing req.body after
    // JSON.parse can reorder keys/change whitespace and produce a different
    // (wrong) digest than what Doku signed.
    const rawBody: Buffer | undefined = (req as any).rawBody;
    if (!rawBody) {
      console.error("[Doku webhook] raw body tidak tersedia (express.json verify callback tidak terpasang?).");
      return res.status(500).json({ responseCode: "5000000", responseMessage: "Internal error" });
    }

    const isValid = verifyDokuNotificationSignature(req.headers as any, rawBody, requestTarget);
    if (!isValid) {
      // Deliberately no detail in the log about WHY it failed (no header/key
      // dump) — just enough to know a bad notification arrived.
      console.warn("[Doku webhook] Signature tidak valid, request ditolak (401).");
      return res.status(401).json({ responseCode: "4010000", responseMessage: "Invalid signature" });
    }

    const invoiceNumber: string | undefined = req.body?.order?.invoice_number;
    const transactionStatus: string | undefined = req.body?.transaction?.status;
    if (!invoiceNumber) {
      console.warn("[Doku webhook] Payload valid signature tapi tanpa order.invoice_number, ditolak (400).");
      return res.status(400).json({ responseCode: "4000000", responseMessage: "Missing order.invoice_number" });
    }

    console.log(`[Doku webhook] Notifikasi diterima untuk order ${invoiceNumber}, status=${transactionStatus}.`);

    if (transactionStatus === "SUCCESS") {
      // confirmOrderRecord is the SAME function the (now-removed) admin
      // manual button used to call, and is itself atomically idempotent —
      // a retried/duplicate notification for an already-settlement order
      // just observes alreadyConfirmed:true and does nothing more (no
      // double email, no double activation).
      const outcome = await confirmOrderRecord(invoiceNumber, "webhook");
      if (outcome.ok === false) {
        // Order genuinely doesn't exist — nothing a retry will fix either,
        // but still ack 200 so Doku doesn't keep hammering us over it.
        console.error(`[Doku webhook] Order ${invoiceNumber} tidak ditemukan saat konfirmasi.`);
      } else {
        console.log(`[Doku webhook] Order ${invoiceNumber} dikonfirmasi (alreadyConfirmed=${outcome.alreadyConfirmed}).`);
      }
    }
    // Any other status (PENDING/EXPIRED/FAILED/…) — no action, just ack.

    res.status(200).json({ responseCode: "2000700", responseMessage: "Successful" });
  } catch (error: any) {
    console.error("[Doku webhook] Gagal memproses notifikasi:", error.message);
    res.status(500).json({ responseCode: "5000000", responseMessage: "Internal error" });
  }
});

// Task 6 — Activity Log retention (14 days). `activityLog` lives inside each
// account's user_app_data JSONB blob (same read-through as the admin
// endpoint above), so "DELETE ... WHERE created_at < ..." doesn't apply
// directly — there's no separate SQL table/rows to delete, just an array
// field to trim. Mirrors this file's existing background-sweep convention
// (see runReminderPushSweep below): scan, filter in JS, write back only the
// rows that actually changed.
const ACTIVITY_LOG_RETENTION_DAYS = 14;
const ACTIVITY_LOG_CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000; // once a day is plenty for a 14-day window

async function runActivityLogCleanup() {
  try {
    const cutoffMs = Date.now() - ACTIVITY_LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    // jsonb_array_length guard skips accounts with an empty/missing
    // activityLog entirely — no point pulling their whole data blob just to
    // find nothing to trim.
    const dataRows = await pool.query(
      `SELECT user_id, data FROM user_app_data
       WHERE jsonb_typeof(data->'activityLog') = 'array' AND jsonb_array_length(data->'activityLog') > 0`
    );

    let trimmedUsers = 0;
    for (const row of dataRows.rows) {
      const data = row.data || {};
      const log: any[] = Array.isArray(data.activityLog) ? data.activityLog : [];
      const kept = log.filter((entry) => {
        const t = new Date(entry?.timestamp).getTime();
        // Defensive: an entry with a missing/unparseable timestamp is kept
        // rather than silently discarded — better to over-retain a
        // malformed entry than lose user data to a parsing edge case.
        return !Number.isFinite(t) || t >= cutoffMs;
      });
      if (kept.length === log.length) continue; // nothing older than 14 days here

      await pool.query(
        `UPDATE user_app_data SET data = $2, updated_at = now() WHERE user_id = $1`,
        [row.user_id, JSON.stringify({ ...data, activityLog: kept })]
      );
      trimmedUsers++;
    }
    if (trimmedUsers > 0) {
      console.log(`Activity log cleanup: trimmed entries older than ${ACTIVITY_LOG_RETENTION_DAYS} hari untuk ${trimmedUsers} akun.`);
    }
  } catch (error: any) {
    // Best-effort by design — same footing as runReminderPushSweep: a
    // failed sweep must never crash the server or block the next tick.
    console.error("Activity log cleanup gagal (akan dicoba lagi tick berikutnya):", error.message);
  }
}

// Task 5 (prompt-admin-console-perbaikan.md) — app_open_logs retention: a
// plain DELETE on an indexed opened_at column (idx_app_open_logs_opened_at),
// nothing per-row to inspect like the JSONB activity-log cleanup above, so a
// single query is enough. Every 3 hours per the prompt, not daily — this
// table can grow much faster (every app open/resume, not just user actions).
const APP_OPEN_LOG_RETENTION_DAYS = 7;
const APP_OPEN_LOG_CLEANUP_INTERVAL_MS = 3 * 60 * 60 * 1000;

async function runAppOpenLogCleanup() {
  try {
    const result = await pool.query(
      `DELETE FROM app_open_logs WHERE opened_at < now() - interval '${APP_OPEN_LOG_RETENTION_DAYS} days'`
    );
    if ((result.rowCount || 0) > 0) {
      console.log(`App-open log cleanup: menghapus ${result.rowCount} baris lebih dari ${APP_OPEN_LOG_RETENTION_DAYS} hari.`);
    }
  } catch (error: any) {
    console.error("App-open log cleanup gagal (akan dicoba lagi tick berikutnya):", error.message);
  }
}

// Task 3 + Task 4 (prompt-admin-console-perbaikan.md) — pending order
// housekeeping: a 30-minute-ish "belum bayar?" nudge email for LICENSE
// orders, and a proactive 2-hour auto-cancel for ANY still-unpaid order.
// Run on the same tick, per the prompt's own suggestion ("bisa digabung
// dengan job Task 3/4").
const ORDER_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

// Widened to a 30-40 minute window rather than the prompt's literal
// "30-35" — a 5-minute sweep tick landing exactly inside a 5-minute-wide
// window is fragile against any tick delay/jitter on a long-running
// process. follow_up_sent_at already guarantees no double-send regardless
// of window width, so the extra margin costs nothing.
async function runOrderFollowUpSweep() {
  try {
    const result = await pool.query(
      `SELECT * FROM orders
       WHERE status = 'pending' AND order_type = 'license' AND follow_up_sent_at IS NULL
         AND created_at <= now() - interval '30 minutes'
         AND created_at > now() - interval '40 minutes'`
    );
    for (const order of result.rows) {
      sendOrderFollowUpEmail(order);
      await pool.query(`UPDATE orders SET follow_up_sent_at = now() WHERE id = $1`, [order.id]);
      notifyAdminPush(`Follow-up Terkirim: ${order.order_code}`, `Ke ${order.email}`);
    }
  } catch (error: any) {
    console.error("Order follow-up sweep gagal (akan dicoba lagi tick berikutnya):", error.message);
  }
}

// Task 8 — one-shot "trial habis, yuk bayar" reminder email. Deliberately NO
// upper-bound window (unlike runOrderFollowUpSweep's 30-40 minute window
// above) — there's no narrow "moment" this needs to land in, just "some tick
// after trial_ends_at has passed", so the `trial_payment_reminder_sent_at IS
// NULL` guard alone is enough to keep this idempotent regardless of how many
// ticks late it gets caught (a restarted server, a slow tick, etc. all still
// send exactly once, never zero, never twice).
async function runTrialPaymentReminderSweep() {
  try {
    const result = await pool.query(
      `SELECT id, name, email FROM users
       WHERE status = 'trial' AND trial_ends_at <= now() AND trial_payment_reminder_sent_at IS NULL`
    );
    for (const user of result.rows) {
      sendTrialPaymentReminderEmail(user);
      await pool.query(`UPDATE users SET trial_payment_reminder_sent_at = now() WHERE id = $1`, [user.id]);
      notifyAdminPush(`Trial Habis: ${user.email}`, "Email pengingat pembayaran terkirim");
    }
  } catch (error: any) {
    console.error("Trial payment-reminder sweep gagal (akan dicoba lagi tick berikutnya):", error.message);
  }
}

// Distinct from (and firing well before) the existing LAZY 24-hour expiry in
// GET /api/payment/status/:order_code — this is a proactive sweep so a push
// notification actually has a "moment" to fire on, which the lazy path (only
// checked when someone happens to poll) doesn't reliably have. Reuses the
// SAME 'expired' status as that lazy path (Task 0 found no separate enum
// value for "proactively timed out" vs "customer polled past deadline" —
// 'cancelled' is reserved for the admin's own explicit Cancel button), and
// is NOT scoped to order_type like Task 3's follow-up is — the prompt places
// no such restriction on the auto-cancel. The UPDATE...WHERE is atomic: a
// Doku webhook confirming this exact order at nearly the same instant either
// wins the race (status already isn't 'pending' by the time this runs, 0
// rows touched) or loses it (confirmOrderRecord's own `status != 'settlement'`
// guard then no-ops) — a read-then-write here could double-apply, this can't.
async function runOrderAutoCancelSweep() {
  try {
    const result = await pool.query(
      `UPDATE orders SET status = 'expired'
       WHERE status = 'pending' AND created_at <= now() - interval '2 hours'
       RETURNING order_code, name, email, created_at`
    );
    for (const order of result.rows) {
      notifyAdminPush(
        `Order Dibatalkan Otomatis: ${order.order_code}`,
        `${order.name || order.email} — dibuat ${new Date(order.created_at).toLocaleString("id-ID")}, 2 jam tanpa pembayaran`
      );
    }
  } catch (error: any) {
    console.error("Order auto-cancel sweep gagal (akan dicoba lagi tick berikutnya):", error.message);
  }
}

// Task 7 — daily 20:00 (device-local) "sudah input transaksi hari ini?"
// broadcast to every active push subscriber, independent of each account's
// own custom reminders/debts above (those still work exactly the same,
// unaffected by this). v12: PER-OWNER-timezone instead of one global
// "20:00 WIB for everyone" check — see getDatePartsInTimeZone above — so a
// WITA/WIT (or overseas) user's 20:00 fires at THEIR actual 20:00, not
// Jakarta's. In-memory map tracks, per owner user id, the local calendar
// date this last fired for, so the 5-minute-granularity sweep tick below
// doesn't double-send within the ~5 minute window it catches 20:00 in —
// resets naturally at that owner's local midnight since the date string
// changes. A server restart could in theory cause a second send on the same
// day if it happens to restart inside that same 5-minute window — an
// acceptable, extremely rare edge case (same "worst case: fires once extra,
// never data loss" tolerance as the reminder sweep above), not worth a
// DB-backed flag.
const lastDailyTransactionReminderDateByUser = new Map<string, string>();

// v12 (was hand-rolled fixed-WIB/UTC+7 math): every reminder time the user
// picks in the UI is a wall-clock time in THEIR OWN device's timezone — not
// necessarily WIB. Indonesia alone spans 3 zones (WIB/WITA/WIT), so hard-
// coding +7 fired a WITA/WIT user's reminder up to 1-2 hours off, and any
// non-Indonesian install would be off by however many hours entirely. Uses
// Node's built-in `Intl` (full ICU, ships with Node — no new dependency) to
// read wall-clock parts in an ARBITRARY IANA zone, DST-aware. `timeZone`
// comes from data.settings.timezone (see App.tsx capturing
// Intl.DateTimeFormat().resolvedOptions().timeZone on every load/save) —
// 'Asia/Jakarta' (WIB) is only the fallback for an account whose client
// hasn't saved one yet (old data, or push firing before the first save).
function getDatePartsInTimeZone(now: Date, timeZone: string): { dateStr: string; hour: number; minute: number; dayOfWeek: number; dayOfMonth: number } {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hour12: false, weekday: "short",
    }).formatToParts(now);
  } catch {
    // Unknown/invalid IANA zone string (corrupted setting, or a typo) —
    // fall back to WIB rather than let the whole sweep throw for one account.
    return getDatePartsInTimeZone(now, "Asia/Jakarta");
  }
  const get = (type: string) => parts.find((p) => p.type === type)?.value || "";
  const year = get("year"), month = get("month"), day = get("day");
  // Intl gives "24" for midnight hour with hour12:false in some engines —
  // normalize to 0 so minute-of-day math below stays correct.
  const hour = Number(get("hour")) % 24;
  const minute = Number(get("minute"));
  const weekdayShort = get("weekday").toLowerCase();
  const weekdayMap: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
  return {
    dateStr: `${year}-${month}-${day}`,
    hour,
    minute,
    dayOfWeek: weekdayMap[weekdayShort] ?? new Date(`${year}-${month}-${day}T00:00:00Z`).getUTCDay(),
    dayOfMonth: Number(day),
  };
}

const DEFAULT_REMINDER_TIMEZONE = "Asia/Jakarta";

async function runDailyTransactionReminderSweep() {
  if (!isPushConfigured()) return;
  try {
    const now = new Date();
    // push_subscriptions.user_id is the OWNER's id (see the comment on that
    // table in db/schema.sql), so grouping by it here and reading THAT
    // owner's own settings.timezone is exactly the right per-account zone —
    // a collaborator's device subscribing still fires on the account
    // owner's local 20:00, consistent with every other per-account setting.
    const rows = await pool.query(
      `SELECT ps.id, ps.user_id, ps.endpoint, ps.p256dh, ps.auth, uad.data->'settings'->>'timezone' AS timezone
       FROM push_subscriptions ps
       LEFT JOIN user_app_data uad ON uad.user_id = ps.user_id`
    );
    if (rows.rowCount === 0) return;

    const subsByUser = new Map<string, { id: string; endpoint: string; p256dh: string; auth: string }[]>();
    const timeZoneByUser = new Map<string, string>();
    for (const row of rows.rows) {
      const list = subsByUser.get(row.user_id) || [];
      list.push(row);
      subsByUser.set(row.user_id, list);
      timeZoneByUser.set(row.user_id, row.timezone || DEFAULT_REMINDER_TIMEZONE);
    }

    let totalSent = 0;
    for (const [userId, subs] of subsByUser) {
      const timeZone = timeZoneByUser.get(userId) || DEFAULT_REMINDER_TIMEZONE;
      const { dateStr, hour, minute } = getDatePartsInTimeZone(now, timeZone);
      // 20:00–20:04 local window — matches this sweep's 5-minute tick
      // interval (REMINDER_PUSH_INTERVAL_MS) so it fires exactly once as
      // soon as the window opens, without needing sub-minute precision.
      if (hour !== 20 || minute >= 5) continue;
      if (lastDailyTransactionReminderDateByUser.get(userId) === dateStr) continue; // already sent today
      lastDailyTransactionReminderDateByUser.set(userId, dateStr);

      const { sent, expiredIds } = await sendPushToSubscriptions(subs, {
        title: "Sudah catat transaksi hari ini?",
        body: "Jangan lupa input pemasukan/pengeluaran hari ini biar catatan keuanganmu tetap rapi.",
        icon: "/logo.png",
      });
      totalSent += sent;
      if (expiredIds.length > 0) {
        await pool.query(`DELETE FROM push_subscriptions WHERE id = ANY($1::uuid[])`, [expiredIds]);
      }
    }
    if (totalSent > 0) {
      console.log(`Daily transaction reminder (20:00 waktu lokal masing-masing akun) terkirim ke ${totalSent} subscription.`);
    }
  } catch (error: any) {
    // Best-effort by design, same footing as runReminderPushSweep — never
    // crash the server or block the next tick.
    console.error("Daily transaction reminder sweep gagal:", error.message);
  }
}

// ==========================================
// Landing Page Analytics (public tracking + admin read)
// ==========================================

// Public, anonymous — called fire-and-forget from Landing.tsx on mount.
// Responds immediately; the best-effort geolocation lookup + DB insert happen
// after the response so a slow/failed ip-api.com call can never make a
// visitor's browser wait, and a failure here can never surface as a broken
// landing page.
// True for any IPv4/IPv6 address that's private, loopback, or link-local —
// ip-api.com can never resolve a location for these (dev laptop, LAN phone
// testing, or a proxy header that wasn't actually set), so there's no point
// spending a lookup on them.
function isPrivateOrLocalIp(ipRaw: string): boolean {
  if (!ipRaw) return true;
  const ip = ipRaw.replace(/^::ffff:/i, ""); // unwrap IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1)
  if (
    /^127\./.test(ip) ||
    /^10\./.test(ip) ||
    /^192\.168\./.test(ip) ||
    /^169\.254\./.test(ip) ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)
  ) {
    return true;
  }
  if (ip === "::1" || /^fe80:/i.test(ip) || /^f[cd][0-9a-f]{2}:/i.test(ip)) {
    return true;
  }
  return false;
}

// Resolves the actual visitor IP behind Cloudflare Tunnel. `CF-Connecting-IP`
// is set by Cloudflare's edge to the real client IP and can't be spoofed by
// the client (Cloudflare overwrites it) — that's the reliable one in
// production. `X-Forwarded-For` (first hop) is the fallback for any other
// proxy setup. `req.socket.remoteAddress` is the LAST resort and is USUALLY
// WRONG in production (it's the tunnel/Docker-internal hop, not the visitor)
// — it only reflects the real visitor when there's no proxy in front at all,
// i.e. plain local dev.
function resolveVisitorIp(req: express.Request): string {
  const cfIp = req.headers["cf-connecting-ip"];
  if (typeof cfIp === "string" && cfIp.trim()) return cfIp.trim();

  const forwardedFor = req.headers["x-forwarded-for"];
  const forwardedStr = Array.isArray(forwardedFor) ? forwardedFor[0] : forwardedFor;
  if (forwardedStr) {
    const first = forwardedStr.split(",")[0].trim();
    if (first) return first;
  }

  return req.socket.remoteAddress || "";
}

// ~60% pengunjung punya fbevents.js (Meta Pixel) diblokir ad-blocker/DNS
// filter — untuk mereka cookie _fbp/_fbc (yang normalnya dibuat SCRIPT Pixel
// itu sendiri) tidak pernah terbentuk sama sekali, jadi event CAPI cuma bawa
// IP+User-Agent, lemah untuk pencocokan identitas Meta. 90 hari meniru masa
// berlaku cookie Pixel asli.
const FBP_FBC_COOKIE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

app.post("/api/track/pageview", (req, res) => {
  // Declared here (not inside the first try block below) so the Meta CAPI
  // try block further down — deliberately separate from the internal-
  // analytics try block, see its own comment — can still reference them.
  const path = typeof req.body?.path === "string" ? req.body.path.slice(0, 500) : "/";
  const ip = resolveVisitorIp(req);

  // Fallback first-party _fbp/_fbc — HARUS dihitung & di-set (res.cookie)
  // SEBELUM res.json di bawah, karena sekali header response terkirim,
  // cookie baru tidak akan pernah sampai ke browser. Kalau cookie bikinan
  // Pixel SUDAH ada (browser yang Pixel-nya TIDAK diblokir), nilai itu yang
  // dipakai — server di sini cuma mengisi kekosongan, tidak pernah menimpa.
  // Sengaja BUKAN httpOnly: fbevents.js sendiri perlu bisa baca cookie ini
  // lewat document.cookie untuk pengunjung yang Pixel-nya jalan normal —
  // kalau httpOnly, nilai versi browser vs versi server akan beda dan
  // dedup event_id jadi kacau.
  const cookieOpts = {
    path: "/",
    maxAge: FBP_FBC_COOKIE_MAX_AGE_MS,
    sameSite: "lax" as const,
    secure: true,
  };

  let fbp = req.cookies?._fbp as string | undefined;
  if (!fbp) {
    // Format resmi Meta: fb.<subdomain_index>.<unix_ms>.<random>
    fbp = `fb.1.${Date.now()}.${crypto.randomInt(1_000_000_000, 9_999_999_999)}`;
    res.cookie("_fbp", fbp, cookieOpts);
  }

  let fbc = req.cookies?._fbc as string | undefined;
  if (!fbc) {
    const fbclid =
      (typeof req.body?.fbclid === "string" && req.body.fbclid) ||
      (typeof req.query?.fbclid === "string" && req.query.fbclid) ||
      undefined;
    // Tanpa fbclid tidak ada apa pun yang bisa dibentuk jadi _fbc — beda
    // dengan _fbp yang randomnya bisa dibuat kapan saja, _fbc secara
    // definisi HARUS mengandung fbclid asli dari klik iklan.
    if (fbclid) {
      fbc = `fb.1.${Date.now()}.${fbclid}`;
      res.cookie("_fbc", fbc, cookieOpts);
    }
  }

  res.json({ success: true });

  (async () => {
    try {
      const { deviceType, browser, os } = parseUserAgent(req.headers["user-agent"] as string | undefined);
      const referrer = (req.headers["referer"] as string | undefined)?.slice(0, 500) || null;
      const utm_source = typeof req.body?.utm_source === "string" ? req.body.utm_source.slice(0, 200) : null;
      const utm_medium = typeof req.body?.utm_medium === "string" ? req.body.utm_medium.slice(0, 200) : null;
      const utm_campaign = typeof req.body?.utm_campaign === "string" ? req.body.utm_campaign.slice(0, 200) : null;

      // Best-effort geolocation. Private/local IPs (dev laptop, LAN phone
      // testing) are recorded explicitly as "Lokal/Dev" instead of NULL, so
      // it's obvious from the Analytics tab that this is expected test
      // traffic rather than a broken lookup. Only a REAL public IP (which
      // only shows up once this is actually deployed behind Cloudflare) ever
      // reaches ip-api.com.
      let country: string | null = null;
      let city: string | null = null;
      if (isPrivateOrLocalIp(ip)) {
        country = "Lokal/Dev";
      } else {
        try {
          const geoController = new AbortController();
          const geoTimeout = setTimeout(() => geoController.abort(), 3000);
          const geoRes = await fetch(`http://ip-api.com/json/${encodeURIComponent(ip)}`, {
            signal: geoController.signal,
          });
          clearTimeout(geoTimeout);
          if (!geoRes.ok) {
            console.warn(`Lookup geolokasi IP gagal — ip-api.com merespons HTTP ${geoRes.status} untuk IP ${ip}`);
          } else {
            const geo: any = await geoRes.json();
            if (geo.status === "success") {
              country = geo.country || null;
              city = geo.city || null;
            } else {
              console.warn(`Lookup geolokasi IP gagal — ip-api.com: ${geo.message || geo.status} untuk IP ${ip}`);
            }
          }
        } catch (geoErr: any) {
          console.warn(`Lookup geolokasi IP gagal (timeout/exception) untuk IP ${ip}:`, geoErr.message);
        }
      }

      await pool.query(
        `INSERT INTO page_views (path, ip_address, country, city, device_type, browser, os, referrer, utm_source, utm_medium, utm_campaign)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [path, ip || null, country, city, deviceType, browser, os, referrer, utm_source, utm_medium, utm_campaign]
      );
    } catch (error: any) {
      console.error("Gagal mencatat page view:", error.message);
    }

    // Server-side Meta CAPI counterpart to the browser Pixel's
    // fbq('track', 'PageView', ..., { eventID }) call (see src/main.tsx) —
    // deliberately a SEPARATE try/catch from the internal analytics block
    // above so a Meta API failure can never affect (or be affected by) the
    // page_views insert, and vice versa. `eventId` is generated once
    // client-side (src/main.tsx) and forwarded here unchanged so Meta
    // dedupes this against the matching browser event instead of counting
    // both — see the same event_id pattern already used for "Lead"/
    // "OrderConfirmed" above. Falls back to a fresh id for a request that
    // somehow arrives without one (e.g. a stale cached bundle mid-deploy) —
    // that event just won't dedupe with anything, better than dropping it.
    try {
      const eventId = typeof req.body?.eventId === "string" && req.body.eventId ? req.body.eventId : crypto.randomUUID();
      // `fbp`/`fbc` sudah dihitung di atas (sebelum res.json) — entah dibaca
      // dari cookie asli bikinan Pixel (req.cookies), atau baru saja
      // di-generate sebagai fallback first-party di atas. TIDAK dibaca ulang
      // dari req.cookies di sini karena res.cookie() yang baru dipanggil di
      // atas tidak akan pernah tercermin balik ke req.cookies pada request
      // yang sama (itu efeknya baru kelihatan di request BERIKUTNYA).
      await sendMetaCapiEvent("PageView", eventId, {
        eventSourceUrl: `${process.env.APP_URL || ""}${path}`,
        userData: {
          clientIpAddress: ip || undefined,
          clientUserAgent: req.headers["user-agent"] as string | undefined,
          fbp: fbp || undefined,
          fbc: fbc || undefined,
        },
      });
    } catch (error: any) {
      console.error("Gagal mengirim event Meta CAPI (PageView):", error.message);
    }
  })();
});

// Task 5 (prompt-admin-console-perbaikan.md) — "kapan & dari kota mana akun
// ini membuka aplikasi", for the Admin Console's per-user history. Silent by
// design (constraint: no browser geolocation permission prompt of any kind)
// — purely server-side IP resolution, same ip-api.com service and
// CF-Connecting-IP-first resolution as the landing-page analytics above,
// just also asking for regionName (province) which that endpoint doesn't
// need. Responds immediately, same fire-and-forget-after-response shape as
// /api/track/pageview, so a slow/failed geo lookup can never delay the app
// actually loading for the user who triggered it.
app.post("/api/app-open", requireSession, (req, res) => {
  res.json({ success: true });
  const userId = (req as any).user.id;

  (async () => {
    try {
      const ip = resolveVisitorIp(req);
      let city: string | null = null;
      let region: string | null = null;
      if (isPrivateOrLocalIp(ip)) {
        city = "Lokal/Dev";
      } else {
        try {
          const geoController = new AbortController();
          const geoTimeout = setTimeout(() => geoController.abort(), 3000);
          const geoRes = await fetch(`http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,message,city,regionName`, {
            signal: geoController.signal,
          });
          clearTimeout(geoTimeout);
          if (geoRes.ok) {
            const geo: any = await geoRes.json();
            if (geo.status === "success") {
              city = geo.city || null;
              region = geo.regionName || null;
            } else {
              console.warn(`Lookup geolokasi app-open gagal — ip-api.com: ${geo.message || geo.status} untuk IP ${ip}`);
            }
          } else {
            console.warn(`Lookup geolokasi app-open gagal — ip-api.com merespons HTTP ${geoRes.status} untuk IP ${ip}`);
          }
        } catch (geoErr: any) {
          console.warn(`Lookup geolokasi app-open gagal (timeout/exception) untuk IP ${ip}:`, geoErr.message);
        }
      }

      await pool.query(
        `INSERT INTO app_open_logs (user_id, city, region) VALUES ($1, $2, $3)`,
        [userId, city, region]
      );
    } catch (error: any) {
      console.error("Gagal mencatat app-open log:", error.message);
    }
  })();
});

// Aggregated + detail landing-page analytics for the Admin Console's
// Analytics tab. `from`/`to` are optional YYYY-MM-DD query params (default:
// last 30 days). "Unique visitor" = distinct (ip, day) pairs — a simple,
// storage-free approximation; good enough for directional traffic reading,
// not exact dedup across VPNs/shared IPs.
app.get("/api/admin/analytics/pageviews", requireAdmin, async (req, res) => {
  try {
    const { from, to } = req.query;
    const fromDate = typeof from === "string" && from ? from : null;
    const toDate = typeof to === "string" && to ? to : null;

    const whereClauses: string[] = [];
    const params: any[] = [];
    if (fromDate) {
      params.push(fromDate);
      whereClauses.push(`visited_at >= $${params.length}::date`);
    } else {
      whereClauses.push(`visited_at >= now() - interval '30 days'`);
    }
    if (toDate) {
      params.push(toDate);
      whereClauses.push(`visited_at < ($${params.length}::date + interval '1 day')`);
    }
    const whereSql = `WHERE ${whereClauses.join(" AND ")}`;

    const summaryResult = await pool.query(
      `SELECT
         COUNT(*) AS total_views,
         COUNT(DISTINCT (ip_address, date_trunc('day', visited_at))) AS unique_visitors
       FROM page_views
       ${whereSql}`,
      params
    );

    // Capped at the 300 most recent matching rows — the summary counts above
    // are NOT capped (computed via SQL aggregates over the full filtered set).
    const rowsResult = await pool.query(
      `SELECT id, path, ip_address, country, city, device_type, browser, os, referrer, utm_source, utm_medium, utm_campaign, visited_at
       FROM page_views
       ${whereSql}
       ORDER BY visited_at DESC
       LIMIT 300`,
      params
    );

    // Breakdown charts for the Analytics tab (location/browser/device) — each
    // computed via SQL GROUP BY over the FULL filtered set (same whereSql/
    // params as the summary counts above), not just the capped 300 rows the
    // table shows. NULL country/browser/device_type (geo lookup failed, or a
    // browser UA we don't recognize) is grouped under "Tidak diketahui"
    // rather than dropped, so the breakdown total still matches totalViews.
    const [countryBreakdown, browserBreakdown, deviceBreakdown] = await Promise.all([
      pool.query(
        `SELECT COALESCE(country, 'Tidak diketahui') AS label, COUNT(*) AS count
         FROM page_views ${whereSql}
         GROUP BY label ORDER BY count DESC LIMIT 8`,
        params
      ),
      pool.query(
        `SELECT COALESCE(browser, 'Tidak diketahui') AS label, COUNT(*) AS count
         FROM page_views ${whereSql}
         GROUP BY label ORDER BY count DESC LIMIT 8`,
        params
      ),
      pool.query(
        `SELECT COALESCE(device_type, 'Tidak diketahui') AS label, COUNT(*) AS count
         FROM page_views ${whereSql}
         GROUP BY label ORDER BY count DESC LIMIT 8`,
        params
      ),
    ]);

    res.json({
      totalViews: Number(summaryResult.rows[0].total_views),
      uniqueVisitors: Number(summaryResult.rows[0].unique_visitors),
      rows: rowsResult.rows,
      rowsTruncated: rowsResult.rowCount === 300,
      countryBreakdown: countryBreakdown.rows.map((r) => ({ label: r.label, count: Number(r.count) })),
      browserBreakdown: browserBreakdown.rows.map((r) => ({ label: r.label, count: Number(r.count) })),
      deviceBreakdown: deviceBreakdown.rows.map((r) => ({ label: r.label, count: Number(r.count) })),
    });
  } catch (error: any) {
    console.error("Gagal memuat analitik page view:", error);
    res.status(500).json({ error: error.message || "Gagal memuat analitik page view" });
  }
});

// ==========================================
// Customer Support (public contact form + admin inbox)
// ==========================================

const SUPPORT_CATEGORIES = ["Pertanyaan", "Saran", "Keluhan", "Laporan Bug", "Lainnya"];

app.post("/api/support/submit", async (req, res) => {
  try {
    const { name, email, category, message } = req.body || {};
    if (!name || !email || !category || !message) {
      return res.status(400).json({ error: "Nama, email, kategori, dan pesan wajib diisi" });
    }
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return res.status(400).json({ error: "Format email tidak valid" });
    }
    if (!SUPPORT_CATEGORIES.includes(category)) {
      return res.status(400).json({ error: "Kategori tidak dikenali" });
    }
    if (String(message).length > 5000) {
      return res.status(400).json({ error: "Pesan terlalu panjang (maksimal 5000 karakter)" });
    }

    await pool.query(
      `INSERT INTO support_messages (name, email, category, message) VALUES ($1, $2, $3, $4)`,
      [String(name).slice(0, 200), String(email).slice(0, 200), category, String(message).slice(0, 5000)]
    );

    res.json({ success: true });

    // Task 2 (prompt-admin-console-perbaikan.md): no more email to
    // ADMIN_NOTIFY_EMAIL for an incoming support message — Task 7's admin
    // push list is a specific enumerated set of 4 events (new order,
    // auto-confirm, auto-cancel, follow-up sent) that deliberately does NOT
    // include "support message received", so this simply stops the email
    // with no replacement channel; admin sees it in the Support tab.
  } catch (error: any) {
    console.error("Gagal menyimpan pesan support:", error);
    res.status(500).json({ error: error.message || "Gagal mengirim pesan" });
  }
});

app.get("/api/admin/support", requireAdmin, async (req, res) => {
  try {
    const result = await pool.query(`SELECT * FROM support_messages ORDER BY created_at DESC`);
    res.json(result.rows);
  } catch (error: any) {
    console.error("Gagal memuat pesan support:", error);
    res.status(500).json({ error: error.message || "Gagal memuat pesan support" });
  }
});

app.patch("/api/admin/support/:id/status", requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body || {};
    if (!["new", "read", "replied"].includes(status)) {
      return res.status(400).json({ error: "Status tidak dikenali" });
    }
    const result = await pool.query(`UPDATE support_messages SET status = $1 WHERE id = $2 RETURNING id`, [status, id]);
    if (result.rowCount === 0) {
      return res.status(404).json({ error: "Pesan tidak ditemukan" });
    }
    res.json({ success: true });
  } catch (error: any) {
    console.error("Gagal memperbarui status pesan support:", error);
    res.status(500).json({ error: error.message || "Gagal memperbarui status pesan support" });
  }
});

// Admin's reply to a support message — saved to the DB either way, then
// emailed to the customer. UNLIKE the best-effort/silent notification emails
// elsewhere in this file (order confirmation, new-support-message alert),
// this send is AWAITED and its outcome reported back to the admin: they're
// actively replying to a real person and need to know immediately if it
// didn't go out, not days later when the customer says they never heard back.
app.post("/api/admin/support/:id/reply", requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { message } = req.body || {};
    if (!message || typeof message !== "string" || !message.trim()) {
      return res.status(400).json({ error: "Isi balasan tidak boleh kosong" });
    }
    if (message.length > 5000) {
      return res.status(400).json({ error: "Balasan terlalu panjang (maksimal 5000 karakter)" });
    }

    const msgResult = await pool.query(`SELECT * FROM support_messages WHERE id = $1`, [id]);
    const supportMsg = msgResult.rows[0];
    if (!supportMsg) {
      return res.status(404).json({ error: "Pesan tidak ditemukan" });
    }

    const replyText = message.trim();
    await pool.query(
      `UPDATE support_messages SET admin_reply = $1, replied_at = now(), status = 'replied' WHERE id = $2`,
      [replyText, id]
    );

    try {
      await sendEmail(
        supportMsg.email,
        `Re: [KantongKu Support] ${supportMsg.category || "Balasan"}`,
        `<p>Halo ${supportMsg.name},</p>
         <p>Terima kasih sudah menghubungi KantongKu Support. Berikut balasan kami untuk pesan Anda:</p>
         <blockquote style="border-left:3px solid #ccc;padding-left:12px;color:#555;margin-left:0;">${String(supportMsg.message).replace(/\n/g, "<br/>")}</blockquote>
         <p><b>Balasan:</b></p>
         <p>${replyText.replace(/\n/g, "<br/>")}</p>`,
        `Halo ${supportMsg.name},\n\nTerima kasih sudah menghubungi KantongKu Support. Pesan Anda:\n${supportMsg.message}\n\nBalasan kami:\n${replyText}`
      );
      res.json({ success: true, emailSent: true });
    } catch (emailErr: any) {
      console.error("Gagal mengirim email balasan support:", emailErr.message);
      // Balasan tetap tersimpan di DB — hanya pengiriman emailnya yang gagal.
      // Status 200 karena aksi utama (simpan balasan) berhasil; emailSent:false
      // + emailError memberi tahu admin secara eksplisit lewat UI, bukan silent.
      res.json({
        success: true,
        emailSent: false,
        emailError: emailErr.message || "Gagal mengirim email balasan",
      });
    }
  } catch (error: any) {
    console.error("Gagal menyimpan balasan pesan support:", error);
    res.status(500).json({ error: error.message || "Gagal menyimpan balasan pesan support" });
  }
});

// ==========================================
// Admin Console (manual payment confirmation + user management)
// ==========================================

// Single shared password, unrelated to the `users` table / Google OAuth.
app.post("/api/admin/login", (req, res) => {
  const { password } = req.body;
  if (!password || !process.env.ADMIN_PASSWORD || password !== process.env.ADMIN_PASSWORD) {
    return res.status(401).json({ error: "Password salah" });
  }
  res.cookie("admin_session", crypto.randomUUID(), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    signed: true,
    maxAge: 12 * 60 * 60 * 1000, // 12 hours
  });
  res.json({ success: true });
});

app.post("/api/admin/logout", (req, res) => {
  res.clearCookie("admin_session");
  res.json({ success: true });
});

// List orders, optionally filtered by status (e.g. ?status=pending).
// LEFT JOINs the owner's email for order_type='collaborator' rows so the
// Admin Console can show "untuk akun owner mana" without a second round-trip.
app.get("/api/admin/orders", requireAdmin, async (req, res) => {
  try {
    const { status } = req.query;
    const baseQuery = `
      SELECT o.*, ow.email AS collaborator_owner_email
      FROM orders o
      LEFT JOIN users ow ON ow.id = o.collaborator_owner_user_id
    `;
    const result =
      typeof status === "string" && status
        ? await pool.query(`${baseQuery} WHERE o.status = $1 ORDER BY o.created_at DESC`, [status])
        : await pool.query(`${baseQuery} ORDER BY o.created_at DESC`);
    res.json(result.rows);
  } catch (error: any) {
    console.error("Gagal memuat daftar order:", error);
    res.status(500).json({ error: error.message || "Gagal memuat daftar order" });
  }
});

// confirmOrderRecord below is idempotent (its UPDATE's `WHERE status !=
// 'settlement'` guard) — a retried Doku webhook notification for an
// already-settlement order just observes `alreadyConfirmed: true` and does
// nothing more, no double email/activation.
// Guide attachment (cicilan-ai-notifikasi Task 6) — lives in public/, NOT a
// bare assets/ folder as the prompt's own suggested path assumed: Task 0
// verification of the Dockerfile showed only `dist/` and `public/` get
// copied into the production image's final stage, so anything outside
// those two would silently never exist on the live server. Read lazily
// (not cached) and existence-checked every send — constraint requires a
// missing file to degrade the email gracefully, never fail it.
// Switched from a PDF to a single-page PNG (one-pager, easier to skim on a
// phone than a multi-page PDF) — same filename convention.
const GUIDE_ATTACHMENT_PATH = path.join(process.cwd(), "public", "Panduan-Instalasi-KantongKu-1Halaman.png");

function getGuideAttachment(): { filename: string; path: string }[] | undefined {
  if (!fs.existsSync(GUIDE_ATTACHMENT_PATH)) {
    console.warn(`Panduan instalasi tidak ditemukan di ${GUIDE_ATTACHMENT_PATH} — email dikirim tanpa lampiran.`);
    return undefined;
  }
  return [{ filename: "Panduan-Instalasi-KantongKu-1Halaman.png", path: GUIDE_ATTACHMENT_PATH }];
}

// Task 7 — the "you're in" email for a brand-new trial signup from POST
// /api/trial/register. Deliberately generic enough to double as the
// idempotent RESEND when someone submits the same form again mid-trial
// (isResend just tweaks the subject/opening line — the link and instructions
// are identical either way, since it's the same account either way). Same
// best-effort/fire-and-forget footing as every other customer email here —
// a failed send must never fail the registration request itself.
function sendTrialAccessEmail(params: { name: string | null; email: string; isResend?: boolean }) {
  const { name, email, isResend } = params;
  const greetingName = name ? ` ${name}` : "";
  const loginUrl = `${process.env.APP_URL || ""}/app`;
  const subject = isResend
    ? "[KantongKu] Ini Link Akses Kamu Lagi"
    : "[KantongKu] Akses Trial 3 Hari Kamu Sudah Aktif!";
  const openingLine = isResend
    ? "Ini link akses kamu lagi, sesuai permintaan."
    : "Akses trial 3 hari kamu ke KantongKu sudah aktif — langsung bisa dipakai penuh, tanpa perlu bayar dulu.";

  sendEmail(
    email,
    subject,
    `<p>Halo${greetingName},</p>
     <p>${openingLine}</p>
     <p><a href="${loginUrl}" style="display:inline-block;background:#16a34a;color:#ffffff;text-decoration:none;font-weight:bold;padding:14px 28px;border-radius:10px;">Masuk ke KantongKu</a></p>
     <p style="font-size:12px;color:#666;">Kalau tombolnya tidak bisa diklik, salin link ini: <a href="${loginUrl}">${loginUrl}</a></p>
     <p><b>Penting:</b> login pakai akun Google dengan alamat email yang SAMA dengan email pendaftaran ini (<b>${email}</b>).</p>
     <p>Kami lampirkan juga panduan penggunaan KantongKu di email ini — kalau ada yang masih bingung soal fitur mana pun, cek dulu di situ.</p>`,
    `Halo${greetingName},\n\n${openingLine}\n\nMasuk ke KantongKu: ${loginUrl}\n\nPenting: login pakai akun Google dengan alamat email yang SAMA dengan email pendaftaran ini (${email}).\n\nPanduan penggunaan terlampir di email ini.`,
    getGuideAttachment()
  ).catch((err: any) => {
    console.error(`Gagal mengirim email akses trial untuk ${email}:`, err.message);
  });
}

// Task 8 — the one-shot "trial habis, yuk lanjut" nudge, sent by
// runTrialPaymentReminderSweep the moment a 'trial' row's trial_ends_at has
// passed. Same /bayar?email=... link the "trial habis" prompt on Login.tsx
// itself links out to (App.tsx auto-logs the user out first, see its
// trial-gate effect) — one single destination for "I want to pay now"
// regardless of whether the user is looking at the app or their inbox.
function sendTrialPaymentReminderEmail(user: { name: string | null; email: string }) {
  const { name, email } = user;
  const greetingName = name ? ` ${name}` : "";
  const payUrl = `${process.env.APP_URL || ""}/bayar?email=${encodeURIComponent(email)}`;

  sendEmail(
    email,
    "Trial KantongKu Kamu Sudah Berakhir",
    `<p>Halo${greetingName},</p>
     <p>Masa coba KantongKu kamu sudah berakhir. Tenang, data yang sudah kamu catat selama ini tetap aman tersimpan —
     lanjutkan beli app buat bisa akses lagi:</p>
     <p><a href="${payUrl}" style="display:inline-block;background:#16a34a;color:#ffffff;text-decoration:none;font-weight:bold;padding:14px 28px;border-radius:10px;">Lanjutkan Beli App</a></p>
     <p style="font-size:12px;color:#666;">Kalau tombolnya tidak bisa diklik, salin link ini: <a href="${payUrl}">${payUrl}</a></p>
     <p>Begitu pembayaran berhasil, akun kamu otomatis kebuka lagi dalam hitungan detik.</p>`,
    `Halo${greetingName},\n\nMasa coba KantongKu kamu sudah berakhir. Tenang, data yang sudah kamu catat selama ini tetap aman tersimpan — lanjutkan beli app buat bisa akses lagi:\n\n${payUrl}\n\nBegitu pembayaran berhasil, akun kamu otomatis kebuka lagi dalam hitungan detik.`
  ).catch((err: any) => {
    console.error(`Gagal mengirim email pengingat trial habis untuk ${email}:`, err.message);
  });
}

// Fired right after a new order is created (both license and collaborator
// orders) — the customer-facing counterpart to the admin "Order baru masuk"
// notification above. Tells the payer exactly how much to pay and hands
// them the Doku payment link — the SAME link every time (Doku Checkout
// links stay valid/reusable until the order is paid or expires), so it's
// safe to just re-click this email's button again if they got interrupted
// partway through paying. Best-effort/fire-and-forget, same footing as the
// admin email and Meta CAPI calls right above this function's call site —
// a failed send here must never fail order creation itself.
function sendOrderPendingPaymentEmail(order: {
  name: string;
  email: string;
  orderType: "license" | "collaborator";
  orderCode: string;
  totalAmount: number;
  paymentUrl: string;
}) {
  const { name, email, orderType, orderCode, totalAmount, paymentUrl } = order;
  const totalFormatted = `Rp${totalAmount.toLocaleString("id-ID")}`;
  const productLabel = orderType === "collaborator" ? "akses kolaborator KantongKu" : "akses KantongKu";
  const greetingName = orderType === "collaborator" ? "" : name ? ` ${name}` : "";

  sendEmail(
    email,
    `[KantongKu] Selesaikan Pembayaran Kamu — ${orderCode}`,
    `<p>Halo${greetingName},</p>
     <p>Terima kasih! Order kamu untuk <b>${productLabel}</b> sudah kami terima dengan kode <b>${orderCode}</b>.</p>
     <p>Total yang harus dibayar:</p>
     <p style="font-size:22px;font-weight:bold;margin:8px 0;">${totalFormatted}</p>
     <p>Klik tombol di bawah untuk membayar — kamu bisa pilih QRIS, VA bank, e-wallet, atau kartu, apa pun yang paling nyaman:</p>
     <p><a href="${paymentUrl}" style="display:inline-block;background:#16a34a;color:#ffffff;text-decoration:none;font-weight:bold;padding:14px 28px;border-radius:10px;">Bayar Sekarang</a></p>
     <p style="font-size:12px;color:#666;">Kalau tombolnya tidak bisa diklik, salin link ini: <a href="${paymentUrl}">${paymentUrl}</a></p>
     <p>Begitu pembayaran berhasil, akun kamu otomatis aktif dalam hitungan detik — tidak perlu menunggu konfirmasi manual — dan kamu akan menerima email terpisah untuk login.</p>
     <p>Link ini tetap berlaku dan bisa dipakai berkali-kali sampai order lunas atau kedaluwarsa (24 jam sejak dibuat). Kalau ada kendala pembayaran, balas email ini saja.</p>`,
    `Halo${greetingName},\n\nTerima kasih! Order kamu untuk ${productLabel} sudah kami terima dengan kode ${orderCode}.\n\nTotal yang harus dibayar: ${totalFormatted}\n\nBayar sekarang di: ${paymentUrl}\n\nBegitu pembayaran berhasil, akun kamu otomatis aktif dalam hitungan detik dan kamu akan menerima email terpisah untuk login.\n\nLink ini tetap berlaku sampai order lunas atau kedaluwarsa (24 jam sejak dibuat).`
  ).catch((err: any) => {
    console.error(`Gagal mengirim email pending-payment untuk order ${orderCode}:`, err.message);
  });
}

// Task 3 (prompt-admin-console-perbaikan.md) — one-shot 30-minute "belum
// selesai" nudge for a still-pending LICENSE order (see runOrderFollowUpSweep
// for the actual scheduling). Subject/body are the exact copy given in the
// prompt — do not reword without instruction. [Link Pembayaran] uses the
// order's own doku_payment_url while it's still within its `expires_at`
// window (same link Doku Checkout already gave the customer — reusable
// until paid or expired, see the comment on doku_payment_url in
// db/schema.sql); once that window has passed, there's no live link to
// reuse, so it points back to the landing page to start a fresh order
// instead. (The prompt calls this column "doku_expired_at" — Task 0
// verification found no such column; `expires_at`, already on every order
// for exactly this purpose, is what that name meant.)
function sendOrderFollowUpEmail(order: {
  name: string;
  email: string;
  order_code: string;
  doku_payment_url: string | null;
  expires_at: string | Date;
}) {
  const stillValid = order.doku_payment_url && new Date(order.expires_at).getTime() > Date.now();
  const paymentUrl = stillValid ? order.doku_payment_url! : `${process.env.APP_URL || ""}/`;
  const paymentLine = stillValid
    ? `🔗 <a href="${paymentUrl}">${paymentUrl}</a>`
    : `🔗 Link pembayaran order ini sudah kedaluwarsa — pesan ulang di sini: <a href="${paymentUrl}">${paymentUrl}</a>`;
  const paymentLineText = stillValid
    ? paymentUrl
    : `Link pembayaran order ini sudah kedaluwarsa — pesan ulang di ${paymentUrl}`;
  const supportUrl = `${process.env.APP_URL || ""}/support`;
  const name = order.name || "";

  sendEmail(
    order.email,
    "Pesananmu di KantongKu Belum Selesai, Yuk Lanjutkan 🚀",
    `<p>Halo ${name},</p>
     <p>Kami lihat kamu baru saja memesan KantongKu (kode order: <b>${order.order_code}</b>), tapi pembayarannya belum kami terima nih. Tenang, pesananmu masih kami tahan — tinggal selesaikan pembayarannya lewat link berikut:</p>
     <p>${paymentLine}</p>
     <p>Sekadar mengingatkan, dengan KantongKu kamu bisa:</p>
     <ul>
       <li>Catat transaksi secepat kilat cukup foto struk, rekam suara, atau ketik bebas — AI yang urus sisanya</li>
       <li>Pisahkan uang bisnis, pribadi, dan titipan biar nggak kecampur lagi</li>
       <li>Atur keuangan bareng pasangan/tim secara real-time</li>
       <li>Dapat reminder otomatis + pelacakan cicilan/hutang</li>
       <li>Tahu kondisi kesehatan keuanganmu lewat analisis AI</li>
       <li>Sekali bayar Rp49.000, pakai selamanya, update fitur baru terus jalan gratis</li>
     </ul>
     <p>Kalau ada kendala pembayaran atau ada yang mau ditanyakan, jangan ragu hubungi kami:</p>
     <p>📸 Instagram: <a href="https://instagram.com/marajotechid">@marajotechid</a><br/>
        💬 Atau kirim pesan langsung lewat: <a href="${supportUrl}">${supportUrl}</a></p>
     <p>Kami tunggu ya!</p>
     <p>Tim KantongKu</p>`,
    `Halo ${name},\n\nKami lihat kamu baru saja memesan KantongKu (kode order: ${order.order_code}), tapi pembayarannya belum kami terima nih. Tenang, pesananmu masih kami tahan — tinggal selesaikan pembayarannya lewat link berikut:\n\n${paymentLineText}\n\nSekadar mengingatkan, dengan KantongKu kamu bisa:\n- Catat transaksi secepat kilat cukup foto struk, rekam suara, atau ketik bebas — AI yang urus sisanya\n- Pisahkan uang bisnis, pribadi, dan titipan biar nggak kecampur lagi\n- Atur keuangan bareng pasangan/tim secara real-time\n- Dapat reminder otomatis + pelacakan cicilan/hutang\n- Tahu kondisi kesehatan keuanganmu lewat analisis AI\n- Sekali bayar Rp49.000, pakai selamanya, update fitur baru terus jalan gratis\n\nKalau ada kendala pembayaran atau ada yang mau ditanyakan, jangan ragu hubungi kami:\nInstagram: @marajotechid (https://instagram.com/marajotechid)\nAtau kirim pesan langsung lewat: ${supportUrl}\n\nKami tunggu ya!\n\nTim KantongKu`
  ).catch((err: any) => {
    console.error(`Gagal mengirim email follow-up untuk order ${order.order_code}:`, err.message);
  });
}

// Task 6 — the actual "here's your login info" email to the paying customer.
// Task 0 verification found this DIDN'T EXIST before this change: the only
// customer-facing email anywhere in this codebase was the admin's manual
// "Kirim Link Login" button (send-login-link below), triggered per-user, not
// tied to order confirmation at all — even though Landing.tsx's payment step
// already told customers "link ini juga akan dikirim ke email kamu". This
// fills that real gap, on the SAME best-effort/fire-and-forget footing as
// the Meta CAPI call right below it: never awaited, a failure here must
// never affect the order confirmation itself.
function sendOrderConfirmationEmail(order: any) {
  const loginUrl = `${process.env.APP_URL}/app`;

  if (order.order_type === "collaborator") {
    // No PDF — a collaborator doesn't need the purchase guide, just proof
    // they can log in now (constraint: applies ONLY to license emails).
    sendEmail(
      order.collaborator_email,
      "Akses Kolaborator KantongKu Kamu Sudah Aktif",
      `<p>Halo,</p>
       <p>Kamu sekarang punya akses kolaborator penuh (baca &amp; tulis) ke data KantongKu pemilik akun yang mengundangmu.</p>
       <p>Masuk pakai akun Google dengan email ini di: <a href="${loginUrl}">${loginUrl}</a></p>`,
      `Akses kolaborator KantongKu kamu sudah aktif. Masuk pakai akun Google dengan email ini di: ${loginUrl}`
    ).catch((err: any) => {
      console.error("Gagal mengirim email konfirmasi kolaborator:", err.message);
    });
    return;
  }

  sendEmail(
    order.email,
    "Pembayaran KantongKu Dikonfirmasi — Akun Kamu Sudah Aktif",
    `<p>Halo${order.name ? ` ${order.name}` : ""},</p>
     <p>Pembayaran kamu sudah dikonfirmasi. Akun KantongKu kamu sudah aktif dan siap dipakai.</p>
     <p>Masuk pakai akun Google dengan email yang sama saat memesan (<b>${order.email}</b>) di: <a href="${loginUrl}">${loginUrl}</a></p>
     <p>Kami lampirkan juga panduan penggunaan KantongKu di email ini — kalau ada yang masih bingung soal fitur mana pun, cek dulu di situ.</p>`,
    `Halo${order.name ? ` ${order.name}` : ""},\n\nPembayaran kamu sudah dikonfirmasi. Akun KantongKu kamu sudah aktif.\nMasuk pakai akun Google dengan email yang sama saat memesan (${order.email}) di: ${loginUrl}\n\nPanduan penggunaan terlampir di email ini.`,
    getGuideAttachment()
  ).catch((err: any) => {
    console.error("Gagal mengirim email konfirmasi order lisensi:", err.message);
  });
}

async function confirmOrderRecord(
  orderCode: string,
  // Task 7 (prompt-admin-console-perbaikan.md): admin push on auto-confirm
  // must NOT fire when the admin manually clicked confirm themselves — this
  // shared function is the only place that distinguishes the two callers.
  source: "webhook" | "admin" = "admin"
): Promise<
  | { ok: true; order: any; alreadyConfirmed: boolean }
  | { ok: false; error: string; statusCode: number }
> {
  const existingResult = await pool.query(`SELECT * FROM orders WHERE order_code = $1`, [orderCode]);
  const existing = existingResult.rows[0];
  if (!existing) {
    return { ok: false, error: "Order tidak ditemukan", statusCode: 404 };
  }
  if (existing.status === "settlement") {
    return { ok: true, order: existing, alreadyConfirmed: true };
  }

  const updateResult = await pool.query(
    `UPDATE orders SET status = 'settlement', confirmed_at = now(), confirmed_by = $2
     WHERE order_code = $1 AND status != 'settlement'
     RETURNING *`,
    [orderCode, source]
  );
  if (updateResult.rowCount === 0) {
    // Lost a race to a concurrent confirm (admin + webhook at nearly the same
    // instant) — treat exactly like already-confirmed, no further action.
    return { ok: true, order: existing, alreadyConfirmed: true };
  }
  const order = updateResult.rows[0];

  if (order.order_type === "collaborator") {
    // Task 2 revision: a collaborator order activates the `collaborators`
    // row, NOT the collaborator's own `users.status` — their access to the
    // app is derived entirely from this row being 'active' (see
    // resolveLoginAccess), so it must never be persisted as a standalone
    // 'active' users.status that would outlive a later disconnect.
    await pool.query(
      `INSERT INTO collaborators (owner_user_id, email, status, activated_at, order_id)
       VALUES ($1, $2, 'active', now(), $3)
       ON CONFLICT (owner_user_id, email)
       DO UPDATE SET status = 'active', activated_at = now(), order_id = $3, disconnected_at = NULL, disconnected_by = NULL`,
      [order.collaborator_owner_user_id, order.collaborator_email, order.id]
    );
    // No Meta CAPI event here — an internal collaborator seat isn't part of
    // the ad-funnel "Lead" this event type represents.
    sendOrderConfirmationEmail(order);
    // Task 7, item 2 — ONLY for auto-confirm via the Doku webhook, never for
    // the admin's own manual confirm click (no notifying yourself).
    if (source === "webhook") {
      notifyAdminPush(`Order Dikonfirmasi Otomatis: ${orderCode}`, `Kolaborator — via Doku`);
    }
    return { ok: true, order, alreadyConfirmed: false };
  }

  // order_type === 'license' (default) — unchanged behavior. Verified (Task
  // 4, trial feature): this upsert is ALREADY fully generic — `DO UPDATE SET
  // status = 'active'` overwrites whatever the row's status was before
  // (including 'trial', 'pending', or even 'suspended'), no special-casing
  // needed here for a trial user completing payment. It also does NOT clear
  // trial_started_at/trial_ends_at, which is fine — requireActiveStatus
  // checks `status === "active"` first, before ever looking at either.
  await pool.query(
    `INSERT INTO users (email, status, activated_at)
     VALUES ($1, 'active', now())
     ON CONFLICT (email) DO UPDATE SET status = 'active', activated_at = now()`,
    [order.email]
  );

  // Best-effort, fired-and-forgotten (not awaited) — the admin confirming an
  // order shouldn't sit waiting on a Meta API round-trip. Server-
  // to-server either way, so user_data is just the hashed email + whatever
  // fbp/fbc were captured on the original order — helps Meta match this to
  // the earlier "Lead" event for a better match rate. A separate event_id
  // (order_code + "-confirmed") keeps this a distinct event from "Lead"
  // instead of deduping with it.
  sendMetaCapiEvent("OrderConfirmed", `${orderCode}-confirmed`, {
    value: Number(order.total_amount),
    currency: "IDR",
    userData: {
      email: order.email,
      fbp: order.fbp || undefined,
      fbc: order.fbc || undefined,
    },
  }).catch((err: any) => {
    console.error("Gagal mengirim event Meta CAPI (OrderConfirmed):", err.message);
  });

  sendOrderConfirmationEmail(order);

  // Task 7, item 2 — same "webhook only" rule as the collaborator branch above.
  if (source === "webhook") {
    notifyAdminPush(`Order Dikonfirmasi Otomatis: ${orderCode}`, `Rp${Number(order.total_amount).toLocaleString("id-ID")} — via Doku`);
  }

  return { ok: true, order, alreadyConfirmed: false };
}

// Manually confirm a pending order after checking the QRIS mutation by
// hand. Safe to click twice — confirmOrderRecord is idempotent — but the
// Admin Console also hides this button once an order shows `settlement`,
// as a first line of defense against double-clicks.
app.post("/api/admin/orders/:order_code/confirm", requireAdmin, async (req, res) => {
  try {
    const { order_code } = req.params;
    const outcome = await confirmOrderRecord(order_code);
    if (outcome.ok === false) {
      return res.status(outcome.statusCode).json({ error: outcome.error });
    }
    res.json({ success: true, alreadyConfirmed: outcome.alreadyConfirmed });
  } catch (error: any) {
    console.error("Gagal konfirmasi order:", error);
    res.status(500).json({ error: error.message || "Gagal konfirmasi order" });
  }
});

app.post("/api/admin/orders/:order_code/cancel", requireAdmin, async (req, res) => {
  try {
    const { order_code } = req.params;
    const result = await pool.query(
      `UPDATE orders SET status = 'cancelled' WHERE order_code = $1 RETURNING id`,
      [order_code]
    );
    if (result.rowCount === 0) {
      return res.status(404).json({ error: "Order tidak ditemukan" });
    }
    res.json({ success: true });
  } catch (error: any) {
    console.error("Gagal membatalkan order:", error);
    res.status(500).json({ error: error.message || "Gagal membatalkan order" });
  }
});

// Permanently remove an order row — the admin uses this to clear out
// pending orders (test/duplicate/abandoned checkout attempts). Root cause
// this fixes: this route never existed before, so the Order Pending list
// had no way to actually remove a row (only Confirm/Batalkan, which just
// changes status) — nothing here is a regression from the Doku/collaborator
// order_type work, it's new.
//
// A still-'pending' order is always safe to delete: collaborators.order_id
// is only ever set inside confirmOrderRecord's collaborator branch, which
// runs AFTER flipping the order to 'settlement' — so nothing can reference
// a pending order's id yet. A settled 'collaborator' order that DID go on
// to activate a real `collaborators` row is still protected by the
// collaborators_order_id_fkey foreign key (NO ACTION — deliberately not
// ON DELETE CASCADE/SET NULL, since that FK is the proof-of-past-payment a
// disconnected collaborator's free reconnect relies on). Deleting such an
// order throws a Postgres 23503 (foreign_key_violation), which used to be
// indistinguishable from any other failure if this route were written
// naively — caught explicitly below and turned into a clear, actionable
// message instead of a raw 500.
app.delete("/api/admin/orders/:order_code", requireAdmin, async (req, res) => {
  try {
    const { order_code } = req.params;
    const result = await pool.query(`DELETE FROM orders WHERE order_code = $1 RETURNING id`, [order_code]);
    if (result.rowCount === 0) {
      return res.status(404).json({ error: "Order tidak ditemukan" });
    }
    res.json({ success: true });
  } catch (error: any) {
    if (error.code === "23503") {
      return res.status(409).json({
        error: "Order ini masih terhubung ke data kolaborator (order_id di tabel collaborators) — putuskan atau hapus permanen kolaborator terkait dulu di tab Kelola User sebelum menghapus order ini.",
      });
    }
    console.error("Gagal menghapus order:", error);
    res.status(500).json({ error: error.message || "Gagal menghapus order" });
  }
});

// total_balance: SUM of pockets[].balance from this user's own JSONB blob —
// deliberately summing POCKETS, not accounts, to match EXACTLY what the
// client itself shows as "Total Saldo Seluruhnya" (HomeDashboard.tsx). A
// paylater account never carries an `allocations` map (see types.ts), so it
// never contributes to any pocket.balance and is automatically excluded
// here too — summing accounts[].balance directly would have double-counted
// real wallets AND wrongly included paylater's outstanding-bill balance.
// last_open_city/last_open_at: most recent app_open_logs row (Task 5) —
// the full history lives behind GET /api/admin/users/:id/app-open-logs
// below, this is just the "at a glance" column in the users table.
app.get("/api/admin/users", requireAdmin, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT u.id, u.email, u.status, u.joined_at, u.activated_at, u.last_active_at, u.trial_ends_at,
              COALESCE((
                SELECT SUM((p->>'balance')::numeric)
                FROM jsonb_array_elements(COALESCE(uad.data->'pockets', '[]'::jsonb)) p
              ), 0) AS total_balance,
              lo.city AS last_open_city,
              lo.region AS last_open_region,
              lo.opened_at AS last_open_at,
              -- Task 7: users.whatsapp is now set directly at trial
              -- registration (POST /api/trial/register); a user who instead
              -- came through the old /api/payment/create -> Doku flow never
              -- gets that column set, so this still falls back to the
              -- newest order that captured a WhatsApp number, same as before.
              COALESCE(u.whatsapp, ord.whatsapp) AS whatsapp
       FROM users u
       LEFT JOIN user_app_data uad ON uad.user_id = u.id
       LEFT JOIN LATERAL (
         SELECT city, region, opened_at FROM app_open_logs
         WHERE user_id = u.id ORDER BY opened_at DESC LIMIT 1
       ) lo ON true
       LEFT JOIN LATERAL (
         SELECT whatsapp FROM orders
         WHERE email = u.email AND whatsapp IS NOT NULL
         ORDER BY created_at DESC LIMIT 1
       ) ord ON true
       ORDER BY u.joined_at DESC`
    );
    res.json(result.rows);
  } catch (error: any) {
    console.error("Gagal memuat daftar users:", error);
    res.status(500).json({ error: error.message || "Gagal memuat daftar users" });
  }
});

// Full app-open history for one user (Task 5) — same read-only, requireAdmin-
// only shape as the activity-log endpoint right below.
app.get("/api/admin/users/:id/app-open-logs", requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const userResult = await pool.query(`SELECT id FROM users WHERE id = $1`, [id]);
    if (userResult.rowCount === 0) {
      return res.status(404).json({ error: "User tidak ditemukan" });
    }
    const result = await pool.query(
      `SELECT city, region, opened_at FROM app_open_logs WHERE user_id = $1 ORDER BY opened_at DESC LIMIT 100`,
      [id]
    );
    res.json(result.rows);
  } catch (error: any) {
    console.error("Gagal memuat riwayat lokasi user:", error);
    res.status(500).json({ error: error.message || "Gagal memuat riwayat lokasi user" });
  }
});

// Read-only view into one user's Activity Log (client-side feature — stored in
// their user_app_data JSONB under `activityLog`, same shape as ActivityLogEntry
// in src/types.ts). Absent entirely for users on an app version older than the
// Log Activity feature, or who never triggered a loggable action yet.
app.get("/api/admin/users/:id/activity-log", requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const userResult = await pool.query(`SELECT id FROM users WHERE id = $1`, [id]);
    if (userResult.rowCount === 0) {
      return res.status(404).json({ error: "User tidak ditemukan" });
    }
    const dataResult = await pool.query(`SELECT data FROM user_app_data WHERE user_id = $1`, [id]);
    const activityLog = dataResult.rows[0]?.data?.activityLog ?? [];
    res.json(Array.isArray(activityLog) ? activityLog : []);
  } catch (error: any) {
    console.error("Gagal memuat log aktivitas user:", error);
    res.status(500).json({ error: error.message || "Gagal memuat log aktivitas user" });
  }
});

// Grant access directly (no order involved) — e.g. free/manual access grants.
app.post("/api/admin/users/manual-activate", requireAdmin, async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) {
      return res.status(400).json({ error: "Email wajib diisi" });
    }
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return res.status(400).json({ error: "Format email tidak valid" });
    }
    await pool.query(
      `INSERT INTO users (email, status, activated_at)
       VALUES ($1, 'active', now())
       ON CONFLICT (email) DO UPDATE SET status = 'active', activated_at = now()`,
      [email]
    );
    res.json({ success: true });
  } catch (error: any) {
    console.error("Gagal aktivasi akun manual:", error);
    res.status(500).json({ error: error.message || "Gagal aktivasi akun manual" });
  }
});

app.post("/api/admin/users/:id/suspend", requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query(`UPDATE users SET status = 'suspended' WHERE id = $1 RETURNING id`, [id]);
    if (result.rowCount === 0) {
      return res.status(404).json({ error: "User tidak ditemukan" });
    }
    res.json({ success: true });
  } catch (error: any) {
    console.error("Gagal suspend user:", error);
    res.status(500).json({ error: error.message || "Gagal suspend user" });
  }
});

app.post("/api/admin/users/:id/reactivate", requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query(
      `UPDATE users SET status = 'active', activated_at = now() WHERE id = $1 RETURNING id`,
      [id]
    );
    if (result.rowCount === 0) {
      return res.status(404).json({ error: "User tidak ditemukan" });
    }
    res.json({ success: true });
  } catch (error: any) {
    console.error("Gagal mengaktifkan kembali user:", error);
    res.status(500).json({ error: error.message || "Gagal mengaktifkan kembali user" });
  }
});

// Email the user a plain link to the login page. No token, no auto-session —
// they still log in manually with Google after clicking it. Sending is always
// a manual, explicit admin action — never triggered automatically by order
// confirmation.
app.post("/api/admin/users/:id/send-login-link", requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const userResult = await pool.query(`SELECT * FROM users WHERE id = $1`, [id]);
    const user = userResult.rows[0];
    if (!user) {
      return res.status(404).json({ error: "User tidak ditemukan" });
    }

    const loginUrl = `${process.env.APP_URL}/app`;
    await sendEmail(
      user.email,
      "Akses Masuk ke Akun KantongKu Anda",
      `<p>Halo${user.name ? ` ${user.name}` : ""},</p>
       <p>Berikut tautan resmi untuk masuk ke akun KantongKu Anda:</p>
       <p><a href="${loginUrl}">${loginUrl}</a></p>
       <p>Gunakan akun Google yang sama dengan yang Anda daftarkan sebelumnya. Jika Anda tidak meminta email ini, abaikan pesan ini.</p>
       <p>Kami lampirkan juga panduan penggunaan KantongKu di email ini — kalau ada yang masih bingung soal fitur mana pun, cek dulu di situ.</p>`,
      `Berikut tautan resmi untuk masuk ke akun KantongKu Anda: ${loginUrl}\n\nGunakan akun Google yang sama dengan yang Anda daftarkan sebelumnya. Jika Anda tidak meminta email ini, abaikan pesan ini.\n\nPanduan penggunaan terlampir di email ini.`,
      getGuideAttachment()
    );

    res.json({ success: true });
  } catch (error: any) {
    console.error("Gagal mengirim link login:", error);
    res.status(500).json({ error: error.message || "Gagal mengirim link login" });
  }
});

// Permanently delete a user (cascades to their user_app_data row via FK).
app.delete("/api/admin/users/:id", requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query(`DELETE FROM users WHERE id = $1 RETURNING id`, [id]);
    if (result.rowCount === 0) {
      return res.status(404).json({ error: "User tidak ditemukan" });
    }
    res.json({ success: true });
  } catch (error: any) {
    console.error("Gagal menghapus user:", error);
    res.status(500).json({ error: error.message || "Gagal menghapus user" });
  }
});

// Aggregate stats for the Admin Console dashboard. Every number is computed
// with SQL aggregates (COUNT/SUM/FILTER/GROUP BY) — no fetching raw rows and
// counting them in JS.
app.get("/api/admin/dashboard-stats", requireAdmin, async (req, res) => {
  try {
    const orderStats = await pool.query(`
      SELECT
        COALESCE(SUM(total_amount) FILTER (WHERE status = 'settlement'), 0) AS total_revenue,
        COUNT(*) FILTER (WHERE status = 'settlement') AS successful_orders,
        COUNT(*) FILTER (WHERE status = 'pending' AND expires_at > now()) AS pending_orders,
        COUNT(*) FILTER (WHERE status = 'expired') AS expired_orders,
        COUNT(*) FILTER (WHERE status = 'cancelled') AS cancelled_orders,
        COUNT(*) AS total_orders
      FROM orders
    `);

    const userStats = await pool.query(`SELECT COUNT(*) AS active_users FROM users WHERE status = 'active'`);

    const dailySignups = await pool.query(`
      SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day, COUNT(*) AS count
      FROM orders
      WHERE created_at >= now() - interval '7 days'
      GROUP BY date_trunc('day', created_at)
      ORDER BY day ASC
    `);

    const o = orderStats.rows[0];
    const totalOrders = Number(o.total_orders);
    const successfulOrders = Number(o.successful_orders);
    const conversionRate = totalOrders > 0 ? Math.round((successfulOrders / totalOrders) * 1000) / 10 : 0;

    res.json({
      totalRevenue: Number(o.total_revenue),
      successfulOrders,
      activeUsers: Number(userStats.rows[0].active_users),
      pendingOrders: Number(o.pending_orders),
      expiredOrders: Number(o.expired_orders),
      cancelledOrders: Number(o.cancelled_orders),
      totalOrders,
      conversionRate,
      dailySignups: dailySignups.rows.map((r) => ({ day: r.day, count: Number(r.count) })),
    });
  } catch (error: any) {
    console.error("Gagal memuat statistik dashboard:", error);
    res.status(500).json({ error: error.message || "Gagal memuat statistik dashboard" });
  }
});

// ==========================================
// Auth Routes (Google Identity Services + Session)
// ==========================================

// Shared trial-provisioning INSERT (Task 7) — used by BOTH resolveLoginAccess
// right below (first-ever Google sign-in for a brand-new email) and POST
// /api/trial/register (the landing page's manual registration form), so
// there is exactly ONE place that decides what "start a 3-day trial" means —
// the prompt is explicit that these must never be allowed to diverge. ONLY
// ever call this when the caller has ALREADY confirmed (via its own SELECT)
// that no `users` row exists yet for this email — this function itself does
// not check. `extra` is optional purely because resolveLoginAccess's Google
// flow doesn't collect name/whatsapp at this point (its own later UPDATE
// fills in `name` from the Google profile regardless, see /api/auth/google).
async function provisionTrialUser(
  email: string,
  extra?: { name?: string | null; whatsapp?: string | null }
): Promise<any> {
  const insertResult = await pool.query(
    `INSERT INTO users (email, name, whatsapp, status, trial_started_at, trial_ends_at)
     VALUES ($1, $2, $3, 'trial', now(), now() + interval '3 days')
     ON CONFLICT (email) DO UPDATE SET email = users.email
     RETURNING *`,
    [email, extra?.name || null, extra?.whatsapp || null]
  );
  return insertResult.rows[0];
}

// Shared login-eligibility gate — used by BOTH the real Google login below
// and the dev-only bypass (when it's given an explicit email), so local
// testing exercises the exact same access rule production does.
//
// Task 2 revision: a pure collaborator's OWN `users.status` is deliberately
// left at its default ('pending') and NEVER persisted as 'active' — their
// access is entirely derived from an ACTIVE `collaborators` row, re-checked
// fresh on every login attempt. This is what makes disconnect actually lock
// them out of the whole app (not just leave their data empty): once
// `isActiveCollaborator` goes false, `user.status` was never 'active' to
// begin with, so `allowed` becomes false too — same as an email that never
// bought a license. A user with their OWN paid license (status='active' from
// their own order) keeps that access regardless of any collaboration.
async function resolveLoginAccess(
  email: string
): Promise<{ allowed: true; user: any } | { allowed: false }> {
  const result = await pool.query(`SELECT * FROM users WHERE email = $1`, [email]);
  let user = result.rows[0];

  const collabCheck = await pool.query(
    `SELECT 1 FROM collaborators WHERE email = $1 AND status = 'active'`,
    [email]
  );
  const isActiveCollaborator = (collabCheck.rowCount ?? 0) > 0;

  if (!user) {
    if (isActiveCollaborator) {
      // First-ever login for this collaborator email — provision a
      // login-only `users` row (status stays at the table default, 'pending')
      // so the normal session mechanism works. Deliberately NEVER creates a
      // `user_app_data` row for them: requireSession resolves
      // req.effectiveUserId to the OWNER's id for every data read/write, so
      // this row's own app data simply never gets written.
      const insertResult = await pool.query(`INSERT INTO users (email) VALUES ($1) RETURNING *`, [email]);
      user = insertResult.rows[0];
    } else {
      // Trial feature: a genuinely brand-new email (never seen before, not a
      // collaborator invite either) used to be rejected outright right here
      // with NO row ever created at all — full access always required
      // payment first. Now: provision the row with a 3-day full-access trial
      // straight away instead, no payment gate up front (provisionTrialUser
      // above — SAME helper POST /api/trial/register uses).
      //
      // This branch is ONLY reachable when the SELECT above found no row —
      // i.e. this is the FIRST TIME EVER this email hits resolveLoginAccess.
      // An email that already has ANY existing `users` row — including an
      // old leftover 'pending' one from before this trial feature existed —
      // took the `if (user)` path instead and is NEVER routed through here,
      // so it can never be retroactively granted a trial; its `allowed`
      // value below is computed exactly like it always was.
      user = await provisionTrialUser(email);
    }
  }

  // 'trial' is allowed to complete LOGIN regardless of whether trial_ends_at
  // has already passed — the actual 3-day cutoff is enforced per-request
  // instead, by requireActiveStatus, which is what returns the distinct
  // TRIAL_EXPIRED signal the frontend's lock-screen keys off. Rejecting the
  // login itself here would leave an expired-trial user stuck at the Google
  // Sign-In screen with no way to ever reach the pay-to-unlock flow.
  const allowed = user.status === "active" || user.status === "trial" || isActiveCollaborator;
  return allowed ? { allowed: true, user } : { allowed: false };
}

// Verify a Google ID token, check activation status, and start a new session
// (this automatically invalidates any previous session, enforcing 1 device active at a time).
app.post("/api/auth/google", async (req, res) => {
  try {
    const { credential } = req.body;
    if (!credential) {
      return res.status(400).json({ error: "Credential Google tidak ditemukan" });
    }

    const ticket = await googleClient.verifyIdToken({
      idToken: credential,
      audience: process.env.GOOGLE_CLIENT_ID,
    });
    const payload = ticket.getPayload();
    const email = payload?.email;
    if (!email) {
      return res.status(400).json({ error: "Token Google tidak valid" });
    }

    const access = await resolveLoginAccess(email);
    if (!access.allowed) {
      return res.status(403).json({
        error:
          "Email ini belum terdaftar / pembayaran belum terkonfirmasi. Hubungi admin atau selesaikan pembayaran.",
      });
    }
    const user = access.user;

    const sessionId = crypto.randomUUID();
    const deviceType = parseUserAgent(req.headers["user-agent"] as string | undefined).deviceType;
    const sessionColumn = sessionColumnFor(deviceType);
    const updateResult = await pool.query(
      `UPDATE users
       SET ${sessionColumn} = $2,
           google_id = COALESCE(google_id, $3),
           name = COALESCE($4, name),
           avatar_url = COALESCE($5, avatar_url)
       WHERE id = $1
       RETURNING *`,
      [user.id, sessionId, payload.sub, payload.name || null, payload.picture || null]
    );
    const updatedUser = updateResult.rows[0];

    res.cookie("session_id", sessionId, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      signed: true,
      maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
    });

    res.json({
      user: {
        email: updatedUser.email,
        name: updatedUser.name,
        avatarUrl: updatedUser.avatar_url,
      },
    });
  } catch (error: any) {
    console.error("Gagal verifikasi login Google:", error);
    res.status(401).json({ error: "Gagal memverifikasi token Google" });
  }
});

// ==========================================
// Dev-only login bypass (LAN/mobile testing without Google OAuth)
// ==========================================
// Google OAuth rejects a LAN IP (192.168.x.x) as an Authorized Origin, so
// there is no way to test the real Google Sign-In flow from a phone on the
// same WiFi as the dev laptop. This creates/reuses one fixed dummy 'active'
// user and starts a normal session — same session mechanism as
// /api/auth/google below, no shortcuts on the session itself, just skips the
// Google token verification step.
//
// HARD-BLOCKED in production: returns a plain 404 (not 401/403) when
// NODE_ENV === 'production' so the route's very existence isn't
// distinguishable from "doesn't exist" by scanning for it.
// Accepts an optional `{ email }` in the body — lets local testing switch
// between whichever dummy users scripts/seed-dummy-data.ts created (owner
// accounts + the collaborator email) without needing a real Google login for
// each. Defaults to the original single fixed test user when omitted, so the
// plain "[DEV] Login sebagai Test User" button in Login.tsx keeps working
// unchanged.
// Task 1 (docker-compose.local.yml) fix: Login.tsx used to gate its
// "[DEV] Login sebagai Test User" button on `import.meta.env.DEV` — a Vite
// BUILD-TIME constant that's `false` in any `vite build` output regardless
// of runtime NODE_ENV. That made the button silently never render against
// the local Docker image (which runs the same production build as the real
// deploy, just with NODE_ENV=development at runtime for this exact reason)
// — the backend bypass endpoint below worked fine, there was just no way to
// reach it from the UI without opening devtools. This tiny public endpoint
// lets the frontend ask at runtime instead; same NODE_ENV gate as the actual
// bypass endpoint, so the button's visibility always matches whether it
// would actually work.
app.get("/api/dev/enabled", (req, res) => {
  res.json({ enabled: process.env.NODE_ENV !== "production" });
});

app.post("/api/dev/login-as-test-user", async (req, res) => {
  if (process.env.NODE_ENV === "production") {
    return res.status(404).end();
  }
  try {
    const requestedEmail = typeof req.body?.email === "string" && req.body.email.trim()
      ? req.body.email.trim().toLowerCase()
      : null;

    let user: any;
    if (!requestedEmail) {
      // Default convenience path (no email in the body) — the plain "[DEV]
      // Login sebagai Test User" button. Always force-active: this is just a
      // quick single-account smoke-test login, not a collaboration scenario.
      const upsertResult = await pool.query(
        `INSERT INTO users (email, name, status, activated_at)
         VALUES ('dev-test-user@kantongku.local', 'Test User (Dev)', 'active', now())
         ON CONFLICT (email) DO UPDATE SET status = 'active'
         RETURNING *`
      );
      user = upsertResult.rows[0];
    } else {
      // Explicit email override — routes through the SAME resolveLoginAccess
      // gate as a real Google login, so this accurately tests collaborator
      // access INCLUDING a disconnected collaborator being rejected outright
      // (403), not just seeing empty data.
      const access = await resolveLoginAccess(requestedEmail);
      if (!access.allowed) {
        return res.status(403).json({
          error: "Email ini tidak punya akses aktif (belum ada lisensi / kolaborasi tidak aktif) — sesuai perilaku login asli.",
        });
      }
      user = access.user;
    }

    const sessionId = crypto.randomUUID();
    const deviceType = parseUserAgent(req.headers["user-agent"] as string | undefined).deviceType;
    await setUserSession(user.id, sessionId, deviceType);

    res.cookie("session_id", sessionId, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      signed: true,
      maxAge: 30 * 24 * 60 * 60 * 1000,
    });

    res.json({ user: { email: user.email, name: user.name, avatarUrl: user.avatar_url } });
  } catch (error: any) {
    console.error("Gagal login sebagai test user (dev):", error);
    res.status(500).json({ error: error.message || "Gagal login sebagai test user" });
  }
});

// Task (revisi): dipoll berkala oleh client (App.tsx) supaya bisa
// mendeteksi ada deploy versi baru TANPA perlu reload manual — server yang
// baru saja di-deploy ulang otomatis melapor APP_VERSION barunya di sini
// (diimpor langsung dari src/version.ts, satu sumber kebenaran yang sama
// dipakai frontend). Publik, tanpa sesi — cuma sebuah string versi, tidak
// ada data sensitif.
app.get("/api/app-version", (req, res) => {
  res.json({ version: APP_VERSION });
});

// Return the currently authenticated user
app.get("/api/me", requireSession, (req, res) => {
  const user = (req as any).user;
  res.json({
    email: user.email,
    name: user.name,
    avatarUrl: user.avatar_url,
    status: user.status,
    joinedAt: user.joined_at,
    // Non-null when this login is an active collaborator on someone else's
    // account — the frontend uses this to show the "you're viewing X's data"
    // banner. Their own identity (email/name above) is still their own.
    collaboratorOwnerEmail: (req as any).collaboratorOwnerEmail || null,
  });
});

// Clear the active session (server-side + cookie)
app.post("/api/auth/logout", async (req, res) => {
  try {
    const sessionId = req.signedCookies?.session_id;
    if (sessionId) {
      // Clears whichever ONE of the 3 device-type slots currently holds this
      // exact session id — the other two (other device types) are
      // untouched, so logging out on the phone never logs out the PC.
      await pool.query(
        `UPDATE users SET
           current_session_id_desktop = CASE WHEN current_session_id_desktop = $1 THEN NULL ELSE current_session_id_desktop END,
           current_session_id_mobile = CASE WHEN current_session_id_mobile = $1 THEN NULL ELSE current_session_id_mobile END,
           current_session_id_tablet = CASE WHEN current_session_id_tablet = $1 THEN NULL ELSE current_session_id_tablet END
         WHERE current_session_id_desktop = $1 OR current_session_id_mobile = $1 OR current_session_id_tablet = $1`,
        [sessionId]
      );
    }
    res.clearCookie("session_id");
    res.json({ success: true });
  } catch (error: any) {
    console.error("Gagal logout:", error);
    res.status(500).json({ error: error.message || "Gagal logout" });
  }
});

// ==========================================
// App Data (per-account state, replaces browser localStorage)
// ==========================================

// Load the current user's saved application data (pockets, transactions, etc.)
app.get("/api/data", requireSession, requireActiveStatus, async (req, res) => {
  try {
    // effectiveUserId = the OWNER's id when the caller is an active
    // (legacy, whole-account) collaborator (see requireSession) — this is
    // what makes a collaborator see the exact same data as the account
    // owner, not their own empty row.
    const effectiveUserId = (req as any).effectiveUserId;
    const email = (req as any).user.email;
    const data = await loadOwnerBlob(effectiveUserId);
    // v11: per-pocket sharing (separate from the legacy collaborator system
    // above) — pockets OTHER people shared with the literal logged-in
    // email, returned alongside (never merged into) the caller's own data.
    // Keyed by req.user.email, not effectiveUserId, so this works
    // independently of whether the caller also happens to be a legacy
    // collaborator on some other account.
    const sharedPockets = await loadSharedPocketsFor(email);
    res.json({ ...data, sharedPockets });
  } catch (error: any) {
    console.error("Gagal memuat data pengguna:", error);
    res.status(500).json({ error: error.message || "Gagal memuat data" });
  }
});

// Persist the current user's application data (full snapshot overwrite)
app.put("/api/data", requireSession, requireActiveStatus, async (req, res) => {
  try {
    const effectiveUserId = (req as any).effectiveUserId;
    const data = req.body;
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return res.status(400).json({ error: "Payload data tidak valid" });
    }
    await pool.query(
      `INSERT INTO user_app_data (user_id, data, updated_at)
       VALUES ($1, $2, now())
       ON CONFLICT (user_id) DO UPDATE SET data = $2, updated_at = now()`,
      [effectiveUserId, JSON.stringify(data)]
    );
    res.json({ success: true });
  } catch (error: any) {
    console.error("Gagal menyimpan data pengguna:", error);
    res.status(500).json({ error: error.message || "Gagal menyimpan data" });
  }
});

// ==========================================
// Collaboration (Task 2, revised) — invite now goes through the SAME manual
// payment flow as the main license (see createOrderRecord above), confirmed
// by an admin. Disconnect/reconnect stay free after the first payment: a
// reconnect is legitimate proof-of-purchase re-use (order_id IS NOT NULL),
// not a new charge.
// ==========================================
// Owner-facing routes below check `owner_user_id === req.user.id` — the
// LITERAL logged-in account, never req.effectiveUserId. This is intentional:
// a collaborator has full read/write access to the owner's financial data,
// but managing WHO else has that access stays exclusive to the real owner.
// If this checked effectiveUserId instead, a collaborator could
// invite/disconnect other collaborators on the owner's behalf — not what
// "akses penuh ke data, bukan ke pengelolaan akun" implies.

app.get("/api/collaborators", requireSession, requireActiveStatus, async (req, res) => {
  try {
    const ownerId = (req as any).user.id;
    const result = await pool.query(
      `SELECT id, email, status, invited_at, activated_at, disconnected_at, disconnected_by, order_id
       FROM collaborators WHERE owner_user_id = $1 ORDER BY invited_at DESC`,
      [ownerId]
    );
    res.json(result.rows);
  } catch (error: any) {
    console.error("Gagal memuat daftar kolaborator:", error);
    res.status(500).json({ error: error.message || "Gagal memuat daftar kolaborator" });
  }
});

// Body: { email }. Creates a 'collaborator'-type order (SAME Doku Checkout
// infrastructure as the main license) and a `collaborators` row in
// 'pending_payment'. No limit on how many collaborators one owner can
// have — nothing here caps it.
app.post("/api/collaborators/invite", requireSession, requireActiveStatus, async (req, res) => {
  try {
    const ownerId = (req as any).user.id;
    const ownerEmail = (req as any).user.email;
    const { email } = req.body || {};
    if (!email || typeof email !== "string") {
      return res.status(400).json({ error: "Email wajib diisi" });
    }
    const cleanEmail = email.trim().toLowerCase();
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(cleanEmail)) {
      return res.status(400).json({ error: "Format email tidak valid" });
    }
    if (cleanEmail === ownerEmail.toLowerCase()) {
      return res.status(400).json({ error: "Tidak bisa mengundang email sendiri sebagai kolaborator" });
    }

    const existingResult = await pool.query(
      `SELECT * FROM collaborators WHERE owner_user_id = $1 AND email = $2`,
      [ownerId, cleanEmail]
    );
    const existing = existingResult.rows[0];

    if (existing?.status === "active") {
      return res.status(400).json({ error: "Kolaborator ini sudah aktif" });
    }
    if (existing?.status === "revoked") {
      return res.status(400).json({
        error: "Email ini sudah pernah jadi kolaborator. Gunakan tombol \"Sambungkan Lagi\" (gratis, tanpa bayar ulang).",
      });
    }

    const order = await createOrderRecord({
      name: `Kolaborator untuk ${ownerEmail}`,
      email: cleanEmail,
      baseAmount: COLLABORATOR_PRICE_AMOUNT,
      orderType: "collaborator",
      collaboratorOwnerUserId: ownerId,
      collaboratorEmail: cleanEmail,
    });

    // existing?.status === 'pending_payment' falls through to here too —
    // re-inviting before the first order is confirmed just creates a fresh
    // order (e.g. the previous one expired/was cancelled) rather than
    // erroring; the row itself is upserted back to pending_payment either way.
    await pool.query(
      `INSERT INTO collaborators (owner_user_id, email, status)
       VALUES ($1, $2, 'pending_payment')
       ON CONFLICT (owner_user_id, email) DO UPDATE SET status = 'pending_payment'`,
      [ownerId, cleanEmail]
    );

    res.json(order);
  } catch (error: any) {
    console.error("Gagal mengundang kolaborator:", error);
    res.status(error.statusCode || 500).json({ error: error.message || "Gagal mengundang kolaborator" });
  }
});

// For the "Lanjutkan Pembayaran" button on a pending_payment collaborator —
// re-opens the same payment instructions without creating a duplicate order.
app.get("/api/collaborators/:id/pending-order", requireSession, requireActiveStatus, async (req, res) => {
  try {
    const ownerId = (req as any).user.id;
    const { id } = req.params;
    const collabResult = await pool.query(`SELECT * FROM collaborators WHERE id = $1`, [id]);
    const collab = collabResult.rows[0];
    if (!collab) {
      return res.status(404).json({ error: "Kolaborator tidak ditemukan" });
    }
    if (collab.owner_user_id !== ownerId) {
      return res.status(403).json({ error: "Anda bukan pemilik akun ini" });
    }
    const orderResult = await pool.query(
      `SELECT order_code, channel, total_amount, doku_payment_url FROM orders
       WHERE order_type = 'collaborator' AND collaborator_owner_user_id = $1 AND collaborator_email = $2 AND status = 'pending'
       ORDER BY created_at DESC LIMIT 1`,
      [ownerId, collab.email]
    );
    const order = orderResult.rows[0];
    if (!order) {
      return res.status(404).json({ error: "Tidak ada order pending untuk kolaborator ini — undang ulang untuk membuat order baru" });
    }
    if (!order.doku_payment_url) {
      // The Doku call at order-creation time failed (see createOrderRecord) —
      // there's no link to hand back. Re-inviting creates a fresh order/link.
      return res.status(404).json({ error: "Order ini tidak punya link pembayaran (pembuatan link sempat gagal) — undang ulang untuk membuat order baru" });
    }
    res.json({
      order_code: order.order_code,
      total_amount: Number(order.total_amount),
      paymentUrl: order.doku_payment_url,
    });
  } catch (error: any) {
    console.error("Gagal memuat order pending kolaborator:", error);
    res.status(500).json({ error: error.message || "Gagal memuat order pending kolaborator" });
  }
});

// Shared by the owner-facing reconnect route below AND the admin "Connect"
// override — free (no new order), only legitimate for a row that was
// genuinely paid for at least once (order_id IS NOT NULL) and is currently
// revoked.
async function reconnectCollaboratorRow(id: string): Promise<{ ok: true; row: any } | { ok: false; error: string; statusCode: number }> {
  const existingResult = await pool.query(`SELECT * FROM collaborators WHERE id = $1`, [id]);
  const existing = existingResult.rows[0];
  if (!existing) {
    return { ok: false, error: "Kolaborator tidak ditemukan", statusCode: 404 };
  }
  if (existing.status !== "revoked") {
    return { ok: false, error: "Kolaborator ini tidak dalam status terputus", statusCode: 400 };
  }
  if (!existing.order_id) {
    return { ok: false, error: "Kolaborator ini belum pernah dibayar — undang sebagai kolaborator baru", statusCode: 400 };
  }
  const result = await pool.query(
    `UPDATE collaborators SET status = 'active', activated_at = now(), disconnected_at = NULL, disconnected_by = NULL
     WHERE id = $1
     RETURNING id, email, status, invited_at, activated_at, disconnected_at, disconnected_by, order_id`,
    [id]
  );
  return { ok: true, row: result.rows[0] };
}

// Free reconnect — no new order/payment. Owner-only, and only for a row
// that's `revoked` AND was previously actually paid for (order_id set).
app.post("/api/collaborators/:id/reconnect", requireSession, requireActiveStatus, async (req, res) => {
  try {
    const ownerId = (req as any).user.id;
    const { id } = req.params;
    const existing = await pool.query(`SELECT owner_user_id FROM collaborators WHERE id = $1`, [id]);
    if (existing.rowCount === 0) {
      return res.status(404).json({ error: "Kolaborator tidak ditemukan" });
    }
    if (existing.rows[0].owner_user_id !== ownerId) {
      return res.status(403).json({ error: "Anda bukan pemilik akun ini" });
    }
    const outcome = await reconnectCollaboratorRow(id);
    if (outcome.ok === false) {
      return res.status(outcome.statusCode).json({ error: outcome.error });
    }
    res.json(outcome.row);
  } catch (error: any) {
    console.error("Gagal menyambungkan kembali kolaborator:", error);
    res.status(500).json({ error: error.message || "Gagal menyambungkan kembali kolaborator" });
  }
});

app.post("/api/collaborators/:id/disconnect", requireSession, requireActiveStatus, async (req, res) => {
  try {
    const ownerId = (req as any).user.id;
    const { id } = req.params;

    const existing = await pool.query(`SELECT owner_user_id FROM collaborators WHERE id = $1`, [id]);
    if (existing.rowCount === 0) {
      return res.status(404).json({ error: "Kolaborator tidak ditemukan" });
    }
    if (existing.rows[0].owner_user_id !== ownerId) {
      return res.status(403).json({ error: "Anda bukan pemilik akun ini" });
    }

    const result = await pool.query(
      `UPDATE collaborators SET status = 'revoked', disconnected_at = now(), disconnected_by = 'owner'
       WHERE id = $1
       RETURNING id, email, status, invited_at, activated_at, disconnected_at, disconnected_by, order_id`,
      [id]
    );
    // Collaborator loses ALL app access on their NEXT request (login or
    // otherwise), not instantly for any request already in flight —
    // resolveLoginAccess/requireSession re-check the `collaborators` table
    // fresh every time (no caching), so this takes effect immediately.
    res.json(result.rows[0]);
  } catch (error: any) {
    console.error("Gagal memutuskan sambungan kolaborator:", error);
    res.status(500).json({ error: error.message || "Gagal memutuskan sambungan kolaborator" });
  }
});

// ==========================================
// Admin override for collaborators — independent of the owner, for
// support/moderation. Reuses the exact same reconnect logic as the owner
// route above; disconnect is separately tagged disconnected_by='admin'.
// ==========================================

app.get("/api/admin/collaborators", requireAdmin, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT c.id, c.owner_user_id, ow.email AS owner_email, c.email, c.status,
              c.invited_at, c.activated_at, c.disconnected_at, c.disconnected_by, c.order_id
       FROM collaborators c
       JOIN users ow ON ow.id = c.owner_user_id
       ORDER BY c.invited_at DESC`
    );
    res.json(result.rows);
  } catch (error: any) {
    console.error("Gagal memuat daftar kolaborator (admin):", error);
    res.status(500).json({ error: error.message || "Gagal memuat daftar kolaborator" });
  }
});

app.post("/api/admin/collaborators/:id/connect", requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const outcome = await reconnectCollaboratorRow(id);
    if (outcome.ok === false) {
      return res.status(outcome.statusCode).json({ error: outcome.error });
    }
    res.json(outcome.row);
  } catch (error: any) {
    console.error("Gagal connect kolaborator (admin):", error);
    res.status(500).json({ error: error.message || "Gagal connect kolaborator" });
  }
});

app.post("/api/admin/collaborators/:id/disconnect", requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query(
      `UPDATE collaborators SET status = 'revoked', disconnected_at = now(), disconnected_by = 'admin'
       WHERE id = $1
       RETURNING id, email, status, invited_at, activated_at, disconnected_at, disconnected_by, order_id`,
      [id]
    );
    if (result.rowCount === 0) {
      return res.status(404).json({ error: "Kolaborator tidak ditemukan" });
    }
    res.json(result.rows[0]);
  } catch (error: any) {
    console.error("Gagal disconnect kolaborator (admin):", error);
    res.status(500).json({ error: error.message || "Gagal disconnect kolaborator" });
  }
});

// Task 9 — HARD delete, separate from "Disconnect" above. Disconnect just
// flips status to 'revoked' (row stays, keeps its order_id as proof of past
// payment — that's what makes "Sambungkan Lagi" free later). This instead
// removes the row entirely: requireSession's collaborator lookup (SELECT ...
// WHERE c.email = $1 AND c.status = 'active') then finds nothing at all, so
// access is blocked immediately, same as disconnect — but with no order_id
// left behind, a future invite of the same email hits the "no existing row"
// branch in POST /api/collaborators/invite, i.e. treated as a brand new
// collaborator who has to pay again, not a free reconnect. Irreversible by
// design — the UI (AdminConsole) is expected to confirm before calling this.
app.delete("/api/admin/collaborators/:id", requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query(`DELETE FROM collaborators WHERE id = $1 RETURNING id`, [id]);
    if (result.rowCount === 0) {
      return res.status(404).json({ error: "Kolaborator tidak ditemukan" });
    }
    res.json({ success: true });
  } catch (error: any) {
    console.error("Gagal menghapus permanen kolaborator (admin):", error);
    res.status(500).json({ error: error.message || "Gagal menghapus permanen kolaborator" });
  }
});

// ==========================================
// Pocket Sharing (v11) — REPLACES the whole-account collaborator system
// above for all NEW sharing. An owner shares ONE pocket (not their whole
// account) with another email that must already be a registered+active
// KantongKu user — free, no orders/Doku involved. The old collaborator
// system above is left fully intact/untouched (dormant for new invites,
// still functional for anyone already active on it) rather than removed,
// so no already-paid relationship silently breaks.
// ==========================================

async function loadOwnerBlob(userId: string): Promise<any> {
  const result = await pool.query(`SELECT data FROM user_app_data WHERE user_id = $1`, [userId]);
  return result.rows[0]?.data || {};
}

async function saveOwnerBlob(userId: string, data: any): Promise<void> {
  await pool.query(
    `INSERT INTO user_app_data (user_id, data, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (user_id) DO UPDATE SET data = $2, updated_at = now()`,
    [userId, JSON.stringify(data)]
  );
}

// Mirrors getBudgetCategories/calculateBudgetSpent in src/App.tsx exactly —
// keep these two in sync if that client-side logic ever changes, since a
// shared-pocket transaction updates budget.spent server-side instead of
// going through the client's normal handleAddTransaction path.
function budgetCategoriesOf(b: any): string[] {
  if (b.categories && Array.isArray(b.categories)) return b.categories;
  if (Array.isArray(b.category)) return b.category;
  return b.category ? [b.category] : [];
}

function recomputeBudgetSpent(b: any, transactionsList: any[]): number {
  if (!b.startDate || !b.endDate) return b.spent || 0;
  const sDate = new Date(b.startDate);
  sDate.setHours(0, 0, 0, 0);
  const eDate = new Date(b.endDate);
  eDate.setHours(23, 59, 59, 999);
  const cats = budgetCategoriesOf(b);
  return transactionsList
    .filter((t: any) => cats.includes(t.category) && new Date(t.date) >= sDate && new Date(t.date) <= eDate)
    .reduce((sum: number, t: any) => sum + t.amount, 0);
}

// For an invitee: every pocket ANY owner has actively shared with their
// email, each bundled with only the slice of that owner's data the shared
// pocket actually touches (never the owner's other pockets/wallets).
async function loadSharedPocketsFor(email: string): Promise<any[]> {
  const sharesResult = await pool.query(
    `SELECT ps.*, o.name AS owner_name FROM pocket_shares ps
     JOIN users o ON o.id = ps.owner_user_id
     WHERE ps.invited_email = $1 AND ps.status = 'active'
     ORDER BY ps.activated_at ASC`,
    [email]
  );
  const bundles: any[] = [];
  const ownerBlobCache = new Map<string, any>();
  for (const share of sharesResult.rows) {
    let ownerData = ownerBlobCache.get(share.owner_user_id);
    if (!ownerData) {
      ownerData = await loadOwnerBlob(share.owner_user_id);
      ownerBlobCache.set(share.owner_user_id, ownerData);
    }
    const pocket = (ownerData.pockets || []).find((p: any) => p.id === share.pocket_id);
    if (!pocket) continue; // owner deleted this pocket after sharing it — skip silently, nothing to show
    const transactions = (ownerData.transactions || []).filter((t: any) => t.pocketId === share.pocket_id);
    // ALL of the owner's wallets/categories, not just ones already used in
    // this pocket's transactions — a freshly-shared pocket has zero
    // transactions yet, so deriving the pick-list from them would leave the
    // invitee with nothing to choose when adding their very first one.
    //
    // v13 revisi: dulu invitee bebas pilih SEMBARANG wallet OWNER untuk
    // transaksinya — alasannya "aman karena pocketId dipaksa server", tapi
    // itu melewatkan bug sesungguhnya: transaksi invitee jadi selalu
    // membebani wallet OWNER, walau invitee sendiri tidak pernah
    // mengalokasikan dana apa pun ke kantong ini. Sekarang invitee HANYA
    // bisa transaksi dari akun kontribusi virtualnya sendiri (lihat
    // CONTRIB_ACCOUNT_ID_PREFIX di bawah) — daftar accounts di sini tetap
    // berisi SEMUA wallet owner (bukan cuma akun kontribusi) supaya
    // riwayat transaksi LAMA (accountId ke wallet asli owner, dari sebelum
    // revisi ini) masih bisa ditampilkan namanya dengan benar.
    const accounts = ownerData.accounts || [];
    const categories = ownerData.categories || [];
    bundles.push({
      shareId: share.id,
      ownerUserId: share.owner_user_id,
      ownerName: share.owner_name || "",
      pocket,
      transactions,
      accounts,
      categories,
    });
  }
  return bundles;
}

async function getActivePocketShare(shareId: string, inviteeEmail: string): Promise<any | null> {
  const result = await pool.query(
    `SELECT * FROM pocket_shares WHERE id = $1 AND invited_email = $2 AND status = 'active'`,
    [shareId, inviteeEmail]
  );
  return result.rows[0] || null;
}

// v13 (revisi Kantong Bersama): setiap invitee yang berkontribusi dana ke
// kantong bersama mendapat SATU "akun virtual" di dalam blob OWNER sendiri
// (bukan tabel/kolom terpisah) — id-nya deterministik dari shareId. Ini
// sengaja dipilih ketimbang menyimpan nominal kontribusi di kolom
// pocket_shares terpisah: kalau disimpan terpisah, pocket.balance owner
// bisa gampang tidak sinkron lagi setiap kali OWNER sendiri menambah
// transaksi lewat jalur biasa (client owner menghitung ulang pocket.balance
// murni dari account.allocations miliknya sendiri, tidak tahu-menahu soal
// kontribusi invitee yang tersimpan di tempat lain). Dengan akun virtual
// ini, kontribusi invitee otomatis ikut terhitung oleh logika rekomputasi
// pocket.balance yang SAMA persis dipakai di App.tsx (handleAddTransaction
// dkk) — satu mekanisme, satu sumber kebenaran, tidak mungkin drift lagi.
function contribAccountId(shareId: string): string {
  return `contrib-${shareId}`;
}

function findContribAccount(ownerData: any, shareId: string): any | undefined {
  return (ownerData.accounts || []).find((a: any) => a.id === contribAccountId(shareId));
}

// Dipanggil setiap kali accounts OWNER berubah akibat aksi kantong bersama
// (setor kontribusi / transaksi invitee / putus hubungan) — SAMA PERSIS
// rumus rekomputasi yang dipakai App.tsx: pocket.balance = total
// allocations[pocketId] di SELURUH accounts (termasuk akun kontribusi
// virtual di atas, yang ikut ke-scan begitu saja karena strukturnya sama
// seperti akun biasa).
function recomputeOwnerPockets(pockets: any[], accounts: any[]): any[] {
  return pockets.map((p) => ({
    ...p,
    balance: accounts.reduce((sum: number, a: any) => sum + (a.allocations?.[p.id] || 0), 0),
  }));
}

// Body: { pocketId, email }. Owner-only (req.user.id, the LITERAL logged-in
// account — same "never effectiveUserId" rule the old collaborator routes
// use, at server.ts:2191-2198 above, for the same reason: managing WHO has
// access must stay exclusive to the real owner).
app.post("/api/pocket-shares/invite", requireSession, requireActiveStatus, async (req, res) => {
  try {
    const ownerId = (req as any).user.id;
    const ownerEmail = (req as any).user.email;
    const { pocketId, email } = req.body || {};
    if (!pocketId || typeof pocketId !== "string") {
      return res.status(400).json({ error: "Kantong wajib dipilih" });
    }
    if (!email || typeof email !== "string") {
      return res.status(400).json({ error: "Email wajib diisi" });
    }
    const cleanEmail = email.trim().toLowerCase();
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(cleanEmail)) {
      return res.status(400).json({ error: "Format email tidak valid" });
    }
    if (cleanEmail === ownerEmail.toLowerCase()) {
      return res.status(400).json({ error: "Tidak bisa membagikan kantong ke email sendiri" });
    }

    // Per product decision: sharing is free, but only to someone who
    // ALREADY has their own paid+active KantongKu account — not just any
    // email. Reject early with a clear, actionable message.
    const targetUserResult = await pool.query(`SELECT id, status FROM users WHERE email = $1`, [cleanEmail]);
    const targetUser = targetUserResult.rows[0];
    if (!targetUser || targetUser.status !== "active") {
      return res.status(400).json({
        error: "Email ini belum terdaftar/aktif sebagai pengguna KantongKu. Orang tersebut perlu daftar & aktifkan akunnya sendiri dulu sebelum bisa diundang.",
      });
    }

    const ownerData = await loadOwnerBlob(ownerId);
    const pocket = (ownerData.pockets || []).find((p: any) => p.id === pocketId);
    if (!pocket) {
      return res.status(404).json({ error: "Kantong tidak ditemukan" });
    }

    const result = await pool.query(
      `INSERT INTO pocket_shares (owner_user_id, pocket_id, invited_email, status)
       VALUES ($1, $2, $3, 'pending')
       ON CONFLICT (owner_user_id, pocket_id, invited_email)
       DO UPDATE SET status = 'pending', invited_at = now(), activated_at = NULL, disconnected_at = NULL, disconnected_by = NULL
       RETURNING *`,
      [ownerId, pocketId, cleanEmail]
    );
    res.json(result.rows[0]);
  } catch (error: any) {
    console.error("Gagal membagikan kantong:", error);
    res.status(500).json({ error: error.message || "Gagal membagikan kantong" });
  }
});

// Everything the caller (as OWNER) has ever shared, across all their pockets.
app.get("/api/pocket-shares/owned", requireSession, requireActiveStatus, async (req, res) => {
  try {
    const ownerId = (req as any).user.id;
    const result = await pool.query(
      `SELECT * FROM pocket_shares WHERE owner_user_id = $1 ORDER BY invited_at DESC`,
      [ownerId]
    );
    res.json(result.rows);
  } catch (error: any) {
    console.error("Gagal memuat daftar berbagi kantong:", error);
    res.status(500).json({ error: error.message || "Gagal memuat daftar berbagi kantong" });
  }
});

// Pending invitations addressed to the caller (as INVITEE), across any
// owner/pocket — the "terima ajakan bergabung" list.
app.get("/api/pocket-shares/invitations", requireSession, requireActiveStatus, async (req, res) => {
  try {
    const email = (req as any).user.email;
    const result = await pool.query(
      `SELECT ps.*, o.name AS owner_name FROM pocket_shares ps
       JOIN users o ON o.id = ps.owner_user_id
       WHERE ps.invited_email = $1 AND ps.status = 'pending'
       ORDER BY ps.invited_at DESC`,
      [email]
    );
    const invitations = await Promise.all(
      result.rows.map(async (row) => {
        const ownerData = await loadOwnerBlob(row.owner_user_id);
        const pocket = (ownerData.pockets || []).find((p: any) => p.id === row.pocket_id);
        return { ...row, pocket_name: pocket?.name || "(kantong sudah dihapus)" };
      })
    );
    res.json(invitations);
  } catch (error: any) {
    console.error("Gagal memuat undangan kantong:", error);
    res.status(500).json({ error: error.message || "Gagal memuat undangan kantong" });
  }
});

app.post("/api/pocket-shares/:id/accept", requireSession, requireActiveStatus, async (req, res) => {
  try {
    const email = (req as any).user.email;
    const { id } = req.params;
    const result = await pool.query(
      `UPDATE pocket_shares SET status = 'active', activated_at = now(), disconnected_at = NULL, disconnected_by = NULL
       WHERE id = $1 AND invited_email = $2 AND status = 'pending'
       RETURNING *`,
      [id, email]
    );
    if (result.rowCount === 0) {
      return res.status(404).json({ error: "Undangan tidak ditemukan" });
    }
    res.json(result.rows[0]);
  } catch (error: any) {
    console.error("Gagal menerima undangan kantong:", error);
    res.status(500).json({ error: error.message || "Gagal menerima undangan kantong" });
  }
});

app.post("/api/pocket-shares/:id/decline", requireSession, requireActiveStatus, async (req, res) => {
  try {
    const email = (req as any).user.email;
    const { id } = req.params;
    const result = await pool.query(
      `UPDATE pocket_shares SET status = 'revoked', disconnected_at = now(), disconnected_by = 'invitee'
       WHERE id = $1 AND invited_email = $2 AND status = 'pending'
       RETURNING *`,
      [id, email]
    );
    if (result.rowCount === 0) {
      return res.status(404).json({ error: "Undangan tidak ditemukan" });
    }
    res.json(result.rows[0]);
  } catch (error: any) {
    console.error("Gagal menolak undangan kantong:", error);
    res.status(500).json({ error: error.message || "Gagal menolak undangan kantong" });
  }
});

// Either side can end an ACTIVE share: the owner disconnecting the invitee,
// or the invitee leaving on their own — same status transition either way,
// just tagged with who did it.
// v13 (revisi Kantong Bersama, poin 9): saat share yang lagi AKTIF diputus,
// seluruh transaksi yang dibuat invitee di kantong ini dihapus dari blob
// owner, dan sisa kontribusi dana invitee (akun virtual contrib-<shareId>)
// dikembalikan utuh ke wallet asal invitee sendiri + notifikasi ke invitee.
// Kalau yang diputus baru status 'pending' (belum pernah aktif), tidak ada
// apa-apa untuk di-cascade — tinggal update status seperti biasa.
app.post("/api/pocket-shares/:id/disconnect", requireSession, requireActiveStatus, async (req, res) => {
  try {
    const userId = (req as any).user.id;
    const email = (req as any).user.email;
    const { id } = req.params;
    const shareResult = await pool.query(`SELECT * FROM pocket_shares WHERE id = $1`, [id]);
    const share = shareResult.rows[0];
    if (!share) {
      return res.status(404).json({ error: "Berbagi kantong tidak ditemukan" });
    }
    const isOwner = share.owner_user_id === userId;
    const isInvitee = share.invited_email === email;
    if (!isOwner && !isInvitee) {
      return res.status(403).json({ error: "Anda tidak punya akses ke berbagi kantong ini" });
    }

    const wasActive = share.status === "active";
    const result = await pool.query(
      `UPDATE pocket_shares SET status = 'revoked', disconnected_at = now(), disconnected_by = $2, invitee_account_id = NULL
       WHERE id = $1 RETURNING *`,
      [id, isOwner ? "owner" : "invitee"]
    );

    if (wasActive) {
      try {
        const ownerData = await loadOwnerBlob(share.owner_user_id);
        const contribAcc = findContribAccount(ownerData, share.id);
        const refundAmount = contribAcc?.balance || 0;

        // 1. Hapus SELURUH transaksi invitee di kantong ini dari blob owner,
        //    dan buang akun kontribusi virtualnya (sudah tidak relevan).
        const nextTransactions = (ownerData.transactions || []).filter(
          (t: any) => !(t.pocketId === share.pocket_id && t.inputBy === share.invited_email)
        );
        const nextAccounts = (ownerData.accounts || []).filter((a: any) => a.id !== contribAccountId(share.id));
        const nextPockets = recomputeOwnerPockets(ownerData.pockets || [], nextAccounts);
        const nextLog = [
          {
            id: `log-share-disconnect-${Date.now()}`,
            message: `Berbagi kantong dengan ${share.invited_email} diputus — transaksi mereka di kantong ini dihapus & kontribusi dana (${refundAmount ? "Rp " + Number(refundAmount).toLocaleString("id-ID") : "0"}) dikembalikan.`,
            timestamp: new Date().toISOString(),
            category: "shared-pocket",
            icon: "users",
          },
          ...(ownerData.activityLog || []),
        ];
        await saveOwnerBlob(share.owner_user_id, {
          ...ownerData,
          transactions: nextTransactions,
          accounts: nextAccounts,
          pockets: nextPockets,
          activityLog: nextLog,
        });

        // 2. Kembalikan sisa kontribusi ke wallet ASLI invitee + kabari lewat notifikasi.
        if (refundAmount > 0) {
          const inviteeResult = await pool.query(`SELECT id FROM users WHERE email = $1`, [share.invited_email]);
          const inviteeUserId = inviteeResult.rows[0]?.id;
          if (inviteeUserId) {
            const inviteeData = await loadOwnerBlob(inviteeUserId);
            const refundAccountId = share.invitee_account_id;
            const inviteeAccounts = inviteeData.accounts || [];
            const targetAcc = inviteeAccounts.find((a: any) => a.id === refundAccountId) || inviteeAccounts[0];
            const nextInviteeAccounts = targetAcc
              ? inviteeAccounts.map((a: any) => {
                  if (a.id !== targetAcc.id) return a;
                  const defaultPocketId = (inviteeData.pockets || [])[0]?.id || "pribadi";
                  const currentAllocations = a.allocations || {};
                  const oldAlloc = currentAllocations[defaultPocketId] || 0;
                  return {
                    ...a,
                    balance: a.balance + Number(refundAmount),
                    allocations: { ...currentAllocations, [defaultPocketId]: oldAlloc + Number(refundAmount) },
                  };
                })
              : inviteeAccounts;
            const nextInviteePockets = recomputeOwnerPockets(inviteeData.pockets || [], nextInviteeAccounts);
            const ownerNameResult = await pool.query(`SELECT name FROM users WHERE id = $1`, [share.owner_user_id]);
            const ownerName = ownerNameResult.rows[0]?.name || "pemilik kantong";
            const pocketLabel = (ownerData.pockets || []).find((p: any) => p.id === share.pocket_id)?.name || share.pocket_id;
            const refundNotif = {
              id: `n-share-disconnect-${Date.now()}`,
              title: "Kantong Bersama Diputus",
              message: `${ownerName} telah memutus berbagi kantong "${pocketLabel}". Transaksi Anda di kantong ini telah dihapus dan kontribusi dana Rp ${Number(refundAmount).toLocaleString("id-ID")} sudah dikembalikan ke wallet Anda.`,
              time: new Date().toLocaleDateString("id-ID", { weekday: "long", year: "numeric", month: "long", day: "numeric" }),
              isRead: false,
              type: "warning",
            };
            await saveOwnerBlob(inviteeUserId, {
              ...inviteeData,
              accounts: targetAcc ? nextInviteeAccounts : inviteeAccounts,
              pockets: targetAcc ? nextInviteePockets : inviteeData.pockets,
              notifications: [refundNotif, ...(inviteeData.notifications || [])],
            });
          }
        }
      } catch (cascadeErr) {
        // Cascade gagal (mis. blob owner/invitee korup) tidak boleh
        // membatalkan disconnect-nya sendiri — status sudah kadung 'revoked'
        // di atas. Dicatat supaya bisa ditindaklanjuti manual kalau perlu.
        console.error("Gagal menjalankan cascade putus kantong bersama:", cascadeErr);
      }
    }

    res.json(result.rows[0]);
  } catch (error: any) {
    console.error("Gagal memutus berbagi kantong:", error);
    res.status(500).json({ error: error.message || "Gagal memutus berbagi kantong" });
  }
});

// v13 (revisi Kantong Bersama, poin 9): invitee menyetor dana dari SALAH
// SATU wallet mereka sendiri ke kantong bersama ini — dipindah ke akun
// kontribusi virtual di blob OWNER (lihat contribAccountId di atas), BUKAN
// wallet owner yang lain. Wajib dilakukan dulu sebelum invitee bisa catat
// transaksi pengeluaran (lihat POST .../transactions di bawah).
app.post("/api/pocket-shares/:id/my-allocation", requireSession, requireActiveStatus, async (req, res) => {
  try {
    const email = (req as any).user.email;
    const userId = (req as any).user.id;
    const { id } = req.params;
    const share = await getActivePocketShare(id, email);
    if (!share) {
      return res.status(404).json({ error: "Kantong bersama tidak ditemukan atau akses sudah dicabut" });
    }
    const { accountId, amount } = req.body || {};
    if (!accountId || typeof accountId !== "string") {
      return res.status(400).json({ error: "Wallet wajib dipilih" });
    }
    if (!amount || typeof amount !== "number" || amount <= 0) {
      return res.status(400).json({ error: "Nominal harus lebih dari 0" });
    }

    const inviteeData = await loadOwnerBlob(userId);
    const inviteeAccounts = inviteeData.accounts || [];
    const sourceAccount = inviteeAccounts.find((a: any) => a.id === accountId);
    if (!sourceAccount) {
      return res.status(400).json({ error: "Wallet tidak ditemukan" });
    }
    if (sourceAccount.balance < amount) {
      return res.status(400).json({ error: `Saldo di wallet "${sourceAccount.name}" tidak cukup.` });
    }

    // 1. Potong dari wallet invitee sendiri (mirror pola transfer/top-up:
    //    balance & alokasi default-pocket wallet itu turun bersamaan).
    const defaultPocketId = (inviteeData.pockets || [])[0]?.id || "pribadi";
    const nextInviteeAccounts = inviteeAccounts.map((a: any) => {
      if (a.id !== accountId) return a;
      const currentAllocations = a.allocations || {};
      const oldAlloc = currentAllocations[defaultPocketId] || 0;
      return {
        ...a,
        balance: a.balance - amount,
        allocations: { ...currentAllocations, [defaultPocketId]: Math.max(0, oldAlloc - amount) },
      };
    });
    const nextInviteePockets = recomputeOwnerPockets(inviteeData.pockets || [], nextInviteeAccounts);
    await saveOwnerBlob(userId, { ...inviteeData, accounts: nextInviteeAccounts, pockets: nextInviteePockets });

    // 2. Tambahkan ke akun kontribusi virtual di blob OWNER.
    const ownerData = await loadOwnerBlob(share.owner_user_id);
    const cAccId = contribAccountId(share.id);
    const existingContrib = findContribAccount(ownerData, share.id);
    const nextOwnerAccounts = existingContrib
      ? (ownerData.accounts || []).map((a: any) =>
          a.id === cAccId
            ? {
                ...a,
                balance: a.balance + amount,
                allocations: { ...(a.allocations || {}), [share.pocket_id]: (a.allocations?.[share.pocket_id] || 0) + amount },
              }
            : a
        )
      : [
          ...(ownerData.accounts || []),
          {
            id: cAccId,
            name: `Kontribusi ${email}`,
            balance: amount,
            icon: "users",
            color: "indigo",
            allocations: { [share.pocket_id]: amount },
          },
        ];
    const nextOwnerPockets = recomputeOwnerPockets(ownerData.pockets || [], nextOwnerAccounts);
    await saveOwnerBlob(share.owner_user_id, { ...ownerData, accounts: nextOwnerAccounts, pockets: nextOwnerPockets });

    await pool.query(`UPDATE pocket_shares SET invitee_account_id = $2 WHERE id = $1`, [id, accountId]);

    res.json({ ok: true });
  } catch (error: any) {
    console.error("Gagal menyetor alokasi dana kantong bersama:", error);
    res.status(500).json({ error: error.message || "Gagal menyetor alokasi dana" });
  }
});

// Task (revisi Kantong Bersama): "Diputus" entries used to sit forever in
// the owner's myShares list with no way to clear them out or reconnect.
// Reconnecting reuses the existing invite endpoint's ON CONFLICT upsert
// (same pocketId+email just goes back to 'pending') — this route only
// covers permanent deletion of an already-revoked row. Owner-only (it's
// their own share-management history) and restricted to 'revoked' so an
// active/pending share can't be wiped without going through disconnect
// first.
app.delete("/api/pocket-shares/:id", requireSession, requireActiveStatus, async (req, res) => {
  try {
    const ownerId = (req as any).user.id;
    const { id } = req.params;
    const result = await pool.query(
      `DELETE FROM pocket_shares WHERE id = $1 AND owner_user_id = $2 AND status = 'revoked' RETURNING id`,
      [id, ownerId]
    );
    if (result.rowCount === 0) {
      return res.status(404).json({ error: "Data berbagi kantong tidak ditemukan, atau belum diputus" });
    }
    res.json({ ok: true });
  } catch (error: any) {
    console.error("Gagal menghapus data berbagi kantong:", error);
    res.status(500).json({ error: error.message || "Gagal menghapus data berbagi kantong" });
  }
});

// Add a transaction INTO a pocket shared to the caller. This is the ONLY
// path (besides the read in loadSharedPocketsFor above) that ever touches
// another user's user_app_data row — always server-computed from a fresh
// read of the OWNER's full blob, never a client-sent full document (unlike
// PUT /api/data, which stays exactly as before for a user's own data).
// Stamps `inputBy` so the owner can later see who actually entered it (see
// the Riwayat Transaksi export's "Siapa yang input" column).
//
// v13 (revisi Kantong Bersama, poin 9): `accountId` dari client TIDAK
// dipercaya lagi di sini — dipaksa selalu jadi akun kontribusi virtual
// invitee sendiri (contribAccountId), bukan wallet owner mana pun. Kalau
// invitee belum pernah setor (lihat POST .../my-allocation), atau
// kontribusinya tidak cukup untuk pengeluaran ini, ditolak dengan pesan
// jelas — persis pola validasi alokasi wallet↔kantong di App.tsx
// (handleAddTransaction, poin 5).
app.post("/api/pocket-shares/:id/transactions", requireSession, requireActiveStatus, async (req, res) => {
  try {
    const email = (req as any).user.email;
    const { id } = req.params;
    const share = await getActivePocketShare(id, email);
    if (!share) {
      return res.status(404).json({ error: "Kantong bersama tidak ditemukan atau akses sudah dicabut" });
    }

    const { title, amount, type, category, date, notes } = req.body || {};
    if (!title || !amount || !type || !category) {
      return res.status(400).json({ error: "Data transaksi tidak lengkap" });
    }
    if (!["incoming", "outgoing"].includes(type)) {
      return res.status(400).json({ error: "Tipe transaksi tidak valid" });
    }

    const ownerData = await loadOwnerBlob(share.owner_user_id);
    const accounts = ownerData.accounts || [];
    const accountId = contribAccountId(share.id);
    const account = accounts.find((a: any) => a.id === accountId);
    if (!account) {
      return res.status(400).json({
        error: "Anda belum mengalokasikan dana ke kantong bersama ini. Setor dulu dari salah satu wallet Anda (menu Kantong Bersama) sebelum mencatat transaksi.",
      });
    }
    if (type === "outgoing") {
      const allocated = account.allocations?.[share.pocket_id] || 0;
      if (amount > allocated) {
        return res.status(400).json({
          error: `Kontribusi Anda ke kantong ini tidak cukup.\nKontribusi tersisa: Rp ${Number(allocated).toLocaleString("id-ID")}\nDibutuhkan: Rp ${Number(amount).toLocaleString("id-ID")}\n\nSetor tambahan dana dulu dari menu Kantong Bersama.`,
        });
      }
    }

    const newTransaction = {
      id: `t-${Date.now()}`,
      title,
      amount,
      type,
      accountId,
      category,
      pocketId: share.pocket_id,
      date: date || new Date().toISOString(),
      notes: notes || undefined,
      inputBy: email,
    };
    const transactions = ownerData.transactions || [];
    const nextTransactions = [newTransaction, ...transactions].sort(
      (a: any, b: any) => new Date(b.date).getTime() - new Date(a.date).getTime()
    );

    const delta = type === "incoming" ? amount : -amount;
    const nextAccounts = accounts.map((a: any) => {
      if (a.id !== accountId) return a;
      const currentAllocations = a.allocations || {};
      const pocketAlloc = currentAllocations[share.pocket_id] || 0;
      return {
        ...a,
        balance: Math.max(0, a.balance + delta),
        allocations: { ...currentAllocations, [share.pocket_id]: Math.max(0, pocketAlloc + delta) },
      };
    });
    const nextPockets = recomputeOwnerPockets(ownerData.pockets || [], nextAccounts);
    const nextBudgets = (ownerData.budgets || []).map((b: any) => {
      if (!budgetCategoriesOf(b).includes(category)) return b;
      const nextSpent = recomputeBudgetSpent(b, nextTransactions);
      const remaining = b.limit - nextSpent;
      return { ...b, spent: nextSpent, sisaPercent: b.limit > 0 ? Math.max(0, Math.round((remaining / b.limit) * 100)) : 0 };
    });
    const pocketName = (ownerData.pockets || []).find((p: any) => p.id === share.pocket_id)?.name || share.pocket_id;
    const nextActivityLog = [
      {
        id: `log-share-${Date.now()}`,
        message: `${email} mencatat transaksi '${title}' di kantong bersama '${pocketName}'`,
        timestamp: new Date().toISOString(),
        category: "shared-pocket",
        icon: "users",
      },
      ...(ownerData.activityLog || []),
    ];

    await saveOwnerBlob(share.owner_user_id, {
      ...ownerData,
      pockets: nextPockets,
      accounts: nextAccounts,
      transactions: nextTransactions,
      budgets: nextBudgets,
      activityLog: nextActivityLog,
    });
    res.json(newTransaction);
  } catch (error: any) {
    console.error("Gagal menambah transaksi kantong bersama:", error);
    res.status(500).json({ error: error.message || "Gagal menambah transaksi" });
  }
});

// v13 (revisi Kantong Bersama, poin 9): hanya PEMBUAT transaksi ini
// (oldTx.inputBy) yang boleh mengeditnya — "transaksi yang dibuat Y hanya
// bisa dihapus/diedit Y". accountId tidak lagi diterima dari body — tetap
// akun kontribusi virtual invitee ini, tidak bisa dipindah ke wallet lain.
app.patch("/api/pocket-shares/:id/transactions/:txId", requireSession, requireActiveStatus, async (req, res) => {
  try {
    const email = (req as any).user.email;
    const { id, txId } = req.params;
    const share = await getActivePocketShare(id, email);
    if (!share) {
      return res.status(404).json({ error: "Kantong bersama tidak ditemukan atau akses sudah dicabut" });
    }

    const { title, amount, type, category, date, notes } = req.body || {};
    if (!title || !amount || !type || !category) {
      return res.status(400).json({ error: "Data transaksi tidak lengkap" });
    }

    const ownerData = await loadOwnerBlob(share.owner_user_id);
    const transactions = ownerData.transactions || [];
    const oldTx = transactions.find((t: any) => t.id === txId && t.pocketId === share.pocket_id);
    if (!oldTx) {
      return res.status(404).json({ error: "Transaksi tidak ditemukan" });
    }
    if (oldTx.inputBy !== email) {
      return res.status(403).json({ error: "Transaksi ini dibuat orang lain — hanya pembuatnya sendiri yang bisa mengeditnya." });
    }

    const accountId = contribAccountId(share.id);
    // Reverse the old delta first, THEN check the new amount fits within the
    // reverted contribution balance — sama pola dengan handleEditTransaction
    // di App.tsx (poin 5).
    const oldDelta = oldTx.type === "incoming" ? -oldTx.amount : oldTx.amount;
    let nextAccounts = (ownerData.accounts || []).map((a: any) => {
      if (a.id !== oldTx.accountId) return a;
      const currentAllocations = a.allocations || {};
      const pocketAlloc = currentAllocations[share.pocket_id] || 0;
      return {
        ...a,
        balance: Math.max(0, a.balance + oldDelta),
        allocations: { ...currentAllocations, [share.pocket_id]: Math.max(0, pocketAlloc + oldDelta) },
      };
    });

    if (type === "outgoing") {
      const revertedContrib = nextAccounts.find((a: any) => a.id === accountId);
      const allocated = revertedContrib?.allocations?.[share.pocket_id] || 0;
      if (amount > allocated) {
        return res.status(400).json({
          error: `Kontribusi Anda ke kantong ini tidak cukup untuk perubahan ini.\nKontribusi tersisa: Rp ${Number(allocated).toLocaleString("id-ID")}\nDibutuhkan: Rp ${Number(amount).toLocaleString("id-ID")}`,
        });
      }
    }

    const newDelta = type === "incoming" ? amount : -amount;
    nextAccounts = nextAccounts.map((a: any) => {
      if (a.id !== accountId) return a;
      const currentAllocations = a.allocations || {};
      const pocketAlloc = currentAllocations[share.pocket_id] || 0;
      return {
        ...a,
        balance: Math.max(0, a.balance + newDelta),
        allocations: { ...currentAllocations, [share.pocket_id]: Math.max(0, pocketAlloc + newDelta) },
      };
    });

    const nextPockets = recomputeOwnerPockets(ownerData.pockets || [], nextAccounts);

    const updatedTx = { ...oldTx, title, amount, type, accountId, category, date: date || oldTx.date, notes: notes || undefined };
    const nextTransactions = transactions.map((t: any) => (t.id === txId ? updatedTx : t));

    const affectedCategories = new Set([oldTx.category, category]);
    const nextBudgets = (ownerData.budgets || []).map((b: any) => {
      if (!budgetCategoriesOf(b).some((c: string) => affectedCategories.has(c))) return b;
      const nextSpent = recomputeBudgetSpent(b, nextTransactions);
      const remaining = b.limit - nextSpent;
      return { ...b, spent: nextSpent, sisaPercent: b.limit > 0 ? Math.max(0, Math.round((remaining / b.limit) * 100)) : 0 };
    });

    await saveOwnerBlob(share.owner_user_id, {
      ...ownerData,
      transactions: nextTransactions,
      pockets: nextPockets,
      accounts: nextAccounts,
      budgets: nextBudgets,
    });
    res.json(updatedTx);
  } catch (error: any) {
    console.error("Gagal mengubah transaksi kantong bersama:", error);
    res.status(500).json({ error: error.message || "Gagal mengubah transaksi" });
  }
});

// v13 (revisi Kantong Bersama, poin 9): hanya pembuat transaksi ini yang
// boleh menghapusnya.
app.delete("/api/pocket-shares/:id/transactions/:txId", requireSession, requireActiveStatus, async (req, res) => {
  try {
    const email = (req as any).user.email;
    const { id, txId } = req.params;
    const share = await getActivePocketShare(id, email);
    if (!share) {
      return res.status(404).json({ error: "Kantong bersama tidak ditemukan atau akses sudah dicabut" });
    }

    const ownerData = await loadOwnerBlob(share.owner_user_id);
    const transactions = ownerData.transactions || [];
    const target = transactions.find((t: any) => t.id === txId && t.pocketId === share.pocket_id);
    if (!target) {
      return res.status(404).json({ error: "Transaksi tidak ditemukan" });
    }
    if (target.inputBy !== email) {
      return res.status(403).json({ error: "Transaksi ini dibuat orang lain — hanya pembuatnya sendiri yang bisa menghapusnya." });
    }

    const nextTransactions = transactions.filter((t: any) => t.id !== txId);
    const delta = target.type === "incoming" ? -target.amount : target.amount; // reverse
    const nextAccounts = (ownerData.accounts || []).map((a: any) => {
      if (a.id !== target.accountId) return a;
      const currentAllocations = a.allocations || {};
      const pocketAlloc = currentAllocations[share.pocket_id] || 0;
      return {
        ...a,
        balance: Math.max(0, a.balance + delta),
        allocations: { ...currentAllocations, [share.pocket_id]: Math.max(0, pocketAlloc + delta) },
      };
    });
    const nextPockets = recomputeOwnerPockets(ownerData.pockets || [], nextAccounts);
    const nextBudgets = (ownerData.budgets || []).map((b: any) => {
      if (!budgetCategoriesOf(b).includes(target.category)) return b;
      const nextSpent = recomputeBudgetSpent(b, nextTransactions);
      const remaining = b.limit - nextSpent;
      return { ...b, spent: nextSpent, sisaPercent: b.limit > 0 ? Math.max(0, Math.round((remaining / b.limit) * 100)) : 0 };
    });

    await saveOwnerBlob(share.owner_user_id, {
      ...ownerData,
      transactions: nextTransactions,
      pockets: nextPockets,
      accounts: nextAccounts,
      budgets: nextBudgets,
    });
    res.json({ success: true });
  } catch (error: any) {
    console.error("Gagal menghapus transaksi kantong bersama:", error);
    res.status(500).json({ error: error.message || "Gagal menghapus transaksi" });
  }
});

// Vite Middleware Setup
//
// Task 1 fix: this used to branch purely on NODE_ENV !== "production", which
// broke docker-compose.local.yml's setup — that image is built the SAME way
// as production (only dist/ + public/ get copied into the final stage, see
// Dockerfile), but deliberately runs with NODE_ENV=development so
// POST /api/dev/login-as-test-user stays enabled (its own gate, checked
// there — completely unrelated to and unaffected by this change). With the
// old branching, that combination made THIS function try to start Vite's
// dev middleware, which needs the actual source (src/, root index.html) —
// absent from that image — and silently served 404s for everything.
//
// The real signal for "was this a `npm run build` output, or a live
// tsx/`npm run dev` source checkout" is simply whether dist/index.html
// exists on disk — checking that directly decouples static-vs-dev serving
// from NODE_ENV entirely. The dev-login-bypass endpoint's own guard
// (`NODE_ENV === "production"` → 404) is untouched by this and still the
// only thing gating it — it still 404s in real production, unconditionally.
async function setupVite() {
  const distPath = path.join(process.cwd(), "dist");
  const hasBuiltDist = fs.existsSync(path.join(distPath, "index.html"));

  if (!hasBuiltDist) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    // Task 8: diagnosed root cause of the slow (~10s) reopen — express.static
    // with no options defaults to `maxAge: 0`, so the browser never cached
    // dist/assets/* at all and had to fully re-download the JS/CSS bundle
    // (~540KB/~80KB) on every single visit, not just the first. Vite content-
    // hashes every filename under dist/assets/ (e.g. index-BhcMwqO-.js) — a
    // given filename can only ever refer to one exact set of bytes, so it's
    // safe to tell the browser to cache it forever and skip the network
    // entirely on repeat visits. `index.html` itself (and anything outside
    // assets/, e.g. public/'s unhashed files copied in by `vite build`) must
    // NOT get this treatment — it has to be re-fetched every time so the
    // browser sees the latest hashed asset filenames after each deploy.
    app.use(
      express.static(distPath, {
        setHeaders: (res, filePath) => {
          if (filePath.split(path.sep).includes("assets")) {
            res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
          }
        },
      })
    );
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });

  // Task 5 — background reminder→push sweep. Started here (not at module
  // load) so it only ever runs once the HTTP server itself is actually up.
  // No-ops instantly every tick if VAPID isn't configured (see
  // runReminderPushSweep), so this is safe to always start.
  setInterval(runReminderPushSweep, REMINDER_PUSH_INTERVAL_MS);

  // Task 7 — daily 20:00 WIB transaction-input reminder, same interval/
  // no-op-if-unconfigured footing as the reminder sweep right above.
  setInterval(runDailyTransactionReminderSweep, REMINDER_PUSH_INTERVAL_MS);

  // Task 6 — Activity Log retention sweep. Same "start after listen, run
  // once immediately then on an interval" pattern as the reminder sweep
  // above — the immediate first run means a server restart doesn't leave
  // stale entries sitting for up to 24h before the first cleanup happens.
  runActivityLogCleanup();
  setInterval(runActivityLogCleanup, ACTIVITY_LOG_CLEANUP_INTERVAL_MS);

  // prompt-admin-console-perbaikan.md Task 3/4 — pending-order follow-up
  // email + 2-hour auto-cancel, same tick (see runOrderFollowUpSweep).
  setInterval(runOrderFollowUpSweep, ORDER_SWEEP_INTERVAL_MS);
  setInterval(runOrderAutoCancelSweep, ORDER_SWEEP_INTERVAL_MS);

  // Task 8 — trial-expired payment-reminder email, same tick cadence as the
  // order sweeps above (see runTrialPaymentReminderSweep).
  setInterval(runTrialPaymentReminderSweep, ORDER_SWEEP_INTERVAL_MS);

  // Task 5 — app_open_logs 7-day retention, run once immediately (same
  // reasoning as the Activity Log sweep above) then every 3 hours.
  runAppOpenLogCleanup();
  setInterval(runAppOpenLogCleanup, APP_OPEN_LOG_CLEANUP_INTERVAL_MS);
}

setupVite();