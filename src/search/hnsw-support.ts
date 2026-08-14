/**
 * The decision half of the startup check that `hnsw.iterative_scan` is real.
 *
 * A pure function for the same reason `assertCanMutateDocument` and
 * `assertInvitationUsable` are: the branching and — here especially — the wording
 * are the valuable part, and both are testable without a database.
 *
 * **Why this check exists at all.** D-71 makes every search set
 * `hnsw.iterative_scan`, without which a tenant filter can starve an HNSW
 * candidate list and return nothing for a tenant whose documents are indexed
 * perfectly well. The trap is that setting it is *never* an error. Postgres
 * accepts any `prefix.name` it does not recognise as a placeholder, so on a
 * pgvector older than 0.8.0 — where this setting does not exist — the call
 * succeeds, returns the value, and does nothing. Permanently, silently, through a
 * completely green test suite.
 *
 * That is the failure this codebase least tolerates: not a crash, but a
 * protection that reports success while doing nothing. `EMBEDDING_PROVIDER`
 * refuses to infer `fake` from a missing key for the same reason, and a
 * placeholder `JWT_SECRET` refuses to boot for the same reason.
 */

/** The pgvector release that introduced `hnsw.iterative_scan`. */
export const MINIMUM_PGVECTOR_VERSION = '0.8.0';

/** The setting the search path depends on. */
export const ITERATIVE_SCAN_SETTING = 'hnsw.iterative_scan';

export interface HnswSupportProbe {
  /**
   * Whether `hnsw.iterative_scan` is a **defined** setting — not merely one that
   * can be assigned. Placeholders never appear in `pg_settings`, which is what
   * makes that the honest question to ask.
   */
  settingDefined: boolean;
  /** `extversion` from `pg_extension`, or null if the extension is absent. */
  extensionVersion: string | null;
}

export function assertIterativeScanSupported(probe: HnswSupportProbe): void {
  if (probe.settingDefined) return;

  const found =
    probe.extensionVersion === null
      ? 'the pgvector extension is not installed on this database'
      : `this database has pgvector ${probe.extensionVersion}`;

  throw new Error(
    [
      `Semantic search requires the "${ITERATIVE_SCAN_SETTING}" setting, and ${found}.`,
      `pgvector ${MINIMUM_PGVECTOR_VERSION} or newer provides it.`,
      '',
      'Refusing to start rather than degrading quietly: without iterative scan,',
      "pgvector applies the tenant filter *after* walking the index's candidate",
      'list, so a search can return nothing at all for an organization whose',
      'documents are indexed and matching. Postgres accepts the setting either',
      'way, so the only symptom would be search that looks broken and tests that',
      'stay green.',
      '',
      `Fix: upgrade pgvector to ${MINIMUM_PGVECTOR_VERSION}+, then`,
      'ALTER EXTENSION vector UPDATE;',
    ].join('\n'),
  );
}
