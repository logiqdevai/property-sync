// A crawl that reads no description for a listing we already have one for must not erase it.
// When an agency's site moves its description to another element, the scraper's
// description_selector silently matches nothing: every listing then comes back with an empty
// _detail_text, and storing that wiped the description of every listing (openhousechania,
// 22 Nov 2026: 571 descriptions, and later CRM updates sent the empty text to EstateWeb).
// So the stored text is kept, and a crawl where most stored descriptions came back empty is
// reported as a probably-broken description selector.

/** Alert only when at least this many stored descriptions came back empty... */
export const DESCRIPTION_LOSS_ALERT_MIN = 5;
/** ...and they are at least this share of the listings that had one stored. */
export const DESCRIPTION_LOSS_ALERT_RATIO = 0.5;

const isBlank = (value: unknown): boolean =>
  typeof value !== 'string' || value.trim() === '';

/**
 * When the crawled item has no description text but the stored listing has one, put the stored
 * text back into the item (raw._detail_text, marked with _detail_text_kept) so everything
 * downstream (raw_description, normalization, CRM push) keeps it. Returns true when it did.
 */
export function keepStoredDescription(
  raw: Record<string, unknown>,
  storedDescription: string | null | undefined,
): boolean {
  if (!isBlank(raw._detail_text) || isBlank(storedDescription)) return false;
  raw._detail_text = storedDescription;
  raw._detail_text_kept = true;
  return true;
}

export class DescriptionLossCounter {
  /** Existing listings that had a stored description. */
  stored = 0;
  /** Of those, how many came back without one (stored text kept). */
  kept = 0;

  track(raw: Record<string, unknown>, storedDescription: string | null | undefined): void {
    if (isBlank(storedDescription)) return;
    this.stored += 1;
    if (keepStoredDescription(raw, storedDescription)) this.kept += 1;
  }

  get shouldAlert(): boolean {
    return (
      this.kept >= DESCRIPTION_LOSS_ALERT_MIN &&
      this.kept / this.stored >= DESCRIPTION_LOSS_ALERT_RATIO
    );
  }

  get summary(): { kept: number; stored: number } {
    return { kept: this.kept, stored: this.stored };
  }

  alertMessage(agencyName: string): string {
    return `${this.kept} of ${this.stored} ${agencyName} listings came back from the crawl without a description. Their stored descriptions were kept, but the site has probably changed its layout: check the scraper's detail_page.description_selector.`;
  }
}
