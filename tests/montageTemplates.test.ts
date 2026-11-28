/**
 * Unit tests for the bundled montage templates. Each is a grouped template, and expanded in the left-first order with
 * its references resolved it has to equal its flat fixture under `fixtures/flat-montages/`: the same channels in the
 * same order, and the same layout.
 * @package    epicurrents/eeg-module
 * @copyright  2026 Sampsa Lohi
 * @license    Apache-2.0
 */

import { afterEach, describe, expect, test, vi } from 'vitest'
import { expandMontageTemplate, isGroupedTemplate, resolveMontageReferences } from '#core-source/util/montage'
import type {
    BiosignalChannelTemplate,
    BiosignalMontageGroupedTemplate,
    BiosignalMontageTemplate,
} from '@epicurrents/core/types'
import Log from 'scoped-event-log'

import AVG from '../src/config/defaults/10-20/montages/avg.json'
import LON from '../src/config/defaults/10-20/montages/lon.json'
import REC from '../src/config/defaults/10-20/montages/rec.json'
import TRV from '../src/config/defaults/10-20/montages/trv.json'
import REC_1010 from '../src/config/defaults/10-10/montages/rec.json'
import CZREF from '../src/config/extra/montages/10-20-cz-ref.json'
import LAPLACIAN from '../src/config/extra/montages/10-20-laplacian.json'

import FLAT_AVG from './fixtures/flat-montages/10-20-avg.json'
import FLAT_LON from './fixtures/flat-montages/10-20-lon.json'
import FLAT_REC from './fixtures/flat-montages/10-20-rec.json'
import FLAT_TRV from './fixtures/flat-montages/10-20-trv.json'
import FLAT_REC_1010 from './fixtures/flat-montages/10-10-rec.json'
import FLAT_CZREF from './fixtures/flat-montages/10-20-cz-ref.json'
import FLAT_LAPLACIAN from './fixtures/flat-montages/10-20-laplacian.json'

type Channel = BiosignalChannelTemplate & { active?: string, contralateralChannel?: string, reference?: string[] }

const grouped = (template: unknown) => template as BiosignalMontageGroupedTemplate
const flat = (template: unknown) => template as BiosignalMontageTemplate
const names = (template: BiosignalMontageTemplate) => template.channels.map(c => c.name)
/** The channels as the flat template wrote them: pairing is what the grouped templates add. */
const withoutPairs = (template: BiosignalMontageTemplate) => template.channels.map(c => {
    const { contralateralChannel: _pair, ...rest } = c as Channel
    return rest
})

const CASES = [
    ['10-20 avg', AVG, FLAT_AVG],
    ['10-20 lon', LON, FLAT_LON],
    ['10-20 rec', REC, FLAT_REC],
    ['10-20 trv', TRV, FLAT_TRV],
    ['10-10 rec', REC_1010, FLAT_REC_1010],
    ['10-20 cz-ref', CZREF, FLAT_CZREF],
    ['10-20 laplacian', LAPLACIAN, FLAT_LAPLACIAN],
] as const

describe('bundled montage templates', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    test.each(CASES)('%s is a grouped template that expands to its flat fixture', (_name, tpl, old) => {
        const warn = vi.spyOn(Log, 'warn')
        expect(isGroupedTemplate(grouped(tpl))).toBe(true)
        const expanded = resolveMontageReferences(expandMontageTemplate(grouped(tpl)))
        const before = flat(old)
        expect(withoutPairs(expanded)).toEqual(before.channels)
        expect(expanded.name).toBe(before.name)
        expect(expanded.label).toBe(before.label)
        expect(expanded.description).toEqual(before.description)
        expect(expanded.electrodes).toEqual(before.electrodes)
        expect(expanded.reference).toEqual(before.reference)
        expect(expanded.groupHeights).toBeUndefined()
        if (old === FLAT_REC_1010) {
            // The last layout group also holds RES and Photic, which the fixture leaves past the end of its layout.
            expect(expanded.layout).toEqual([...before.layout.slice(0, -1), before.layout.at(-1)! + 2])
        } else {
            expect(expanded.layout).toEqual(before.layout)
        }
        expect(warn).not.toHaveBeenCalled()
    })

    test('the longitudinal montage shows the right chains first in right-first order', () => {
        const right = expandMontageTemplate(grouped(LON), { sideOrder: 'right' })
        expect(names(right).slice(0, 8)).toEqual([
            'fp2-f8', 'f8-t8', 't8-p8', 'p8-o2', 'fp1-f7', 'f7-t7', 't7-p7', 'p7-o1',
        ])
        expect(right.layout).toEqual(flat(FLAT_LON).layout)
    })

    test('the referential montages keep the midline between the sides in both orders', () => {
        for (const tpl of [AVG, REC, CZREF, LAPLACIAN]) {
            const right = expandMontageTemplate(grouped(tpl), { sideOrder: 'right' })
            const sides = right.channels.filter(c => c.modality === 'eeg').map(c => c.laterality)
            const firstMid = sides.indexOf('z')
            const lastMid = sides.lastIndexOf('z')
            expect(sides.slice(0, firstMid).every(s => s === 'd')).toBe(true)
            expect(sides.slice(lastMid + 1).every(s => s === 's')).toBe(true)
        }
    })

    test('the transverse montage runs its rows from right to left in right-first order', () => {
        const right = expandMontageTemplate(grouped(TRV), { sideOrder: 'right' })
        expect(names(right).slice(0, 3)).toEqual(['f8-fp2', 'fp2-fp1', 'fp1-f7'])
        const first = right.channels[0] as Channel
        expect(first.active).toBe('f8')
        expect(first.reference).toEqual(['fp2'])
        expect(right.channels[0].label).toBe('F8-Fp2')
        expect(right.layout).toEqual(flat(FLAT_TRV).layout)
    })

    test('the 10-10 montage alternates its homologous electrodes from the side that comes first', () => {
        const right = expandMontageTemplate(grouped(REC_1010), { sideOrder: 'right' })
        expect(names(right).slice(0, 6)).toEqual(['fp2', 'fp1', 'af4', 'af3', 'af8', 'af7'])
    })

    test('the channels of a homologous pair name each other as contralateral', () => {
        const lon = expandMontageTemplate(grouped(LON))
        const pair = (name: string) => (lon.channels.find(c => c.name === name) as Channel).contralateralChannel
        expect(pair('fp1-f7')).toBe('fp2-f8')
        expect(pair('fp2-f8')).toBe('fp1-f7')
        expect(pair('t9-p9')).toBe('t10-p10')
        expect(pair('fz-cz')).toBeUndefined()
        const avg = expandMontageTemplate(grouped(AVG))
        expect((avg.channels.find(c => c.name === 'o1-avg') as Channel).contralateralChannel).toBe('o2-avg')
    })
})
