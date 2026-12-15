import { UserProperty } from 'generated/prisma';
import { CmsSyncProcessor } from './cms-sync.processor';

describe('CmsSyncProcessor.executeSingleOperation: CREATE safety', () => {
  function setup(userPropertyOverrides: Partial<UserProperty>) {
    const userProperty = {
      id: 'up-1',
      user_id: 'user-1',
      title: 'Flat',
      internal_id: 'AP 419',
      property_id: 'p-1',
      integration_property_id: null,
      estateweb_type_id: 10,
      estateweb_location_id: 20,
      ...userPropertyOverrides,
    } as unknown as UserProperty;

    const prisma = {
      userProperty: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({}),
        findUnique: jest.fn().mockResolvedValue({
          integration_property_id: userProperty.integration_property_id,
        }),
      },
    };
    const adapter = {
      pushCreate: jest
        .fn()
        .mockResolvedValue({ integration_property_id: 'new-999' }),
      pushUpdate: jest.fn().mockResolvedValue(undefined),
    };
    const reconciliation = {
      reconcileCreate: jest
        .fn()
        .mockResolvedValue({ matched: false, shouldUpdate: false }),
    };
    const propertyService = {
      // Ownership is decided by identity fields (scope/address/price/sqm), not
      // by `code` -- see isEstateWebListingIdentityMismatch. scope_id: 1 (SALE)
      // matches the default scope resolveScopeId() gives this userProperty
      // (no listing_type/estateweb_scope_id override above).
      getProperty: jest.fn().mockResolvedValue({ code: 'AP419', scope_id: 1 }),
    };

    const processor = new CmsSyncProcessor(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      reconciliation as never,
      {} as never,
      propertyService as never,
      {} as never,
    );

    const run = (operation: 'CREATE' | 'UPDATE') =>
      (
        processor as unknown as {
          executeSingleOperation: (...args: unknown[]) => Promise<{
            success: boolean;
            operation: string;
            integration_property_id?: string;
          }>;
        }
      ).executeSingleOperation(
        adapter,
        'integration-1',
        {
          user_property_id: 'up-1',
          operation,
          duplicate_group_id: null,
          is_representative: true,
        },
        new Map([['up-1', userProperty]]),
        { byCode: new Map(), pushSiteIds: new Set() },
        null,
        false,
      );

    return { run, adapter, reconciliation, propertyService, prisma };
  }

  it('runs a CREATE as an UPDATE when the property is already linked to a CRM listing', async () => {
    const { run, adapter, reconciliation } = setup({
      integration_property_id: '4242',
    });

    const result = await run('CREATE');

    expect(result).toMatchObject({
      success: true,
      operation: 'UPDATE',
      integration_property_id: '4242',
    });
    expect(adapter.pushCreate).not.toHaveBeenCalled();
    expect(reconciliation.reconcileCreate).not.toHaveBeenCalled();
    expect(adapter.pushUpdate).toHaveBeenCalledTimes(1);
  });

  it('recognises the linked listing via identity fields, not a code comparison (no false "not ours" -> no duplicate create)', async () => {
    const { run, adapter, prisma } = setup({ integration_property_id: '4242' });

    await run('UPDATE');

    expect(adapter.pushCreate).not.toHaveBeenCalled();
    expect(adapter.pushUpdate).toHaveBeenCalledTimes(1);
    expect(prisma.userProperty.update).not.toHaveBeenCalled();
  });

  // Regression test for docs/CLIENT-ISSUES-2026-10-01.md #4: a scraping/
  // normalization fix that corrects internal_id for an already-linked property
  // (completely changing its computed `code`, e.g. "AP419" -> "4-2569") must
  // not make the ownership check treat the live listing as "not ours" and
  // create a duplicate -- only a genuine identity conflict (scope/address/
  // price/sqm) may do that.
  it('keeps an existing link even when internal_id changes completely (no duplicate create)', async () => {
    const { run, adapter, prisma } = setup({
      integration_property_id: '4242',
      internal_id: '4-2569',
    });

    await run('UPDATE');

    expect(adapter.pushCreate).not.toHaveBeenCalled();
    expect(adapter.pushUpdate).toHaveBeenCalledTimes(1);
    expect(prisma.userProperty.update).not.toHaveBeenCalled();
  });

  it('still creates when the property is not linked and reconciliation finds nothing', async () => {
    const { run, adapter } = setup({ integration_property_id: null });

    const result = await run('CREATE');

    expect(result).toMatchObject({
      success: true,
      operation: 'CREATE',
      integration_property_id: 'new-999',
    });
    expect(adapter.pushCreate).toHaveBeenCalledTimes(1);
    expect(adapter.pushUpdate).not.toHaveBeenCalled();
  });

  it('runs a queued UPDATE as a CREATE when the link was already cleared (retry after a failed re-create)', async () => {
    // A previous attempt found the listing was not ours, cleared the link, then the
    // create failed. The frozen batch still says UPDATE; it used to throw
    // "No integration property id for update" on every remaining attempt.
    const { run, adapter, reconciliation } = setup({
      integration_property_id: null,
    });

    const result = await run('UPDATE');

    expect(result).toMatchObject({
      success: true,
      operation: 'CREATE',
      integration_property_id: 'new-999',
    });
    expect(reconciliation.reconcileCreate).toHaveBeenCalledTimes(1);
    expect(adapter.pushCreate).toHaveBeenCalledTimes(1);
  });

  it('reconciles against existing listings before re-creating a listing that is not ours', async () => {
    const { run, adapter, reconciliation, propertyService, prisma } = setup({
      integration_property_id: '4242',
    });
    propertyService.getProperty.mockResolvedValue({ code: 'SOMEONE-ELSE' });
    reconciliation.reconcileCreate.mockResolvedValue({
      matched: true,
      shouldUpdate: false,
      integrationPropertyId: '777',
    });

    const result = await run('UPDATE');

    // Link cleared, then linked to the matching listing instead of a blind POST.
    expect(prisma.userProperty.update).toHaveBeenCalledWith({
      where: { id: 'up-1' },
      data: { integration_property_id: null },
    });
    expect(reconciliation.reconcileCreate).toHaveBeenCalledTimes(1);
    expect(adapter.pushCreate).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      success: true,
      integration_property_id: '777',
    });
  });

  // 2026-11-24: a long run's snapshot said "not linked" while another run had
  // already created the listing; the stale CREATE made a second copy.
  it('re-reads the link before a CREATE: a property linked since the run started is updated, not created again', async () => {
    const { run, adapter, prisma } = setup({});
    prisma.userProperty.findUnique.mockResolvedValue({
      integration_property_id: '5555',
    });

    const result = await run('CREATE');

    expect(adapter.pushCreate).not.toHaveBeenCalled();
    expect(adapter.pushUpdate).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      operation: 'UPDATE',
      integration_property_id: '5555',
    });
  });
});

