# MKD-WiFi Network Control

Standalone dashboard and backend for **MKD-WiFi** (`bawa.dreamhatcher.ink`), built for `sultanate-hub/bawa`.

MKD-WiFi is a standalone network and business. This repository owns and uses only its own MKD admin login, sessions, network, voucher mirror, POS clients, payments and Edge Function. Other networks are never read, written or managed here, and accounts from other networks cannot sign in.

## What is in this repository

| Path | Purpose |
| --- | --- |
| `site/` | Static MKD dashboard published by GitHub Pages at `https://bawa.dreamhatcher.ink/` |
| `supabase/functions/mkd/index.ts` | Isolated MKD Edge Function (`/functions/v1/mkd`) |
| `supabase/migrations/20261225_mkd_schema.sql` | Core `mkd_*` tables, indexes, RLS grants and RPCs |
| `supabase/migrations/20261225_mkd_subscription.sql` | MKD subscription state, payment ledger, seed and atomic payment-apply RPC |
| `mikrotik/` | RouterOS scripts for the MKD L009 router |
| `.github/workflows/pages.yml` | GitHub Pages deployment from `site/` |

## Visual identity

Deep navy glass interface with the MKD hotspot palette (`#15b5c4`, `#62e3d8`, `#93e6ee`), MKD logo, MKD background image and a sidebar control-room layout. The visual identity is designed specifically for MKD-WiFi.

## Backend isolation

The backend uses only its own `public.mkd_*` objects:

- `mkd_admin_users` / `mkd_admin_sessions` — separate MKD login and sessions (PBKDF2-SHA256 password hashes)
- `mkd_networks` — MKD network identity and hashed router API key
- `mkd_mikrotik_users` — voucher mirror synced from the router
- `mkd_pos_clients` / `mkd_pos_payments` — permanent POS client register and append-only payment ledger
- `mkd_subscription` / `mkd_subscription_payments` — ₦5,000/month MKD subscription state and payment ledger
- `mkd_activity_log` — MKD-only activity feed

Edge Function routes (base `https://zmolotveyvkplfrgrqqw.supabase.co/functions/v1/mkd`):

| Route | Auth | Purpose |
| --- | --- | --- |
| `GET /health` | none | Function health (includes subscription state) |
| `POST /api/login` | username/password | Create MKD session (`x-session-id`) |
| `GET /api/subscription/status` | none | Current MKD subscription status, due date and amount |
| `POST /api/subscription/initiate` | MKD session | Start a ₦5,000 Squad checkout (also allowed while locked) |
| `POST /api/subscription-webhook` | Squad HMAC signature | Apply `meta.site=mkd` subscription payments; optional relay for other events |
| `POST /api/subscription/reconcile` | `x-api-key` (`CRON_API_KEY`) | Re-verify pending checkouts (cron every 5 minutes) |
| `GET /subscription-callback` | Squad redirect | Verify a paid reference then redirect to the dashboard |
| `GET /api/networks` | MKD session + active subscription | MKD network summary for the overview |
| `GET /api/network/:slug` | MKD session | Voucher stats for one MKD network |
| `GET /api/network/:slug/users` | MKD session | Paginated/searchable voucher mirror |
| `GET /api/network/:slug/activity` | MKD session | MKD activity feed |
| `GET /api/network/:slug/pos` | MKD session | POS stats, client register and recent payments |
| `POST /api/network/:slug/pos/activate` | MKD session | Mark 30 days paid; renew stacks, stopped/expired starts fresh |
| `POST /api/network/:slug/pos/stop` | MKD session | Cut internet now and forfeit remaining paid time |
| `POST /api/network/:slug/pos/rename` | MKD session | Edit the client name beside the device ID |
| `POST /api/network/:slug/pos/price` | MKD session | Change the 30-day POS price for future payments |
| `GET /api/network/:slug/pos/payments` | MKD session | Payment ledger |
| `POST /api/pos/sync?format=text` | `x-api-key` | Router POS VLAN inventory + full allow policy |
| `POST /api/mikhmon-sync` | `x-api-key` | Router voucher mirror sync |
| `GET /api/licence` | `x-api-key` | Router licence state: active only while subscription and network are active |

No secrets are stored in this repository. The MKD admin password and router network API key are kept in the local handoff/credentials document only.

## Price schedule

| Plan | Price |
| --- | --- |
| Daily (`24hr`) | ₦300 |
| 3 days (`3d`) | ₦900 |
| 5 days (`5d`) | ₦1,500 |
| 7 days (`7d`) | ₦2,000 |
| 30 days (`30d`) | ₦5,000 |
| POS access | ₦1,000 per 30 days |

Voucher prices are stored in `mkd_networks.plan_prices` and drive voucher revenue statistics. The POS price is stored in `mkd_networks.pos_price` and can also be changed from the POS Clients page; the change applies to future activations/renewals only.

## Subscription

