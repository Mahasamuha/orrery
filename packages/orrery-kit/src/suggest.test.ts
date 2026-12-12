import { describe, expect, it } from 'vitest';
import { closestMatch, editDistance } from './suggest.js';

describe('editDistance', () => {
  it.each([
    ['', '', 0],
    ['abc', 'abc', 0],
    ['abc', '', 3],
    ['abc', 'abd', 1],
    ['abc', 'ab', 1],
    ['abc', 'abcd', 1],
    ['ab', 'ba', 1],
    ['ca', 'abc', 3],
    ['kitten', 'sitting', 3],
  ])('%j vs %j is %i', (a, b, expected) => {
    expect(editDistance(a, b)).toBe(expected);
  });
});

describe('closestMatch', () => {
  it('suggests a candidate within two edits', () => {
    expect(closestMatch('VIKUNJA_UEL', ['VIKUNJA_URL', 'TOKEN'])).toBe('VIKUNJA_URL');
    expect(closestMatch('VIKUNJA_RUL', ['VIKUNJA_URL'])).toBe('VIKUNJA_URL');
  });

  it('is case-insensitive and returns the candidate as written', () => {
    expect(closestMatch('vikunja_url', ['VIKUNJA_URL'])).toBe('VIKUNJA_URL');
  });

  it('prefers the nearest, then the first', () => {
    expect(closestMatch('ABCD', ['ABXX', 'ABCX'])).toBe('ABCX');
    expect(closestMatch('ABCD', ['ABCX', 'ABCY'])).toBe('ABCX');
  });

  it('returns undefined when nothing is close, or the input is itself a candidate', () => {
    expect(closestMatch('SOMETHING_ELSE', ['VIKUNJA_URL'])).toBeUndefined();
    expect(closestMatch('PORT', ['PORT'])).toBeUndefined();
    expect(closestMatch('X', [])).toBeUndefined();
  });
});
