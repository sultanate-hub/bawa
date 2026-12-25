# MKD-WiFi Network Control

Standalone dashboard and backend for **MKD-WiFi** (`bawa.dreamhatcher.ink`), built for `sultanate-hub/bawa`.

MKD-WiFi is a standalone network and business. This repository owns and uses only its own MKD admin login, sessions, network, voucher mirror, POS clients, payments and Edge Function. Other networks are never read, written or managed here, and accounts from other networks cannot sign in.

## What is in this repository

| Path | Purpose |
| --- | --- |
| `site/` | Static MKD dashboard published by GitHub Pages at `https://bawa.dreamhatcher.ink/` |
| `supabase/functions/mkd/index.ts` | Isolated MKD Edge Function (`/functions/v1/mkd`) |
| `supabase/migrations/20261225_mkd_schema.sql` | All `mkd_*` tables, indexes, RLS grants and RPCs |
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
- `mkd_activity_log` — MKD-only activity feed

Edge Function routes (base `https://zmolotveyvkplfrgrqqw.supabase.co/functions/v1/mkd`):

| Route | Auth | Purpose |
| --- | --- | --- |
| `GET /health` | none | Function health |
| `POST /api/login` | username/password | Create MKD session (`x-session-id`) |
| `GET /api/networks` | MKD session | MKD network summary for the overview |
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
| `GET /api/licence` | `x-api-key` | Informational licence status |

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
| `mkd-licence.rsc` | Optional fail-open hotspot kill-switch for explicit `"active":false`. Does not touch POS gating. Not required for normal MKD operation. |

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
