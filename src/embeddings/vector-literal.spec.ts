import { toVectorLiteral } from './vector-literal';

/**
 * The expected strings here are written out literally rather than built from the
 * implementation. A test that computes its expectation the same way the code does
 * passes for any format, including a wrong one — and this format is a contract
 * with Postgres, not with us.
 */
describe('toVectorLiteral', () => {
  it('renders pgvector bracket-and-comma format with no spaces', () => {
    expect(toVectorLiteral([0.1, 0.2, 0.3])).toBe('[0.1,0.2,0.3]');
  });

  it('renders a single-element vector', () => {
    expect(toVectorLiteral([1])).toBe('[1]');
  });

  it('renders an empty vector as empty brackets', () => {
    expect(toVectorLiteral([])).toBe('[]');
  });

  it('keeps the sign on negative components', () => {
    expect(toVectorLiteral([-0.5, 0.5])).toBe('[-0.5,0.5]');
  });

  it('renders exponent notation the way Number#toString does', () => {
    // Small magnitudes are exactly what a 768-dimension unit vector is full of,
    // and pgvector accepts the exponent form. Pinned so a future "let's format
    // these to fixed decimals" change has to argue with a test.
    expect(toVectorLiteral([1e-7])).toBe('[1e-7]');
  });

  it('preserves component order', () => {
    expect(toVectorLiteral([3, 1, 2])).toBe('[3,1,2]');
  });
});
