# Agent log

Newest first. One entry per piece of work. Keep it short.

Format:
`## YYYY-MM-DD · agent · area` then bullets: **Prompt**, **Problem**, **Fix**, **Files**, **Open** (only if something is left).

---

## 2026-12-11 · Claude · onboard 5 agencies + scrapers
- **Prompt:** "/scraper-generation" add agencies (ioniansunproperties, greekestate, realestatesivota, estiaproperty, samoshome) with "(WATERMARK 5)" / "(NO WATERMARK ΟΛΑ)" photo notes
- **Live data:** 5 agencies created + tracked for akinitakritis@gmail.com, publishing copied, EstateWeb connected, CRM ids 47823/46075/47585/47078/45997; photo settings: greekestate/estia/samoshome remove_watermark first 5, all images; ionian/sivota no removal, all images.
- **Scrapers (TESTING):** ioniansunproperties 96 (Ζάκυνθος), greekestate 241 sale (Ιωάννινα), realestatesivota 144 sale (Θεσπρωτία), estiaproperty 387 sale (Πάτρα; base_url missed 144 commercial/land and included 517 rentals). samoshome 143 sale (Σάμος) is INACTIVE until deploy.
- **Fix:** onboard-agency.ts takes per-agency `photos` (tracker watermark/image limit) and exits after the run (it hung attached to live queues). New config options `source_url_keep_params` (server crawl, desktop ingest, mcp-crawl ingest) and `detail_page.description_join_all`. Extractor: reads `var latitude/longitude` and `const lon`, rejects 0,0, parses "Label: <b>value</b>" spec rows.
- **Files:** `api/scripts/onboard-agency.ts`, `api/scripts/mcp-crawl-ingest.ts`, `api/src/integrations/crawler/{interfaces/scraper-config.interface.ts,services/crawler.service.ts,utils/crawler.utils.ts,utils/page-extractors.ts}` (+specs), `api/src/modules/desktop-crawl/services/desktop-crawl-ingest.service.ts`, scraper-generation SKILL.md (both copies; summary table now has a crawl schedule column)
- **Crawls:** the scheduler's 6h catch-up started greekestate, ioniansun, estia, sivota right after the scrapers were written (11 Dec, ~09:00 Athens slot), on the pre-deploy code.
- **greekestate blocked on the server:** a proof-of-work "Browser verification" plus IP ban for the datacenter IP; first crawl read only 57 of 241 detail pages (155 `access barrier`, 26 not reached). Scraper set BROKEN (desktop app crawl) and its detail retry cancelled. Skill §6 now requires a load test from the API server.
- **Open:** API deploy, then set samoshome scraper to TESTING. ioniansun: two listings share code 21971; coordinates mostly village-level. sivota: no coordinates on the site. estia: 1 listing at 0,0 on the site.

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
