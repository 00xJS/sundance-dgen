/**
 * Pure functions: parsing, formatting and rendering.
 *
 * Nothing in this file touches the DOM, the network, or the clock unless a
 * value is passed in — which is what makes it testable. See test/parse.test.js.
 */

import { eventConfig, constants, eventTypeAliases, bonusPatterns, CPM } from './config.js';
import { cpOverrides } from './cpOverrides.js';

/**
 * Fold a Pokémon name to a comparable key.
 *
 * Sources punctuate inconsistently — "Ho-Oh" / "Ho Oh", "Exeggutor (Alolan)" /
 * "Exeggutor Alola", "Mr. Mime" / "Mr_mime", "Farfetch'd" / "Farfetchd" — so
 * apostrophes are dropped and every other separator collapses to one space.
 * Accents are folded too, so "Flabébé" and "Flabebe" are the same key.
 */
export function normalizeName(name) {
    return String(name)
        .normalize("NFD")
        .replace(/\p{M}/gu, "")                 // Flabébé -> Flabebe
        .toLowerCase()
        .replace(/['’]/g, "")
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
}

export function getDaySuffix(day) {
    if (day >= 11 && day <= 13) return "th";
    switch (day % 10) {
        case 1: return "st";
        case 2: return "nd";
        case 3: return "rd";
        default: return "th";
    }
}

/**
 * "2026-08-15" -> "August 15th". Returns null for a date in the past, which is
 * how callers detect a schedule row that has already happened.
 */
export function formatDate(inputDate, today = new Date()) {
    const midnight = new Date(today);
    midnight.setHours(0, 0, 0, 0);
    const date = new Date(inputDate + "T00:00:00");
    if (isNaN(date.getTime()) || date < midnight) return null;
    const day = date.getDate();
    return date
        .toLocaleDateString("en-US", { month: "long", day: "numeric" })
        .replace(String(day), `${day}${getDaySuffix(day)}`);
}

/** Pull `{ name, details, date }` rows out of a pasted markdown table. */
export function parseBulkTable(text) {
    const events = [];
    for (const line of String(text).trim().split("\n")) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("|")) continue;
        if (/^\|[-\s|:]+\|$/.test(trimmed)) continue;               // separator row
        const cols = trimmed.split("|").map(c => c.trim()).filter((_, i, a) => i > 0 && i < a.length - 1);
        if (cols.length < 3) continue;
        if (/event name/i.test(cols[0])) continue;                  // header row
        const [rawName, details, date] = cols;
        const name = rawName.replace(/\*\*/g, "").replace(/^[^\w]+/, "").trim();
        if (name && details && date) events.push({ name, details, date });
    }
    return events;
}

export function mapEventTypeFromName(name) {
    const n = String(name).toLowerCase();
    for (const [fragment, type] of eventTypeAliases) {
        if (n.includes(fragment)) return type;
    }
    return null;
}

/**
 * Separate the Pokémon from the event type in a schedule row's name.
 *
 * Only en/em dashes, or a hyphen surrounded by whitespace, count as separators.
 * A bare hyphen belongs to the Pokémon — Ho-Oh, Porygon-Z, Jangmo-o — and
 * splitting on it produced names like "Oh Raid Hour".
 */
export function extractPokemonFromEvent(name) {
    const dashMatch = String(name).match(/(?:[–—]|\s-\s)\s*(.+)$/);
    if (dashMatch) return dashMatch[1].trim();

    const typePatterns = [
        "Community Day Classic", "Community Day", "Hatch Day",
        "Raid Day", "Raid Hour", "Spotlight Hour", "Research Day", "Max Battle Day", "Max Battles"
    ];
    for (const pattern of typePatterns) {
        const idx = name.toLowerCase().indexOf(pattern.toLowerCase());
        if (idx > 0) return name.substring(0, idx).replace(/^Replay:\s*/i, "").trim();
    }
    return "";
}

/**
 * Split a featured-Pokémon string into individual names.
 *
 * Events regularly feature several: "Articuno, Zapdos & Moltres Raid Hour",
 * "Magby and Smoochum Hatch Day". Used only for CP and artwork lookups — the
 * title keeps the original wording, so a themed name that isn't really a list
 * ("Fire and Ice Hatch Day") still reads correctly, it just resolves nothing.
 */
