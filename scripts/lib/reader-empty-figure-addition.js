'use strict';

// Narrow, zero-request repair for a saved failed Reader draft that received
// official figure pixels but accidentally returned an empty figurePlacements.
const EMPTY_FIGURE_PLACEMENTS_ADDITION_PATH = '/figurePlacements';

function isOfficialOrdinalOneFigureEvidence(payload) {
    return payload?.status === 'failed'
        && Array.isArray(payload.imageEvidence)
        && payload.imageEvidence.some(item => item
            && item.kind === 'figure'
            && item.ordinal === 1
            && item.status === 'ready');
}

function isEmptyFigurePlacementsAddition(draft, replacement) {
    return Boolean(draft
        && Array.isArray(draft.figurePlacements)
        && draft.figurePlacements.length === 0
        && Array.isArray(replacement)
        && replacement.length === 1
        && replacement[0] && typeof replacement[0] === 'object' && !Array.isArray(replacement[0])
        && replacement[0].figureOrdinal === 1);
}

module.exports = {
    EMPTY_FIGURE_PLACEMENTS_ADDITION_PATH,
    isOfficialOrdinalOneFigureEvidence,
    isEmptyFigurePlacementsAddition
};
