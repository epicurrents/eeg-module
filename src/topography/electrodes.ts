/**
 * Standard electrode position lookup for scalp topography.
 *
 * The spherical-spline topogram needs a 3D position per electrode, in the same MNE *head* coordinate frame the surface
 * field maps are baked in. The bundled table is the `standard_1005` montage, which is the superset carrying every
 * 10-20, 10-10 and 10-05 label. It also carries the pre-1991 temporal names at positions identical to their modern
 * equivalents, so T3/T4/T5/T6 resolve without an alias table and agree with T7/T8/P7/P8 to the bit.
 *
 * @package    epicurrents/eeg-module
 * @copyright  2026 Sampsa Lohi
 * @license    Apache-2.0
 */

import type { Point3D } from '#types/topography'

import ELECTRODES_1005 from '#config/topography/electrodes-1005.json'

const POSITIONS = ELECTRODES_1005.positions as Record<string, number[]>

/**
 * Labels that are in common use but are not the standard name for their position.
 *
 * In the 10-10 system the lateral-most column of the FC and CP rows is named for the two rows it lies between, FT and
 * TP, so there is no FC7 or CP8. Recordings and setup files label them that way regularly, and a label that does not
 * resolve is silently dropped from the interpolation, which is a spatial gap rather than a visible error. The
 * pre-1991 temporal names need no entry here: `standard_1005` carries T3/T4/T5/T6 itself, at positions identical to
 * T7/T8/P7/P8.
 */
const ALIASES: Record<string, string> = {
    CP7: 'TP7',
    CP8: 'TP8',
    FC7: 'FT7',
    FC8: 'FT8',
}

/**
 * Look up the head-coordinate position of a single electrode.
 *
 * Recording labels carry their reference in the same string often enough that a bare name lookup is not sufficient, so
 * a label that does not resolve as-is is retried without everything from the first hyphen on: `Fp1-Ref` resolves as
 * `Fp1`. Matching is case-insensitive, because no casing of `Fp1` is more correct than the others.
 * @param label - Electrode label as it appears on the channel.
 * @returns The position in meters, or null if the label is not a known electrode.
 */
export const getElectrodePosition = (label: string): Point3D | null => {
    const key = label.trim().toUpperCase()
    const bare = key.split('-')[0]
    const position = POSITIONS[key] ?? POSITIONS[bare]
                     ?? POSITIONS[ALIASES[key]] ?? POSITIONS[ALIASES[bare]]
    return position ? { x: position[0], y: position[1], z: position[2] } : null
}

/**
 * Work out which of a montage's channels are scalp electrodes, and where they are.
 *
 * Channels that carry no scalp position — an EKG lead typed as EEG, an annotation channel — must not become spline
 * knots, so they are dropped rather than given a made-up position, and `indices` records where each survivor came from.
 * A caller needs that correspondence to reorder signal values into the order the interpolation expects; without it,
 * dropping a channel would silently shift every value after it onto the wrong electrode.
 *
 * @param labels - Electrode labels as they appear on the channels, in the caller's own order.
 * @returns The resolved positions, and for each one its index in `labels`.
 */
export const resolveMontageElectrodes = (labels: string[]) => {
    const indices: number[] = []
    const positions: Point3D[] = []
    for (let i = 0; i < labels.length; i++) {
        const position = getElectrodePosition(labels[i])
        if (position) {
            indices.push(i)
            positions.push(position)
        }
    }
    return { indices, positions }
}

/** Straight-line distance between two positions, in meters. */
const distance = (a: Point3D, b: Point3D) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)

/**
 * The homologous electrode of the contralateral hemisphere, by the 10-20 numbering: odd numbers lie on the left and
 * each is paired with the next even number on the right, so Fp1 pairs with Fp2 and FT9 with FT10. A midline electrode
 * or a name that does not end in a number has none.
 * @param name - Name of the electrode, in any case; the homologue is returned in the same case.
 * @returns The name of the homologous electrode, or null.
 */