- **Amount:** ₦5,000 per month, fixed server-side; not editable from the browser.
- **Starts:** access is active now and runs to **1 February 2027 00:00 WAT** (`2027-01-31T23:00:00Z`). The first payment is due then.
- **Billing date:** every **1st of the month, 00:00 WAT**, with **no grace period**.
- **Extension rule:** a confirmed payment sets `paid_until` to 00:00 WAT on the 1st of the next month, measured from `max(now, paid_until)`. Early payment extends from the existing expiry; a late payment extends from the payment time to the next 1st. Paying before 1 February 2027 therefore covers February (expires 1 March 2027 00:00 WAT).
- **Hard gate:** while `status != active` or `paid_until <= now()`, every admin API returns HTTP 402 `subscription_required`; the dashboard shows the MKD Subscription due screen with Pay and Check payment status actions. Sync endpoints and `/api/licence` remain reachable; `/api/licence` returns `active:false`.
- **Payments:** the dashboard initiates a Squad inline checkout using the shared account secret (`MKD_SUBSCRIPTION_SQUAD_SECRET_KEY` → `SUBSCRIPTION_SQUAD_SECRET_KEY`), with `metadata={kind:"subscription", site:"mkd"}` and callback `/subscription-callback`. The callback verifies with Squad and applies the payment; the webhook applies signed `charge_successful` events for `site=mkd`; a 5-minute reconcile cron re-verifies pending checkouts. Duplicate callbacks/webhooks cannot extend twice because `mkd_apply_subscription_payment` locks and checks the payment row.
- **Payment safety:** a payment is applied only when its reference exists in `mkd_subscription_payments`, the paid amount covers the recorded amount, and the row is still pending.
- **Scope today:** the gate covers the admin dashboard API and the hotspot licence endpoint (router `mkd-licence.rsc` is installed). POS sync remains unaffected and POS gating is still not installed.
- **Auto-charge:** the shared Squad account does not have recurring/token debit enabled, so each month is a one-off checkout paid on the 1st; access unlocks automatically after confirmation. No silent auto-debit is claimed.

## POS rules

- Every device reported by the router's POS VLAN inventory is saved immediately with `last_seen = now`, appearing as **pending** (unactivated) or **active** if already paid. Rows are kept forever.
- **Activate** confirms a payment, records it in `mkd_pos_payments` and extends access by 30 days:
  - pending/expired client → 30 days from now
  - active client → 30 days added on top of the remaining expiry
  - stopped client → fresh 30 days from now (stopped time is not restored)
- **Stop** sets `stopped_at` immediately. The client is removed from the policy on the next router sync; remaining paid time is forfeited.
- All clients and all-time revenue remain saved permanently.
- Changing the 30-day price affects future activations/renewals only; past payments keep their recorded amount.

Router POS sync contract:

```
POST /api/pos/sync?format=text
x-api-key: <MKD network API key>
Accept: text/plain

C|MAC|IP|HOSTNAME
```

Response starts with `OK|serverEpoch|received|policyCount`, followed by `M|MAC|expiresEpoch|name` lines for unstopped, unexpired clients only. If the router reports no inventory, the response still carries the full current allow policy.

The router script rebuilds the policy on every poll and must enforce expiry locally using NTP.

## Deployment

GitHub Pages deploys automatically from `main` via `.github/workflows/pages.yml` (artifact path `site/`).

The Edge Function is deployed separately with the Supabase CLI:

```powershell
supabase functions deploy mkd --project-ref zmolotveyvkplfrgrqqw --no-verify-jwt
```

Schema changes live in `supabase/migrations/` and are applied to Supabase project `zmolotveyvkplfrgrqqw`.

## Router setup

Router scripts are in `mikrotik/`. They are written for the MKD L009 router (LAN `192.168.33.0/24`, POS VLAN `192.168.20.0/24`). Router credentials and the MKD API key are never committed here.

| Script | Status / purpose |
| --- | --- |
| `mkd-sync.rsc` | Voucher mirror sync, read-only on the router. Scheduler every 2 minutes; does not change hotspot users, profiles, login methods, NAT or firewall. |
| `mkd-pos-inventory.rsc` | Safe POS VLAN inventory sync. Saves live POS rows and fetches the policy response but changes no firewall or NAT. Scheduler every 30 seconds. |
| `mkd-pos-gate.rsc` | Prepared POS policy gateway. Rebuilds allow chains from every sync response, enforces expiry locally with the NTP-synchronised clock, and prunes expired rules if the cloud is unreachable. **Not installed** until inventory sync is verified and the treatment of existing POS devices is approved. Disable `mkd-pos-inventory` when enabling this script. |
| `mkd-licence.rsc` | **Installed and enabled** on the MKD L009 (scheduler every minute). Fail-open hotspot gate: when `/api/licence` explicitly returns `active:false`, it cuts hotspot access and disables logins; when payment restores `active:true`, it restores the exact login methods `cookie,http-chap,http-pap,mac-cookie` and removes the blocks. Does not touch the POS VLAN or POS gate chains. |

The POS router policy/gating script is installed only after POS VLAN inventory sync has been verified and the treatment of existing POS devices has been approved. Voucher sync and inventory-only sync run independently and do not affect the POS VLAN.

Gate rollback / emergency bypass:

```text
/ip firewall filter disable [find where comment="MKD-POS-GATE"]
```

Full removal commands are documented at the top of `mkd-pos-gate.rsc`.

## Safety notes

- This dashboard is for MKD only. Do not point other networks' router scripts, tenants or admins at the MKD function or tables.
- Live POS gating/cutover must not be enabled before inventory sync is checked on the router and existing POS devices are approved for treatment.
- Never commit API keys, passwords, session IDs or private keys.