describe('CmsSyncProcessor.executeOperations: catalog for a fallback CREATE', () => {
  // realnaxos 1231 / lafazanihomes 3460: a batch of UPDATEs only, the linked
  // listing was gone, the fallback CREATE found no catalog and was refused.
  it('loads the catalog when an UPDATE-only batch falls back to a CREATE', async () => {
    const userProperty = {
      id: 'up-1',
      user_id: 'user-1',
      title: 'Flat',
      internal_id: '1231',
      property_id: '1231',
      integration_property_id: null,
    } as unknown as UserProperty;
    const prisma = {
      userProperty: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ integration_property_id: null }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({}),
      },
      cmsSyncRun: {
        findUnique: jest.fn().mockResolvedValue({ status: 'PENDING' }),
      },
    };
    const adapter = {
      pushCreate: jest
        .fn()
        .mockResolvedValue({ integration_property_id: 'new-1' }),
    };
    const reconciliation = {
      loadCatalog: jest
        .fn()
        .mockResolvedValue({ byCode: new Map(), pushSiteIds: new Set() }),
      reconcileCreate: jest
        .fn()
        .mockResolvedValue({ matched: false, shouldUpdate: false }),
    };
    const processor = new CmsSyncProcessor(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      reconciliation as never,
      {} as never,
      {} as never,
      {} as never,
    );

    const result = await (
      processor as unknown as {
        executeOperations: (...args: unknown[]) => Promise<{
          created: number;
          failed: number;
        }>;
      }
    ).executeOperations(
      'run-1',
      adapter,
      'integration-1',
      [
        {
          user_property_id: 'up-1',
          operation: 'UPDATE',
          duplicate_group_id: null,
          is_representative: true,
        },
      ],
      new Map([['up-1', userProperty]]),
      1,
      0,
      null,
      false,
    );

    expect(reconciliation.loadCatalog).toHaveBeenCalledTimes(1);
    expect(reconciliation.reconcileCreate).toHaveBeenCalledTimes(1);
    expect(adapter.pushCreate).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ created: 1, failed: 0 });
  });
});

