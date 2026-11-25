// What the Add Level page edits. Order matches the level files (see data/cognition.json).
window.ADMIN = {
    list: 'edl',
    addLabel: 'Add level',
    fields: [
        { key: 'name', type: 'text', required: true, max: 100 },
        { key: 'creator', type: 'text', required: true, max: 100 },
        { key: 'id', type: 'whole', required: true, min: 1, max: 2147483647 },
        { key: 'diffRating', type: 'difficulty', required: true, message: 'Use a number like 14.15.' },
        { key: 'video', type: 'youtube' },
        { key: 'comments', type: 'text', max: 2000 },
        { key: 'gameplay', type: 'whole', required: true, min: 0, max: 100 },
        { key: 'deco', type: 'whole', required: true, min: 0, max: 100 },
        { key: 'song', type: 'whole', required: true, min: 0, max: 100 },
        { key: 'attempts', type: 'whole', min: 0, max: 1000000000 },
        { key: 'worstFail', type: 'decimal', min: 0, max: 100, message: 'Use a percentage from 0 to 100.' }
    ],
    fallbackFile: level => (level.id ? `level_${level.id}` : ''),
    summary: level => {
        const score = typeof calculateScore === 'function' ? calculateScore(level) : null;
        return score ? `Overall score: ${score.total}/100 (${score.grade})` : 'Overall score: enter all three scores.';
    }
};
