/**
 * Unit tests for how the recording publishes the montages it creates. Every change of `montages` is a synchronous
 * dispatch that a viewer answers by re-rendering, so the default montages are published together, and each is
 * commissioned before it is published, since a listener may ask it for signals inside the dispatch.
 * @package    epicurrents/eeg-module
 * @copyright  2026 Sampsa Lohi
 * @license    Apache-2.0
 */

import { afterEach, describe, expect, test, vi } from 'vitest'
import type { BiosignalChannel, BiosignalMontageGroupedTemplate } from '@epicurrents/core/types'
import EegRecording from '../src/EegRecording'
import { eegStudy } from './eegStudy'
import EegMontage from '../src/components/EegMontage'
import { SETTINGS_HANDLERS } from './mocks/settings'

;(window as unknown as { __EPICURRENTS__: unknown }).__EPICURRENTS__ = {
    RUNTIME: { SETTINGS: { ...SETTINGS_HANDLERS, modules: { eeg: {} }, app: {} } },
}

const CHANNELS = [
    { name: 'C3', label: 'C3', modality: 'eeg', averaged: false, samplingRate: 256, unit: 'uV',
      visible: true, sampleCount: 2560 },
] as unknown as BiosignalChannel[]

const SETUP = 'default:10-20'

/** A recording with the default 10-20 setup in place and a mutex to commission montages against. */
const makeRecording = () => {
    const rec = new EegRecording(
        'r',
        eegStudy(CHANNELS, { recordingStartTime: 0, dataUnitCount: 10, dataUnitDuration: 1 }),
        () => ({ addEventListener: () => undefined }) as never,
    )
    const internals = rec as unknown as Record<string, unknown>
    internals._SETTINGS = {
        events: { ignorePatterns: [], convertPatterns: [] },
        defaultSetups: [SETUP],
        defaultMontages: { [SETUP]: [['rec', 'As recorded'], ['avg', 'Average']] },
    }
    internals._setups = [{ name: SETUP, channels: [], missingChannels: [] }]
    internals._mutexProps = { sentinel: true }
    // A service with a buffer range assigned, which is what lets montages be commissioned against the mutex.
    internals._service = { bufferRangeStart: 0 }
    const log: string[] = []
    type Publishing = { _setPropertyValue: (p: string, v: unknown) => void }
    const publish = vi.spyOn(rec as unknown as Publishing, '_setPropertyValue')
    publish.mockImplementation(function (this: Record<string, unknown>, prop: string, value: unknown) {
        if (prop === 'montages') {
            log.push(`publish ${(value as EegMontage[]).map(m => m.name).join(', ')}`)
        }
        this[prop] = value
    })
    return { rec, internals, log, publish }
}