export function splitPokemonNames(text) {
    if (!text) return [];
    return String(text)
        .split(/\s*(?:,|&|\band\b|\bor\b)\s*/i)
        .map(part => part.trim())
        .filter(Boolean);
}

/**
 * "August 15" -> "2026-08-15".
 *
 * An explicit year in the text always wins: "July 4, 2026" means 2026, even
 * when that date has already passed (the caller then reports it as past, which
 * is honest — silently moving it to 2027 was not).
 *
 * Only when no year is written is one implied: the current year, rolling
 * forward if that month has already been and gone, so a January schedule
 * pasted in December lands next January rather than being rejected.
 */
export function parseDateString(dateStr, now = new Date()) {
    const monthMap = {
        jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3,
        apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7,
        aug: 8, august: 8, sep: 9, september: 9, oct: 10, october: 10,
        nov: 11, november: 11, dec: 12, december: 12
    };
    const text = String(dateStr);
    const match = text.match(/([A-Za-z]+)\s+(\d+)/);
    if (!match) return null;
    const month = monthMap[match[1].toLowerCase()];
    const day = parseInt(match[2], 10);
    if (!month || !day) return null;

    // A 4-digit number anywhere in the cell is the year. Guard against reading
    // the day itself by requiring 4 digits — "July 4" has no year, "July 4-6,
    // 2026" does. Ranges collapse to the first day.
    const explicitYear = text.match(/\b(20\d{2})\b/);
    const year = explicitYear
        ? parseInt(explicitYear[1], 10)
        : now.getFullYear() + (month < now.getMonth() + 1 ? 1 : 0);

    return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Keyword-match the details column against the bonuses this event type allows. */
export function extractBonusesFromDetails(eventType, details) {
    const config = eventConfig[eventType];
    if (!config || !config.bonuses.length) return [];
    const found = [];
    for (const { re, bonus } of bonusPatterns) {
        if (!re.test(details)) continue;
        const candidates = Array.isArray(bonus) ? bonus : [bonus];
        const matched = candidates.find(b => config.bonuses.includes(b) && !found.includes(b));
        if (!matched) continue;
        found.push(matched);
        if (found.length >= config.maxBonuses) break;
    }
    return found;
}

export function extractAttackFromDetails(details) {
    const match = String(details).match(/(?:gets|learns)\s+([A-Z][A-Za-z\s]+?)(?:[,.]|$)/);
    return match ? match[1].trim() : "";
}

export function isShinyInDetails(details) {
    return /shiny/i.test(String(details));
}

/**
 * A manually pinned CP, or null when the derived value should be used.
 * Normally null — see cpOverrides.js for when an entry is justified.
 */
export function lookupCPOverride(pokemonName) {
    const target = normalizeName(pokemonName);
    const key = Object.keys(cpOverrides).find(k => normalizeName(k) === target);
    return key ? cpOverrides[key] : null;
}

/**
 * Forms that represent the Pokémon you actually catch, best first.
 *
 * "Normal" covers almost everything. "Hero" exists for Zacian and Zamazenta,
 * which have no Normal form — raids give Hero of Many Battles, while their
 * Crowned forms need an item and are not catchable.
 */
export const CATCHABLE_FORMS = ["Normal", "Hero"];

/**
 * Regional form names that sources spell differently. Each entry is indexed
 * under every spelling, so "Exeggutor (Alolan)" and "Exeggutor Alola" both hit.
 */
const FORM_SPELLINGS = {
    alola: ["alola", "alolan"],
    alolan: ["alola", "alolan"],
    galar: ["galar", "galarian"],
    galarian: ["galar", "galarian"],
    hisui: ["hisui", "hisuian"],
    hisuian: ["hisui", "hisuian"],
    paldea: ["paldea", "paldean"],
    paldean: ["paldea", "paldean"]
};

/**
 * Index base stats for lookup by bare name *and* by name + form.
 *
 * Two problems this solves:
 *
 * 1. Several forms share one name, and the list order cannot be trusted to put
 *    the catchable one first — Galarian Articuno has preceded Normal Articuno,
 *    Crowned Sword Zacian has preceded Hero. "First match wins" then returns
 *    the wrong variant's stats and a visibly wrong catch CP, so the bare name
 *    resolves via CATCHABLE_FORMS.
 *
 * 2. Form-qualified names ("Deoxys Attack", "Giratina (Origin)") have no entry
 *    of their own — they are stored as name + form. Registering a combined
 *    key makes them resolvable without hardcoding their CP anywhere.
 *
 * @param entries [{ name, atk, def, sta, form? }]
 */
export function indexBaseStats(entries) {
    const index = new Map();
    const rank = new Map();

    // Lower is better; anything unrecognised sorts last but still beats nothing.
    const rankOf = form => {
        if (form === undefined) return 0;
        const i = CATCHABLE_FORMS.indexOf(form);
        return i === -1 ? CATCHABLE_FORMS.length : i;
    };

    for (const entry of entries) {
        if (!entry?.name) continue;

        const stats = {
            base_attack: entry.atk,
            base_defense: entry.def,
            base_stamina: entry.sta
        };

        // Bare name — contested between forms, so the best-ranked one wins.
        const bare = normalizeName(entry.name);
        const score = rankOf(entry.form);
        if (!index.has(bare) || rank.get(bare) > score) {
            index.set(bare, stats);
            rank.set(bare, score);
        }

        // Form-qualified keys — unambiguous, first writer wins.
        if (entry.form === undefined) continue;
        const form = normalizeName(entry.form);
        for (const spelling of FORM_SPELLINGS[form] ?? [form]) {
            const key = `${bare} ${spelling}`;
            if (!index.has(key)) index.set(key, stats);
        }
    }
    return index;
}

// ------------------------------------------------- upstream data shapes ----
//
// The two functions below turn the upstream files into the trimmed shapes kept
// in data/. They live here, not in the refresh script, because the page's live
// fallback has to read the very same upstream files — one implementation means
// the snapshot and the fallback cannot disagree about what a form is called.

/**
 * A form's short name from its game-master enum: "DEOXYS_ATTACK" -> "Attack",
 * "ZACIAN_CROWNED_SWORD" -> "Crowned_sword", "MR_MIME_GALARIAN" -> "Galarian".
 *
 * The enum is the species name plus the form, but the species part is spelled
 * inconsistently — MR_MIME keeps its separator, GREATTUSK and FARFETCHD do
 * not — so the prefix is matched with underscores ignored.
 */
export function formFromProto(proto, speciesName) {
    const prefix = String(speciesName)
        .normalize("NFD")
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, "");
    const text = String(proto ?? "");

    let i = 0;
    for (let j = 0; j < prefix.length; i++) {
        if (i >= text.length) return null;
        if (text[i] === "_") continue;
        if (text[i] !== prefix[j]) return null;
        j++;
    }
    if (text[i] !== "_" || i + 1 >= text.length) return null;
    const rest = text.slice(i + 1);
    return rest[0] + rest.slice(1).toLowerCase();
}

