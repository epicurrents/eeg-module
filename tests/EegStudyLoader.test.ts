/**
 * Unit tests for EegStudyLoader: the modality claim every EEG loading path has to make, and the
 * recordings it builds, unloaded, from a read study or from a listing.
 * @package    epicurrents/eeg-module
 * @copyright  2026 Sampsa Lohi
 * @license    Apache-2.0
 */

import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { Mock } from 'vitest'
import type { StudyContext } from '@epicurrents/core/types'
import EegStudyLoader from '../src/loader/EegStudyLoader'
import { SETTINGS_HANDLERS } from './mocks/settings'

const MB = 1024*1024

const setRuntime = (maxLoadCacheMiB: number) => {
    ;(window as unknown as { __EPICURRENTS__: unknown }).__EPICURRENTS__ = {
        RUNTIME: {
            SETTINGS: { ...SETTINGS_HANDLERS, modules: { eeg: {} }, app: { maxLoadCacheSize: maxLoadCacheMiB*MB } },
        },
    }
}

const worker = { addEventListener: () => undefined }

const makeLoader = (getFileTypeWorker = vi.fn((_type: string) => worker as unknown)) => {
    const loader = new EegStudyLoader('n', ['eeg'], {} as never)
    ;(loader as unknown as { _studyImporter: unknown })._studyImporter = { getFileTypeWorker }
    return loader
}

/** A loaded study of `channels` channels, each `seconds` long at `samplingRate`. */
const studyOf = (channels: number, seconds: number, samplingRate = 256) => ({
    name: 'study',
    files: [],
    meta: {
        channels: Array.from({ length: channels }, (_, i) => ({
            name: `C${i}`, label: `C${i}`, modality: 'eeg', averaged: false, samplingRate,
            unit: 'uV', visible: true, sampleCount: seconds*samplingRate,
        })),
        header: { recordingStartTime: 0, dataUnitCount: seconds, dataUnitDuration: 1 },
    },
})

describe('EegStudyLoader modality claim', () => {
    beforeEach(() => setRuntime(1024))

    test('reports the EEG modality', () => {
        expect(makeLoader().resourceModality).toBe('eeg')
    })

    test('claims the study and every one of its signal files, not just the first', () => {
        // A study assembled from several files would otherwise present itself to the service as
        // whichever member happened to sort first.
        const loader = makeLoader()
        const study = {
            modality: 'unknown',
            files: [{ modality: 'signal' }, { modality: 'signal' }, { modality: 'meta' }],
        } as unknown as StudyContext
        return loader.loadFromFile({} as File, undefined, study).then(claimed => {
            expect(claimed?.modality).toBe('eeg')
            expect(claimed?.files.map(f => f.modality)).toEqual(['eeg', 'eeg', 'meta'])
        })
    })

    test('leaves a file of another modality alone', () => {
        const loader = makeLoader()
        const study = { modality: 'x', files: [{ modality: 'video' }] } as unknown as StudyContext
        return loader.loadFromUrl('u', undefined, study).then(claimed => {
            expect(claimed?.files[0].modality).toBe('video')
        })
    })

    test('a study that did not load stays null rather than becoming an empty EEG study', () => {
        return makeLoader().loadFromUrl('u').then(claimed => expect(claimed).toBeNull())
    })

    test('the directory path claims the study too', () => {
        const loader = makeLoader()
        const study = { modality: 'x', files: [{ modality: 'signal' }] } as unknown as StudyContext
        ;(loader as unknown as { _study: unknown })._study = study
        return loader.loadFromDirectory({} as never).then(claimed => {
            expect(claimed?.modality).toBe('eeg')
            expect(claimed?.files[0].modality).toBe('eeg')
        })
    })
})

describe('EegStudyLoader resource construction', () => {
    beforeEach(() => setRuntime(100))

    const build = async (study: unknown, getFileTypeWorker?: Mock<(_type: string) => unknown>) => {
        const loader = makeLoader(getFileTypeWorker)
        ;(loader as unknown as { _study: unknown })._study = study
        return { loader, recording: await loader.getResource() }
    }

    test('builds a recording from the read study, unloaded, for the opening load to finish', async () => {
        const { recording } = await build(studyOf(2, 100))
        expect(recording?.state).toBe('loaded')
        expect(recording?.channels).toHaveLength(2)
    })

    test('asks for no worker until the recording loads', async () => {
        // The budget check runs at load too, so a recording too large for the cache is built all the same and
        // refused when it loads, which is when it is opened.
        const getFileTypeWorker = vi.fn((_type: string) => worker as unknown)
        await build(studyOf(64, 24*3600), getFileTypeWorker)
        expect(getFileTypeWorker).not.toHaveBeenCalled()
    })

    test('a study missing its channels or header yields no resource', async () => {
        expect((await build({ name: 's', files: [], meta: { header: {} } })).recording).toBeNull()
        expect((await build({ name: 's', files: [], meta: { channels: [] } })).recording).toBeNull()
        expect((await build({ files: [], meta: studyOf(1, 10).meta })).recording).toBeNull()
    })

    test('the loaded study is cleared, so a second call does not build the same resource twice', async () => {
        const { loader, recording } = await build(studyOf(1, 100))
        expect(recording).not.toBeNull()
        expect(await loader.getResource()).toBeNull()
    })

    test('keeps the recording it built for a later lookup', async () => {
        const { loader, recording } = await build(studyOf(1, 100))
        expect((loader as unknown as { _resources: unknown[] })._resources).toEqual([recording])
    })
})

describe('EegStudyLoader listing', () => {
    beforeEach(() => setRuntime(100))

    test('lists a recording that has read nothing and asked for no worker', () => {
        const getFileTypeWorker = vi.fn((_type: string) => worker as unknown)
        const recording = makeLoader(getFileTypeWorker)
            .createListedResource({ loader: 'eeg/url', name: 'Listed', source: 'blob:eeg' })
        expect(recording.name).toBe('Listed')
        expect(recording.modality).toBe('eeg')
        expect(recording.source).toBeNull()
        expect(recording.channels).toHaveLength(0)
        expect(getFileTypeWorker).not.toHaveBeenCalled()
    })

    test('creates the listed recording under the modality it is listed as', () => {
        // Core refuses a listing whose resource answers another modality than the one it was listed under.
        const recording = makeLoader()
            .createListedResource({ loader: 'eeg/url', modality: 'ieeg', name: 'Listed', source: 'blob:eeg' })
        expect(recording.modality).toBe('ieeg')
    })

    test('keeps a listed recording out of the list a read study is found in by index', () => {
        // A listing entered between a read and its `getResource` would otherwise take the read study's place.
        const loader = makeLoader()
        loader.createListedResource({ loader: 'eeg/url', name: 'Listed', source: 'blob:eeg' })
        expect((loader as unknown as { _resources: unknown[] })._resources).toEqual([])
    })

    test('gives the listed recording the EEG worker once it asks', () => {
        const getFileTypeWorker = vi.fn((_type: string) => worker as unknown)
        const recording = makeLoader(getFileTypeWorker)
            .createListedResource({ loader: 'eeg/url', name: 'Listed', source: 'blob:eeg' })
        const getWorker = (recording as unknown as { _getWorker: () => unknown })._getWorker
        expect(getWorker()).toBe(worker)
        expect(getFileTypeWorker).toHaveBeenCalledWith('eeg')
    })
})