describe('publishing montages', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    test('publishes the default montages once, each commissioned before it', async () => {
        vi.spyOn(EegMontage.prototype, 'mapChannels').mockImplementation(() => [])
        const { rec, internals, log } = makeRecording()
        const commission = async function (this: EegMontage) {
            log.push(`commission ${this.name}`)
            return { success: true } as never
        }
        vi.spyOn(EegMontage.prototype, 'setupServiceWithInputMutex').mockImplementation(commission)
        await (rec as unknown as { _applyDefaultMontages: () => Promise<void> })._applyDefaultMontages()
        const publishes = log.filter(entry => entry.startsWith('publish'))
        expect(publishes).toHaveLength(1)
        // Every montage the publication carries was commissioned before it.
        const published = publishes[0].replace('publish ', '').split(', ')
        expect(published).toEqual(expect.arrayContaining([`${SETUP}:rec`, `${SETUP}:avg`]))
        for (const name of published) {
            expect(log.indexOf(`commission ${name}`)).toBeLessThan(log.indexOf(publishes[0]))
        }
        expect(rec.montages.map(m => m.name)).toEqual(published)
        expect((internals._recordMontage as EegMontage | null)?.name).toBe(`${SETUP}:rec`)
    })

    test('publishes the other default montages when one cannot be commissioned', async () => {
        vi.spyOn(EegMontage.prototype, 'mapChannels').mockImplementation(() => [])
        const destroyed: string[] = []
        vi.spyOn(EegMontage.prototype, 'destroy').mockImplementation(async function (this: EegMontage) {
            destroyed.push(this.name)
        })
        const { rec } = makeRecording()
        vi.spyOn(EegMontage.prototype, 'setupServiceWithInputMutex').mockImplementation(
            async function (this: EegMontage) {
                if (this.name === `${SETUP}:rec`) {
                    throw new Error('refused')
                }
                return { success: true } as never
            }
        )
        await (rec as unknown as { _applyDefaultMontages: () => Promise<void> })._applyDefaultMontages()
        expect(rec.montages.map(m => m.name)).toContain(`${SETUP}:avg`)
        expect(rec.montages.map(m => m.name)).not.toContain(`${SETUP}:rec`)
        // Nothing else holds the montage that failed, so its service is shut down where it was made.
        expect(destroyed).toEqual([`${SETUP}:rec`])
    })

    test('publishes the montages made before one that throws', async () => {
        vi.spyOn(EegMontage.prototype, 'mapChannels').mockImplementation(() => [])
        vi.spyOn(EegMontage.prototype, 'setupServiceWithInputMutex').mockResolvedValue({ success: true } as never)
        const { rec } = makeRecording()
        type Preparing = { _prepareMontage: (...args: unknown[]) => Promise<EegMontage | null> }
        const prepare = (rec as unknown as Preparing)._prepareMontage.bind(rec)
        vi.spyOn(rec as unknown as Preparing, '_prepareMontage').mockImplementation(async (...args: unknown[]) => {
            if (args[0] === `${SETUP}:avg`) {
                throw new Error('failed')
            }
            return prepare(...args)
        })
        const apply = (rec as unknown as { _applyDefaultMontages: () => Promise<void> })._applyDefaultMontages()
        await expect(apply).rejects.toThrow('failed')
        expect(rec.montages.map(m => m.name)).toEqual([`${SETUP}:rec`])
    })

    test('adds a montage that exists already without publishing it again', async () => {
        vi.spyOn(EegMontage.prototype, 'mapChannels').mockImplementation(() => [])
        const { rec, log } = makeRecording()
        const first = await rec.addMontage(`${SETUP}:rec`, 'As recorded', SETUP)
        const again = await rec.addMontage(`${SETUP}:rec`, 'As recorded', SETUP)
        expect(first).not.toBeNull()
        expect(again).toBe(first)
        expect(log.filter(entry => entry.startsWith('publish'))).toHaveLength(1)
        expect(rec.montages).toHaveLength(1)
    })

    test('makes a default montage from the template its entry gives, in the place of the entry', async () => {
        vi.spyOn(EegMontage.prototype, 'mapChannels').mockImplementation(() => [])
        vi.spyOn(EegMontage.prototype, 'setupServiceWithInputMutex').mockResolvedValue({ success: true } as never)
        const { rec, internals } = makeRecording()
        const template = {
            name: 'house-avg',
            label: 'House average',
            electrodes: ['c3'],
            groups: [{
                name: 'left',
                laterality: 's',
                channels: [{ name: 'c3-av', label: 'C3-AV', active: 'c3', reference: { type: 'average' } }],
            }],
        } as unknown as BiosignalMontageGroupedTemplate
        ;(internals._SETTINGS as Record<string, unknown>).defaultMontages = {
            [SETUP]: [['rec', 'As recorded'], ['avg', 'Average reference', template], ['trv', 'Transverse']],
        }
        await (rec as unknown as { _applyDefaultMontages: () => Promise<void> })._applyDefaultMontages()
        const names = rec.montages.map(m => m.name)
        expect(names.slice(0, 3)).toEqual([`${SETUP}:rec`, `${SETUP}:avg`, `${SETUP}:trv`])
        expect(rec.montages[1].label).toBe('Average reference')
        const templates = internals._montageTemplates as Map<string, Map<string, unknown>>
        // The template is registered under the entry's name, whatever its own, so a base named `avg` finds it.
        expect(templates.get(SETUP)?.get('avg')).toEqual({ ...template, name: 'avg' })
        expect(templates.get(SETUP)?.has('house-avg')).toBe(false)
    })

    test('publishes nothing when the setup is missing', async () => {
        const { rec, publish } = makeRecording()
        expect(await rec.addMontage('nowhere:rec', 'As recorded', 'nowhere')).toBeNull()
        expect(publish).not.toHaveBeenCalledWith('montages', expect.anything())
    })
})

