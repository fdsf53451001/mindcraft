// Keeps the bot from breaking player builds.
// In the first live run the executor sent the bot to collect the "nearest dark_oak_log", which was part
// of the player's house. Two guards:
//  1. Protected zones: no block within PROTECT_RADIUS of a remembered bed / chest / crafting table /
//     furnace / named place may be broken by pathfinding or collecting. Implemented by patching
//     pathfinder's Movements.safeToBreak, which every movement and collectBlock in mindcraft goes through.
//  2. isNaturalLog(): logs count as a tree only with leaves close by (house walls have none).
import pf from 'mineflayer-pathfinder';

export const PROTECT_RADIUS = 10;

// bot.protectedZones() is installed by the agent and returns [[x, y, z], [x, y, z, radius], ...]
// (remembered places use PROTECT_RADIUS; settings.protected_areas entries can give their own radius)
export function isProtected(bot, pos) {
    if (!bot?.protectedZones || !pos) return false;
    for (const p of bot.protectedZones()) {
        if (!Array.isArray(p) || p.length < 3) continue;
        const r = p[3] ?? PROTECT_RADIUS;
        const dx = p[0] - pos.x, dy = p[1] - pos.y, dz = p[2] - pos.z;
        if (dx * dx + dy * dy + dz * dz <= r * r) return true;
    }
    return false;
}

export function isNaturalLog(bot, block) {
    if (!block?.position || !/_log$|_stem$/.test(block.name)) return true; // only applies to logs
    for (let dx = -3; dx <= 3; dx++)
        for (let dy = -1; dy <= 4; dy++)
            for (let dz = -3; dz <= 3; dz++) {
                const n = bot.blockAt(block.position.offset(dx, dy, dz))?.name || '';
                if (n.endsWith('_leaves') || n === 'nether_wart_block' || n === 'warped_wart_block') return true;
            }
    return false;
}

let installed = false;
export function installProtection() {
    if (installed) return;
    installed = true;
    const original = pf.Movements.prototype.safeToBreak;
    pf.Movements.prototype.safeToBreak = function (block) {
        if (block?.position && isProtected(this.bot, block.position)) return false;
        return original.call(this, block);
    };
}