describe('CmsSyncProcessor.executeSingleOperation: REMOVE of a shared listing', () => {
  function setup(sharedWith: string | null) {
    const userProperty = {
      id: 'up-old',
      user_id: 'user-1',
      title: 'Flat',
      integration_property_id: '57775',
    } as unknown as UserProperty;
    const prisma = {
      userProperty: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ integration_property_id: '57775' }),
        findFirst: jest
          .fn()
          .mockResolvedValue(sharedWith ? { id: sharedWith } : null),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    const adapter = { pushRemove: jest.fn().mockResolvedValue(undefined) };
    const processor = new CmsSyncProcessor(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const run = () =>
      (
        processor as unknown as {
          executeSingleOperation: (...args: unknown[]) => Promise<{
            success: boolean;
          }>;
        }
      ).executeSingleOperation(
        adapter,
        'integration-1',
        {
          user_property_id: 'up-old',
          operation: 'REMOVE',
          duplicate_group_id: null,
          is_representative: true,
        },
        new Map([['up-old', userProperty]]),
        null,
        null,
        false,
      );
    return { run, adapter, prisma };
  }

  it('keeps the listing live and only unlinks when another live property uses it', async () => {
    const { run, adapter, prisma } = setup('up-live');

    const result = await run();

    expect(adapter.pushRemove).not.toHaveBeenCalled();
    expect(prisma.userProperty.update).toHaveBeenCalledWith({
      where: { id: 'up-old' },
      data: { integration_property_id: null },
    });
    expect(result).toMatchObject({ success: true });
  });

  it('unpublishes when no other live property uses the listing', async () => {
    const { run, adapter } = setup(null);

    await run();

    expect(adapter.pushRemove).toHaveBeenCalledTimes(1);
  });
});

describe('CmsSyncProcessor.process: one run per CRM account', () => {
  function setup(lockFree: boolean) {
    const redis = {
      set: jest.fn().mockResolvedValue(lockFree ? 'OK' : null),
      eval: jest.fn().mockResolvedValue(1),
    };
    const prisma = {
      cmsSyncRun: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ payload: { user_tracked_agency_id: 't-1' } }),
      },
    };
    const resolver = {
      resolveForUserTrackedAgencyId: jest
        .fn()
        .mockResolvedValue({ userIntegrationId: 'acct-1' }),
    };
    const processor = new CmsSyncProcessor(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      resolver as never,
      {} as never,
      {} as never,
    );
    Object.defineProperty(processor, 'worker', {
      value: { client: Promise.resolve(redis) },
    });
    const processLocked = jest.fn().mockResolvedValue(undefined);
    (processor as unknown as { processLocked: jest.Mock }).processLocked =
      processLocked;
    const job = {
      data: { cms_sync_run_id: 'run-1' },
      moveToDelayed: jest.fn().mockResolvedValue(undefined),
    };
    return { processor, redis, processLocked, job };
  }

  it('runs the batch while holding the account lock, then releases it', async () => {
    const { processor, redis, processLocked, job } = setup(true);

    await processor.process(job as never, 'tok');

    expect(redis.set).toHaveBeenCalledWith(
      'cms-sync-account-lock:acct-1',
      expect.any(String),
      'PX',
      expect.any(Number),
      'NX',
    );
    expect(processLocked).toHaveBeenCalledTimes(1);
    expect(redis.eval).toHaveBeenCalledWith(
      expect.stringContaining("'del'"),
      1,
      'cms-sync-account-lock:acct-1',
      redis.set.mock.calls[0][1],
    );
  });

  it('waits (delays the job) instead of running alongside another run on the same account', async () => {
    const { processor, processLocked, job } = setup(false);

    await expect(processor.process(job as never, 'tok')).rejects.toThrow();

    expect(processLocked).not.toHaveBeenCalled();
    expect(job.moveToDelayed).toHaveBeenCalledWith(expect.any(Number), 'tok');
  });

  it('releases the lock when the batch throws', async () => {
    const { processor, redis, processLocked, job } = setup(true);
    processLocked.mockRejectedValue(new Error('boom'));

    await expect(processor.process(job as never, 'tok')).rejects.toThrow(
      'boom',
    );
    expect(redis.eval).toHaveBeenCalledWith(
      expect.stringContaining("'del'"),
      1,
      'cms-sync-account-lock:acct-1',
      expect.any(String),
    );
  });
});