describe('grouped montage templates', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    const chan = (name: string, laterality: string) => ({
        active: name, label: name, laterality, modality: 'eeg', name, reference: [], unit: 'uV',
    })
    const BASE = {
        description: '', electrodes: [], label: 'Base', name: 'base',
        reference: { common: false, description: '', label: '', type: '', unit: 'uV' },
        groups: [
            { channels: [chan('c3', 's')], laterality: 's', name: 'central' },
            { channels: [chan('c4', 'd')], laterality: 'd', name: 'central' },
            { channels: [chan('cz', 'z')], laterality: 'z', name: 'midline' },
        ],
    }
    const derived = (base: string) => ({
        base, description: '', electrodes: [], label: 'Derived', layout: ['midline'], name: 'derived',
        reference: BASE.reference,
    })
    /** Names of the groups of the template the recording gave the montage. */
    const groupNames = (montage: unknown) => {
        const template = (montage as { _template: { base?: string, groups: { name: string }[] } })._template
        return template.groups.map(g => g.name)
    }

    test('resolves a template naming a base against a montage added before it', async () => {
        vi.spyOn(EegMontage.prototype, 'mapChannels').mockImplementation(() => [])
        const { rec } = makeRecording()
        expect(groupNames(await rec.addMontage(`${SETUP}:base`, 'Base', SETUP, BASE as never)))
            .toEqual(['central', 'central', 'midline'])
        const montage = await rec.addMontage(`${SETUP}:derived`, 'Derived', SETUP, derived('base') as never)
        expect(groupNames(montage)).toEqual(['midline'])
        expect((montage as unknown as { _template: { base: string } })._template.base).toBe('base')
    })

    test('resolves a base among the default montages of the setup', async () => {
        vi.spyOn(EegMontage.prototype, 'mapChannels').mockImplementation(() => [])
        const { rec } = makeRecording()
        const montage = await rec.addMontage(`${SETUP}:derived`, 'Derived', SETUP, {
            ...derived('lon'), layout: ['midline'],
        } as never)
        expect(groupNames(montage)).toEqual(['midline', 'annotations'])
    })

    test('makes no montage of a template whose base cannot be found', async () => {
        vi.spyOn(EegMontage.prototype, 'mapChannels').mockImplementation(() => [])
        const { rec, publish } = makeRecording()
        expect(await rec.addMontage(`${SETUP}:derived`, 'Derived', SETUP, derived('missing') as never)).toBeNull()
        expect(publish).not.toHaveBeenCalledWith('montages', expect.anything())
    })

    test('builds a montage in the side order of the settings', async () => {
        vi.spyOn(EegMontage.prototype, 'mapChannels').mockImplementation(() => [])
        const { rec, internals } = makeRecording()
        ;(internals._SETTINGS as Record<string, unknown>).montageSideOrder = 'right'
        const montage = await rec.addMontage(`${SETUP}:base`, 'Base', SETUP, BASE as never)
        expect(montage?.sideOrder).toBe('right')
    })

    test('gives every montage the side order when the setting changes', async () => {
        vi.spyOn(EegMontage.prototype, 'mapChannels').mockImplementation(() => [])
        const reorder = vi.spyOn(EegMontage.prototype, 'setSideOrder').mockResolvedValue(true)
        const { rec, internals } = makeRecording()
        await rec.addMontage(`${SETUP}:base`, 'Base', SETUP, BASE as never)
        await rec.addMontage(`${SETUP}:rec`, 'As recorded', SETUP)
        ;(internals._SETTINGS as Record<string, unknown>).montageSideOrder = 'right'
        ;(rec as unknown as { _applyMontageSideOrder: () => void })._applyMontageSideOrder()
        expect(reorder).toHaveBeenCalledTimes(2)
        expect(reorder).toHaveBeenCalledWith('right')
        reorder.mockClear()
        ;(internals._SETTINGS as Record<string, unknown>).montageSideOrder = 'up'
        ;(rec as unknown as { _applyMontageSideOrder: () => void })._applyMontageSideOrder()
        expect(reorder).not.toHaveBeenCalled()
    })
})

