/**
 * STRUIX POS — Unified Cloudflare Edge Worker
 *
 * Handles at 0ms cold start on Cloudflare Edge:
 *  - POST /api/auth/send-verification   (Resend 6-digit OTP email)
 *  - POST /api/auth/verify-code         (Verifies OTP + confirms Supabase Auth & profiles.is_verified)
 *  - POST /api/places/search            (Google Places API New: searchText)
 *  - POST /api/places/nearby            (Google Places API New: searchNearby)
 *  - GET  /api/places/reverse           (Google Geocoding API reverse lookup)
 *  - POST /api/restock/run-due          (Manual trigger for due Batch Restock schedules)
 *  - POST /api/restock/apply/:id        (Apply a specific Batch Restock schedule now)
 *  - *    /api/insights/*               (Proxies ML/forecast requests to Render Python service)
 *  - Cron Trigger (every 5 minutes)     (Automatically processes due Batch Restock schedules)
 */

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Struix-Secret",
};

const PLACES_FIELD_MASK =
  "places.displayName,places.formattedAddress,places.location,places.primaryTypeDisplayName";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

function checkSecret(request, env) {
  if (!env.STRUIX_API_SECRET) return true;
  return request.headers.get("X-Struix-Secret") === env.STRUIX_API_SECRET;
}

