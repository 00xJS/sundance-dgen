import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
    normalizeName,
    indexBaseStats,
    formFromProto,
    statsFromMasterfile,
    shinyNamesFromSheet,
    dexNameMap,
    shinySheetUrl,
    fetchShinySheet
} from "../parse.js";
import { freshnessProblem, assertFresh } from "../scripts/freshness.js";

// Shaped like WatWowMap's master-latest-everything.json, cut down to the fields
// that are read. Values are the real ones.
const MASTERFILE = {
    pokemon: {
        1: {
            name: "Bulbasaur", pokedexId: 1, defaultFormId: 163,
            stats: { attack: 118, defense: 111, stamina: 128 },
            forms: {
                0: { name: "Unset", proto: "FORM_UNSET", form: 0 },
                163: { name: "Normal", proto: "BULBASAUR_NORMAL", form: 163 },
                897: { name: "Fall 2019", proto: "BULBASAUR_FALL_2019", form: 897, isCostume: true }
            }
        },
        386: {
            name: "Deoxys", pokedexId: 386, defaultFormId: 33,
            stats: { attack: 345, defense: 115, stamina: 137 },
            forms: {
                0: { name: "Unset", proto: "FORM_UNSET", form: 0 },
                33: { name: "Normal", proto: "DEOXYS_NORMAL", form: 33 },
                34: { name: "Attack Forme", proto: "DEOXYS_ATTACK", form: 34, stats: { attack: 414, defense: 46, stamina: 137 } }
            }
        },
        487: {
            name: "Giratina", pokedexId: 487, defaultFormId: 90,
            stats: { attack: 187, defense: 225, stamina: 284 },
            forms: {
                90: { name: "Altered", proto: "GIRATINA_ALTERED", form: 90 },
                91: { name: "Origin", proto: "GIRATINA_ORIGIN", form: 91, stats: { attack: 225, defense: 187, stamina: 284 } }
            }
        },
        718: {
            // Lists 10% first and calls it the default, but the species stats —
            // what you actually receive — are the 50% Forme's.
            name: "Zygarde", pokedexId: 718, defaultFormId: 2591,
            stats: { attack: 203, defense: 232, stamina: 239 },
            forms: {
                2591: { name: "Ten Percent", proto: "ZYGARDE_TEN_PERCENT", form: 2591, stats: { attack: 205, defense: 173, stamina: 144 } },
                2592: { name: "Fifty Percent", proto: "ZYGARDE_FIFTY_PERCENT", form: 2592 },
                2593: { name: "Complete", proto: "ZYGARDE_COMPLETE", form: 2593, stats: { attack: 184, defense: 207, stamina: 389 } }
            }
        },
        888: {
            name: "Zacian", pokedexId: 888, defaultFormId: 2577,
            stats: { attack: 254, defense: 236, stamina: 192 },
            forms: {
                2576: { name: "Crowned Sword", proto: "ZACIAN_CROWNED_SWORD", form: 2576, stats: { attack: 332, defense: 240, stamina: 192 } },
                2577: { name: "Hero", proto: "ZACIAN_HERO", form: 2577 }
            }
        },
        984: {
            name: "Great Tusk", pokedexId: 984, defaultFormId: 0,
            stats: { attack: 249, defense: 209, stamina: 251 },
            forms: { 2900: { name: "Normal", proto: "GREATTUSK_NORMAL", form: 2900 } }
        },
        9999: { name: "Unstatted", pokedexId: 9999, forms: { 1: { name: "Normal", proto: "UNSTATTED_NORMAL", form: 1 } } }
    }
};

