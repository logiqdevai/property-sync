import { Prisma } from 'generated/prisma';
import {
  extractEstateWebEnergyClassId,
  upsertEstateWebEnergyClassInCmsFields,
} from '@/modules/properties/utils/property-cms-field-mapper.util';
import {
  applyUserEditedFields,
  detectUserEditedFields,
  mergeUserEditedFields,
} from './user-edited-fields.util';

describe('user-edited-fields.util', () => {
  describe('detectUserEditedFields', () => {
    it('records only fields whose value actually changed, never price or status', () => {
      const existing = {
        title: 'Old',
        description: 'Same',
        price: new Prisma.Decimal(100000),
        status: 'ACTIVE',
        square_meters: new Prisma.Decimal('85.50'),
        cms_fields: null,
      };
      const edited = detectUserEditedFields(
        existing,
        {
          title: 'New',
          description: 'Same',
          price: 90000,
          status: 'SOLD',
          square_meters: 85.5,
        },
        {},
      );
      expect(edited).toEqual(['title']);
    });

    it('records energy class changes stored in cms_fields', () => {
      const existing = { cms_fields: upsertEstateWebEnergyClassInCmsFields(null, 1) };
      expect(
        detectUserEditedFields(existing, {}, { estateweb_energy_class_id: 2 }),
      ).toEqual(['estateweb_energy_class_id']);
      expect(
        detectUserEditedFields(existing, {}, { estateweb_energy_class_id: 1 }),
      ).toEqual([]);
    });
  });

  it('mergeUserEditedFields keeps earlier edits and dedupes', () => {
    expect(mergeUserEditedFields(['title'], ['title', 'description'])).toEqual([
      'title',
      'description',
    ]);
  });

  describe('applyUserEditedFields', () => {
    const crawl = {
      title: 'Agency title',
      description: 'Agency description',
      price: new Prisma.Decimal(80000),
      price_web: new Prisma.Decimal(80000),
      status: 'ACTIVE',
      cms_fields: upsertEstateWebEnergyClassInCmsFields(null, 3),
      estateweb_type_id: null,
    };

    it('returns the crawl fields untouched when nothing was edited', () => {
      expect(applyUserEditedFields(crawl, { user_edited_fields: [] })).toBe(crawl);
    });

    it('keeps edited text but always takes the agency price', () => {
      const result = applyUserEditedFields(crawl, {
        title: 'My title',
        description: 'My description',
        price: new Prisma.Decimal(99999),
        user_edited_fields: ['title', 'description', 'price'],
      });
      expect(result.title).toBe('My title');
      expect(result.description).toBe('My description');
      expect(result.price.toString()).toBe('80000');
      expect(result.price_web.toString()).toBe('80000');
    });

    it('keeps a user-picked energy class inside the agency cms_fields', () => {
      const result = applyUserEditedFields(crawl, {
        cms_fields: upsertEstateWebEnergyClassInCmsFields(null, 5),
        user_edited_fields: ['estateweb_energy_class_id'],
      });
      expect(extractEstateWebEnergyClassId(result.cms_fields)).toBe(5);
    });
  });
});
