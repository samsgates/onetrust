import { describe, expect, it } from 'vitest';
import { parseExamples } from '../components/Datasets';

describe('parseExamples', () => {
  it('reads a JSON array or JSON Lines', () => {
    expect(parseExamples('[{"input":"a","expected_output":"b"}]')).toEqual([{ input: 'a', expected_output: 'b', metadata: {} }]);
    expect(parseExamples('{"input":"a"}\n\n{"input":{"q":1},"metadata":{"k":2}}')).toEqual([
      { input: 'a', expected_output: null, metadata: {} }, { input: { q: 1 }, expected_output: null, metadata: { k: 2 } }
    ]);
    expect(parseExamples('  ')).toEqual([]);
  });
  it('names the example that has no input', () => {
    expect(() => parseExamples('{"input":"a"}\n{"output":"x"}')).toThrow(/Example 2/);
  });
});