describe("formFromProto", () => {
    test("strips the species prefix and keeps the snapshot's casing", () => {
        assert.equal(formFromProto("DEOXYS_ATTACK", "Deoxys"), "Attack");
        assert.equal(formFromProto("ZACIAN_CROWNED_SWORD", "Zacian"), "Crowned_sword");
        assert.equal(formFromProto("BULBASAUR_FALL_2019", "Bulbasaur"), "Fall_2019");
    });

    // The enum spells the species inconsistently: some keep a separator where
    // the name has punctuation, some drop it.
    test("matches the species whether or not the enum keeps its separators", () => {
        assert.equal(formFromProto("MR_MIME_GALARIAN", "Mr. Mime"), "Galarian");
        assert.equal(formFromProto("HO_OH_NORMAL", "Ho-Oh"), "Normal");
        assert.equal(formFromProto("GREATTUSK_NORMAL", "Great Tusk"), "Normal");
        assert.equal(formFromProto("FARFETCHD_GALARIAN", "Farfetch'd"), "Galarian");
        assert.equal(formFromProto("FLABEBE_RED", "Flabébé"), "Red");
        assert.equal(formFromProto("NIDORAN_NORMAL", "Nidoran♀"), "Normal");
    });

    test("returns null when the enum is not this species' form", () => {
        assert.equal(formFromProto("FORM_UNSET", "Deoxys"), null);
        assert.equal(formFromProto("DEOXYS", "Deoxys"), null);
        assert.equal(formFromProto("DEOXYSATTACK", "Deoxys"), null);
    });
});

describe("statsFromMasterfile", () => {
    const entries = statsFromMasterfile(MASTERFILE);
    const index = indexBaseStats(entries);
    const stats = name => index.get(normalizeName(name));

    test("emits one entry per form, in the snapshot's shape", () => {
        assert.deepEqual(entries.filter(e => e.name === "Deoxys"), [
            { dex: 386, name: "Deoxys", form: "Normal", atk: 345, def: 115, sta: 137 },
            { dex: 386, name: "Deoxys", form: "Attack", atk: 414, def: 46, sta: 137 }
        ]);
    });

    test("a form without its own stats inherits the species'", () => {
        assert.deepEqual(stats("Bulbasaur"), { base_attack: 118, base_defense: 111, base_stamina: 128 });
        assert.equal(stats("Giratina (Altered)").base_attack, 187);
    });

    test("form-qualified names resolve to that form's stats", () => {
        assert.equal(stats("Deoxys Attack").base_attack, 414);
        assert.equal(stats("Giratina (Origin)").base_attack, 225);
    });

    test("a bare name resolves to the catchable form, not the first listed", () => {
        assert.equal(stats("Zacian").base_attack, 254);       // Hero, not Crowned Sword
        assert.equal(stats("Giratina").base_attack, 187);
        assert.equal(stats("Zygarde").base_attack, 203);      // species stats, not 10%
    });

    test("skips the FORM_UNSET placeholder and anything without stats", () => {
        assert.ok(entries.every(e => e.form !== "Form_unset" && e.atk > 0));
        assert.equal(stats("Unstatted"), undefined);
    });

    test("survives a missing or malformed masterfile", () => {
        assert.deepEqual(statsFromMasterfile(null), []);
        assert.deepEqual(statsFromMasterfile({}), []);
    });
});

describe("shinyNamesFromSheet", () => {
    const dexNames = dexNameMap(statsFromMasterfile(MASTERFILE));
    const TODAY = "2026-11-28";
    const names = rows => shinyNamesFromSheet(rows, dexNames, TODAY).names;

    test("counts a species once, whichever form or costume the row is", () => {
        assert.deepEqual(names([
            { pid: "pm1", debut: "2018-03-25" },
            { pid: "pm1.fFALL_2019", debut: "2019-10-17", tag: "costume" },
            { pid: "pm487.fORIGIN", debut: "2020-10-23" },
            { pid: "pm386.g2", debut: "2020-01-01" }
        ]), ["Bulbasaur", "Deoxys", "Giratina"]);
    });

    test("ignores rows with no debut — the shiny is not released", () => {
        assert.deepEqual(names([{ pid: "pm718", debut: "" }, { pid: "pm888" }]), []);
    });

    test("ignores rows debuting after today — announced, not yet catchable", () => {
        assert.deepEqual(names([
            { pid: "pm888", debut: "2026-12-25" },
            { pid: "pm984", debut: TODAY }
        ]), ["Great Tusk"]);
    });

    test("ignores struck-out dates and unknown dex numbers", () => {
        assert.deepEqual(names([
            { pid: "pm1.cFEB_2019", debut: "~2019-05-07~" },
            { pid: "pm5000", debut: "2020-01-01" },
            { pid: "bogus", debut: "2020-01-01" }
        ]), []);
    });

    test("reports the newest counted debut, for the freshness guard", () => {
        const result = shinyNamesFromSheet([
            { pid: "pm1", debut: "2018-03-25" },
            { pid: "pm984", debut: "2026-09-08" },
            { pid: "pm888", debut: "2027-01-01" }
        ], dexNames, TODAY);
        assert.equal(result.latestDebut, "2026-09-08");
        assert.equal(shinyNamesFromSheet([], dexNames, TODAY).latestDebut, null);
        assert.equal(shinyNamesFromSheet({ error: "nope" }, dexNames, TODAY).latestDebut, null);
    });
});

