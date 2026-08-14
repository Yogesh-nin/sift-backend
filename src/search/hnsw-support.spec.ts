import {
  ITERATIVE_SCAN_SETTING,
  MINIMUM_PGVECTOR_VERSION,
  assertIterativeScanSupported,
} from './hnsw-support';

describe('assertIterativeScanSupported', () => {
  it('accepts a database where the setting is defined', () => {
    expect(() =>
      assertIterativeScanSupported({
        settingDefined: true,
        extensionVersion: '0.8.6',
      }),
    ).not.toThrow();
  });

  it('rejects a database where the setting does not exist', () => {
    expect(() =>
      assertIterativeScanSupported({
        settingDefined: false,
        extensionVersion: '0.7.4',
      }),
    ).toThrow();
  });

  it('rejects on the setting alone, not on a version comparison', () => {
    // The check is a capability probe rather than a version check, so a version
    // that *looks* new enough still fails if the setting isn't actually there.
    // Version strings are for the error message, never for the decision.
    expect(() =>
      assertIterativeScanSupported({
        settingDefined: false,
        extensionVersion: '9.9.9',
      }),
    ).toThrow();

    expect(() =>
      assertIterativeScanSupported({
        settingDefined: true,
        extensionVersion: '0.1.0',
      }),
    ).not.toThrow();
  });

  describe('the message', () => {
    const messageFor = (probe: {
      settingDefined: boolean;
      extensionVersion: string | null;
    }) => {
      try {
        assertIterativeScanSupported(probe);
      } catch (error) {
        return (error as Error).message;
      }
      throw new Error('expected it to throw');
    };

    it('names the setting, the version found, and the version needed', () => {
      // Whoever reads this is looking at a process that refused to start, quite
      // possibly mid-deploy. Everything needed to act on it has to be in the text.
      const message = messageFor({
        settingDefined: false,
        extensionVersion: '0.7.4',
      });

      expect(message).toContain(ITERATIVE_SCAN_SETTING);
      expect(message).toContain('0.7.4');
      expect(message).toContain(MINIMUM_PGVECTOR_VERSION);
      expect(message).toContain('ALTER EXTENSION vector UPDATE');
    });

    it('says what would silently go wrong, not just what is missing', () => {
      const message = messageFor({
        settingDefined: false,
        extensionVersion: '0.7.4',
      });

      // The reason this is a boot failure rather than a warning is the whole
      // argument, so the message has to carry it.
      expect(message).toMatch(/return nothing/i);
    });

    it('distinguishes an old extension from an absent one', () => {
      const message = messageFor({
        settingDefined: false,
        extensionVersion: null,
      });

      expect(message).toMatch(/not installed/i);
      expect(message).not.toContain('undefined');
      expect(message).not.toContain('null');
    });
  });
});
