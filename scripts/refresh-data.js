#!/usr/bin/env node
/**
 * Refresh the vendored data snapshots in data/.
 *
 * Both sources are volunteer projects. Fetching them at page load means a
 * description can silently lose its CP or shiny line the day one has a bad hour —
 * the worst kind of failure, because nothing looks broken. Committing a trimmed
 * snapshot turns that runtime dependency into a repo file; the live sources are
 * kept only as a fallback for Pokémon released since the last refresh.
 *
 *   npm run refresh-data
 *
 * Run weekly by .github/workflows/refresh-data.yml.
 *
 * The run FAILS (exit 1, nothing written) if either source has not changed in
 * REFRESH_MAX_AGE_DAYS days (default 120) — see freshness.js for why.
 */

import { writeFile, readFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
    calcCatchCP, indexBaseStats, normalizeName,
    statsFromMasterfile, shinyNamesFromSheet, dexNameMap, fetchShinySheet
} from "../parse.js";
import { cpOverrides } from "../cpOverrides.js";
import { assertFresh, DEFAULT_MAX_AGE_DAYS } from "./freshness.js";

const DATA_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "data");

/**
 * stats — WatWowMap's masterfile, regenerated hourly from the live game master.
 *         One file carries every species, every form and their base stats.
 * shiny — the spreadsheet behind the rplus.github.io/pokemongo-shiny checklist,
 *         read through opensheet (a JSON view of a public Google Sheet). One
 *         row per shiny sprite, with the date it debuted. Its tab is named for
 *         the year, so the URL is chosen at run time — see fetchShinySheet in
 *         parse.js, which data.js shares.
 *
 * data.js reads the same stats URL for its live fallback — keep them in step.
 */
const MASTERFILE_REPO = "WatWowMap/Masterfile-Generator";
const MASTERFILE_PATH = "master-latest-everything.json";

const SOURCES = {
    stats: `https://raw.githubusercontent.com/${MASTERFILE_REPO}/master/${MASTERFILE_PATH}`,
    // Not data — only asked when the masterfile last changed (see freshness.js).
    statsHistory: `https://api.github.com/repos/${MASTERFILE_REPO}/commits?path=${MASTERFILE_PATH}&per_page=1`
};

const MAX_AGE_DAYS = Number(process.env.REFRESH_MAX_AGE_DAYS) || DEFAULT_MAX_AGE_DAYS;

async function getJSON(url, headers = {}) {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
    if (!response.ok) {
        const error = new Error(`${response.status} ${response.statusText} for ${url}`);
        error.status = response.status;     // fetchShinySheet tells a missing tab from an outage by this
        throw error;
    }
    return response.json();
}

/**
 * When the masterfile was last committed upstream, or null if that cannot be
 * established. raw.githubusercontent.com sends no Last-Modified, so the file's
 * commit history is the only honest answer. A null is not swallowed: the
 * freshness guard treats "unknown" as a failure.
 */
async function masterfileLastChanged() {
    const headers = { Accept: "application/vnd.github+json", "User-Agent": "sundance-dgen-refresh" };
    // Optional — only lifts the anonymous rate limit, which CI runners share.
    if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
    try {
        const commits = await getJSON(SOURCES.statsHistory, headers);
        return commits?.[0]?.commit?.committer?.date ?? null;
    } catch (error) {
        console.error(`Could not read the masterfile's commit history: ${error.message}`);
        return null;
    }
}

/**
 * Write a snapshot, but keep the previous `generated` timestamp when the
 * substantive data is unchanged.
 *
 * Upstream data moves rarely, while the timestamp moves every run — so writing
 * it unconditionally makes the file differ every single week and the workflow's
 * "commit if anything changed" guard fires on pure noise. Preserving the old
 * timestamp leaves the file byte-identical, so there is genuinely nothing to
 * commit unless the Pokémon data itself moved.
 *
 * @returns true if the file's contents actually changed
 */
async function writeIfChanged(path, payload, dataKey) {
    let existing = null;
    try {
        existing = JSON.parse(await readFile(path, "utf8"));
    } catch { /* first run, or unreadable — write it fresh */ }

    if (existing && JSON.stringify(existing[dataKey]) === JSON.stringify(payload[dataKey])) {
        return false;
    }
    await writeFile(path, JSON.stringify(payload) + "\n");
    return true;
}

