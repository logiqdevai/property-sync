# Agent log

Newest first. One entry per piece of work. Keep it short.

Format:
`## YYYY-MM-DD · agent · area` then bullets: **Prompt**, **Problem**, **Fix**, **Files**, **Open** (only if something is left).

---

## 2026-12-08 · Claude · EstateWeb photos
- **Prompt:** "openhouse webp photos on our system but not on estateweb… check others, fix code and all photos"
- **Problem:** Not WebP. Cloudflare returns 403 to the server for openhousechania photos, so CRM push created listings with 0 photos and still reported success.
- **Fix:** Repaired 4 openhouse + 2 domima-axd listings via `api/scripts/push-images-via-local-chrome.ts`. Push now logs an error and saves failed photo URLs in `image_upload_failures` when 0 photos upload.
- **Files:** `api/src/integrations/estateweb/services/estateweb-cms-sync-adapter.service.ts`
- **Open:** Needs API deploy. 22 listings can't be fixed (source photos are placeholders/404): samoshouse 18, staspro, lafazanihomes, realprofcrete, adamktimatiki 1 each. Server still creates blocked-agency listings without photos; the desktop photo check repairs them.

## 2026-12-08 · Claude · desktop app 1.2.3
- **Prompt:** "just display the agency scraper status instead of 'Needs a developer'"
- **Fix:** Agency card shows `Scraper status: <status>` for broken scrapers. Released 1.2.3.
- **Files:** `desktop/src/renderer/src/pages/agencies/components/agency-attention-chip.tsx`, `agency-card.tsx`

## 2026-12-08 · Claude · desktop auto-update
- **Prompt:** "version 1.2.2 found, downloads in background, but nothing happens"
- **Problem:** Update file name pattern in the API had lost its backslashes (`[w.-]+.exe`), so the installer download was always 404. Auto-update never worked.
- **Fix:** `/^(latest\.yml|[\w.-]+\.exe)$/`.
- **Files:** `api/src/modules/desktop-crawl/constants/desktop-crawl.constants.ts`
- **Open:** Needs API deploy.