/**
 * Reduce a WatWowMap masterfile (master-latest-everything.json) to the entries
 * indexBaseStats expects: [{ dex, name, form, atk, def, sta }], one per form.
 *
 * Every form is kept, not just the base one. Form-qualified names like
 * "Deoxys Attack" and "Giratina (Origin)" have no entry of their own — they
 * are name + form — so dropping the alternates would make them unresolvable
 * and their CP line would silently come out blank.
 *
 * A form without stats of its own inherits the species' stats — those are the
 * game's own answer to "what is a plain Zygarde / Wishiwashi / Aegislash", and
 * they are not always the first form listed (Zygarde lists 10% first, but its
 * species stats are the 50% Forme you actually receive). So forms that inherit
 * are listed first, the default form leading, then the rest alphabetically:
 * a bare name with no CATCHABLE_FORMS match resolves to the species' stats, and
 * the committed snapshot diffs cleanly from week to week.
 */
export function statsFromMasterfile(masterfile) {
    const out = [];
    for (const species of Object.values(masterfile?.pokemon ?? {})) {
        const name = species?.name;
        const base = species?.stats;
        if (!name) continue;

        const forms = [];
        const seen = new Set();
        for (const form of Object.values(species.forms ?? {})) {
            if (!form?.proto || form.proto === "FORM_UNSET") continue;
            const label = formFromProto(form.proto, name)
                ?? String(form.name ?? "").trim().replace(/\s+/g, "_");
            const stats = form.stats ?? base;
            if (!label || seen.has(label) || !(stats?.attack > 0)) continue;
            seen.add(label);
            forms.push({
                inherits: !form.stats,
                isDefault: form.form === species.defaultFormId,
                entry: {
                    dex: species.pokedexId, name, form: label,
                    atk: stats.attack, def: stats.defense, sta: stats.stamina
                }
            });
        }

        if (!forms.length) {
            // No form list at all — keep the species itself rather than lose it.
            if (base?.attack > 0) {
                out.push({ dex: species.pokedexId, name, form: "Normal", atk: base.attack, def: base.defense, sta: base.stamina });
            }
            continue;
        }
        forms.sort((a, b) =>
            (b.inherits - a.inherits) || (b.isDefault - a.isDefault) || (a.entry.form < b.entry.form ? -1 : a.entry.form > b.entry.form ? 1 : 0));
        out.push(...forms.map(f => f.entry));
    }
    return out;
}

