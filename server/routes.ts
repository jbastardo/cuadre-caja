import { Router, type Request, type Response } from "express";
import * as odoo from "./odoo.js";
import * as db from "./db.js";
import { createCuadreSchema, loginSchema } from "../shared/schema.js";
import crypto from "crypto";
import bcrypt from "bcryptjs";
import {
  clearSessionCookie,
  requireAdmin,
  setSessionCookie,
  signSessionToken,
  verifyJwtFromRequest,
} from "./auth.js";
import {
  buildOtpAuthUri,
  clearPending2faCookie,
  extractPending2faCookie,
  generateTotpSecret,
  setPending2faCookie,
  signPending2faToken,
  verifyPending2faToken,
  verifyTotpCode,
} from "./totp.js";

// Helpers para tipado y extracción de parámetros
function param(req: Request, name: string): string {
  const v = req.params[name];
  return Array.isArray(v) ? v[0] : v;
}

function query(req: Request, name: string): string | undefined {
  const v = req.query[name];
  return typeof v === "string" ? v : undefined;
}

export const router = Router();

// ---- Health Check ----
router.get("/api/health", async (_req: Request, res: Response) => {
  res.json({ status: "ok" });
});

// ---- Cache Management (Admin) ----
router.post("/api/cache/invalidate", requireAuth, requireAdmin, (_req: Request, res: Response) => {
  odoo.invalidateCaches();
  res.json({ message: "Cache invalidated", cacheStats: odoo.getCacheStats() });
});

router.get("/api/cache/stats", requireAuth, requireAdmin, (_req: Request, res: Response) => {
  res.json({ cacheStats: odoo.getCacheStats() });
});

// ---- Input Sanitization ----
function sanitizeString(str: string): string {
  if (typeof str !== 'string') return str;
  return str.trim().replace(/[<>]/g, ''); // Basic XSS prevention
}

function sanitizeBody(body: any): any {
  if (typeof body !== 'object' || body === null) return body;
  if (Array.isArray(body)) {
    return body.map((item: any) =>
      typeof item === 'object' && item !== null ? sanitizeBody(item) :
      typeof item === 'string' ? sanitizeString(item) : item
    );
  }
  const sanitized: any = {};
  for (const key of Object.keys(body)) {
    const val = body[key];
    if (typeof val === 'string') {
      sanitized[key] = sanitizeString(val);
    } else if (typeof val === 'object' && val !== null) {
      sanitized[key] = sanitizeBody(val);
    } else {
      sanitized[key] = val;
    }
  }
  return sanitized;
}

// ---- Auth Middleware ----
function requireAuth(req: Request, res: Response, next: Function) {
  const payload = verifyJwtFromRequest(req);
  if (!payload) {
    return res.status(401).json({ error: "No autorizado" });
  }
  (req as any).userEmail = payload.email;
  (req as any).authUser = payload;

  // Sanitize input
  req.body = sanitizeBody(req.body);

  next();
}

