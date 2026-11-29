import { expect, it } from 'vitest';
import { nextVersion, parse } from './release.mjs';

it('keeps automated 3.x releases on the current major and holds incompatible public API changes', () => {
  const section = (category) => parse(`## Unreleased\n\n### ${category}\n\n- Example change\n`).sections[0];
  expect(nextVersion('3.8.0', section('Added'))).toBe('3.9.0');
  expect(nextVersion('3.8.0', section('Fixed'))).toBe('3.8.1');
  expect(nextVersion('3.8.0', section('Internal'))).toBeNull();
  expect(() => nextVersion('3.8.0', section('Breaking'))).toThrow('separate major-release decision');
});
