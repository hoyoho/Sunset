'use strict';

function normalizeComparableTitle(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

function stringBigrams(text) {
  const grams = new Map();
  for (let index = 0; index < text.length - 1; index += 1) {
    const gram = text.slice(index, index + 2);
    grams.set(gram, (grams.get(gram) || 0) + 1);
  }
  return grams;
}

function diceCoefficient(leftGrams, rightGrams) {
  if (!leftGrams || !rightGrams) return 0;
  let overlap = 0;
  let total = 0;

  for (const [gram, count] of leftGrams) {
    total += count;
    overlap += Math.min(count, rightGrams.get(gram) || 0);
  }
  for (const count of rightGrams.values()) total += count;

  return total === 0 ? 0 : (2 * overlap) / total;
}

function titleSimilarity(leftTitle, rightTitle) {
  const left = normalizeComparableTitle(leftTitle);
  const right = normalizeComparableTitle(rightTitle);
  if (!left || !right) return 0;
  if (left === right) return 1;
  if (left.length < 2 || right.length < 2) return 0;
  return diceCoefficient(stringBigrams(left), stringBigrams(right));
}

module.exports = {
  normalizeComparableTitle,
  stringBigrams,
  diceCoefficient,
  titleSimilarity,
};