// Temporary endpoint to add indexes (remove after use)
router.post("/api/admin/add-indexes", requireAuth, requireAdmin, async (_req: Request, res: Response) => {
  try {
    const indexes = [
      "CREATE INDEX IF NOT EXISTS idx_cuadres_fecha ON cuadres(fecha DESC)",
      "CREATE INDEX IF NOT EXISTS idx_cuadres_caja ON cuadres(caja)",
      "CREATE INDEX IF NOT EXISTS idx_cuadres_estado ON cuadres(estado)",
      "CREATE INDEX IF NOT EXISTS idx_cuadres_session_id ON cuadres(session_id)",
      "CREATE INDEX IF NOT EXISTS idx_metodos_cuadre_id ON metodos_verificados(cuadre_id)",
      "CREATE INDEX IF NOT EXISTS idx_deducciones_cuadre_id ON deducciones(cuadre_id)",
      "CREATE INDEX IF NOT EXISTS idx_ajustes_cuadre_id ON ajustes_manuales(cuadre_id)",
      "CREATE INDEX IF NOT EXISTS idx_usuarios_email ON usuarios(email)"
    ];
    
    for (const sql of indexes) {
      await db.pool.query(sql);
    }
    
    res.json({ success: true, message: "Indexes created" });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Recalculate fiscal fields for existing cuadres (fix for NCs missing from Odoo)
router.post("/api/admin/recalculate-cuadres", requireAuth, requireAdmin, async (req: Request, res: Response) => {
  try {
    const { cuadreIds, fechaDesde, fechaHasta } = req.body || {};
    
    // Get cuadres to recalculate
    let cuadres: any[];
    if (cuadreIds && cuadreIds.length > 0) {
      const placeholders = cuadreIds.map((_: any, i: number) => `$${i + 1}`).join(",");
      const { rows } = await db.pool.query(`SELECT * FROM cuadres WHERE id IN (${placeholders}) AND tipo = 'fiscal'`, cuadreIds);
      cuadres = rows;
    } else {
      const filters: any = {};
      if (fechaDesde) filters.fecha = fechaDesde;
      const result = await db.getCuadres(filters, 1, 99999);
      cuadres = result.data;
    }

    const results: Array<{ cuadreId: string; sessionId: number; oldDif: number; newDif: number; updated: boolean }> = [];
    let updatedCount = 0;
    let errorCount = 0;

    for (const cuadre of cuadres) {
      try {
        // Get fresh fiscal summary from Odoo (now with NC fix)
        const fiscalSummary = await odoo.getFiscalSummary(cuadre.session_id);
        
        const newTotalOdooBs = Math.round(fiscalSummary.totalVES * 100) / 100;
        const newRate = Math.round(fiscalSummary.rate * 100) / 100;
        const newDifCambiaria = Math.round((cuadre.venta_neta_z - newTotalOdooBs) * 100) / 100;
        const oldDif = Number(cuadre.dif_cambiaria) || 0;

        // Only update if there's a meaningful difference (> 1 Bs)
        if (Math.abs(newDifCambiaria - oldDif) > 1) {
          const newTotalRetPOS = Math.round(fiscalSummary.totalRetencionesPOS * newRate * 100) / 100;
          const newTotalCreditoPOS = Math.round(fiscalSummary.totalCreditoPOS * newRate * 100) / 100;
          const newTotalSaldoFavorPOS = Math.round(fiscalSummary.totalSaldoFavorPOS * newRate * 100) / 100;

          await db.pool.query(
            `UPDATE cuadres SET
              tasa_dia=$1, total_odoo_usd=$2, total_odoo_bs=$3, dif_cambiaria=$4,
              total_retenciones_pos=$5, total_credito_pos=$6, total_saldo_favor_pos=$7
            WHERE id=$8`,
            [newRate, fiscalSummary.totalUSD, newTotalOdooBs, newDifCambiaria,
             newTotalRetPOS, newTotalCreditoPOS, newTotalSaldoFavorPOS, cuadre.id]
          );

          // Update fiscal summary snapshot
          await db.pool.query("DELETE FROM fiscal_summary_snapshot WHERE cuadre_id = $1", [cuadre.id]);
          const fsId = `FS-${Date.now()}-${cuadre.id}`;
          await db.pool.query(
            `INSERT INTO fiscal_summary_snapshot (id, cuadre_id, journal_id, journal_code, invoice_count,
              nc_count, total_usd, total_tax_usd, total_ves, rate, total_retenciones_pos, total_credito_pos,
              total_saldo_favor_pos, first_invoice, last_invoice, first_nc, last_nc, companion_session_name,
              payments, main_first_invoice, main_last_invoice, main_invoice_count, main_first_nc, main_last_nc,
              main_nc_count, companion_first_invoice, companion_last_invoice, companion_invoice_count,
              companion_first_nc, companion_last_nc, companion_nc_count, companion_journal_code,
              main_journal_code, main_caja_name, companion_caja_name)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35)`,
            [fsId, cuadre.id, fiscalSummary.journalId, fiscalSummary.journalCode, fiscalSummary.invoiceCount,
              fiscalSummary.ncCount, fiscalSummary.totalUSD, fiscalSummary.totalTaxUSD, fiscalSummary.totalVES,
              fiscalSummary.rate, fiscalSummary.totalRetencionesPOS, fiscalSummary.totalCreditoPOS,
              fiscalSummary.totalSaldoFavorPOS, fiscalSummary.firstInvoice, fiscalSummary.lastInvoice,
              fiscalSummary.firstNC, fiscalSummary.lastNC, fiscalSummary.companionSessionName,
              JSON.stringify(fiscalSummary.payments || []),
              fiscalSummary.mainFirstInvoice, fiscalSummary.mainLastInvoice, fiscalSummary.mainInvoiceCount,
              fiscalSummary.mainFirstNC, fiscalSummary.mainLastNC, fiscalSummary.mainNcCount,
              fiscalSummary.companionFirstInvoice, fiscalSummary.companionLastInvoice, fiscalSummary.companionInvoiceCount,
              fiscalSummary.companionFirstNC, fiscalSummary.companionLastNC, fiscalSummary.companionNcCount,
              fiscalSummary.companionJournalCode, fiscalSummary.mainJournalCode,
              fiscalSummary.mainCajaName, fiscalSummary.companionCajaName]
          );

          results.push({ cuadreId: cuadre.id, sessionId: cuadre.session_id, oldDif, newDif: newDifCambiaria, updated: true });
          updatedCount++;
        } else {
          results.push({ cuadreId: cuadre.id, sessionId: cuadre.session_id, oldDif, newDif: newDifCambiaria, updated: false });
        }
      } catch (err: any) {
        results.push({ cuadreId: cuadre.id, sessionId: cuadre.session_id, error: err.message, updated: false });
        errorCount++;
        console.error(`[recalculate-cuadres] Error for cuadre ${cuadre.id}:`, err.message);
      }
    }

    res.json({
      total: cuadres.length,
      updated: updatedCount,
      errors: errorCount,
      results,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});


// ---- Auth ----
router.post("/api/auth/login", async (req: Request, res: Response) => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      const errors = parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`);
      return res.status(400).json({ error: "Datos inválidos", details: errors });
    }

    const user = await db.getUserByEmail(parsed.data.email);
    if (!user) return res.status(401).json({ error: "Email o contraseña incorrectos" });
    
    const passwordMatch = user.password.startsWith("$2")
      ? await bcrypt.compare(parsed.data.password, user.password)
      : user.password === parsed.data.password;
    if (!passwordMatch) {
      return res.status(401).json({ error: "Email o contraseña incorrectos" });
    }
    
    // Auto-upgrade plaintext passwords to bcrypt
    if (!user.password.startsWith("$2")) {
      await db.updateUser(user.id, { password: parsed.data.password });
    }
    
    if (!user.activo) return res.status(403).json({ error: "Su cuenta está desactivada. Contacte al administrador" });

    // 2FA TOTP obligatorio (Google Authenticator / Authy)
    const totpInfo = await db.getUserTotpById(user.id);
    const pendingToken = signPending2faToken({ id: user.id, email: user.email });
    setPending2faCookie(req, res, pendingToken);

    if (totpInfo?.totpEnabled && totpInfo.totpSecret) {
      return res.json({
        require2faVerify: true,
        email: user.email,
        nombre: user.nombre,
      });
    }

    const secret = totpInfo?.totpSecret || generateTotpSecret();
    if (!totpInfo?.totpSecret) {
      await db.saveUserTotp(user.id, secret, false);
    }
    const otpauthUri = buildOtpAuthUri("OnProtec Cuadre", user.email, secret);
    return res.json({
      require2faSetup: true,
      email: user.email,
      nombre: user.nombre,
      secret,
      otpauthUri,
    });
  } catch (err: any) {
    console.error("Login error:", err);
    res.status(500).json({ error: "Error interno del servidor. Intente más tarde" });
  }
});

router.post("/api/auth/2fa/verify", async (req: Request, res: Response) => {
  try {
    const code = String(req.body?.code || "").trim();
    const pendingToken = extractPending2faCookie(req);
    if (!pendingToken) {
      return res.status(401).json({ error: "Sesión 2FA expirada. Inicia sesión nuevamente." });
    }
    const pending = verifyPending2faToken(pendingToken);
    if (!pending) {
      clearPending2faCookie(req, res);
      return res.status(401).json({ error: "Sesión 2FA expirada o inválida. Inicia sesión nuevamente." });
    }

    const totpInfo = await db.getUserTotpById(pending.id);
    if (!totpInfo || !totpInfo.activo || !totpInfo.totpSecret) {
      clearPending2faCookie(req, res);
      return res.status(401).json({ error: "Configuración 2FA no encontrada. Inicia sesión nuevamente." });
    }

    if (!verifyTotpCode(totpInfo.totpSecret, code)) {
      return res.status(401).json({ error: "Código 2FA incorrecto. Verifica tu app autenticadora." });
    }

    if (!totpInfo.totpEnabled) {
      await db.saveUserTotp(totpInfo.id, totpInfo.totpSecret, true);
    }

    clearPending2faCookie(req, res);
    const token = signSessionToken({
      id: totpInfo.id,
      email: totpInfo.email,
      nombre: totpInfo.nombre,
      rol: totpInfo.rol,
    });
    setSessionCookie(req, res, token);
    res.json({
      id: totpInfo.id,
      nombre: totpInfo.nombre,
      email: totpInfo.email,
      rol: totpInfo.rol,
      activo: totpInfo.activo,
    });
  } catch (err: any) {
    console.error("2FA verify error:", err);
    res.status(500).json({ error: "Error al verificar código 2FA" });
  }
});

router.post("/api/auth/logout", (req: Request, res: Response) => {
  clearPending2faCookie(req, res);
  clearSessionCookie(req, res);
  res.json({ ok: true });
});

router.get("/api/auth/me", async (req: Request, res: Response) => {
  const payload = verifyJwtFromRequest(req);
  if (!payload) return res.status(401).json({ error: "No autenticado" });
  res.json({ id: payload.id, nombre: payload.nombre, email: payload.email, rol: payload.rol, activo: true });
});

// Cambio de contraseña
router.post("/api/auth/change-password", requireAuth, async (req: Request, res: Response) => {
  try {
    const { email, passwordActual, passwordNueva } = req.body;
    const authUser = (req as any).authUser;
    if (authUser && authUser.rol !== "admin" && authUser.email?.toLowerCase() !== String(email || "").toLowerCase()) {
      return res.status(403).json({ error: "No autorizado para cambiar la contraseña de otro usuario" });
    }
    if (!email || !passwordActual || !passwordNueva) {
      return res.status(400).json({ error: "Todos los campos son requeridos" });
    }
    if (passwordNueva.length < 4) {
      return res.status(400).json({ error: "La contraseña nueva debe tener al menos 4 caracteres" });
    }
    const user = await db.getUserByEmail(email);
    if (!user) return res.status(401).json({ error: "Contraseña actual incorrecta" });
    const currentMatch = user.password.startsWith("$2")
      ? await bcrypt.compare(passwordActual, user.password)
      : user.password === passwordActual;
    if (!currentMatch) {
      return res.status(401).json({ error: "Contraseña actual incorrecta" });
    }
    await db.updateUser(user.id, { password: passwordNueva });
    res.json({ ok: true });
  } catch (err: any) {
    res.status(500).json({ error: err?.message });
  }
});

// ---- Odoo Endpoints ----
router.get("/api/odoo/rate", requireAuth, async (req: Request, res: Response) => {
  try {
    const date = query(req, "date") || new Date().toISOString().split("T")[0];
    const rate = await odoo.getDayRate(date);
    res.json({ date, rate });
  } catch (err: any) {
    console.error("Rate error:", err);
    res.status(500).json({ error: "Error al obtener tasa", details: err?.message });
  }
});

router.get("/api/odoo/sessions", requireAuth, async (req: Request, res: Response) => {
  try {
    const date = query(req, "date") || new Date().toISOString().split("T")[0];
    const [sessions, cuadres] = await Promise.all([
      odoo.getSessions(date),
      db.getCuadres({ fecha: date })
    ]);
    
    const cuadreData = cuadres.data || cuadres;
    const cuadreMap = new Map<number, any>();
    const cuadreNFMap = new Map<number, any>();
    for (const c of cuadreData) {
      if (c.tipo === "nf") {
        cuadreNFMap.set(c.sessionId, c);
      } else {
        cuadreMap.set(c.sessionId, c);
      }
    }
    res.json(sessions.map((s: any) => ({
      ...s,
      cuadre: cuadreMap.get(s.id) || null,
      cuadreNF: cuadreNFMap.get(s.id) || null,
    })));
  } catch (err) {
    res.status(500).json({ error: "Error al obtener sesiones" });
  }
});

router.get("/api/odoo/session/:id/fiscal-summary", requireAuth, async (req: Request, res: Response) => {
  try {
    const summary = await odoo.getFiscalSummary(Number(param(req, "id")));
    res.json(summary);
  } catch (err: any) {
    res.status(500).json({ error: "Error al obtener resumen fiscal", details: err?.message });
  }
});

// Nota: Asegúrate de que odoo.ts exporte estas funciones
router.get("/api/odoo/session/:id/retentions", requireAuth, async (req: Request, res: Response) => {
  try {
    const data = await odoo.getSessionRetentions(Number(param(req, "id")));
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: "Error en retenciones" });
  }
});

router.get("/api/odoo/session/:id", requireAuth, async (req: Request, res: Response) => {
  try {
    const session = await odoo.getSessionById(Number(param(req, "id")));
    if (!session) return res.status(404).json({ error: "Sesión no encontrada" });
    res.json(session);
  } catch (err: any) {
    console.error("Session error:", err);
    res.status(500).json({ error: "Error al obtener sesión", details: err?.message });
  }
});

router.get("/api/odoo/session/:id/credit-sales", requireAuth, async (req: Request, res: Response) => {
  try {
    const data = await odoo.getCreditSales(Number(param(req, "id")));
    res.json(data);
  } catch (err: any) {
    console.error("Credit sales error:", err);
    res.status(500).json({ error: "Error en ventas a crédito", details: err?.message });
  }
});

router.get("/api/odoo/session/:id/saldo-favor", requireAuth, async (req: Request, res: Response) => {
  try {
    const data = await odoo.getSaldoFavorDetail(Number(param(req, "id")));
    res.json(data);
  } catch (err: any) {
    console.error("Saldo favor error:", err);
    res.status(500).json({ error: "Error en saldo a favor", details: err?.message });
  }
});

router.get("/api/odoo/session/:id/non-fiscal", requireAuth, async (req: Request, res: Response) => {
  try {
    const data = await odoo.getNonFiscalSummary(Number(param(req, "id")));
    res.json(data);
  } catch (err: any) {
    console.error("Non-fiscal error:", err);
    res.status(500).json({ error: "Error en resumen no fiscal", details: err?.message });
  }
});

// ---- Cuadres CRUD ----

// Helpers: coerce numeric strings to numbers (HTML inputs return strings,
// loaded data may have string values, etc.)
function coerceNum(v: any): number {
  if (v === null || v === undefined || v === "") return 0;
  const n = typeof v === "number" ? v : parseFloat(v);
  return isNaN(n) ? 0 : n;
}

function coerceCuadreBody(body: any) {
  const numFields = [
    'tasaDia', 'ventaBrutaZ', 'notasCreditoZ', 'ventaNetaZ', 'baseImponibleZ',
    'exentoZ', 'ivaZ', 'igtfZ', 'totalOdooUSD', 'totalOdooBs', 'difCambiaria',
    'totalRetencionesPOS', 'totalRetencionesReal', 'retencionesPorCobrar',
    'totalCreditoPOS', 'totalAbonosReal', 'totalCxCPendiente',
    'totalSaldoFavorPOS', 'totalSaldoFavorReal', 'totalAjustesManuales',
    'totalMetodosPOS', 'totalJustificadoReal', 'totalDirectoPOS'
  ];
  numFields.forEach(f => { if (body[f] !== undefined) body[f] = coerceNum(body[f]); });
  if (body.metodos) body.metodos.forEach((m: any) => {
    ['metodoId', 'montoPOS_USD', 'montoPOS_Bs', 'montoReal', 'montoReal_Bs'].forEach(f => {
      if (m[f] !== undefined) m[f] = coerceNum(m[f]);
    });
  });
  if (body.deducciones) body.deducciones.forEach((d: any) => {
    if (d.monto !== undefined) d.monto = coerceNum(d.monto);
  });
  if (body.ajustesManuales) body.ajustesManuales.forEach((a: any) => {
    if (a.monto !== undefined) a.monto = coerceNum(a.monto);
  });
}

router.get("/api/cuadres", requireAuth, async (req: Request, res: Response) => {
  try {
    const filters = {
      fecha: query(req, "fecha"),
      caja: query(req, "caja"),
      estado: query(req, "estado"),
      cerrado: query(req, "cerrado")
    };
    const page = parseInt(query(req, "page") || "1");
    const limit = parseInt(query(req, "limit") || "99999");
    const result = await db.getCuadres(filters, page, limit);
    res.json(result.data);
  } catch (err: any) {
    console.error("Error getting cuadres:", err);
    res.status(500).json({ error: "No se pudieron cargar los cuadres. Intente más tarde" });
  }
});

router.get("/api/cuadres/:id", requireAuth, async (req: Request, res: Response) => {
  try {
    const id = param(req, "id");
    const cuadre = await db.getCuadreById(id);
    if (!cuadre) return res.status(404).json({ error: "Cuadre no encontrado" });

    // Get serial machine from Odoo session (metadata rarely changes)
    let serialMachine = "";
    try {
      const session = await odoo.getSessionById(cuadre.sessionId);
      serialMachine = session?.serial_machine || "";
    } catch (e) {
      console.warn("Fallo al obtener session para serial:", id);
    }

    // Return snapshot data from DB (historical, immutable) — no live Odoo hydration
    res.json({ ...cuadre, serialMachine });
  } catch (err) {
    res.status(500).json({ error: "Error al obtener detalle de cuadre" });
  }
});

router.post("/api/cuadres", requireAuth, async (req: Request, res: Response) => {
  coerceCuadreBody(req.body);

  try {
    const parsed = createCuadreSchema.safeParse(req.body);
    if (!parsed.success) {
      console.error("Validation error details:", parsed.error.issues);
      return res.status(400).json({ error: "Datos inválidos", details: parsed.error.issues });
    }

    const existing = await db.getCuadreBySessionId(parsed.data.sessionId, "fiscal");
    if (existing) return res.status(409).json({ error: "Ya existe un cuadre fiscal para esta sesión", cuadreId: existing.id });

    const newCuadre = await db.createCuadre(parsed.data);
    res.status(201).json(newCuadre);
  } catch (err: any) {
    console.error("[POST /api/cuadres] Error:", err);
    res.status(500).json({ error: "Error al crear cuadre", details: err?.message });
  }
});

router.put("/api/cuadres/:id", requireAuth, async (req: Request, res: Response) => {
  coerceCuadreBody(req.body);

  try {
    const parsed = createCuadreSchema.safeParse(req.body);
    if (!parsed.success) {
      console.error("Validation error details:", parsed.error.issues);
      return res.status(400).json({ error: "Datos inválidos", details: parsed.error.issues });
    }

    // Preserve observacionesNF from existing cuadre if not sent
    const existing = await db.getCuadreById(param(req, "id"));
    if (!existing) return res.status(404).json({ error: "Cuadre no encontrado" });
    const data = { ...parsed.data, observacionesNF: existing.observacionesNF || "", tipo: existing.tipo || "fiscal" };

    const updated = await db.updateCuadre(param(req, "id"), data);
    if (!updated) return res.status(404).json({ error: "Cuadre no encontrado" });
    res.json(updated);
  } catch (err: any) {
    console.error("[PUT /api/cuadres/:id] Error:", err.message || err);
    res.status(500).json({ error: "Error al actualizar", details: err.message });
  }
});

router.delete("/api/cuadres/:id", requireAuth, async (req: Request, res: Response) => {
  try {
    const deleted = await db.deleteCuadre(param(req, "id"));
    if (!deleted) return res.status(404).json({ error: "El cuadre no existe o ya fue eliminado" });
    res.json({ success: true, message: "Cuadre eliminado correctamente" });
  } catch (err: any) {
    console.error("Delete error:", err);
    res.status(500).json({ error: "No se pudo eliminar el cuadre. Intente más tarde" });
  }
});

router.patch("/api/cuadres/:id/estado", requireAuth, async (req: Request, res: Response) => {
  try {
    const id = param(req, "id");
    const { estado } = req.body as { estado: "cuadrado" | "pendiente" | "descuadrado" };
    if (!estado || !["cuadrado", "pendiente", "descuadrado"].includes(estado)) {
      return res.status(400).json({ error: "Estado inválido" });
    }
    console.log(`[PATCH /cuadres/:id/estado] id=${id} estado=${estado}`);
    const updated = await db.updateCuadreEstado(id, estado);
    if (!updated) return res.status(404).json({ error: "Cuadre no encontrado" });
    res.json(updated);
  } catch (err: any) {
    console.error("[PATCH estado] Error:", err.message);
    res.status(500).json({ error: "Error al actualizar estado", details: err.message });
  }
});

router.post("/api/cuadres/:id/recalculate", requireAuth, async (req: Request, res: Response) => {
  try {
    const id = param(req, "id");
    console.log(`[POST /cuadres/:id/recalculate] id=${id}`);
    const updated = await db.recalculateCuadreEstado(id);
    if (!updated) return res.status(404).json({ error: "Cuadre no encontrado" });
    res.json(updated);
  } catch (err: any) {
    console.error("[POST recalculate] Error:", err.message);
    res.status(500).json({ error: "Error al recalcular estado", details: err.message });
  }
});

// ---- NF Cuadres ----
router.post("/api/cuadres/nf/:sessionId", requireAuth, async (req: Request, res: Response) => {
  try {
    const sessionId = Number(param(req, "sessionId"));
    coerceCuadreBody(req.body);
    const { metodos, observacionesNF, ajustesManuales } = req.body;

    console.log("[NF POST] sessionId:", sessionId, "metodos:", metodos?.length, "observacionesNF:", observacionesNF, "ajustes:", ajustesManuales?.length);
    console.log("[NF POST] Body keys:", Object.keys(req.body));
    if (metodos) metodos.forEach((m: any, i: number) => {
      console.log(`[NF POST] metodo[${i}]:`, { metodoId: m.metodoId, montoPOS_USD: m.montoPOS_USD, montoReal: m.montoReal });
    });

    // Check if NF cuadre already exists for this session
    const existing = await db.getCuadreBySessionId(sessionId, "nf");
    if (existing) {
      // Update existing NF cuadre
      console.log("[NF POST] Updating existing NF cuadre:", existing.id);
      const merged = {
        ...existing,
        sessionId: existing.sessionId,
        sessionName: existing.sessionName,
        fecha: existing.fecha,
        caja: existing.caja,
        cajero: existing.cajero,
        maquinaFiscal: existing.maquinaFiscal,
        tipo: "nf" as const,
        metodos: metodos || [],
        observacionesNF: observacionesNF ?? existing.observacionesNF ?? "",
        ajustesManuales: ajustesManuales || [],
        deducciones: [],
      } as any;
      const updated = await db.updateCuadre(existing.id, merged);
      return res.json(updated);
    }

    // Create new NF cuadre
    const session = await odoo.getSessionById(sessionId);
    const fecha = odoo.getVenezuelanDateFromUtc(session?.start_at || session?.stop_at || "") || new Date().toISOString().split("T")[0];

    console.log("[NF POST] Creating new NF cuadre, session:", session);

    const newCuadre = await db.createCuadre({
      sessionId,
      sessionName: session?.name || "",
      fecha,
      caja: session?.config_id?.[1] || "",
      cajero: session?.user_id?.[1] || "",
      maquinaFiscal: session?.serial_machine || "",
      tipo: "nf",
      tasaDia: 0,
      zNumero: "",
      ventaBrutaZ: 0,
      notasCreditoZ: 0,
      ventaNetaZ: 0,
      baseImponibleZ: 0,
      exentoZ: 0,
      ivaZ: 0,
      igtfZ: 0,
      primeraFacturaZ: "",
      ultimaFacturaZ: "",
      primeraNCZ: "",
      ultimaNCZ: "",
      totalOdooUSD: 0,
      totalOdooBs: 0,
      difCambiaria: 0,
      metodos: metodos || [],
      observaciones: "",
      observacionesNF: observacionesNF || "",
      ajustesManuales: ajustesManuales || [],
      // Optional fields with defaults
      totalRetencionesPOS: 0,
      totalRetencionesReal: 0,
      retencionesPorCobrar: 0,
      totalCreditoPOS: 0,
      totalAbonosReal: 0,
      totalCxCPendiente: 0,
      totalSaldoFavorPOS: 0,
      totalSaldoFavorReal: 0,
      totalAjustesManuales: 0,
      totalMetodosPOS: 0,
      totalJustificadoReal: 0,
      totalDirectoPOS: 0,
    } as any);
    res.status(201).json(newCuadre);
  } catch (err: any) {
    console.error("[NF POST] Error:", err?.message || err, "Stack:", err?.stack);
    console.error("[NF POST] Full error object:", JSON.stringify(err, Object.getOwnPropertyNames(err)));
    res.status(500).json({ error: "Error al guardar cuadre NF", details: err?.message });
  }
});

router.put("/api/cuadres/nf/:id", requireAuth, async (req: Request, res: Response) => {
  try {
    const id = param(req, "id");
    coerceCuadreBody(req.body);
    const { metodos, observacionesNF, ajustesManuales } = req.body;

    console.log("[NF PUT] id:", id, "metodos:", metodos?.length, "ajustes:", ajustesManuales?.length);
    console.log("[NF PUT] Body keys:", Object.keys(req.body));
    if (metodos) metodos.forEach((m: any, i: number) => {
      console.log(`[NF PUT] metodo[${i}]:`, { metodoId: m.metodoId, montoPOS_USD: m.montoPOS_USD, montoReal: m.montoReal });
    });

    const existing = await db.getCuadreById(id);
    if (!existing) return res.status(404).json({ error: "Cuadre no encontrado" });

    const merged = {
      ...existing,
      sessionId: existing.sessionId,
      sessionName: existing.sessionName,
      fecha: existing.fecha,
      caja: existing.caja,
      cajero: existing.cajero,
      maquinaFiscal: existing.maquinaFiscal,
      zNumero: existing.zNumero,
      ventaBrutaZ: existing.ventaBrutaZ,
      notasCreditoZ: existing.notasCreditoZ,
      baseImponibleZ: existing.baseImponibleZ,
      exentoZ: existing.exentoZ,
      ivaZ: existing.ivaZ,
      igtfZ: existing.igtfZ,
      primeraFacturaZ: existing.primeraFacturaZ,
      ultimaFacturaZ: existing.ultimaFacturaZ,
      primeraNCZ: existing.primeraNCZ || "",
      ultimaNCZ: existing.ultimaNCZ || "",
      tasaDia: existing.tasaDia,
      totalOdooUSD: existing.totalOdooUSD,
      totalOdooBs: existing.totalOdooBs,
      difCambiaria: existing.difCambiaria,
      metodos: metodos || [],
      observaciones: existing.observaciones ?? "",
      observacionesNF: observacionesNF ?? existing.observacionesNF ?? "",
      ajustesManuales: ajustesManuales || [],
      totalRetencionesPOS: existing.totalRetencionesPOS,
      totalRetencionesReal: existing.totalRetencionesReal,
      retencionesPorCobrar: existing.retencionesPorCobrar,
      totalCreditoPOS: existing.totalCreditoPOS,
      totalAbonosReal: existing.totalAbonosReal,
      totalCxCPendiente: existing.totalCxCPendiente,
      totalSaldoFavorPOS: existing.totalSaldoFavorPOS,
      totalSaldoFavorReal: existing.totalSaldoFavorReal,
      totalMetodosPOS: existing.totalMetodosPOS,
      totalJustificadoReal: existing.totalJustificadoReal,
      totalDirectoPOS: existing.totalDirectoPOS,
      deducciones: [],
      tipo: "nf" as const,
    } as any;

    const updated = await db.updateCuadre(id, merged);
    if (!updated) return res.status(404).json({ error: "Cuadre no encontrado" });
    res.json(updated);
  } catch (err: any) {
    console.error("[NF PUT] Error:", err?.message || err, "Stack:", err?.stack);
    console.error("[NF PUT] Full error object:", JSON.stringify(err, Object.getOwnPropertyNames(err)));
    res.status(500).json({ error: "Error al actualizar cuadre NF", details: err?.message });
  }
});

router.post("/api/cuadres/:id/close", requireAuth, async (req: Request, res: Response) => {
  try {
    const id = param(req, "id");
    const { cerradoPor } = req.body;
    const closed = await db.closeCuadre(id, cerradoPor);
    if (!closed) return res.status(404).json({ error: "Cuadre no encontrado" });
    res.json(closed);
  } catch (err: any) {
    res.status(500).json({ error: "Error al cerrar sesión", details: err?.message });
  }
});

router.post("/api/cuadres/:id/reopen", requireAuth, async (req: Request, res: Response) => {
  try {
    const reopened = await db.reopenCuadre(param(req, "id"));
    if (!reopened) return res.status(404).json({ error: "Cuadre no encontrado" });
    res.json(reopened);
  } catch (err) {
    res.status(500).json({ error: "Error al reabrir cuadre" });
  }
});

// ---- Users ----
router.get("/api/users", requireAuth, requireAdmin, async (_req: Request, res: Response) => {
  try {
    const users = await db.getUsers();
    res.json(users);
  } catch (err) {
    res.status(500).json({ error: "Error al obtener usuarios" });
  }
});

router.post("/api/users", requireAuth, requireAdmin, async (req: Request, res: Response) => {
  try {
    const nombre = sanitizeString(String(req.body?.nombre || ""));
    const email = sanitizeString(String(req.body?.email || "")).toLowerCase();
    const password = String(req.body?.password || "");
    const rol = String(req.body?.rol || "cajero") as "cajero" | "supervisor" | "admin";
    const activo = req.body?.activo !== undefined ? Boolean(req.body.activo) : true;

    if (!nombre || !email || !password) {
      return res.status(400).json({ error: "Nombre, email y contraseña son requeridos" });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: "Email inválido" });
    }
    if (password.length < 4) {
      return res.status(400).json({ error: "La contraseña debe tener al menos 4 caracteres" });
    }
    if (!["cajero", "supervisor", "admin"].includes(rol)) {
      return res.status(400).json({ error: "Rol inválido" });
    }

    const existing = await db.getUserByEmail(email);
    if (existing) {
      return res.status(409).json({ error: "Ya existe un usuario registrado con ese email" });
    }

    const created = await db.createUser({ nombre, email, password, rol, activo });
    res.status(201).json(created);
  } catch (err: any) {
    console.error("Create user error:", err);
    res.status(500).json({ error: err?.message || "Error al crear usuario" });
  }
});

router.put("/api/users/:id", requireAuth, requireAdmin, async (req: Request, res: Response) => {
  try {
    const id = param(req, "id");
    if (!id) return res.status(400).json({ error: "ID de usuario requerido" });

    const updateData: Record<string, any> = {};
    if (req.body?.nombre !== undefined) {
      const nombre = sanitizeString(String(req.body.nombre));
      if (!nombre) return res.status(400).json({ error: "El nombre no puede estar vacío" });
      updateData.nombre = nombre;
    }
    if (req.body?.email !== undefined) {
      const email = sanitizeString(String(req.body.email)).toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: "Email inválido" });
      }
      const existing = await db.getUserByEmail(email);
      if (existing && existing.id !== id) {
        return res.status(409).json({ error: "Ya existe otro usuario con ese email" });
      }
      updateData.email = email;
    }
    if (req.body?.password !== undefined && String(req.body.password) !== "") {
      const password = String(req.body.password);
      if (password.length < 4) {
        return res.status(400).json({ error: "La contraseña debe tener al menos 4 caracteres" });
      }
      updateData.password = password;
    }
    if (req.body?.rol !== undefined) {
      const rol = String(req.body.rol);
      if (!["cajero", "supervisor", "admin"].includes(rol)) {
        return res.status(400).json({ error: "Rol inválido" });
      }
      updateData.rol = rol;
    }
    if (req.body?.activo !== undefined) {
      updateData.activo = Boolean(req.body.activo);
    }

    if (req.body?.reset2fa === true) {
      await db.saveUserTotp(id, "", false);
    }

    if (Object.keys(updateData).length === 0) {
      if (req.body?.reset2fa === true) {
        return res.json({ ok: true, id });
      }
      return res.status(400).json({ error: "No hay campos para actualizar" });
    }

    const updated = await db.updateUser(id, updateData);
    if (!updated) {
      return res.status(404).json({ error: "Usuario no encontrado" });
    }
    res.json(updated);
  } catch (err: any) {
    console.error("Update user error:", err);
    res.status(500).json({ error: err?.message || "Error al actualizar usuario" });
  }
});

// ---- CxC/CxP ----
const abonosStore: Map<string, any[]> = new Map();

// =============================================================================
// CONCILIACIÓN DE PAGOS DIFERIDOS
// =============================================================================
router.get("/api/conciliacion/pagos-diferidos", requireAuth, async (req: Request, res: Response) => {
  try {
    const fechaDesde    = query(req, "fechaDesde");
    const fechaHasta    = query(req, "fechaHasta");
    const usuario       = query(req, "usuario");
    const banco         = query(req, "banco");
    const metodoPOS     = query(req, "metodoPOS");
    const soloDestiempo = query(req, "soloDestiempo") === "1";

    const pagos = await odoo.getConciliacionPagosDiferidos(
      fechaDesde, fechaHasta, usuario, banco, metodoPOS, soloDestiempo
    );

    // Totales globales
    const totalPagosUSD   = Math.round(pagos.reduce((s: number, p: any) => s + p.montoPagoUSD, 0) * 100) / 100;
    const totalPagosBs    = Math.round(pagos.reduce((s: number, p: any) => s + p.montoPagoBs,  0) * 100) / 100;
    const totalSaldoUSD   = Math.round(pagos.reduce((s: number, p: any) => s + p.saldoFacturaUSD, 0) * 100) / 100;
    const totalSaldoBs    = Math.round(pagos.reduce((s: number, p: any) => s + p.saldoFacturaBs,  0) * 100) / 100;

    // Totales por tipo
    const porTipo: Record<string, { cantidad: number; totalUSD: number; totalBs: number }> = {};
    for (const p of pagos) {
      if (!porTipo[p.tipoDiferimiento]) porTipo[p.tipoDiferimiento] = { cantidad: 0, totalUSD: 0, totalBs: 0 };
      porTipo[p.tipoDiferimiento].cantidad++;
      porTipo[p.tipoDiferimiento].totalUSD += p.montoPagoUSD;
      porTipo[p.tipoDiferimiento].totalBs  += p.montoPagoBs;
    }
    for (const k of Object.keys(porTipo)) {
      porTipo[k].totalUSD = Math.round(porTipo[k].totalUSD * 100) / 100;
      porTipo[k].totalBs  = Math.round(porTipo[k].totalBs  * 100) / 100;
    }

    res.json({
      pagos,
      cantidad: pagos.length,
      totalPagosUSD, totalPagosBs,
      totalSaldoUSD, totalSaldoBs,
      porTipo,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Nuevo endpoint principal: lista de facturas CxC y CxP con filtros y Bs
router.get("/api/cuentas/facturas", requireAuth, async (req: Request, res: Response) => {
  try {
    const tipo = query(req, "tipo") || "cxc"; // "cxc" | "cxp"
    const fechaDesde = query(req, "fechaDesde");
    const fechaHasta = query(req, "fechaHasta");
    const diario = query(req, "diario");   // FAC01, FAC02, FAC4
    const banco = query(req, "banco");
    const estado = query(req, "estado");   // "pendiente" | "pagado" | undefined = todos

    let facturas: any[];
    if (tipo === "cxp") {
      facturas = await odoo.getCxPFacturas(fechaDesde, fechaHasta, banco);
    } else {
      facturas = await odoo.getCxCFacturas(fechaDesde, fechaHasta, diario, banco);
    }

    // Filtro por estado
    if (estado && estado !== "todos") {
      facturas = facturas.filter(f => f.estado === estado);
    }

    const totalUSD = facturas.reduce((s, f) => s + (f.montoUSD || 0), 0);
    const saldoUSD = facturas.reduce((s, f) => s + (f.saldoUSD || 0), 0);
    const totalBs  = facturas.reduce((s, f) => s + (f.montoBs  || 0), 0);
    const saldoBs  = facturas.reduce((s, f) => s + (f.saldoBs  || 0), 0);

    res.json({ facturas, totalUSD, saldoUSD, totalBs, saldoBs, cantidad: facturas.length });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.get("/api/cuentas/balance", requireAuth, async (req: Request, res: Response) => {
  try {
    const fechaDesde = query(req, "fechaDesde");
    const fechaHasta = query(req, "fechaHasta");
    const [cxc, cxp] = await Promise.all([
      odoo.getCxCFacturas(fechaDesde, fechaHasta),
      odoo.getCxPFacturas(fechaDesde, fechaHasta)
    ]);

    const calcTotals = (list: any[]) => ({
      cantidad: list.length,
      totalUSD: Math.round(list.reduce((s, f) => s + f.montoUSD, 0) * 100) / 100,
      saldoUSD: Math.round(list.reduce((s, f) => s + f.saldoUSD, 0) * 100) / 100,
      totalBs:  Math.round(list.reduce((s, f) => s + f.montoBs,  0) * 100) / 100,
      saldoBs:  Math.round(list.reduce((s, f) => s + f.saldoBs,  0) * 100) / 100,
      pendiente: list.filter(f => f.estado === "pendiente").length,
      pagado:    list.filter(f => f.estado === "pagado").length,
    });

    res.json({ cxc: calcTotals(cxc), cxp: calcTotals(cxp) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.get("/api/cuentas/pagos-credito", requireAuth, async (req: Request, res: Response) => {
  try {
    const fechaDesde = query(req, "fechaDesde");
    const fechaHasta = query(req, "fechaHasta");
    const usuario = query(req, "usuario");
    const metodoPago = query(req, "metodoPago");
    const metodoPOS = query(req, "metodoPOS");
    const soloDestiempo = query(req, "soloDestiempo") === "1";

    let pagos = await odoo.getPagosCreditoPOS(fechaDesde, fechaHasta, usuario, metodoPago, metodoPOS);

    // Filtro: solo pagos a destiempo (pago != fecha factura)
    if (soloDestiempo) {
      pagos = pagos.filter((p: any) => !p.mismodia);
    }

    const totalFacturasUSD = Math.round(pagos.reduce((s: number, p: any) => s + p.montoFacturaUSD, 0) * 100) / 100;
    const totalFacturasBs  = Math.round(pagos.reduce((s: number, p: any) => s + p.montoFacturaBs,  0) * 100) / 100;
    const totalPagosUSD    = Math.round(pagos.reduce((s: number, p: any) => s + p.montoPagoUSD,    0) * 100) / 100;
    const totalPagosBs     = Math.round(pagos.reduce((s: number, p: any) => s + p.montoPagoBs,     0) * 100) / 100;
    const totalSaldoUSD    = Math.round(pagos.reduce((s: number, p: any) => s + p.saldoFacturaUSD, 0) * 100) / 100;
    const totalSaldoBs     = Math.round(pagos.reduce((s: number, p: any) => s + p.saldoFacturaBs,  0) * 100) / 100;
    const cantidadDestiempo = pagos.filter((p: any) => !p.mismodia).length;
    const cantidadMismodia  = pagos.filter((p: any) => p.mismodia).length;

    res.json({
      pagos, cantidad: pagos.length,
      cantidadDestiempo, cantidadMismodia,
      totalFacturasUSD, totalFacturasBs,
      totalPagosUSD, totalPagosBs,
      totalSaldoUSD, totalSaldoBs,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.get("/api/cuentas/destiempo", requireAuth, async (req: Request, res: Response) => {
  try {
    const fechaDesde = query(req, "fechaDesde");
    const fechaHasta = query(req, "fechaHasta");
    const diario = query(req, "diario");
    const usuario = query(req, "usuario");
    const pagos = await odoo.getPagosDestiempo(fechaDesde, fechaHasta, diario, usuario);
    const totalUSD = Math.round(pagos.reduce((s, p) => s + p.montoUSD, 0) * 100) / 100;
    const totalBs  = Math.round(pagos.reduce((s, p) => s + p.montoBs,  0) * 100) / 100;
    res.json({ pagos, totalUSD, totalBs, cantidad: pagos.length });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Endpoint para obtener listas de filtros dinámicos
router.get("/api/cuentas/filtros", requireAuth, async (_req: Request, res: Response) => {
  try {
    const [metodosPOS, bancos] = await Promise.all([
      odoo.getMetodosPOS(),
      odoo.getBancosDisponibles(),
    ]);
    res.json({ metodosPOS, bancos });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Debug endpoint: credit sales with raw Odoo payment data
router.get("/api/debug/credit-sales/:id", requireAuth, requireAdmin, async (req: Request, res: Response) => {
  try {
    const data = await odoo.getCreditSalesDebug(Number(param(req, "id")));
    res.json(data);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Debug endpoint: fiscal summary with full invoice details for discrepancy diagnosis
router.get("/api/debug/fiscal-summary/:id", requireAuth, requireAdmin, async (req: Request, res: Response) => {
  try {
    const data = await odoo.debugFiscalSummary(Number(param(req, "id")));
    res.json(data);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Debug endpoint: raw account.payment data for a specific reference
router.get("/api/debug/pagos-ref", requireAuth, requireAdmin, async (req: Request, res: Response) => {
  try {
    const ref = query(req, "ref") || "";
    const date = query(req, "date") || "";
    if (!ref) return res.status(400).json({ error: "ref is required" });
    // Search account.payment by ref
    const payments = await odoo.debugPaymentsByRef(ref, date);
    res.json(payments);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Debug endpoint: inspeccionar un pago específico por nombre
router.get("/api/debug/pago", requireAuth, requireAdmin, async (req: Request, res: Response) => {
  try {
    const nombre = query(req, "nombre") || "BANBS/2026/0832";
    const pago = await odoo.debugPago(nombre);
    res.json(pago);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.get("/api/cuentas/movimientos", requireAuth, async (req: Request, res: Response) => {
  try {
    const tipo = query(req, "tipo") || "cxc";
    const fechaDesde = query(req, "fechaDesde");
    const fechaHasta = query(req, "fechaHasta");

    const movimientos = await odoo.getMovimientosCuentas(tipo, fechaDesde, fechaHasta);
    res.json(movimientos);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.post("/api/cuentas/abonos", requireAuth, async (req: Request, res: Response) => {
  try {
    const { cuentaId, monto, fecha, notas } = req.body;
    if (!cuentaId || !monto || !fecha) {
      return res.status(400).json({ error: "Faltan datos requeridos" });
    }

    const abono = {
      id: crypto.randomUUID(),
      cuentaId,
      monto,
      fecha,
      notas: notas || "",
      createdAt: new Date().toISOString()
    };

    const existentes = abonosStore.get(cuentaId) || [];
    existentes.push(abono);
    abonosStore.set(cuentaId, existentes);

    res.json({ success: true, abono });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.get("/api/cuentas/conciliacion", requireAuth, async (_req: Request, res: Response) => {
  try {
    const conciliacion = await odoo.getConciliacionBancaria();
    res.json(conciliacion);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});


