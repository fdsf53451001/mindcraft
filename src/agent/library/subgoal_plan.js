// Code-side planning for the Jev executor ("code computes, Jev picks").
// Expands a subgoal (item, count) into gather / craft / smelt steps from recipe data and the current
// inventory, then turns the steps that are executable *right now* into concrete commands with
// predicted outcomes. Jev only chooses among these; anything not executable is never offered (masking).
import * as mc from '../../utils/mcdata.js';

// wood variants are interchangeable for planning: count any log as oak_log, any planks as oak_planks
export function canon(name) {
    if (/_log$/.test(name) && !name.startsWith('stripped_')) return 'oak_log';
    if (/_planks$/.test(name)) return 'oak_planks';
    return name;
}

export function inventoryCounts(bot) {
    const inv = {};
    for (const it of bot.inventory.items()) {
        const k = canon(it.name);
        inv[k] = (inv[k] || 0) + it.count;
    }
    return inv;
}

function hasItem(bot, test) {
    return bot.inventory.items().some(i => test(i.name));
}

function nearestBlock(bot, names, maxDistance = 64) {
    const set = new Set(names);
    const anyLog = names.includes('oak_log');
    const pos = bot.findBlocks({
        matching: b => b && (set.has(b.name) || (anyLog && /_log$/.test(b.name) && !b.name.startsWith('stripped_'))),
        maxDistance, count: 1,
    })[0];
    if (!pos) return null;
    const block = bot.blockAt(pos);
    return { name: block?.name || names[0], pos, dist: Math.round(bot.entity.position.distanceTo(pos)) };
}

function toolFor(bot, blockName) {
    const ids = mc.getBlockHarvestToolIds(blockName);
    if (!ids) return { needed: null, have: true };
    const have = bot.inventory.items().some(i => ids.includes(i.type));
    return { needed: mc.getBlockTool(blockName), have };
}

// Expand the subgoal into ordered steps (dependencies first). Pure planning: nothing is executed.
export function planSubgoal(bot, target, count) {
    const inv = inventoryCounts(bot);
    const steps = [];
    const furnaceNear = !!nearestBlock(bot, ['furnace'], 32);
    let furnacePlanned = furnaceNear || (inv.furnace || 0) > 0;
    let fuelPlanned = !!mc.getSmeltingFuel(bot);
    let tablePlanned = !!nearestBlock(bot, ['crafting_table'], 8) || (inv.crafting_table || 0) > 0;
    const toolsPlanned = new Set();

    const need = (item, n, depth) => {
        item = canon(item);
        if (depth > 10 || n <= 0) return;
        const have = inv[item] || 0;
        if (have >= n) { inv[item] = have - n; return; }
        const missing = n - have;
        inv[item] = 0;

        const smeltInput = mc.getItemSmeltingIngredient(item);
        if (smeltInput) {
            need(smeltInput, missing, depth + 1);
            if (!furnacePlanned) { furnacePlanned = true; need('furnace', 1, depth + 1); }
            if (!fuelPlanned) { fuelPlanned = true; need('coal', Math.ceil(missing / 8), depth + 1); }
            steps.push({ type: 'smelt', input: smeltInput, output: item, count: missing });
            return;
        }
        const recipe = mc.isBaseItemName(item) ? null : mc.getItemCraftingRecipes(item)?.[0];
        if (!recipe) return gather(item, missing, depth);

        const [ingredients, result] = recipe;
        const times = Math.ceil(missing / result.craftedCount);
        // more than 4 ingredient items cannot fit the 2x2 inventory grid -> needs a crafting table
        const needsTable = Object.values(ingredients).reduce((a, b) => a + b, 0) > 4;
        if (needsTable && !tablePlanned && item !== 'crafting_table') { tablePlanned = true; need('crafting_table', 1, depth + 1); }
        for (const [ing, c] of Object.entries(ingredients)) need(ing, c * times, depth + 1);
        const extra = times * result.craftedCount - missing;
        if (extra > 0) inv[item] = (inv[item] || 0) + extra;
        steps.push({ type: 'craft', item, times, produces: times * result.craftedCount });
    };

    const gather = (item, n, depth) => {
        const sources = mc.getItemBlockSources(item).filter(b => !b.includes('infested'));
        if (sources.length === 0) { steps.push({ type: 'unobtainable', item, count: n }); return; }
        const found = nearestBlock(bot, item === 'oak_log' ? ['oak_log'] : sources);
        const block = found?.name || sources.find(s => !s.startsWith('deepslate_')) || sources[0];
        const tool = toolFor(bot, block);
        if (tool.needed && !tool.have && !toolsPlanned.has(tool.needed)) {
            toolsPlanned.add(tool.needed);
            need(tool.needed, 1, depth + 1);
        }
        steps.push({ type: 'gather', item, block, count: n, found, tool: tool.needed, hasTool: tool.have });
    };

    need(target, count, 0);
    return mergeSteps(steps);
}

