import { Test, TestingModule } from '@nestjs/testing';
import { ServiceUnavailableException } from '@nestjs/common';
import { SearchService } from './search.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  EmbeddingProvider,
  EmbeddingTask,
  FakeEmbeddingProvider,
} from '../embeddings/embedding-provider';
import {
  DEFAULT_SEARCH_LIMIT,
  HNSW_EF_SEARCH,
  HNSW_ITERATIVE_SCAN,
  MAX_SEARCH_RESULTS,
  SEARCH_STATEMENT_TIMEOUT_MS,
  SEARCH_TRANSACTION_MAX_WAIT_MS,
  SEARCH_TRANSACTION_TIMEOUT_MS,
} from './search.constants';

const ORG = 'org-a';
const OTHER_ORG = 'org-b';

/** One row shaped the way the raw query returns it. */
const row = (overrides: Record<string, unknown> = {}) => ({
  id: 'chunk-1',
  documentId: 'doc-1',
  chunkIndex: 0,
  content: 'Handbook › Payroll\n\nExpenses are reimbursed monthly.',
  tokenCount: 42,
  distance: 0.25,
  title: 'Employee Handbook',
  contentHash: 'hash-v1',
  embeddedContentHash: 'hash-v1',
  ...overrides,
});

describe('SearchService', () => {
  let service: SearchService;
  let provider: EmbeddingProvider;
  let embedSpy: jest.SpyInstance;

  /** Every `$queryRaw` call the service made, as [sql, ...boundValues]. */
  let calls: { sql: string; values: unknown[] }[];
  let rows: unknown[];

  let tx: { $queryRaw: jest.Mock };
  let prisma: { $transaction: jest.Mock };

  beforeEach(async () => {
    calls = [];
    rows = [row()];

    tx = {
      // Prisma's tagged template hands the fragments in first and the bound
      // values after, which is exactly the split this test wants: anything in
      // `values` was parameterised, anything in `sql` is literal SQL.
      $queryRaw: jest.fn(
        (strings: TemplateStringsArray, ...values: unknown[]) => {
          const sql = strings.join('?');
          calls.push({ sql, values });
          return Promise.resolve(sql.includes('set_config') ? [] : rows);
        },
      ),
    };

    prisma = {
      $transaction: jest.fn((cb: (c: typeof tx) => unknown) => cb(tx)),
    };

    provider = new FakeEmbeddingProvider();
    embedSpy = jest.spyOn(provider, 'embed');

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SearchService,
        { provide: PrismaService, useValue: prisma },
        { provide: EmbeddingProvider, useValue: provider },
      ],
    }).compile();

    service = module.get(SearchService);
  });

  /** The ANN statement, as opposed to the three `set_config` calls. */
  const annCall = () => {
    const call = calls.find((c) => c.sql.includes('<=>'));
    if (!call) throw new Error('no similarity query was issued');
    return call;
  };

  /**
   * The bound value for one setting.
   *
   * All four `set_config` calls share a single statement, so the value is found
   * by position: the Nth `set_config(` in the SQL takes the Nth bound parameter.
   */
  const configValue = (setting: string) => {
    const call = calls.find((c) => c.sql.includes(setting));
    if (!call) throw new Error(`${setting} was never set`);
    const preceding = call.sql.slice(0, call.sql.indexOf(setting));
    const position = (preceding.match(/set_config\(/g) ?? []).length;
    return call.values[position - 1];
  };

  describe('tenant scoping', () => {
    // The reason this file exists. There is no join to forget and no type error
    // to catch it, so the filter is asserted directly against the bound values.
    it('binds orgId into the query', async () => {
      await service.search(ORG, { q: 'payroll' });

      expect(annCall().values).toContain(ORG);
      expect(annCall().values).not.toContain(OTHER_ORG);
    });

    it('scopes both the chunk scan and the document join', async () => {
      await service.search(ORG, { q: 'payroll' });

      const { sql, values } = annCall();
      // Twice: once in the ANN subquery's WHERE, once on the join to documents.
      expect(values.filter((v) => v === ORG)).toHaveLength(2);
      expect(sql).toContain('c."orgId" =');
      expect(sql).toContain('d."orgId" =');
    });

    it('searches the org it was given, not one from the query', async () => {
      await service.search(OTHER_ORG, { q: 'payroll' });

      expect(annCall().values).toContain(OTHER_ORG);
      expect(annCall().values).not.toContain(ORG);
    });
  });

  describe('the query embedding', () => {
    it('embeds with the QUERY task, not DOCUMENT', async () => {
      await service.search(ORG, { q: 'payroll' });

      // Asymmetric model: embedding a question as a document does not fail, it
      // just retrieves worse — so nothing but this test would notice.
      expect(embedSpy).toHaveBeenCalledWith(['payroll'], EmbeddingTask.QUERY);
      expect(embedSpy).not.toHaveBeenCalledWith(
        expect.anything(),
        EmbeddingTask.DOCUMENT,
      );
    });

    it('sends the vector as a bound string parameter, not inline SQL', async () => {
      await service.search(ORG, { q: 'payroll' });

      const literal = annCall().values.find(
        (v) => typeof v === 'string' && v.startsWith('['),
      );
      expect(literal).toMatch(/^\[-?\d/);
      expect(annCall().sql).toContain('::vector');
    });

    it('propagates a provider outage instead of returning no results', async () => {
      embedSpy.mockRejectedValueOnce(
        new ServiceUnavailableException('Embedding provider unavailable'),
      );

      // "Nothing matched" and "we could not look" are different answers.
      await expect(
        service.search(ORG, { q: 'payroll' }),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('the HNSW iterative-scan settings (D-71)', () => {
    it('turns on iterative scan in strict order', async () => {
      await service.search(ORG, { q: 'payroll' });

      expect(configValue('hnsw.iterative_scan')).toBe(HNSW_ITERATIVE_SCAN);
      expect(HNSW_ITERATIVE_SCAN).toBe('strict_order');
    });

    it('bounds the scan', async () => {
      await service.search(ORG, { q: 'payroll' });

      expect(configValue('hnsw.max_scan_tuples')).toBe('20000');
    });

    it('sets them inside the same transaction as the query', async () => {
      await service.search(ORG, { q: 'payroll' });

      // SET LOCAL only survives to the next statement on the same connection.
      // Outside a transaction these would land on an arbitrary pooled connection
      // and leak into unrelated queries.
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(calls.at(-1)!.sql).toContain('<=>');
    });

    it('spends one round trip on the settings, not four', async () => {
      await service.search(ORG, { q: 'payroll' });

      // They are functions, so they compose into a single SELECT. Server-side
      // cost is negligible; the round trips were the whole expense.
      expect(calls).toHaveLength(2);
      expect(calls[0].sql.match(/set_config/g)).toHaveLength(4);
    });

    it('bounds the query with a statement timeout below the transaction timeout', async () => {
      await service.search(ORG, { q: 'payroll' });

      expect(configValue('statement_timeout')).toBe(
        String(SEARCH_STATEMENT_TIMEOUT_MS),
      );
      // The ordering is the point: whichever fires first decides what the
      // failure looks like, and Postgres cancelling the statement names the
      // query, where Prisma expiring the transaction does not.
      expect(SEARCH_STATEMENT_TIMEOUT_MS).toBeLessThan(
        SEARCH_TRANSACTION_TIMEOUT_MS,
      );
    });

    it('passes its own transaction limits rather than inheriting Prisma’s', async () => {
      await service.search(ORG, { q: 'payroll' });

      expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
        timeout: SEARCH_TRANSACTION_TIMEOUT_MS,
        maxWait: SEARCH_TRANSACTION_MAX_WAIT_MS,
      });
    });

    it('keeps the candidate list at least as large as the limit', async () => {
      await service.search(ORG, { q: 'payroll', limit: MAX_SEARCH_RESULTS });

      const ef = Number(configValue('hnsw.ef_search'));
      expect(ef).toBeGreaterThanOrEqual(MAX_SEARCH_RESULTS);
      expect(ef).toBe(HNSW_EF_SEARCH);
    });
  });

  describe('the limit', () => {
    it('defaults when the caller does not ask', async () => {
      await service.search(ORG, { q: 'payroll' });

      expect(annCall().values).toContain(DEFAULT_SEARCH_LIMIT);
    });

    it('uses the requested limit', async () => {
      await service.search(ORG, { q: 'payroll', limit: 3 });

      expect(annCall().values).toContain(3);
    });
  });

  describe('the response', () => {
    it('reports similarity, not distance', async () => {
      rows = [row({ distance: 0.2824 })];

      const result = await service.search(ORG, { q: 'payroll' });

      expect(result.data[0].score).toBeCloseTo(0.7176, 6);
    });

    it('preserves the ranking the database returned', async () => {
      rows = [
        row({ id: 'a', distance: 0.1 }),
        row({ id: 'b', distance: 0.4 }),
        row({ id: 'c', distance: 0.9 }),
      ];

      const result = await service.search(ORG, { q: 'payroll' });

      expect(result.data.map((h) => h.id)).toEqual(['a', 'b', 'c']);
      expect(result.data[0].score).toBeGreaterThan(result.data[1].score);
      expect(result.data[1].score).toBeGreaterThan(result.data[2].score);
    });

    it('flags a hit whose document has been edited since it was embedded', async () => {
      rows = [row({ contentHash: 'hash-v2', embeddedContentHash: 'hash-v1' })];

      const result = await service.search(ORG, { q: 'payroll' });

      expect(result.data[0].document.stale).toBe(true);
    });

    it('does not flag a hit whose document is current', async () => {
      rows = [row({ contentHash: 'hash-v1', embeddedContentHash: 'hash-v1' })];

      const result = await service.search(ORG, { q: 'payroll' });

      expect(result.data[0].document.stale).toBe(false);
    });

    it('treats a never-embedded document as stale', async () => {
      rows = [row({ contentHash: 'hash-v1', embeddedContentHash: null })];

      const result = await service.search(ORG, { q: 'payroll' });

      expect(result.data[0].document.stale).toBe(true);
    });

    it('links each hit to its source document', async () => {
      const result = await service.search(ORG, { q: 'payroll' });

      expect(result.data[0].document).toEqual({
        id: 'doc-1',
        title: 'Employee Handbook',
        stale: false,
      });
    });

    it('never puts a vector on the wire', async () => {
      rows = [row({ embedding: [0.1, 0.2, 0.3] })];

      const result = await service.search(ORG, { q: 'payroll' });

      expect(JSON.stringify(result)).not.toContain('embedding');
      expect(result.data[0]).not.toHaveProperty('embedding');
    });

    it('returns the list envelope with a null cursor', async () => {
      const result = await service.search(ORG, { q: 'payroll' });

      // Search is a ranked top-K and does not page; the field exists so clients
      // share one envelope with the paginated endpoints.
      expect(result.nextCursor).toBeNull();
    });

    it('drops a row whose distance is not a number', async () => {
      // pgvector answers NaN for cosine distance against a directionless vector.
      // `1 - NaN` is NaN, and JSON.stringify writes that as `null` — against a
      // DTO promising a number. A chunk that cannot be ranked is not a result.
      rows = [
        row({ id: 'good', distance: 0.2 }),
        row({ id: 'unrankable', distance: Number.NaN }),
      ];

      const result = await service.search(ORG, { q: 'payroll' });

      expect(result.data.map((h) => h.id)).toEqual(['good']);
      // `nextCursor` is legitimately null, so the assertion is about the field
      // that must never be.
      expect(JSON.stringify(result)).not.toContain('"score":null');
    });

    it('drops infinities too, not just NaN', async () => {
      rows = [row({ id: 'infinite', distance: Number.POSITIVE_INFINITY })];

      const result = await service.search(ORG, { q: 'payroll' });

      expect(result.data).toHaveLength(0);
    });

    it('returns an empty page when nothing matched', async () => {
      rows = [];

      const result = await service.search(ORG, { q: 'payroll' });

      expect(result).toEqual({ data: [], nextCursor: null });
    });
  });
});