/**
 * Species whose shiny is released, from the community shiny checklist sheet.
 *
 * Each row is one sprite: `pid` is "pm<dex>" plus optional form / costume
 * suffixes ("pm487.fORIGIN", "pm25.cFEB_2019"), and `debut` is the day that
 * shiny first became available. Three kinds of row are skipped:
 *   - no debut                  — the shiny exists in the files but is unreleased
 *   - a debut that is not a date — the sheet strikes retired rows out as "~…~"
 *   - a debut after `today`     — announced, not yet catchable
 *
 * The result is per species, any form — the same granularity the page asks at.
 *
 * @param rows     the sheet as [{ pid, debut, … }]
 * @param dexNames Map of dex number -> display name
 * @param today    "YYYY-MM-DD"; rows debuting after it are not released yet
 * @returns { names: sorted display names, latestDebut: newest counted debut or null }
 */
export function shinyNamesFromSheet(rows, dexNames, today) {
    const names = new Set();
    let latestDebut = null;

    for (const row of Array.isArray(rows) ? rows : []) {
        const debut = String(row?.debut ?? "").trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(debut) || debut > today) continue;
        const dex = /^pm(\d+)(?:\.|$)/.exec(String(row?.pid ?? "").trim())?.[1];
        const name = dex && dexNames.get(Number(dex));
        if (!name) continue;
        names.add(name);
        if (!latestDebut || debut > latestDebut) latestDebut = debut;
    }
    return { names: [...names].sort(), latestDebut };
}

/**
 * The shiny sheet keeps its data in a tab named for the year ("pm2026"), so a
 * fixed URL stops working when the maintainer starts the next year's tab — and
 * asking only for the current year's fails every January until they do.
 */
const SHINY_SHEET = "https://opensheet.elk.sh/1l1CXHdge8_2F2ifjMY71f23DJ_98Ei2QNZ9rPdBd8jQ";

export function shinySheetUrl(year) {
    return `${SHINY_SHEET}/%27pm${year}%27`;
}

/**
 * Fetch the shiny sheet: the current (UTC) year's tab, else the previous year's.
 *
 * Only a tab that is *not there* falls through to the older one — opensheet
 * answers 400 for an unknown tab (404 is accepted too), or the tab is there
 * with no rows yet. Any other failure (timeout, 5xx, rate limit) is rethrown:
 * quietly reading last year's tab while this year's is merely having a bad
 * minute could swap a current list for an abandoned one.
 *
 * The caller still has to judge freshness from the rows it gets back (the
 * newest debut): a previous-year tab is fine while it is being kept up, and
 * exactly as stale as its newest debut once it is not.
 *
 * @param getJSON async url => parsed JSON; throws an Error carrying the HTTP
 *                status as `.status` when the response is not ok
 * @param now     Date
 * @returns { rows, url, year, fellBack }
 */