async function main() {
    const now = new Date();
    const generated = now.toISOString();

    const [rawStats, shinySheet, statsChangedAt] = await Promise.all([
        getJSON(SOURCES.stats),
        fetchShinySheet(getJSON, now),
        masterfileLastChanged()
    ]);
    const rawShiny = shinySheet.rows;
    if (shinySheet.fellBack) {
        console.log(`No pm${now.getUTCFullYear()} tab in the shiny sheet yet — read pm${shinySheet.year} instead.`);
    }

    const entries = statsFromMasterfile(rawStats);
    // A shiny that debuts later today somewhere in the world is not out yet in
    // UTC terms; it simply lands in next week's snapshot.
    const { names, latestDebut } = shinyNamesFromSheet(rawShiny, dexNameMap(entries), generated.slice(0, 10));
    // The snapshot keeps only what the page reads.
    const pokemon = entries.map(({ name, form, atk, def, sta }) => ({ name, form, atk, def, sta }));

    console.log(`Stats upstream last changed: ${statsChangedAt ?? "unknown"}`);
    console.log(`Newest shiny debut upstream: ${latestDebut ?? "unknown"}`);

    // Before anything is written: a frozen source must fail the run, not pass
    // as "nothing to commit". The shiny sheet has no usable modification date,
    // but new shinies debut most weeks, so its newest debut serves as one. That
    // holds whichever year's tab answered: a previous-year tab left behind when
    // the maintainer moved on stops gaining debuts and fails here like any
    // other frozen source.
    assertFresh([
        { label: `Base stats (${SOURCES.stats})`, lastChanged: statsChangedAt },
        { label: `Shiny list (${shinySheet.url})`, lastChanged: latestDebut }
    ], now, MAX_AGE_DAYS);

    if (pokemon.length < 1000) throw new Error(`Only ${pokemon.length} Pokémon in stats — refusing to write a truncated snapshot`);
    if (names.length < 500) throw new Error(`Only ${names.length} shiny names — refusing to write a truncated snapshot`);

    await mkdir(DATA_DIR, { recursive: true });
    const statsChanged = await writeIfChanged(
        resolve(DATA_DIR, "pokemon-stats.json"),
        { generated, source: SOURCES.stats, pokemon },
        "pokemon"
    );
    const shinyChanged = await writeIfChanged(
        resolve(DATA_DIR, "shiny-pokemon.json"),
        { generated, source: shinySheet.url, names },
        "names"
    );

    console.log(`Fetched ${pokemon.length} Pokémon stats and ${names.length} shiny names.`);
    console.log(statsChanged || shinyChanged
        ? `Snapshots updated (generated ${generated}).`
        : "Snapshots unchanged — upstream data is identical, nothing to commit.");
    auditOverrides(pokemon);
    checkResolvable(pokemon);
}

/**
 * CP is derived, so nothing here can go stale — except cpOverrides.js, whose
 * values nothing re-checks. Report any override that now agrees with the
 * derived value (safe to delete) or that no longer resolves at all.
 */
function auditOverrides(pokemon) {
    const entries = Object.entries(cpOverrides);
    if (!entries.length) {
        console.log("No CP overrides defined — every value is derived from base stats.");
        return;
    }

    const index = indexBaseStats(pokemon);
    const redundant = [];
    const unresolvable = [];

    for (const [name, pinned] of entries) {
        const stats = index.get(normalizeName(name));
        if (!stats) {
            unresolvable.push(name);
            continue;
        }
        const derived = calcCatchCP(stats);
        if (derived.hundo === pinned.hundo && derived.whundo === pinned.whundo) redundant.push(name);
    }

    console.log(`\n${entries.length} CP override(s) defined.`);
    if (redundant.length) {
        console.log(`  ${redundant.length} now match the derived value and can be deleted: ${redundant.join(", ")}`);
    }
    if (unresolvable.length) {
        console.log(`  ${unresolvable.length} name(s) no longer appear in the stats data: ${unresolvable.join(", ")}`);
    }
}

/**
 * Spot-check that names the tool is actually asked for still resolve — including
 * the form-qualified spellings, which depend on the form-key indexing.
 */
function checkResolvable(pokemon) {
    const index = indexBaseStats(pokemon);
    const samples = [
        "Charizard", "Ho-Oh", "Mr. Mime", "Deoxys Attack", "Deoxys Speed",
        "Exeggutor (Alolan)", "Marowak (Alolan)", "Giratina (Altered)", "Giratina (Origin)",
        "Thundurus (Incarnate)", "Tornadus (Incarnate)", "Zacian", "Zamazenta", "Articuno"
    ];
    const missing = samples.filter(name => !index.get(normalizeName(name)));

    if (missing.length) {
        console.log(`\nWARNING — these names no longer resolve from the stats data: ${missing.join(", ")}`);
        console.log("Autocomplete will still offer them, but their CP line will come out blank.");
    } else {
        console.log(`All ${samples.length} sampled names resolve, form-qualified spellings included.`);
    }
}


main().catch(error => {
    console.error("Data refresh failed:", error.message);
    process.exit(1);
});
