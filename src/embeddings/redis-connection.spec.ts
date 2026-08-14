import { redisConnectionOptions } from './redis-connection';

describe('redisConnectionOptions', () => {
  it('parses a plain local URL', () => {
    expect(redisConnectionOptions('redis://localhost:6379')).toMatchObject({
      host: 'localhost',
      port: 6379,
      db: 0,
      username: undefined,
      password: undefined,
    });
  });

  it('defaults the port when the URL omits it', () => {
    expect(redisConnectionOptions('redis://localhost').port).toBe(6379);
  });

  it('reads the database number from the path', () => {
    expect(redisConnectionOptions('redis://localhost:6379/3').db).toBe(3);
  });

  it('carries credentials through', () => {
    const options = redisConnectionOptions('redis://user:secret@host:6380/1');
    expect(options).toMatchObject({
      host: 'host',
      port: 6380,
      username: 'user',
      password: 'secret',
      db: 1,
    });
  });

  /**
   * An empty username would be sent as a real one. Redis instances that use only
   * a password (the common case) reject that, and the failure appears as an auth
   * error rather than as a URL-parsing problem.
   */
  it('omits empty credentials rather than sending empty strings', () => {
    const options = redisConnectionOptions('redis://localhost:6379');
    expect(options.username).toBeUndefined();
    expect(options.password).toBeUndefined();
  });

  it('handles a password-only URL', () => {
    const options = redisConnectionOptions('redis://:justapassword@host:6379');
    expect(options.username).toBeUndefined();
    expect(options.password).toBe('justapassword');
  });

  /** Dropping TLS silently would fail against nearly every managed Redis. */
  it('enables TLS for rediss://', () => {
    expect(redisConnectionOptions('rediss://host:6380')).toHaveProperty('tls');
    expect(redisConnectionOptions('redis://host:6380')).not.toHaveProperty(
      'tls',
    );
  });

  /** Required by BullMQ workers — not a tuning preference. */
  it('always disables the per-request retry limit', () => {
    expect(redisConnectionOptions('redis://localhost:6379')).toMatchObject({
      maxRetriesPerRequest: null,
    });
  });
});