async function sbFetch(env, path, options = {}) {
  const base = (env.SUPABASE_URL || "").replace(/\/+$/, "");
  const key = env.SUPABASE_SERVICE_ROLE_KEY || "";
  if (!base || !key) {
    throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set in Worker Secrets");
  }
  const resp = await fetch(`${base}${path}`, {
    ...options,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
  const text = await resp.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  if (!resp.ok) {
    throw new Error(`Supabase ${resp.status}: ${typeof parsed === "string" ? parsed : JSON.stringify(parsed)}`);
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// 1. RESEND EMAIL VERIFICATION (6-digit OTP)
// ---------------------------------------------------------------------------

async function sha256Hex(input) {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function generateSixDigitCode() {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return String(arr[0] % 1000000).padStart(6, "0");
}

async function handleSendVerification(request, env) {
  if (!env.RESEND_API_KEY) {
    return json({ error: "RESEND_API_KEY is not configured in Cloudflare Secrets" }, 500);
  }
  const body = await request.json();
  const userId = String(body.user_id || "").trim();
  const email = String(body.email || "").trim().toLowerCase();
  const fullName = String(body.full_name || "").trim();

  if (!userId || !email) {
    return json({ error: "user_id and email are required" }, 400);
  }

  const code = generateSixDigitCode();
  const codeHash = await sha256Hex(`${userId}:${code}`);
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

  await sbFetch(env, "/rest/v1/email_verification_codes", {
    method: "POST",
    body: JSON.stringify({
      user_id: userId,
      email,
      code_hash: codeHash,
      expires_at: expiresAt,
    }),
  });

  const greeting = fullName ? `Hi ${fullName},` : "Hi there,";
  const fromEmail = env.RESEND_FROM_EMAIL || "STRUIX POS <onboarding@resend.dev>";

  const html = `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:480px;margin:0 auto;padding:24px;background:#090909;color:#ffffff;border-radius:16px;">
      <h2 style="margin:0 0 8px 0;font-size:20px;">Verify your STRUIX POS account</h2>
      <p style="color:#a1a1aa;font-size:14px;line-height:1.5;">${greeting}<br/>Enter the 6-digit code below to verify your email. It expires in 10 minutes.</p>
      <div style="margin:24px 0;padding:18px;background:#141414;border:1px solid #27272a;border-radius:12px;text-align:center;font-size:32px;font-weight:800;letter-spacing:8px;color:#ffffff;">
        ${code}
      </div>
      <p style="color:#71717a;font-size:12px;">If you didn't request this code, you can ignore this email.</p>
    </div>
  `;

  const resendResp = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: fromEmail,
      to: [email],
      subject: `${code} is your STRUIX POS verification code`,
      html,
    }),
  });

  if (!resendResp.ok) {
    const errText = await resendResp.text();
    return json({ error: `Resend error (${resendResp.status}): ${errText.slice(0, 250)}` }, 502);
  }

  return json({ sent: true, expires_in_seconds: 600 });
}

async function handleVerifyCode(request, env) {
  const body = await request.json();
  const userId = String(body.user_id || "").trim();
  const email = String(body.email || "").trim().toLowerCase();
  const code = String(body.code || "").trim();

  if (!userId || !email || !code) {
    return json({ error: "user_id, email, and code are required" }, 400);
  }

  const expectedHash = await sha256Hex(`${userId}:${code}`);
  const rows = await sbFetch(
    env,
    `/rest/v1/email_verification_codes?select=id,code_hash,expires_at&user_id=eq.${encodeURIComponent(userId)}&email=eq.${encodeURIComponent(email)}&consumed_at=is.null&order=created_at.desc&limit=3`
  );

  const nowMs = Date.now();
  const matched = (rows || []).find(
    (r) => new Date(r.expires_at).getTime() >= nowMs && r.code_hash === expectedHash
  );

  if (!matched) {
    return json({ verified: false, error: "Invalid or expired verification code" }, 400);
  }

  const nowIso = new Date().toISOString();

  // 1) Mark OTP consumed
  await sbFetch(env, `/rest/v1/email_verification_codes?id=eq.${encodeURIComponent(matched.id)}`, {
    method: "PATCH",
    body: JSON.stringify({ consumed_at: nowIso }),
  });

  // 2) Confirm email in Supabase Auth Admin API
  try {
    await sbFetch(env, `/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
      method: "PUT",
      body: JSON.stringify({ email_confirm: true }),
    });
  } catch {
    // Non-fatal if already confirmed
  }

  // 3) Mark profile verified (service_role bypasses protect_human_profile_scope)
  await sbFetch(env, `/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}`, {
    method: "PATCH",
    body: JSON.stringify({ is_verified: true }),
  });

  return json({ verified: true });
}

// ---------------------------------------------------------------------------
// 2. GOOGLE PLACES API (NEW) + GEOCODING PROXY
// ---------------------------------------------------------------------------

function parseGooglePlaces(data) {
  const out = [];
  for (const raw of data?.places || []) {
    const lat = raw?.location?.latitude;
    const lng = raw?.location?.longitude;
    if (lat == null || lng == null) continue;
    const title = (raw?.displayName?.text || "").trim();
    const formatted = (raw?.formattedAddress || "").trim();
    const category = (raw?.primaryTypeDisplayName?.text || "").trim();
    if (!title && !formatted) continue;
    const full =
      title && formatted && !formatted.toLowerCase().startsWith(title.toLowerCase())
        ? `${title}, ${formatted}`
        : formatted || title;
    out.push({
      title: title || formatted,
      subtitle: formatted,
      full_address: full,
      category,
      latitude: lat,
      longitude: lng,
    });
  }
  return out;
}

async function handlePlacesSearch(request, env) {
  if (!env.GOOGLE_MAPS_API_KEY) return json({ places: [] });
  const body = await request.json();
  const query = String(body.query || "").trim();
  if (!query) return json({ places: [] });

  const lat = Number(body.latitude ?? 14.5995);
  const lng = Number(body.longitude ?? 120.9842);
  const radius = Number(body.radius_m ?? 25000.0);

  const resp = await fetch("https://places.googleapis.com/v1/places:searchText", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Api-Key": env.GOOGLE_MAPS_API_KEY,
      "X-Goog-FieldMask": PLACES_FIELD_MASK,
    },
    body: JSON.stringify({
      textQuery: query,
      languageCode: "en",
      maxResultCount: 8,
      locationBias: { circle: { center: { latitude: lat, longitude: lng }, radius } },
    }),
  });
  if (!resp.ok) return json({ places: [] });
  return json({ places: parseGooglePlaces(await resp.json()) });
}

async function handlePlacesNearby(request, env) {
  if (!env.GOOGLE_MAPS_API_KEY) return json({ places: [] });
  const body = await request.json();
  const lat = Number(body.latitude);
  const lng = Number(body.longitude);
  const radius = Number(body.radius_m ?? 500.0);
  if (Number.isNaN(lat) || Number.isNaN(lng)) return json({ places: [] });

  const resp = await fetch("https://places.googleapis.com/v1/places:searchNearby", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Api-Key": env.GOOGLE_MAPS_API_KEY,
      "X-Goog-FieldMask": PLACES_FIELD_MASK,
    },
    body: JSON.stringify({
      languageCode: "en",
      maxResultCount: 8,
      rankPreference: "DISTANCE",
      locationRestriction: { circle: { center: { latitude: lat, longitude: lng }, radius } },
    }),
  });
  if (!resp.ok) return json({ places: [] });
  return json({ places: parseGooglePlaces(await resp.json()) });
}

async function handlePlacesReverse(url, env) {
  if (!env.GOOGLE_MAPS_API_KEY) return json({ address: null });
  const lat = url.searchParams.get("lat");
  const lng = url.searchParams.get("lng");
  if (!lat || !lng) return json({ address: null });

  const resp = await fetch(
    `https://maps.googleapis.com/maps/api/geocode/json?latlng=${encodeURIComponent(lat)},${encodeURIComponent(lng)}&key=${encodeURIComponent(env.GOOGLE_MAPS_API_KEY)}`
  );
  if (!resp.ok) return json({ address: null });
  const data = await resp.json();
  const address = data?.results?.[0]?.formatted_address?.trim() || null;
  return json({ address });
}

// ---------------------------------------------------------------------------
// 3. BATCH RESTOCK RUNNER (Cron Trigger + Manual API)
// ---------------------------------------------------------------------------

async function runDueRestocks(env, autoApplyOverride = null) {
  const autoApply =
    autoApplyOverride !== null
      ? autoApplyOverride
      : String(env.AUTO_APPLY_DUE_RESTOCKS || "true").toLowerCase() === "true";

  const nowIso = new Date().toISOString();
  const dueRows = await sbFetch(
    env,
    `/rest/v1/inventory_restock_schedules?select=id,branch_id,name,scheduled_at,frequency&is_active=eq.true&scheduled_at=lte.${encodeURIComponent(nowIso)}`
  );

  const processed = [];
  const errors = [];

  for (const row of dueRows || []) {
    try {
      if (row.branch_id) {
        try {
          await sbFetch(env, "/rest/v1/rpc/sync_due_restock_notifications", {
            method: "POST",
            body: JSON.stringify({ p_branch_id: row.branch_id }),
          });
        } catch {
          // Optional RPC
        }
      }

      if (autoApply) {
        const res = await sbFetch(env, "/rest/v1/rpc/apply_inventory_restock_schedule", {
          method: "POST",
          body: JSON.stringify({ p_schedule_id: row.id }),
        });
        processed.push({ schedule_id: row.id, name: row.name, result: res });
      } else {
        processed.push({ schedule_id: row.id, name: row.name, notified_only: true });
      }
    } catch (err) {
      errors.push({ schedule_id: row.id, error: String(err) });
    }
  }

  return {
    checked_at: nowIso,
    due_count: (dueRows || []).length,
    auto_apply: autoApply,
    processed,
    errors,
  };
}

// ---------------------------------------------------------------------------
// 4. PROXY /api/insights/* -> RENDER PYTHON ML SERVICE
// ---------------------------------------------------------------------------

async function proxyToRender(request, url, env) {
  // Block public/Flutter triggers — only server-to-server calls with X-Struix-Secret are allowed.
  if (!checkSecret(request, env)) {
    return json({ error: "Unauthorized — daily AI insights run automatically on schedule." }, 401);
  }
  const renderBase = (env.RENDER_INSIGHTS_URL || "").replace(/\/+$/, "");
  if (!renderBase) {
    return json({ error: "RENDER_INSIGHTS_URL is not configured in Cloudflare Secrets" }, 503);
  }
  const target = `${renderBase}${url.pathname}${url.search}`;
  const headers = new Headers(request.headers);
  if (env.STRUIX_API_SECRET) {
    headers.set("X-Struix-Secret", env.STRUIX_API_SECRET);
  }
  const resp = await fetch(target, {
    method: request.method,
    headers,
    body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
  });
  const outHeaders = new Headers(resp.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) outHeaders.set(k, v);
  return new Response(resp.body, { status: resp.status, headers: outHeaders });
}

// ---------------------------------------------------------------------------
// WORKER ENTRYPOINT (HTTP + CRON)
// ---------------------------------------------------------------------------

async function wakeRenderService(renderBase) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const resp = await fetch(`${renderBase}/health`, { method: "GET" });
      if (resp.ok) return true;
    } catch (err) {
      console.warn(`Render wake attempt ${attempt} failed:`, String(err));
    }
    await new Promise((r) => setTimeout(r, 4000));
  }
  return false;
}