describe("fetchShinySheet", () => {
    const ROWS_2026 = [{ pid: "pm1", debut: "2018-03-25" }, { pid: "pm984", debut: "2026-09-08" }];
    const ROWS_2027 = [...ROWS_2026, { pid: "pm487.fORIGIN", debut: "2027-01-05" }];

    // A stand-in for opensheet: the tabs given answer with their rows, any
    // other tab answers the way the real service does for an unknown one (400).
    const sheet = (tabs, calls = []) => async url => {
        calls.push(url);
        const year = /pm(\d{4})/.exec(url)?.[1];
        if (tabs[year] instanceof Error) throw tabs[year];
        if (tabs[year]) return tabs[year];
        throw Object.assign(new Error(`400 Bad Request for ${url}`), { status: 400 });
    };

    test("builds the tab URL for a year", () => {
        assert.match(shinySheetUrl(2026), /^https:\/\/opensheet\.elk\.sh\/[\w-]+\/%27pm2026%27$/);
    });

    test("reads the current year's tab and asks for nothing else", async () => {
        const calls = [];
        const got = await fetchShinySheet(sheet({ 2026: ROWS_2026 }, calls), new Date("2026-11-28T12:00:00Z"));
        assert.equal(got.rows, ROWS_2026);
        assert.equal(got.year, 2026);
        assert.equal(got.fellBack, false);
        assert.deepEqual(calls, [shinySheetUrl(2026)]);
    });

    // The January breakage: the year has turned, the maintainer has not yet
    // started the new tab, and last year's is still the live one.
    test("falls back to the previous year's tab when this year's does not exist", async () => {
        const calls = [];
        const got = await fetchShinySheet(sheet({ 2026: ROWS_2026 }, calls), new Date("2027-01-04T06:17:00Z"));
        assert.equal(got.rows, ROWS_2026);
        assert.equal(got.year, 2026);
        assert.equal(got.fellBack, true);
        assert.equal(got.url, shinySheetUrl(2026));
        assert.deepEqual(calls, [shinySheetUrl(2027), shinySheetUrl(2026)]);
    });

    test("prefers the current year's tab once it exists, even if last year's is still there", async () => {
        const got = await fetchShinySheet(sheet({ 2026: ROWS_2026, 2027: ROWS_2027 }), new Date("2027-02-01T00:00:00Z"));
        assert.equal(got.rows, ROWS_2027);
        assert.equal(got.fellBack, false);
    });

    test("goes by the UTC year, as the rest of the refresh does", async () => {
        const got = await fetchShinySheet(sheet({ 2026: ROWS_2026, 2027: ROWS_2027 }), new Date("2026-12-31T23:59:59Z"));
        assert.equal(got.year, 2026);
    });

    test("treats a tab with no rows as not there yet", async () => {
        const got = await fetchShinySheet(sheet({ 2027: [], 2026: ROWS_2026 }), new Date("2027-01-04T00:00:00Z"));
        assert.equal(got.year, 2026);
    });

    test("does not fall back on an outage — only on a missing tab", async () => {
        const timeout = new Error("The operation was aborted due to timeout");
        const busy = Object.assign(new Error("503"), { status: 503 });
        const NOW = new Date("2027-03-01T00:00:00Z");
        await assert.rejects(fetchShinySheet(sheet({ 2027: timeout, 2026: ROWS_2026 }), NOW), /timeout/);
        await assert.rejects(fetchShinySheet(sheet({ 2027: busy, 2026: ROWS_2026 }), NOW), /503/);
    });

    test("fails, naming both tabs, when neither exists", async () => {
        await assert.rejects(
            fetchShinySheet(sheet({}), new Date("2028-01-03T00:00:00Z")),
            /No shiny sheet tab found.*pm2028 \(HTTP 400\).*pm2027 \(HTTP 400\)/
        );
    });

    // The fallback must not become a way to keep vendoring an abandoned tab:
    // whichever tab answers, its newest debut still has to pass the guard.
    test("a fallen-back tab is still subject to the freshness guard", async () => {
        const dexNames = dexNameMap(statsFromMasterfile(MASTERFILE));
        const check = async now => {
            const { rows, url } = await fetchShinySheet(sheet({ 2026: ROWS_2026 }), now);
            const { latestDebut } = shinyNamesFromSheet(rows, dexNames, now.toISOString().slice(0, 10));
            return () => assertFresh([{ label: `Shiny list (${url})`, lastChanged: latestDebut }], now);
        };
        // Early January, newest debut 2026-09-08: 118 days old, still fresh.
        assert.doesNotThrow(await check(new Date("2027-01-04T06:17:00Z")));
        // Still reading pm2026 in March: the tab was left behind, and it shows.
        assert.throws(await check(new Date("2027-03-01T06:17:00Z")), /STALE UPSTREAM[\s\S]*pm2026[\s\S]*looks frozen/);
    });
});

