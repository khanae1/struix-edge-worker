# STRUIX POS — Cloudflare Edge Worker (`struix-edge-worker`)

Zero-dependency Cloudflare Worker that handles all fast edge APIs & cron jobs at **0ms cold start** (and forwards Python ML `/api/insights/*` calls to Render):

| Route / Trigger | What it does |
|---|---|
| `POST /api/auth/send-verification` | Generates a 6-digit OTP, stores its SHA-256 hash in Supabase, emails via **Resend API** |
| `POST /api/auth/verify-code` | Verifies OTP, confirms user in Supabase Auth Admin API, sets `profiles.is_verified = true` |
| `POST /api/places/search` | Server-side proxy for **Google Places API (New)** `searchText` |
| `POST /api/places/nearby` | Server-side proxy for **Google Places API (New)** `searchNearby` |
| `GET /api/places/reverse` | Server-side proxy for **Google Geocoding API** reverse lookup |
| `Cron: */5 * * * *` | Runs every 5 minutes to process due `inventory_restock_schedules` automatically |
| `POST /api/restock/run-due` | Manual trigger for due batch restocks |
| `* /api/insights/*` | Forwards ML/forecast requests to your **Render** Python service (`RENDER_INSIGHTS_URL`) |

---

## Deploy in 3 Minutes (GitHub → Cloudflare Workers)

### 1. Push to GitHub
```bash
cd struix-edge-worker
git init
git add .
git commit -m "Initial STRUIX Cloudflare Edge Worker"
git branch -M main
git remote add origin https://github.com/YOUR_USERNAME/struix-edge-worker.git
git push -u origin main
```

### 2. Connect to Cloudflare Workers
1. Open [Cloudflare Dashboard](https://dash.cloudflare.com/) → **Workers & Pages** → **Create** → **Import a repository**.
2. Select `struix-edge-worker` → Deploy (Cloudflare reads `wrangler.toml` automatically, including the 5-minute Cron Trigger!).
3. Go to your Worker → **Settings → Variables and Secrets** and add these **Encrypted Secrets**:
   - `SUPABASE_URL` = `https://fgknateiqwvgsvnqtzms.supabase.co`
   - `SUPABASE_SERVICE_ROLE_KEY` = *(Supabase → Project Settings → API → `service_role`)*
   - `RESEND_API_KEY` = *(Resend → API Keys)*
   - `GOOGLE_MAPS_API_KEY` = *(Google Cloud → Places API New + Geocoding API)*
   - `RENDER_INSIGHTS_URL` = `https://struix-api.onrender.com` *(your Render Python service URL)*
   - `STRUIX_API_SECRET` = *(same random secret you set on Render)*
4. *(Optional)* In **Settings → Domains & Routes**, bind your custom domain `api.yourdomain.com`.

### 3. Point Flutter App to Your Cloudflare Worker (No Rebuild!)
Run in Supabase SQL Editor:
```sql
UPDATE public.app_config
SET value = '"https://api.yourdomain.com"'::jsonb, updated_at = now()
WHERE key = 'struix_api_base_url';
```
