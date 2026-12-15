# Agent log

Newest first. One entry per piece of work. Keep it short.

Format:
`## YYYY-MM-DD · agent · area` then bullets: **Prompt**, **Problem**, **Fix**, **Files**, **Open** (only if something is left).

---

## 2026-12-15 · Claude · migrate:staging asked to reset the live DB
- **Prompt:** "fix this first" (`npm run migrate:staging` -> "migration 20261114140000_add_openai_translation_provider was modified after it was applied ... reset")
- **Problem:** the "hide Gemini" UPDATE was appended to that migration after it ran on the live DB, so its checksum changed and the UPDATE never ran (Gemini still visible). `migrate:staging` used `migrate dev`, which offers a reset of the live DB.
- **Fix:** migration restored to its applied content (checksum matches again); the UPDATE moved to new migration `20261114150000_hide_gemini_integration`; `migrate:staging` now runs `migrate deploy`.
- **Files:** `api/prisma/migrations/20261114140000_add_openai_translation_provider/migration.sql`, `api/prisma/migrations/20261114150000_hide_gemini_integration/`, `api/package.json`
- **Open:** run `npm run migrate:staging` (applies the Gemini hide + user_edited_fields).

## 2026-12-15 · Claude · user edits survive re-crawls
- **Prompt:** "protect user-edited text fields from crawl overwrites but skip the price, the price should always be updated"
- **Problem:** when the agency changed a listing, the next crawl overwrote the user's own title, description and other edits with the agency's data (only photos were protected).
- **Fix:** new `user_properties.user_edited_fields`; a user edit records each changed field and the crawl keeps the user's value for those. Price, first/web price, currency and status always follow the agency. Location resolve jobs skip a user-picked location. "Resync from source" clears the list.
- **Files:** `api/prisma/schema.prisma`, migration `20261215120000_add_user_property_user_edited_fields`, `api/src/modules/user-properties/utils/user-edited-fields.util.ts` (+spec), `api/src/modules/user-properties/user-properties.service.ts`, `api/src/modules/user-properties/services/resolve-estateweb-location-job.service.ts`
- **Open:** deploy + migrate. Edits made before this change aren't recorded, so they're still unprotected until the user edits them again.

## 2026-12-12 · Claude · missing EstateWeb location ids
- **Prompt:** "find the properties that where created yesterday and find their estateweb location id ... tell me why we couldnt find their location id and fix it"
- **Problem:** 3 held listings from 11 Dec had no location. 2 ioniansunproperties: AI city "Άνω Βολίμα", the catalog has "Άνω Βολίμες"; no coordinates, Google found nothing, and the resolver had no fallback even though the title says "Ζάκυνθος" (the agency city). The resolve job also never copied a found id to user rows with no id (Prisma `NOT {id: x}` excludes NULLs). 1 greekestate listing is in Dubai: no Greek location exists, left as is.
- **Fix:** when nothing else matches, the resolver tries the other singular/plural form inside the agency's prefecture, then the agency city if the listing text names it (old-vs-new over 17,507 properties: 63 change, all null -> a location). Propagation filter fixed.
- **Live data:** 2 ioniansun properties + user_properties set to 108065 (Άνω Βολίμες), via the resolve job.
- **CRM push (user asked):** both pushed, EstateWeb 70858 (24 photos) and 70859 (21 photos), photos verified live.
- **Files:** `api/src/integrations/estateweb/utils/estateweb-location-lookup.util.ts` (+spec), `api/src/modules/user-properties/services/resolve-estateweb-location-job.service.ts`, `docs/ESTATEWEB-LOCATION-ACCURACY-FIXES.md`
- **Open:** deploy.

## 2026-12-11 · Claude · onboard 5 agencies + scrapers
- **Prompt:** "/scraper-generation" add agencies (ioniansunproperties, greekestate, realestatesivota, estiaproperty, samoshome) with "(WATERMARK 5)" / "(NO WATERMARK ΟΛΑ)" photo notes
- **Live data:** 5 agencies created + tracked for akinitakritis@gmail.com, publishing copied, EstateWeb connected, CRM ids 47823/46075/47585/47078/45997; photo settings: greekestate/estia/samoshome remove_watermark first 5, all images; ionian/sivota no removal, all images.
- **Scrapers (TESTING):** ioniansunproperties 96 (Ζάκυνθος), greekestate 241 sale (Ιωάννινα), realestatesivota 144 sale (Θεσπρωτία), estiaproperty 387 sale (Πάτρα; base_url missed 144 commercial/land and included 517 rentals). samoshome 143 sale (Σάμος) is INACTIVE until deploy.
- **Fix:** onboard-agency.ts takes per-agency `photos` (tracker watermark/image limit) and exits after the run (it hung attached to live queues). New config options `source_url_keep_params` (server crawl, desktop ingest, mcp-crawl ingest) and `detail_page.description_join_all`. Extractor: reads `var latitude/longitude` and `const lon`, rejects 0,0, parses "Label: <b>value</b>" spec rows.
- **Files:** `api/scripts/onboard-agency.ts`, `api/scripts/mcp-crawl-ingest.ts`, `api/src/integrations/crawler/{interfaces/scraper-config.interface.ts,services/crawler.service.ts,utils/crawler.utils.ts,utils/page-extractors.ts}` (+specs), `api/src/modules/desktop-crawl/services/desktop-crawl-ingest.service.ts`, scraper-generation SKILL.md (both copies; summary table now has a crawl schedule column)
- **Crawls:** the scheduler's 6h catch-up started greekestate, ioniansun, estia, sivota right after the scrapers were written (11 Dec, ~09:00 Athens slot), on the pre-deploy code.
- **greekestate blocked on the server:** a proof-of-work "Browser verification" plus IP ban for the datacenter IP; first crawl read only 57 of 241 detail pages (155 `access barrier`, 26 not reached). Scraper set BROKEN (desktop app crawl) and its detail retry cancelled. Skill §6 now requires a load test from the API server.
- **Open:** API deploy, then set samoshome scraper to TESTING. ioniansun: two listings share code 21971; coordinates mostly village-level. sivota: no coordinates on the site. estia: 1 listing at 0,0 on the site.