describe('user montages', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    const derivation = (active: string, reference: unknown) => ({
        active, label: active, laterality: '', modality: 'eeg', name: active, reference, unit: 'uV',
    })
    const userMontage = (id: string, label = 'Mine', reference: unknown = { type: 'average' }) => ({
        setup: SETUP,
        template: {
            description: '', label, name: `user:${id}`, reference: null,
            groups: [{
                channels: [derivation('c3', reference), derivation('cz', reference)], laterality: '', name: 'g',
            }],
        } as unknown as BiosignalMontageGroupedTemplate,
    })
    const names = (rec: EegRecording) => rec.montages.map(m => m.name)
    /** The setup's channels, which the templates are checked against: two in the recording, one it lacks. */
    const withChannels = (internals: Record<string, unknown>) => {
        internals._setups = [{
            name: SETUP, channels: [{ name: 'c3' }, { name: 'cz' }], missingChannels: [{ name: 'ekg' }],
        }]
    }

    test('adds, rebuilds in place and removes the user montages it is given', async () => {
        vi.spyOn(EegMontage.prototype, 'mapChannels').mockImplementation(() => [])
        const setTemplate = vi.spyOn(EegMontage.prototype, 'setTemplate')
        const { rec, internals } = makeRecording()
        withChannels(internals)
        expect(await rec.setUserMontages([userMontage('a'), userMontage('b')])).toEqual({ 'user:a': [], 'user:b': [] })
        expect(names(rec)).toEqual(['user:a', 'user:b'])
        const a = rec.montages[0]
        // An unchanged montage is left alone, a changed one takes its new template in place.
        expect(await rec.setUserMontages([userMontage('a', 'Renamed'), userMontage('b')])).toEqual({ 'user:a': [] })
        expect(setTemplate).toHaveBeenCalledTimes(1)
        expect(rec.montages[0]).toBe(a)
        expect(a.label).toBe('Renamed')
        await rec.setUserMontages([userMontage('b')])
        expect(names(rec)).toEqual(['user:b'])
    })

    test('ignores montages not named as user montages or for a setup the recording lacks', async () => {
        vi.spyOn(EegMontage.prototype, 'mapChannels').mockImplementation(() => [])
        const { rec, internals } = makeRecording()
        withChannels(internals)
        const shipped = { ...userMontage('x'), template: { ...userMontage('x').template, name: 'avg' } }
        const other = { ...userMontage('y'), setup: 'default:10-10' }
        const draft = { ...userMontage('z'), template: { ...userMontage('z').template, name: 'user:draft' } }
        expect(await rec.setUserMontages([shipped, other, draft])).toEqual({})
        expect(names(rec)).toEqual([])
    })

    test('reports what is wrong with a montage and leaves out one that cannot be used', async () => {
        vi.spyOn(EegMontage.prototype, 'mapChannels').mockImplementation(() => [])
        const { rec, internals } = makeRecording()
        withChannels(internals)
        const unknown = userMontage('a', 'Mine', ['o1'])
        const broken = { ...userMontage('b'), template: { label: 'Broken', name: 'user:b', groups: [] } as never }
        const problems = await rec.setUserMontages([unknown, broken])
        expect(problems['user:a']).toEqual(['Electrodes o1 are not part of the setup.'])
        expect(problems['user:b'].length).toBeGreaterThan(0)
        expect(names(rec)).toEqual(['user:a'])
        // A channel of the setup this recording lacks is no problem; the montage goes without it.
        const lacking = userMontage('c', 'Mine', ['ekg'])
        expect((await rec.setUserMontages([lacking]))['user:c']).toEqual([])
    })

    test('makes a user montage active again when it has to be made anew', async () => {
        vi.spyOn(EegMontage.prototype, 'mapChannels').mockImplementation(() => [])
        const { rec, internals } = makeRecording()
        withChannels(internals)
        await rec.setUserMontages([userMontage('a')])
        await rec.setActiveMontage('user:a')
        vi.spyOn(EegMontage.prototype, 'setTemplate').mockResolvedValue(false)
        await rec.setUserMontages([userMontage('a', 'Changed')])
        expect(rec.activeMontage?.name).toBe('user:a')
        expect(rec.activeMontage?.label).toBe('Changed')
    })

    test('previews a draft in one montage, keeps it on an unusable template and removes it', async () => {
        vi.spyOn(EegMontage.prototype, 'mapChannels').mockImplementation(() => [])
        const { rec, internals } = makeRecording()
        withChannels(internals)
        const first = await rec.setDraftMontage(SETUP, userMontage('anything').template)
        expect(first.montage?.name).toBe(EegRecording.DRAFT_MONTAGE)
        const second = await rec.setDraftMontage(SETUP, userMontage('anything', 'Again').template)
        expect(second.montage).toBe(first.montage)
        const refused = await rec.setDraftMontage(SETUP, { name: 'x', groups: [] } as never)
        expect(refused.montage).toBe(first.montage)
        expect(refused.problems.length).toBeGreaterThan(0)
        expect((await rec.setDraftMontage(SETUP, null)).montage).toBeNull()
        expect(names(rec)).toEqual([])
    })

    test('makes a montage built on another of the user montages after its base', async () => {
        vi.spyOn(EegMontage.prototype, 'mapChannels').mockImplementation(() => [])
        const { rec, internals } = makeRecording()
        withChannels(internals)
        const derived = {
            setup: SETUP,
            template: { base: 'user:base', label: 'Derived', layout: ['g'], name: 'user:derived' } as never,
        }
        expect(await rec.setUserMontages([derived, userMontage('base')])).toEqual({
            'user:base': [], 'user:derived': [],
        })
        expect(names(rec)).toEqual(['user:base', 'user:derived'])
    })

    test('leaves the draft alone when the user montages change', async () => {
        vi.spyOn(EegMontage.prototype, 'mapChannels').mockImplementation(() => [])
        const { rec, internals } = makeRecording()
        withChannels(internals)
        await rec.setDraftMontage(SETUP, userMontage('anything').template)
        await rec.setUserMontages([userMontage('a')])
        await rec.setUserMontages([])
        expect(names(rec)).toEqual([EegRecording.DRAFT_MONTAGE])
    })

    test('runs changes to the user montages one at a time', async () => {
        vi.spyOn(EegMontage.prototype, 'mapChannels').mockImplementation(() => [])
        const { rec, internals } = makeRecording()
        withChannels(internals)
        await Promise.all([
            rec.setUserMontages([userMontage('a')]),
            rec.setUserMontages([userMontage('b')]),
            rec.setDraftMontage(SETUP, userMontage('c').template),
        ])
        expect(names(rec)).toEqual(['user:b', EegRecording.DRAFT_MONTAGE])
    })
})
