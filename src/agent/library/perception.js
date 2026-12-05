// Pre-digested perception for the LLM: instead of a flat list of block names, give it a
// small top-down map and "what is where" with direction + distance, computed in code.
// Only uses bot.blockAt / bot.findBlocks / bot.entity so it can be tested with a mock bot.

const isEmpty = (b) => !b || b.boundingBox === 'empty';
const isLiquid = (b) => b && (b.name === 'water' || b.name === 'lava' || b.name === 'bubble_column');

export function compassDirection(dx, dz) {
    // minecraft: -z is north, +x is east
    if (Math.abs(dx) < 1 && Math.abs(dz) < 1) return 'here';
    const angle = Math.atan2(dx, -dz) * 180 / Math.PI; // 0 = north, 90 = east
    const names = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'];
    return names[((Math.round(angle / 45) % 8) + 8) % 8];
}

function describe(bot, pos) {
    const me = bot.entity.position;
    const dx = pos.x + 0.5 - me.x, dz = pos.z + 0.5 - me.z, dy = Math.round(pos.y - Math.floor(me.y));
    const dist = Math.round(Math.sqrt(dx * dx + dz * dz));
    const vert = dy > 0 ? `, ${dy} up` : dy < 0 ? `, ${-dy} down` : '';
    if (dist === 0)
        return `${dy > 0 ? `${dy} directly above` : dy < 0 ? `${-dy} directly below` : 'right here'} you at (${pos.x}, ${pos.y}, ${pos.z})`;
    return `${dist} blocks ${compassDirection(dx, dz)}${vert} at (${pos.x}, ${pos.y}, ${pos.z})`;
}

// categories the model usually needs; first match per category is reported
const RESOURCE_CATEGORIES = [
    ['wood', (n) => n.endsWith('_log') || n.endsWith('_stem')],
    ['stone', (n) => n === 'stone' || n === 'cobblestone' || n === 'deepslate' || n === 'cobbled_deepslate'],
    ['coal', (n) => n.includes('coal_ore')],
    ['iron', (n) => n.includes('iron_ore')],
    ['diamond', (n) => n.includes('diamond_ore')],
    ['water', (n) => n === 'water'],
    ['lava', (n) => n === 'lava'],
    ['bed', (n) => n.endsWith('_bed')],
    ['chest', (n) => n === 'chest' || n === 'barrel'],
    ['crafting_table', (n) => n === 'crafting_table'],
    ['furnace', (n) => n === 'furnace' || n === 'blast_furnace' || n === 'smoker'],
    ['crops', (n) => ['wheat', 'carrots', 'potatoes', 'beetroots'].includes(n)],
];

export function getKeyResources(bot, distance = 32) {
    const found = {};
    for (const [category, test] of RESOURCE_CATEGORIES) {
        const positions = bot.findBlocks({
            matching: (block) => block && test(block.name),
            maxDistance: distance,
            count: 1,
        });
        if (positions.length > 0) {
            const block = bot.blockAt(positions[0]);
            found[category] = { name: block?.name || category, pos: positions[0] };
        }
    }
    return found;
}

export function formatKeyResources(bot, resources) {
    const lines = Object.entries(resources).map(([cat, { name, pos }]) =>
        `- ${cat}${name !== cat ? ` (${name})` : ''}: ${describe(bot, pos)}`);
    return lines.length ? 'KEY_RESOURCES (nearest within 32)\n' + lines.join('\n') : 'KEY_RESOURCES: none within 32 blocks';
}

// One character per column around the bot, north at the top.
//  @ you   . walkable floor   ^ step up 1   v step down 1   # wall (blocked)
//  _ drop/hole (2+ down)   ~ water   L lava   T tree   C chest   B bed   + crafting table   F furnace
export function getTopDownMap(bot, radius = 5) {
    const me = bot.entity.position.floored ? bot.entity.position.floored() : bot.entity.position;
    const at = (dx, dy, dz) => bot.blockAt(me.offset(dx, dy, dz));
    const rows = [];
    for (let dz = -radius; dz <= radius; dz++) {
        let row = '';
        for (let dx = -radius; dx <= radius; dx++) {
            if (dx === 0 && dz === 0) { row += '@'; continue; }
            const feet = at(dx, 0, dz), head = at(dx, 1, dz), below = at(dx, -1, dz);
            const special = [feet, below, head].find(b => b && (
                b.name.endsWith('_log') || b.name === 'chest' || b.name.endsWith('_bed') ||
                b.name === 'crafting_table' || b.name === 'furnace'));
            if (special) {
                const n = special.name;
                row += n.endsWith('_log') ? 'T' : n === 'chest' ? 'C' : n.endsWith('_bed') ? 'B' : n === 'crafting_table' ? '+' : 'F';
            }
            else if (feet?.name === 'lava' || below?.name === 'lava') row += 'L';
            else if (isLiquid(feet) || isLiquid(below)) row += '~';
            else if (isEmpty(feet) && isEmpty(head)) {
                if (!isEmpty(below)) row += '.';
                else if (!isEmpty(at(dx, -2, dz))) row += 'v';
                else row += '_';
            }
            else if (!isEmpty(feet) && isEmpty(head) && isEmpty(at(dx, 2, dz))) row += '^';
            else row += '#';
        }
        rows.push(row);
    }
    return 'MAP (top-down, north up, 1 char = 1 block; @ you . floor ^ up1 v down1 _ drop # wall ~ water L lava T tree C chest B bed + table F furnace)\n' + rows.join('\n');
}