## 2026-12-12 · Claude · realestatesivota map pins
- **Prompt:** "this agency properties, do not have an address map mark"
- **Problem:** realestatesivota pages have no coordinates, only a Google embed of a village-level address (`maps?q=...`); all 143 properties had none. Also a re-normalization with no coordinates overwrote stored ones with null.
- **Live data:** geocoded each listing's own map address (Google, Θεσπρωτία) -> 142 properties + their user_properties got coordinates (23 distinct village points); 2 listings have no address on their map.
- **Fix:** re-crawl keeps existing coordinates when the new record has none (before the history diff).
- **Files:** `api/src/modules/properties/services/property-normalization.service.ts`
- **Open:** new sivota listings still arrive without coordinates (address maps aren't geocoded at crawl); ioniansunproperties 81/96 without coordinates not checked (site refuses scripted requests from here).

## 2026-12-11 · Claude · image limit for WATERMARK 5 agencies
- **Prompt:** "WATERMARK 5 … means remove watermark to 5 and keep 5 images … (WATERMARK 5-10) is to keep 10 images and remove watermark to 5"
- **Live data:** greekestate, estiaproperty, samoshome trackers max_image_count null -> 5; 668 of their unpushed user_properties trimmed to the first 5 images (none pushed or hand-curated).
- **Watermark check (new agencies):** re-ran the tracker watermark pipeline on 15 unpushed properties with uncleaned photos (estia/greekestate/samoshome): 8 cleaned; 7 had only photos that 404 on the agency site itself -> images emptied (estia 6, greekestate 1). All 770 now cleaned and within 5.
- **samoshome:** listing-card photo stored as a relative `u_photos/...` URL (undownloadable duplicate); fixed 143 source_properties, their properties and 2 user_properties. Code: card images now resolved to absolute URLs (needs deploy).
- **Not touched (already pushed, older agencies):** asiminarealestate 46, casafutura 13, domima-axd 6, bitsimis 6, cretahouses 4, nikiestate 2 properties with some uncleaned photos among their first N.
- **Files:** scraper-generation SKILL.md (both copies) photo notation, `api/scripts/onboard-agency.ts` header comment, `crawler.service.ts` + `page-extractors.ts` (+spec) relative card images

## 2026-12-11 · Claude · greekestate Chrome crawl + id rules
- **Prompt:** "use chrome mcp to fix the greekestate… differentiate the Property ID with the internal id… check if there is a problem at our code or at the scraper generation skill"
- **Live data (greekestate only):** local Chrome crawl (mcp-autocrawl, 0 blocks) of all 241 sale listings, ingested as CrawlRun 834768eb: 26 new, 215 updated, 0 removed. All 241 now have Internal ID = public code (e.g. 2662995 -> W3225), description, coordinates and photos; all held as pending_crm_update (auto-update was already off).
- **Finding:** code is correct (Property ID = URL number, Internal ID = public code -> EstateWeb `code`); user agreed to keep it. When no public code is found (e.g. detail page blocked) both ids fall back to the URL number and the CRM gets that.
- **Files:** scraper-generation SKILL.md (both copies): new §4b Property ID vs Internal ID, with per-listing verification.

## 2026-12-11 · Claude · realestatesivota property ids
- **Prompt:** "for realestatesivota the property id is from the url which is wrong… for that specific is: 340"
- **Problem:** first crawl ran before deploy 2a8f1c5, so the "Κωδικός ακινήτου" row wasn't parsed and ids fell back to the URL slug.
- **Fix (live DB, realestatesivota only):** set property_id/internal_id to the agency code on 144 source_properties, 144 properties, 143 user_properties (codes from the new extractor, 1 from the title; all unique). Deployed code now extracts the same codes.
- **Files:** none (data only)

## 2026-12-08 · Claude · bitsimis-real-homes stale listings
- **Prompt:** "find the problem and fix it… switch off the ai batching… not create duplicates… ready so when i crawl again all the properties are fixed"
- **Problem:** AI normalization batches never completed since 2026-10-09 (19 runs stuck 'pending'), so no creates/updates/removals were applied. Also the site dropped the trailing slash from listing links (~23 Nov), so every listing was stored twice and the linked rows went stale.
- **Fix (live DB, bitsimis-real-homes only):** repointed 437 `property_source_links` to the new no-slash rows; `use_ai_batching=false`; deleted 526 unlinked old slash `source_properties`; 19 stuck crawl runs set to `ai_batch_status=expired`/`normalization_status=failed`, their 19 `openai-batch` job_logs set FAILED.
- **Checked:** the 100 properties not on the site return 410/404; 78 of them still live on EstateWeb (3 unpublished, 19 never pushed). No duplicate properties/user properties/links remain.
- **Files:** none (data only)
- **Result (crawl 65c5f05a, 2026-12-08):** 90 properties created, 100 removed, 506 active = 506 on site, no duplicates. EstateWeb sync SUCCESS: 78 created, 374 updated, 81 removed, 0 failed; live check: 452 active ads live, 81 removed unpublished.
- **Open:** EstateWeb ad 52177 (user_property af0bc15c, /property/2787) is active on the site and in our system but has 0 sites on EstateWeb -- not changed, ask client. 53 rentals have no user property (by design since July).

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