export async function fetchShinySheet(getJSON, now = new Date()) {
    const current = now.getUTCFullYear();
    const tried = [];
    for (const year of [current, current - 1]) {
        const url = shinySheetUrl(year);
        let rows;
        try {
            rows = await getJSON(url);
        } catch (error) {
            if (error?.status !== 400 && error?.status !== 404) throw error;
            tried.push(`pm${year} (HTTP ${error.status})`);
            continue;
        }
        if (Array.isArray(rows) && rows.length) {
            return { rows, url, year, fellBack: year !== current };
        }
        tried.push(`pm${year} (no rows)`);
    }
    throw new Error(`No shiny sheet tab found — tried ${tried.join(", ")}`);
}

/** dex number -> display name, from statsFromMasterfile's output. */
export function dexNameMap(entries) {
    const map = new Map();
    for (const entry of entries) {
        if (entry?.dex && !map.has(entry.dex)) map.set(entry.dex, entry.name);
    }
    return map;
}

/**
 * PokéAPI's slug for a Pokémon name, used to look up artwork.
 *
 * Regional forms are spelled differently there than in schedules — PokéAPI says
 * `marowak-alola`, people write "Marowak (Alolan)" — and punctuation has to go,
 * or the request 400s.
 */
const SLUG_FORM_ALIASES = {
    alolan: "alola",
    galarian: "galar",
    hisuian: "hisui",
    paldean: "paldea"
};

/**
 * Species PokéAPI has no entry for under the bare name: `/pokemon/basculegion`
 * is a 404, the default form lives at `basculegion-male`. A schedule just says
 * "Basculegion", so the bare name maps to that default form. A name that
 * already carries a form ("Giratina (Origin)") never reaches this table.
 *
 * Checked against PokéAPI's full name list for every species in
 * data/pokemon-stats.json; each value is the variety PokéAPI marks is_default.
 */
const SLUG_DEFAULT_FORMS = {
    deoxys: "deoxys-normal",
    wormadam: "wormadam-plant",
    giratina: "giratina-altered",
    shaymin: "shaymin-land",
    basculin: "basculin-red-striped",
    darmanitan: "darmanitan-standard",
    frillish: "frillish-male",
    jellicent: "jellicent-male",
    tornadus: "tornadus-incarnate",
    thundurus: "thundurus-incarnate",
    landorus: "landorus-incarnate",
    keldeo: "keldeo-ordinary",
    meloetta: "meloetta-aria",
    pyroar: "pyroar-male",
    meowstic: "meowstic-male",
    aegislash: "aegislash-shield",
    pumpkaboo: "pumpkaboo-average",
    gourgeist: "gourgeist-average",
    zygarde: "zygarde-50",
    oricorio: "oricorio-baile",
    lycanroc: "lycanroc-midday",
    wishiwashi: "wishiwashi-solo",
    minior: "minior-red-meteor",
    mimikyu: "mimikyu-disguised",
    toxtricity: "toxtricity-amped",
    eiscue: "eiscue-ice",
    indeedee: "indeedee-male",
    morpeko: "morpeko-full-belly",
    urshifu: "urshifu-single-strike",
    basculegion: "basculegion-male",
    enamorus: "enamorus-incarnate",
    oinkologne: "oinkologne-male",
    maushold: "maushold-family-of-four",
    squawkabilly: "squawkabilly-green-plumage",
    palafin: "palafin-zero",
    tatsugiri: "tatsugiri-curly",
    dudunsparce: "dudunsparce-two-segment",
    // The Galarian form has two modes; the plain one is the default.
    "darmanitan-galar": "darmanitan-galar-standard"
};

export function pokeApiSlug(name) {
    // PokéAPI spells the two Nidoran lines nidoran-f and nidoran-m.
    const sexed = String(name).replace(/♀/g, " f").replace(/♂/g, " m");
    const parts = normalizeName(sexed).split(" ").filter(Boolean);
    if (!parts.length) return "";
    const last = parts.length - 1;
    parts[last] = SLUG_FORM_ALIASES[parts[last]] ?? parts[last];
    const slug = parts.join("-");
    return Object.hasOwn(SLUG_DEFAULT_FORMS, slug) ? SLUG_DEFAULT_FORMS[slug] : slug;
}

