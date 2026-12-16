# Agent log

Newest first. One entry per piece of work. Keep it short.

Format:
`## YYYY-MM-DD · agent · area` then bullets: **Prompt**, **Problem**, **Fix**, **Files**, **Open** (only if something is left).

---

## 2026-12-16 · Claude · openhousechania listings without description/photos
- **Prompt:** "openhouse agency created 13 properties with no title, description and no photos. verify it and fix it"
- **Problem:** 13 EstateWeb listings created 16 Dec (70918-70930, user akinitakritis): titles were there (6 languages), but 0 photos (site blocks the server's photo downloads, known) and no description. Description cause: the site dropped `.pf-content` (~22 Nov), so every desktop crawl since stored empty descriptions (571 wiped on 22 Nov). 18 listings created since had none; later updates sent the empty English/Italian ORIGINAL text, so 109 older EstateWeb listings lost EN+IT descriptions.
- **Fix (live data, openhousechania):** photos for the 13 pushed via `push-images-via-local-chrome.ts` (all counts match, check over all 543: 0 missing). Scraper v2: `description_selector` = `.listing-about .col-2-text__content__inner, .print-only .col-2-text__content__inner` (older pages have only the print block). Descriptions read from the site with the app's own `extractDetailPage` and written to source/property/user property for the 18; content job d31e3c16 (translations + push): 18 translated, 18 updated in EstateWeb, verified live. Activity log `property.fix_openhousechania_descriptions`.
- **Follow-up ("yes go"):** descriptions of the other 525 openhouse listings read from the site and written (source/property/user property); content job fb81a178 pushed the 109 that had lost EN+IT: 109/109 ok. Live check of all 543: 0 without photos, 0 empty description or title in any language, photo counts unchanged.
- **Guard ("yes do it"):** a crawl that reads no description for a listing with a stored one keeps the stored text (server crawl, desktop ingest, mcp-crawl-ingest). When ≥5 and ≥50% of stored descriptions come back empty: admin notification "Crawl read no descriptions" (BROKEN_SCRAPER, warning) + `descriptions_kept` in crawl run metadata. Tests added, 119 pass.
- **Files:** `api/src/integrations/crawler/utils/description-guard.util.ts` (+spec), `api/src/background/crawl.processor.ts`, `api/src/modules/desktop-crawl/services/desktop-crawl-ingest.service.ts` (+spec), `api/src/modules/desktop-crawl/interfaces/desktop-crawl.interfaces.ts`, `api/src/modules/desktop-crawl/desktop-crawl.module.ts`, `api/scripts/mcp-crawl-ingest.ts`
- **Open:** guard needs commit + deploy.

## 2026-12-15 · Claude · stathopoulosmesitiko codes + jumping crawl counts
- **Prompt:** "fix: stathopoulos codes and listing counts ..."
- **Problem:** (1) CRM codes were URL slugs ("monokatoikia-42520"): the site prints its code as "Κωδικός : N", "RH-N-property" or blank, but the body class always has `postid-N` (= the shown number on all 188 listings that show one). (2) Counts: the site really shrank 704 -> 391 between 11 and 15 Dec (sitemap 394); the coverage guard read it as a broken crawl, so 69 deleted listings stayed live in EstateWeb. 8 Dec (64) was a walk that ended early on a slow next-click.
- **Fix:** detail extractor can read the code from an attribute + regex (`external_id_attribute`, `external_id_pattern`; test added, 48 pass). Scraper v2: pagination `url_param paged` (direct page loads with retries; a failed page fails the run). start_url stays unfiltered: `?status=for-sale` misses 2 sale-priced listings with no/wrong status. Skill §4/§4b documents the option.
- **Live data:** ScraperVersion v2 written; one admin-confirmed crawl (skip_spike_check, run 24b5c990): 392 found, exactly the 69 deleted listings REMOVED, EstateWeb push 69 REMOVE ok, 0 failed. 193 active remain. Activity log `scraper.fix_stathopoulosmesitiko`.
- **Files:** `api/src/integrations/crawler/utils/page-extractors.ts` (+spec), `api/src/integrations/crawler/interfaces/scraper-config.interface.ts`, `.claude|.cursor/skills/scraper-generation/SKILL.md`
- **Open:** after deploy, write v3 (`detail_page`: selector `body`, attribute `class`, pattern `postid-(\d+)`) with `api/scripts/.tmp-st-apply.ts` (delete it after); never before deploy (old code would read the whole body text). Next crawl then changes ~193 CRM codes to the number. 51 sale listings have no photos on the site (mostly land).

## 2026-12-15 · Claude · open-items sweep (unpushed, stuck creates, shared listings, sites, post-deploy)
- **Prompt:** "just check everything in details and fix them and tell me in short at the end what you did"
- **Problems found:** (1) 6 new properties never pushed: AI titles incomplete (no EN/IT, spititehni none) so content "failed" silently, no pending flag. (2) "catalog unavailable": a batch of only UPDATEs never loads the EstateWeb catalog, so an UPDATE that falls back to CREATE (linked listing gone/not ours) is refused (33 ops since Oct). (3) REMOVE of one of two rows sharing a CRM listing unpublished the live one (samoshouse Λ-484 on 14 Dec); 8 shared listings exist. (4) Sites off in EstateWeb but on in our data: 5 of 14,821. (5) stathopoulosmesitiko scraper never reads the site's code ("Κωδικός : 42520"), CRM codes are slugs; crawl totals unstable (701/64/704/391). Not changed.
- **Fix (code, `api/src/background/cms-sync.processor.ts` +spec, 13 tests):** catalog loaded on the first CREATE of any batch; REMOVE only unlinks when another live property of the user still uses the listing.
- **Live data:** filled missing titles (content job, 16 titles) and pushed via the app's push job: 10 created in EstateWeb (adam 6198-6201, euroland CH298/CH299, realnaxos 1231, lafazanihomes 3460, spititehni 21293525, stathopoulos 42520), Λ-484 and CH247 sites back on; each verified live, one listing per code. lafazanihomes 3460 photos pushed via local Chrome (14). adam: deleted unlinked duplicates 67995, 67514, 67532 (activity log empty: no row changed); 5692 old-link row unlinked from 67841. lafazanihomes 56498 stored sites -> [] (matches EstateWeb). samoshouse: 144 links shortened + `source_url_keep_params ['id']` (ScraperVersion v3). Restore re-run: nothing left to restore.
- **Open:** deploy the processor change. spititehni: 15 listings have no photos (crawl found none; site bot-blocked, unconfirmed). bitsimis 1-729 (52277) deleted in EstateWeb, still on site. casafutura 9 + greekestate 1 + pelio 1 held: no EstateWeb location. adam 6198 has 1 photo and no description on the site data. stathopoulos: see its own entry above. cretahouses rentals/sold: already dropped by normalization, nothing to do. Title/description restore still undecided.

## 2026-12-15 · Claude · CRM pushes running side by side create duplicate listings
- **Prompt:** "lets continue with the prev 4 and then the rest of the other list" (24 Nov adam duplicates)
- **Problem:** on 24 Nov several adamktimatiki push runs for the same EstateWeb account ran at the same time. Each loaded its properties and the account's listing list at its start, so neither saw the other's new listings and created them again (42 of the duplicate pairs traced to two overlapping runs, each the same property; the rest fell outside the runs checked).
- **Fix:** one push run per CRM account at a time (Redis lock; a run that finds the account busy waits 30 s and retries, no attempt used). Each operation also re-reads the property's link before pushing, so a property linked since the run started is updated, not created again.
- **Files:** `api/src/background/cms-sync.processor.ts` (+spec, 4 new tests)
- **Open:** needs deploy.

## 2026-12-15 · Claude · samoshouse old-link copies
- **Prompt:** "do the: Clean up the 44 old samoshouse copies"
- **Problem:** samoshouse links carry the results page number, so a listing that moved page got a new source row + Property + UserProperty; 38 old copies still held the same EstateWeb listing id as the live copy (removing them could unpublish the live listing).
- **Live data (samoshouse, user akinitakritis):** 44 old source rows -> REMOVED; 38 old user properties unlinked from the shared EstateWeb listing (2 of them also ACTIVE -> REMOVED with their Property). No EstateWeb call. Activity log `property.clean_old_link_copies` (2 entries). Now 144 ACTIVE (= site), 0 shared EstateWeb ids.
- **Fix (code):** `canonicalSourceUrl` turned windows-1253 ids (`%CB%2D1070` = Λ-1070) into `%EF%BF%BD-1070`; non-UTF-8 values are now kept as written (adam/samoshome output unchanged: 1,276 links compared). Link-change adoption also extended to ignore old rows not seen within 10 days.
- **Files:** `api/src/integrations/crawler/utils/crawler.utils.ts` (+spec), `api/src/modules/properties/utils/source-url-variant.util.ts` (+spec)
- **Open:** after deploy: turn on `source_url_keep_params ['id']` for samoshouse + shorten its 144 stored links (script parked in the session scratchpad: `samoshouse-short-urls.ts`, dry run OK). Not before the deploy: the old code would store broken links and create 144 duplicates. EstateWeb: Λ-608 shows twice on the sites (old 57670 + live 59275); old copies 57768 (1308), 57691 (1172), 60751 (1288) still in the account, unpublished. Λ-1246 and the edits on old copies: done, see the next bullet. EstateWeb duplicates: done, see the last bullet.
- **EstateWeb deletes ("fix those ... check delete permissions"):** samoshouse account group has `property_permissions=vpd` (d = delete; 25 of 47 agency accounts have it, 22 are `vp` only). Deleted EstateWeb 57670 (Λ-608 old copy, was live on 6 sites), 57768, 57691, 60751 (old, unpublished); each confirmed gone; the 4 old REMOVED user properties unlinked. 59275 (live Λ-608) untouched, 6 sites. Activity log `user_property.delete_old_estateweb_listings`.
- **Follow-up ("lets continue with the prev 4"):** Λ-1246: client's user property (EstateWeb 59867) re-attached to the live listing's Property, ACTIVE, pending_crm_update. Λ-1110: client's type 12 (Αυτοτελές κτίριο, crawl had 901 Άλλο) put back on the live copy, protected, pending_crm_update. Λ-919/920/608: values already equal, only protected (user_edited_fields). Activity log `user_property.samoshouse_fixups`. Client to push Λ-1246 and Λ-1110.

## 2026-12-15 · Claude · cretahouses scraper finds only page 1
- **Prompt:** "yes fix the cretahouses scraper"
- **Problem:** since 8 Dec the site splits /properties/filter into 14 pages of 24; the scraper had pagination "none", so crawls found 12-13 listings instead of ~180.
- **Fix (live DB):** new ScraperVersion v2 for cretahouses = v1 + `pagination: url_param "page"`, now active; land exclusion and selectors unchanged. Checked with the real CrawlerService locally: 15 pages, 181 listings, all already stored (no duplicates). 16 stored ACTIVE listings not on the site: 15 real 404s (14 in EstateWeb) + 1 bogus row (URL = the filter page).
- **Open:** first run tomorrow 06:00 Athens. The 16 are removed only after the liveness-check deploy (until then the site's bot challenge makes them look live). The scraper keeps 8 "For Rent" listings and a v1 `location_selector`, both unchanged.

## 2026-12-15 · Claude · listings removed by the agency stay live (SPA sites)
- **Prompt:** "start with 1" (code 5811: two adam properties, two EstateWeb listings)
- **Problem:** the agency changed 5811's URL slug, so the crawler (matches by URL) made a second record; 5811 has since been taken off the site, yet both stay ACTIVE. Removal asks the site whether an unseen listing still loads, and adamktimatiki, creta-invest, cretahouses and samoshouse answer 200 even for a listing that doesn't exist, so they never remove anything. adam: 50 listings gone from the site (checked via its API) still ACTIVE and in EstateWeb.
- **Fix:** before trusting "still loads", ask the site for a made-up listing (every number in the path replaced); if that also loads, the site's answer is ignored and the usual coverage/mass-removal guards decide. Bot-challenge pages now count as "unknown", not "live" (cretahouses redirects browser-like requests to /__browser-challenge).
- **Fix 2 ("fix this": link changes):** a crawled listing whose link is new but whose code matches exactly one stored listing, whose old link vanished within the last 10 days, now takes over that stored listing (same Property/UserProperty/EstateWeb ad) instead of creating a duplicate. Server crawl + desktop ingest. Replayed on all 62 existing same-code pairs: the 32 it would merge are all the same property, the 30 it leaves are different properties/translations.
- **Files:** `api/src/modules/properties/utils/listing-url-liveness.util.ts` (+spec), `api/src/modules/properties/services/property-normalization.service.ts`, `api/src/modules/properties/utils/source-url-variant.util.ts` (+spec), `api/src/background/crawl.processor.ts`, `api/src/modules/desktop-crawl/services/desktop-crawl-ingest.service.ts`
- **Site check (read-only):** adam 50 of 55 unseen really gone (site API). creta-invest 37 gone (1 in EstateWeb), 5 are old links of moved listings. samoshouse all 44 unseen are old links of listings still live (its links carry the search page number). cretahouses: scraper broken (fixed in the next entry); its unseen listings: 15 really removed (14 in EstateWeb) + 1 bogus row. An earlier "140 gone" figure was wrong: the site answers request bursts with 404.
- **Open:** deploy. Removals the mass guard will hold: samoshouse (44 old-link duplicates). Existing same-code duplicates are not merged retroactively.

## 2026-12-15 · Claude · "?lang=el" in adamktimatiki codes
- **Prompt:** "i see one id that you mentioned earlier the "6198?lang=el"" (among 21 ACTIVE properties never pushed to the CRM)
- **Problem:** when the detail page code is missing, the code falls back to the URL, and the query string was kept ("6198?lang=el"). 105 adamktimatiki listings have it; 103 are in EstateWeb with that code.
- **Fix:** URL fallback reads only the path; an `id`-style query parameter is used only when the path has no number (samoshome/samoshouse URLs). Old-vs-new over all 17,555 source listings: only those 105 adam codes change. Matching is by URL and the CRM ownership check ignores the code, so no duplicates.
- **Files:** `api/src/integrations/crawler/utils/crawler.utils.ts` (+spec)
- **Live data (user asked: "do the 1 ... not create duplicates"):** "?lang=el" stripped from 105 adamktimatiki source_properties, 105 properties, 104 user_properties (0 client rows); 103 CRM-linked set pending_crm_update so the push fixes the EstateWeb code (UPDATE by listing id). Checked first: no twin listing under any clean code. Activity log: action `property.clean_query_string_codes` (2 entries).
- **Found:** the adam EstateWeb account has 101 codes with 2 listings each (100 copies linked to nothing), created 24 Nov ~18:24-21:11 by overlapping CRM push runs during onboarding.
- **CRM cleanup (done by the user in EstateWeb, verified):** 96 unlinked copies that matched their kept listing on type/location/scope/sqm/price deleted; all 96 kept listings still there (account 1225 -> 1129). Left: 4 copies differing in location (5673, 6096, 5692, 6069) and code 5811 (both copies linked to two different adam user_properties).
- **Open:** deploy (until then a crawl that misses the page code can put "?lang=el" back on that listing: code only, no duplicate). Client to push the 103. Decide on the 4 differing copies; investigate code 5811 and why two push runs overlapped on 24 Nov. The 21 unpushed: 11 lack an EstateWeb location, euroland CH298/CH299 failed on a CRM login error 25/28 Nov, realnaxos + today's bulk push hit "reconciliation catalog unavailable", 6 never planned for a push (cause not found yet).

## 2026-12-15 · Claude · restore user edits rolled back by crawls
- **Prompt:** "restore them but skip the title and descriptions for now. keep the most updated info from the user not from the source agency property"
- **Problem:** crawls had replaced users' own edits with agency data (see "user edits survive re-crawls").
- **Fix:** new script restores each field to the user's latest saved value from the activity log and marks deliberate edits protected. Skips title/description, prices/status, and feature saves that were only the edit form converting names (all 1,035 feature saves were, none deliberate).
- **Live data (akinitakritis@gmail.com):** 814 fields restored on 732 user_properties (property type 560, location 116, area 95, city 19, other 24); all 732 CRM-linked, set pending_crm_update. 141 more only marked protected. 6 locations skipped (user re-resolved them later). Biggest: bitsimis-real-homes 143, casafutura 83, goldensouth 64.
- **Activity log (user asked "did you also update the activity?"):** the run first wrote no activity entries; backfilled as action `user_property.restore_user_edits` (method SYSTEM, 2 entries, 873 changes with before/after; pending/is_modified before-values unknown). The script now logs itself via new `api/scripts/lib/script-activity-log.ts`.
- **Files:** `api/scripts/restore-rolled-back-user-edits.ts`, `api/scripts/lib/script-activity-log.ts`
- **Open:** deploy the protection code (until then a crawl can roll these back again; re-run the script after deploy). User to push the 732 to the CRM. Title/description restore pending decision.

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
