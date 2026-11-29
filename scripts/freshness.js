/**
 * Freshness guard for the upstream data sources.
 *
 * A source that still answers 200 but stopped being updated is the failure the
 * weekly refresh cannot see on its own: the fetch succeeds, the data is
 * byte-identical to last week, and the job goes green while the snapshot quietly
 * ages. That is how the previous source stayed in place for most of a year
 * after it froze. So every source must also prove *when it last changed*, and
 * the refresh fails if that is too long ago — or cannot be established at all.
 */

export const DEFAULT_MAX_AGE_DAYS = 120;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Describe what is wrong with a source's freshness, or return null if it is fine.
 *
 * @param label       human name of the source, used in the message
 * @param lastChanged Date | ISO string | null — when the upstream last changed
 * @param now         Date
 * @param maxAgeDays  how old is too old
 */
export function freshnessProblem(label, lastChanged, now = new Date(), maxAgeDays = DEFAULT_MAX_AGE_DAYS) {
    const changed = lastChanged instanceof Date ? lastChanged : new Date(lastChanged ?? NaN);
    if (Number.isNaN(changed.getTime())) {
        return `${label}: could not establish when the upstream last changed, so it cannot be shown to be maintained.`;
    }
    const ageDays = Math.floor((now.getTime() - changed.getTime()) / DAY_MS);
    if (ageDays > maxAgeDays) {
        return `${label}: upstream last changed ${changed.toISOString().slice(0, 10)}, ${ageDays} days ago ` +
            `(limit ${maxAgeDays}). It looks frozen — find a maintained source rather than re-vendoring stale data.`;
    }
    return null;
}

/** Throw one error listing every stale source; do nothing if all are fresh. */
export function assertFresh(checks, now = new Date(), maxAgeDays = DEFAULT_MAX_AGE_DAYS) {
    const problems = checks
        .map(({ label, lastChanged }) => freshnessProblem(label, lastChanged, now, maxAgeDays))
        .filter(Boolean);
    if (problems.length) {
        throw new Error(`STALE UPSTREAM — refusing to refresh.\n  - ${problems.join("\n  - ")}`);
    }
}
