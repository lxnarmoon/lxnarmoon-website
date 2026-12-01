// What the Add Tower page edits. Order matches the tower files in data/towers/.
// Only the name and the difficulty are required.
window.ADMIN = {
    list: 'towers',
    addLabel: 'Add tower',
    fields: [
        { key: 'name', type: 'text', required: true, max: 100 },
        { key: 'acronym', type: 'text', max: 30 },
        { key: 'diffRating', type: 'difficulty', required: true, message: 'Use a number like 7.69.' },
        { key: 'enjoyment', type: 'decimal', min: 0, max: 10, places: 2, message: 'Use a number from 0 to 10 (up to 2 decimals).' },
        { key: 'game', type: 'text', max: 30 },
        { key: 'gameLink', type: 'httpurl', max: 300 },
        { key: 'sclp', type: 'text', max: 100 },
        { key: 'rating', type: 'difficulty', message: 'Use a number like 8.69.' },
        { key: 'completionSeconds', type: 'duration' },
        { key: 'completionDate', type: 'date' },
        { key: 'video', type: 'youtube' },
        { key: 'comments', type: 'text', max: 2000 }
    ],
    fallbackFile: () => 'tower',
    summary: () => ''
};