describe("normalizeName accents", () => {
    test("an accented name and its plain spelling are the same key", () => {
        assert.equal(normalizeName("Flabébé"), "flabebe");
        assert.equal(normalizeName("Flabébé"), normalizeName("Flabebe"));
    });
});

describe("freshness guard", () => {
    const NOW = new Date("2026-11-28T00:00:00Z");

    test("passes a source that changed recently", () => {
        assert.equal(freshnessProblem("stats", "2026-11-27T00:41:55Z", NOW), null);
        assert.equal(freshnessProblem("stats", "2026-07-31", NOW), null);         // exactly 120 days
    });

    // The regression this exists for: the old source's files last changed on
    // these dates and the weekly job stayed green regardless.
    test("fails a source frozen for longer than the limit", () => {
        assert.match(freshnessProblem("shiny", "2026-01-31", NOW), /301 days ago/);
        assert.match(freshnessProblem("stats", "2025-11-11", NOW), /looks frozen/);
    });

    test("fails when the last-changed date cannot be established", () => {
        assert.match(freshnessProblem("stats", null, NOW), /could not establish/);
        assert.match(freshnessProblem("stats", "not a date", NOW), /could not establish/);
    });

    test("honours a custom limit", () => {
        assert.equal(freshnessProblem("stats", "2026-01-31", NOW, 365), null);
        assert.match(freshnessProblem("stats", "2026-11-01", NOW, 7), /limit 7/);
    });

    test("assertFresh throws once, naming every stale source", () => {
        assert.doesNotThrow(() => assertFresh([{ label: "a", lastChanged: "2026-11-01" }], NOW));
        assert.throws(
            () => assertFresh([
                { label: "stats", lastChanged: "2025-11-11" },
                { label: "fine", lastChanged: "2026-11-01" },
                { label: "shiny", lastChanged: null }
            ], NOW),
            error => /STALE UPSTREAM/.test(error.message) && /stats:/.test(error.message) &&
                /shiny:/.test(error.message) && !/fine:/.test(error.message)
        );
    });
});