export const getHomologousElectrode = (name: string): string | null => {
    const match = name.match(/^(.*?[a-z])(\d+)$/i)
    if (!match) {
        return null
    }
    const number = parseInt(match[2])
    if (!number) {
        return null
    }
    return `${match[1]}${number % 2 ? number + 1 : number - 1}`
}

/**
 * Weights for an individual average reference that make each neighbour count in inverse proportion to its distance
 * from the electrode, as in Hjorth's source derivation. The weights are scaled to a mean of 1 and rounded to four
 * decimals; a neighbour whose position is unknown, or that lies at the electrode, gets weight 1.
 * @param electrode - Name of the electrode the reference is for.
 * @param neighbours - Names of the neighbouring electrodes.
 * @returns Each neighbour with its weight, in the order given.
 */
export const getInverseDistanceWeights = (electrode: string, neighbours: string[]): [string, number][] => {
    const origin = getElectrodePosition(electrode)
    const inverse = neighbours.map(name => {
        const position = getElectrodePosition(name)
        const d = origin && position ? distance(origin, position) : 0
        return d > 0 ? 1/d : null
    })
    const known = inverse.filter(w => w !== null) as number[]
    const mean = known.length ? known.reduce((sum, w) => sum + w, 0)/known.length : 1
    return neighbours.map((name, i) => {
        const weight = inverse[i]
        return [name, weight === null ? 1 : Math.round(weight/mean*1e4)/1e4]
    })
}

/**
 * How much farther, as a fraction of the distance, a candidate can be than the nearest of a group and still be as near
 * as it. The standard positions put homologous electrodes at distances from a midline electrode that differ by well
 * under this, Fp1 and Fp2 from Fz by less than half a percent.
 */
const NEIGHBOUR_TIE = 0.05

/**
 * Propose the neighbours of an electrode for an individual average reference: the candidates nearest to it, nearest
 * first. Candidates as near as each other are proposed together or not at all, so that a midline electrode's neighbours
 * are the same on both sides rather than one of a pair the count would split; when not even the nearest of them fit,
 * the nearest are proposed up to the count. Candidates whose position is unknown, and the electrode itself, are never
 * proposed.
 * @param electrode - Name of the electrode.
 * @param candidates - Names of the electrodes to choose from, such as the electrodes of a setup.
 * @param options - `count`: how many to propose at most (default 4); `maxDistance`: farthest distance in meters to propose from.
 * @returns Names of the proposed neighbours, or an empty list if the position of the electrode is unknown.
 */
export const proposeNeighbours = (
    electrode: string,
    candidates: string[],
    options: { count?: number, maxDistance?: number } = {},
): string[] => {
    const origin = getElectrodePosition(electrode)
    if (!origin) {
        return []
    }
    const self = electrode.trim().toUpperCase()
    const count = options.count ?? 4
    const nearest = [] as { d: number, name: string }[]
    for (const name of new Set(candidates)) {
        const position = name.trim().toUpperCase() === self ? null : getElectrodePosition(name)
        if (!position) {
            continue
        }
        const d = distance(origin, position)
        // A candidate at the electrode's own position is the same electrode under an older name.
        if (d > 0 && (options.maxDistance === undefined || d <= options.maxDistance)) {
            nearest.push({ d, name })
        }
    }
    nearest.sort((a, b) => a.d - b.d)
    const proposed = [] as string[]
    for (let i = 0; i < nearest.length;) {
        let end = i + 1
        while (end < nearest.length && nearest[end].d <= nearest[i].d*(1 + NEIGHBOUR_TIE)) {
            end++
        }
        if (proposed.length + end - i > count) {
            break
        }
        proposed.push(...nearest.slice(i, end).map(n => n.name))
        i = end
    }
    return proposed.length ? proposed : nearest.slice(0, Math.max(0, count)).map(n => n.name)
}