async function runDailyInsightsForAllCompanies(env) {
  const renderBase = (env.RENDER_INSIGHTS_URL || "").replace(/\/+$/, "");
  if (!renderBase) {
    console.warn("Skipping daily insights: RENDER_INSIGHTS_URL not set");
    return;
  }
  try {
    // Wake Render free-tier dyno before dispatching company briefs
    await wakeRenderService(renderBase);

    const companies = await sbFetch(env, "/rest/v1/companies?select=id");
    for (const c of companies || []) {
      if (!c?.id) continue;
      try {
        const resp = await fetch(`${renderBase}/api/insights/run`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(env.STRUIX_API_SECRET ? { "X-Struix-Secret": env.STRUIX_API_SECRET } : {}),
          },
          body: JSON.stringify({ company_id: c.id }),
        });
        if (!resp.ok) {
          const body = await resp.text();
          console.error(`Daily insights failed for ${c.id} (${resp.status}):`, body);
        }
      } catch (err) {
        console.error(`Daily insights error for ${c.id}:`, String(err));
      }
    }
  } catch (err) {
    console.error("runDailyInsightsForAllCompanies failed:", String(err));
  }
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path === "/health" && request.method === "GET") {
        return json({
          ok: true,
          service: "struix-edge-worker",
          features: {
            resend_email: Boolean(env.RESEND_API_KEY),
            google_places: Boolean(env.GOOGLE_MAPS_API_KEY),
            render_insights: Boolean(env.RENDER_INSIGHTS_URL),
            auto_apply_restocks: String(env.AUTO_APPLY_DUE_RESTOCKS || "true").toLowerCase() === "true",
          },
        });
      }

      // Resend Email Verification
      if (path === "/api/auth/send-verification" && request.method === "POST") {
        return await handleSendVerification(request, env);
      }
      if (path === "/api/auth/verify-code" && request.method === "POST") {
        return await handleVerifyCode(request, env);
      }

      // Google Places Proxy
      if (path === "/api/places/search" && request.method === "POST") {
        return await handlePlacesSearch(request, env);
      }
      if (path === "/api/places/nearby" && request.method === "POST") {
        return await handlePlacesNearby(request, env);
      }
      if (path === "/api/places/reverse" && request.method === "GET") {
        return await handlePlacesReverse(url, env);
      }

      // Batch Restock Endpoints
      if (path === "/api/restock/run-due" && request.method === "POST") {
        if (!checkSecret(request, env)) return json({ error: "Unauthorized" }, 401);
        const autoParam = url.searchParams.get("auto_apply");
        const override = autoParam === null ? null : autoParam === "true";
        return json(await runDueRestocks(env, override));
      }
      if (path.startsWith("/api/restock/apply/") && request.method === "POST") {
        if (!checkSecret(request, env)) return json({ error: "Unauthorized" }, 401);
        const scheduleId = path.replace("/api/restock/apply/", "").trim();
        const res = await sbFetch(env, "/rest/v1/rpc/apply_inventory_restock_schedule", {
          method: "POST",
          body: JSON.stringify({ p_schedule_id: scheduleId }),
        });
        return json(res);
      }

      // Forward ML Insights to Render Python Service
      if (path.startsWith("/api/insights/")) {
        return await proxyToRender(request, url, env);
      }

      return json({ error: "Not found" }, 404);
    } catch (err) {
      return json({ error: String(err?.message || err) }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    if (event.cron === "0 22 * * *") {
      ctx.waitUntil(runDailyInsightsForAllCompanies(env));
    } else {
      ctx.waitUntil(
        runDueRestocks(env).catch((err) => {
          console.error("runDueRestocks cron error:", String(err));
        })
      );
    }
  },
};
