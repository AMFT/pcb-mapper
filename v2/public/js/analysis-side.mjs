export function normalizeAnalysisSide(value, fallback = 'top') {
  if (value === 'top' || value === 'bottom') return value;
  return fallback === 'bottom' ? 'bottom' : 'top';
}

export function analysisSideForLayer(layer, currentSide = 'top') {
  return layer === 'top' || layer === 'bottom'
    ? layer
    : normalizeAnalysisSide(currentSide);
}

export function recommendationSide(recommendations, imageSide, selectedSide = 'top') {
  return normalizeAnalysisSide(recommendations?.side, normalizeAnalysisSide(imageSide, selectedSide));
}