/** Catch CP from raw Pokémon GO base stats, at both raid catch levels. */
export function calcCatchCP({ base_attack, base_defense, base_stamina }) {
    const at = cpm => Math.floor(
        (base_attack + 15) * Math.sqrt(base_defense + 15) * Math.sqrt(base_stamina + 15) * cpm * cpm / 10
    );
    return { hundo: at(CPM.level20), whundo: at(CPM.level25) };
}

/**
 * The one place the description text is assembled. Both the manual builder and
 * the bulk importer call this, so the two can no longer drift apart.
 *
 * Which optional lines appear is derived from the event type's `specialFields`,
 * not from its name.
 */
export function renderDescription({
    eventType,
    pokemon,
    location = constants.defaultLocation,
    formattedDate,
    bonuses = [],
    hundo = "",
    whundo = "",
    cpList = [],
    attack = "",
    shinyAvailable = false
}) {
    const config = eventConfig[eventType];
    if (!config) throw new Error(`Unknown event type: ${eventType}`);

    // Some events have no Pokémon to name — an unannounced Raid Hour is just
    // "Raid Hour", not "Raid Hour Raid Hour".
    const title = pokemon ? `${pokemon} ${eventType}` : eventType;

    let body = `from ${config.time} ${constants.eventEmojis}\n\n`;

    if (bonuses.length) {
        const header = bonuses.length > 1 ? constants.bonusHeaderMultiple : constants.bonusHeaderSingle;
        body += `${header}\n${bonuses.map(b => `- ${b}`).join("\n")}\n\n`;
    }
    if (config.specialFields.includes("hundo")) {
        const withWB = config.specialFields.includes("whundo");
        if (cpList.length > 1) {
            // Several featured Pokémon — label each line so a reader can tell
            // which CP belongs to which boss.
            body += cpList
                .map(cp => withWB
                    ? `💯 ${cp.name} - ${cp.hundo} / WB - ${cp.whundo}`
                    : `💯 ${cp.name} - ${cp.hundo}`)
                .join("\n") + "\n\n";
        } else if (String(hundo).trim()) {
            // Only print the CP line once there is a CP to print. An empty
            // "💯 -  / WB - " is worse than no line at all in a public post.
            body += withWB ? `💯 - ${hundo} / WB - ${whundo}\n\n` : `💯 - ${hundo}\n\n`;
        }
    }
    if (config.specialFields.includes("attack") && attack) {
        body += `Evolve for featured attack: ${attack}\n\n`;
    }

    const shinyText = shinyAvailable ? constants.shinyText : "";
    return `${title}\n` +
        `🎈 Join us at ${location} on ${formattedDate} for the ${title} ${body}` +
        `${shinyText}${constants.checkInText}`;
}

/**
 * Turn one bulk-table row into everything needed to render it, or an error
 * explaining why it can't be rendered. Network-derived values (live CP, shiny
 * status, artwork) are layered on by the caller.
 */
export function parseEventRow(event, now = new Date()) {
    const eventType = mapEventTypeFromName(event.name);
    if (!eventType) {
        return { ok: false, reason: `Could not identify event type for`, event };
    }
    const config = eventConfig[eventType];
    const pokemon = extractPokemonFromEvent(event.name);
    const dateStr = parseDateString(event.date, now);
    const formattedDate = dateStr ? formatDate(dateStr, now) : null;
    if (!formattedDate) {
        return { ok: false, reason: `Could not parse date for`, event, detail: event.date };
    }
    return {
        ok: true,
        eventType,
        pokemon,
        displayName: pokemon || event.name,
        formattedDate,
        shinyFromText: isShinyInDetails(event.details),
        bonuses: extractBonusesFromDetails(eventType, event.details),
        // Individual names for CP and artwork lookups; `pokemon` stays verbatim
        // for the title.
        pokemonNames: splitPokemonNames(pokemon),
        // CP is resolved by the caller (it needs the data layer); this only says
        // whether this event type shows a CP line at all.
        needsCP: !!pokemon && config.specialFields.includes("hundo"),
        needsShinyCheck: !!pokemon,
        attack: config.specialFields.includes("attack") ? extractAttackFromDetails(event.details) : ""
    };
}
