import {
  DescriptionLossCounter,
  keepStoredDescription,
} from './description-guard.util';

describe('keepStoredDescription', () => {
  it('puts the stored text back when the crawl read none', () => {
    const raw: Record<string, unknown> = { _detail_text: null };
    expect(keepStoredDescription(raw, 'Old text')).toBe(true);
    expect(raw._detail_text).toBe('Old text');
    expect(raw._detail_text_kept).toBe(true);
  });

  it('treats whitespace as empty', () => {
    const raw: Record<string, unknown> = { _detail_text: '  \n ' };
    expect(keepStoredDescription(raw, 'Old text')).toBe(true);
    expect(raw._detail_text).toBe('Old text');
  });

  it('keeps a newly read description as is', () => {
    const raw: Record<string, unknown> = { _detail_text: 'New text' };
    expect(keepStoredDescription(raw, 'Old text')).toBe(false);
    expect(raw._detail_text).toBe('New text');
    expect(raw._detail_text_kept).toBeUndefined();
  });

  it('does nothing when nothing is stored', () => {
    const raw: Record<string, unknown> = {};
    expect(keepStoredDescription(raw, null)).toBe(false);
    expect(keepStoredDescription(raw, '')).toBe(false);
    expect(raw._detail_text).toBeUndefined();
  });
});

describe('DescriptionLossCounter', () => {
  const run = (stored: number, empty: number) => {
    const counter = new DescriptionLossCounter();
    for (let i = 0; i < stored; i++) {
      counter.track({ _detail_text: i < empty ? null : 'New' }, 'Old');
    }
    return counter;
  };

  it('alerts when most stored descriptions came back empty', () => {
    const counter = run(571, 571);
    expect(counter.summary).toEqual({ kept: 571, stored: 571 });
    expect(counter.shouldAlert).toBe(true);
    expect(counter.alertMessage('openhousechania')).toContain('571 of 571');
  });

  it('does not alert for a few listings without a description', () => {
    expect(run(500, 4).shouldAlert).toBe(false);
    expect(run(500, 40).shouldAlert).toBe(false);
  });

  it('ignores new listings and listings without a stored description', () => {
    const counter = new DescriptionLossCounter();
    for (let i = 0; i < 10; i++) counter.track({ _detail_text: null }, null);
    expect(counter.summary).toEqual({ kept: 0, stored: 0 });
    expect(counter.shouldAlert).toBe(false);
  });
});
