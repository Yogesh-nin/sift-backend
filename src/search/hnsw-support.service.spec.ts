import { Test, TestingModule } from '@nestjs/testing';
import { HnswSupportService } from './hnsw-support.service';
import { PrismaService } from '../prisma/prisma.service';

describe('HnswSupportService', () => {
  let service: HnswSupportService;

  /** Every statement the probe issued, in order. */
  let calls: string[];
  let settingDefined: boolean;
  let extensionVersion: string | null;

  let tx: { $queryRaw: jest.Mock };
  let prisma: { $transaction: jest.Mock };

  beforeEach(async () => {
    calls = [];
    settingDefined = true;
    extensionVersion = '0.8.6';

    tx = {
      $queryRaw: jest.fn((strings: TemplateStringsArray) => {
        const sql = strings.join('?');
        calls.push(sql);

        if (sql.includes('pg_extension')) {
          return Promise.resolve(
            extensionVersion === null ? [] : [{ version: extensionVersion }],
          );
        }
        if (sql.includes('pg_settings')) {
          return Promise.resolve([{ defined: settingDefined }]);
        }
        return Promise.resolve([{ distance: 1 }]);
      }),
    };

    prisma = {
      $transaction: jest.fn((cb: (c: typeof tx) => unknown) => cb(tx)),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        HnswSupportService,
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();

    service = module.get(HnswSupportService);
  });

  const indexOfCall = (fragment: string) =>
    calls.findIndex((sql) => sql.includes(fragment));

  it('starts when the setting is defined', async () => {
    await expect(service.onModuleInit()).resolves.toBeUndefined();
  });

  it('refuses to start when the setting does not exist', async () => {
    settingDefined = false;
    extensionVersion = '0.7.4';

    // Boot failure, not a logged warning: the alternative is a search endpoint
    // that quietly returns nothing for large tenants and passes every test.
    await expect(service.onModuleInit()).rejects.toThrow(/0\.7\.4/);
  });

  it('refuses to start when pgvector is absent entirely', async () => {
    settingDefined = false;
    extensionVersion = null;

    await expect(service.onModuleInit()).rejects.toThrow(/not installed/i);
  });

  it('touches a vector before asking whether the setting exists', async () => {
    await service.onModuleInit();

    // The subtlety the whole check rests on. pgvector defines its settings when
    // its library loads, and loading is lazy — so asking first always answers
    // "no", on every version, and would reject a perfectly good database.
    const load = indexOfCall('::vector');
    const probe = indexOfCall('pg_settings');

    expect(load).toBeGreaterThanOrEqual(0);
    expect(probe).toBeGreaterThan(load);
  });

  it('runs the load and the probe on one connection', async () => {
    await service.onModuleInit();

    // Without a transaction the pool may answer the two from different sessions,
    // and the probe would be asking about one where nothing loaded the library.
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.$queryRaw).toHaveBeenCalledTimes(3);
  });

  it('asks pg_settings rather than assigning the setting', async () => {
    await service.onModuleInit();

    // Assigning it proves nothing: Postgres accepts an unrecognised
    // `prefix.name` as a placeholder and returns the value back happily. Only a
    // *defined* setting appears in pg_settings.
    expect(calls.some((sql) => sql.includes('pg_settings'))).toBe(true);
    expect(calls.some((sql) => sql.includes('set_config'))).toBe(false);
  });

  it('does not use count(*), which the driver returns as BigInt', async () => {
    await service.onModuleInit();

    // JSON.stringify throws on BigInt; EXISTS gives a plain boolean.
    expect(calls.some((sql) => sql.includes('count('))).toBe(false);
    expect(calls.some((sql) => sql.includes('EXISTS'))).toBe(true);
  });
});