// the recursion can emit the same gather/craft several times (e.g. planks for the head, then planks
// for sticks); merge them at the first occurrence so one action covers the total
function mergeSteps(steps) {
    const out = [];
    const byKey = new Map();
    for (const st of steps) {
        const key = st.type === 'gather' ? `g:${st.item}` : st.type === 'craft' ? `c:${st.item}` : st.type === 'smelt' ? `s:${st.output}` : null;
        const prev = key && byKey.get(key);
        if (!prev) { if (key) byKey.set(key, st); out.push(st); continue; }
        if (st.type === 'craft') { prev.times += st.times; prev.produces += st.produces; }
        else prev.count += st.count;
    }
    return out;
}

// total outstanding work; must go down as the bot makes progress
export function remainingWork(steps) {
    return steps.reduce((s, st) => s + (st.type === 'craft' ? st.times : st.count || 0), 0);
}

function plankVariant(bot) {
    const log = bot.inventory.items().find(i => /_log$/.test(i.name) && !i.name.startsWith('stripped_'));
    return log ? log.name.replace(/_log$/, '_planks') : 'oak_planks';
}

function canCraftNow(bot, item) {
    const id = mc.getItemId(item);
    if (id == null || !bot.recipesFor) return false;
    const near = nearestBlock(bot, ['crafting_table'], 8);
    const table = near ? bot.blockAt(near.pos) : null;
    const tableUsable = table || hasItem(bot, n => n === 'crafting_table'); // craftRecipe places one from inventory
    return bot.recipesFor(id, null, 1, tableUsable ? (table || true) : null).length > 0;
}

// Steps that can run now, as Jev options: { key, command, description(object), step }
export function executableOptions(bot, steps, max = 8) {
    const opts = [];
    const seen = new Set();
    const goalLeft = (st) => `${st.count} more needed for the subgoal`;
    for (const st of steps) {
        if (opts.length >= max) break;
        if (st.type === 'gather') {
            if (st.tool && !st.hasTool) continue; // masked: tool must be crafted first
            const key = `${st.found ? 'collect' : 'find'}_${st.block}`;
            if (seen.has(key)) continue;
            seen.add(key);
            if (st.found) {
                const n = Math.min(st.count, 16);
                opts.push({ key, step: st, command: `!collectBlocks("${st.block}", ${n})`, description: {
                    does: `collect ${n} ${st.block}`,
                    predicted: `nearest ${st.block} is ${st.found.dist} blocks away; gives ${st.item}; ${goalLeft(st)}` + (st.tool ? `; ${st.tool} in inventory` : ''),
                } });
            } else {
                opts.push({ key, step: st, command: `!searchForBlock("${st.block}", 128)`, description: {
                    does: `explore to find ${st.block}`,
                    predicted: `no ${st.block} within 64 blocks; walks to the nearest one within 128 if any`,
                } });
            }
        }
        else if (st.type === 'craft') {
            const item = st.item === 'oak_planks' ? plankVariant(bot) : st.item;
            const key = `craft_${item}`;
            if (seen.has(key) || !canCraftNow(bot, item)) continue;
            seen.add(key);
            opts.push({ key, step: st, command: `!craftRecipe("${item}", ${st.times})`, description: {
                does: `craft ${item} ${st.times} time(s)`,
                predicted: `ingredients are in inventory; produces about ${st.produces} ${item}`,
            } });
        }
        else if (st.type === 'smelt') {
            const have = inventoryCounts(bot)[st.input] || 0;
            const furnace = nearestBlock(bot, ['furnace'], 32) || hasItem(bot, n => n === 'furnace');
            const fuel = mc.getSmeltingFuel(bot);
            const key = `smelt_${st.input}`;
            if (seen.has(key) || have < 1 || !furnace || !fuel) continue;
            seen.add(key);
            const n = Math.min(have, st.count);
            opts.push({ key, step: st, command: `!smeltItem("${st.input}", ${n})`, description: {
                does: `smelt ${n} ${st.input} into ${st.output}`,
                predicted: `furnace available, fuel: ${fuel.name}; takes about ${n * 10} seconds; the bot process restarts afterwards`,
            } });
        }
    }
    return opts;
}

export function describePlan(steps) {
    return steps.map(st => st.type === 'gather' ? `gather ${st.count} ${st.item} from ${st.block}${st.found ? ` (${st.found.dist}m)` : ' (none nearby)'}${st.tool && !st.hasTool ? ` [needs ${st.tool}]` : ''}`
        : st.type === 'craft' ? `craft ${st.item} x${st.times}`
        : st.type === 'smelt' ? `smelt ${st.count} ${st.input} -> ${st.output}`
        : `cannot obtain ${st.count} ${st.item} by gathering/crafting`).join('; ');
}
