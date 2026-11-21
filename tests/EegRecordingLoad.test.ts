/**
 * Unit tests for loading an EEG recording in place: what the load asks for and when, the memory budget that decides
 * whether the recording can be opened at all, and activation, which loads a recording before commissioning its cache.
 * @package    epicurrents/eeg-module
 * @copyright  2026 Sampsa Lohi
 * @license    Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { GenericBiosignalResource } from '@epicurrents/core'
import EegRecording from '../src/EegRecording'
import EegService from '../src/service/EegService'
import { eegStudy } from './eegStudy'

const MB = 1024*1024

const setRuntime = (maxLoadCacheMiB: number | null, dataBlockDuration = 3600) => {
    ;(window as unknown as { __EPICURRENTS__: unknown }).__EPICURRENTS__ = maxLoadCacheMiB === null
        ? undefined
        : {
            RUNTIME: {
                SETTINGS: {
                    modules: { eeg: { events: { ignorePatterns: [], convertPatterns: [] }, skipDefaultSetups: true } },
                    app: { maxLoadCacheSize: maxLoadCacheMiB*MB, dataBlockDuration },
                },
            },
        }
}

const channelsOf = (count: number, seconds: number, samplingRate = 256) =>
    Array.from({ length: count }, (_, i) => ({
        name: `C${i}`, label: `C${i}`, modality: 'eeg', averaged: false, samplingRate,
        unit: 'uV', visible: true, sampleCount: seconds*samplingRate,
    }))

const studyOf = (count: number, seconds: number) =>
    eegStudy(channelsOf(count, seconds), { recordingStartTime: 0, dataUnitCount: seconds, dataUnitDuration: 1 })

const worker = { addEventListener: () => undefined } as unknown as Worker

/** Let the microtasks and timers queued so far run. */
const flush = () => new Promise(resolve => setTimeout(resolve, 0))

type Internals = {
    _applyDefaultSetups: () => Promise<void>
    _completeSetup: () => Promise<void>
    _service: unknown
}

/** A listing that reads `study` when the recording loads. */
const listingOf = (study: unknown) => ({ options: {}, readStudy: vi.fn(async () => study) })

beforeEach(() => {
    setRuntime(100)
})

afterEach(() => {
    vi.restoreAllMocks()
})

describe('loading', () => {
    test('asks for the worker and creates the service only when it loads', async () => {
        vi.spyOn(EegService.prototype, 'setupWorker').mockResolvedValue(100)
        const getWorker = vi.fn(() => worker)
        const rec = new EegRecording('r', studyOf(1, 100), getWorker)
        expect(getWorker).not.toHaveBeenCalled()
        expect((rec as unknown as Internals)._service).toBeNull()
        expect(await rec.load()).toBe(true)
        expect(getWorker).toHaveBeenCalledTimes(1)
        expect((rec as unknown as Internals)._service).toBeInstanceOf(EegService)
    })

    test('is ready only once the worker has answered, with the setups attached before', async () => {
        let answer = (_length: number) => undefined as void
        vi.spyOn(EegService.prototype, 'setupWorker').mockReturnValue(new Promise(resolve => {
            answer = resolve
        }))
        const rec = new EegRecording('r', studyOf(1, 100), () => worker)
        const states: string[] = []
        vi.spyOn(rec as unknown as Internals, '_applyDefaultSetups').mockImplementation(async () => {
            states.push(rec.state)
        })
        const load = rec.load()
        await flush()
        expect(rec.state).toBe('loading')
        answer(300)
        expect(await load).toBe(true)
        expect(rec.state).toBe('ready')
        expect(rec.totalDuration).toBe(300)
        // A recording that reads as ready has its setups, which the activation budget counts derivations from.
        expect(states).toEqual(['loading'])
    })

    test('shares one load between every caller, prepare included', async () => {
        const setupWorker = vi.spyOn(EegService.prototype, 'setupWorker').mockResolvedValue(100)
        const rec = new EegRecording('r', studyOf(1, 100), () => worker)
        const results = await Promise.all([rec.load(), rec.prepare(), rec.load()])
        expect(results).toEqual([true, true, true])
        expect(setupWorker).toHaveBeenCalledTimes(1)
    })

    test('fails with a reason when the worker reports no length', async () => {
        vi.spyOn(EegService.prototype, 'setupWorker').mockResolvedValue(0)
        const rec = new EegRecording('r', studyOf(1, 100), () => worker)
        expect(await rec.load()).toBe(false)
        expect(rec.state).toBe('error')
        expect(rec.errorReason).toBe('Setting up resource failed')
    })

    test('fails with a reason when setting up the worker throws', async () => {
        vi.spyOn(EegService.prototype, 'setupWorker').mockRejectedValue(new Error('no file'))
        const rec = new EegRecording('r', studyOf(1, 100), () => worker)
        expect(await rec.load()).toBe(false)
        expect(rec.errorReason).toBe('Setting up resource failed')
    })

    test('fails with a reason when there is no file worker', async () => {
        const rec = new EegRecording('r', studyOf(1, 100), () => null)
        expect(await rec.load()).toBe(false)
        expect(rec.state).toBe('error')
        expect(rec.errorReason).toBe('No file worker')
    })

    test('a listed recording reads its channels and header from the study it reads', async () => {
        vi.spyOn(EegService.prototype, 'setupWorker').mockResolvedValue(100)
        const rec = new EegRecording('r', undefined, () => worker)
        const study = studyOf(3, 100)
        rec.setListing(listingOf(study) as never)
        expect(rec.isListed).toBe(true)
        expect(rec.channels).toHaveLength(0)
        expect(await rec.load()).toBe(true)
        expect(rec.source).toBe(study)
        expect(rec.channels).toHaveLength(3)
        expect(rec.dataDuration).toBe(100)
    })

    test('a listed recording whose study lacks a header fails with a reason and asks for no worker', async () => {
        const getWorker = vi.fn(() => worker)
        const rec = new EegRecording('r', undefined, getWorker)
        rec.setListing(listingOf({ name: 's', files: [], meta: { channels: [] } }) as never)
        expect(await rec.load()).toBe(false)
        expect(rec.errorReason).toBe('Recording study is incomplete')
        expect(getWorker).not.toHaveBeenCalled()
    })

    test('preload loads a recording that has not loaded, without activating it', async () => {
        vi.spyOn(EegService.prototype, 'setupWorker').mockResolvedValue(100)
        const rec = new EegRecording('r', undefined, () => worker)
        rec.setListing(listingOf(studyOf(1, 100)) as never)
        const complete = vi.spyOn(rec as unknown as Internals, '_completeSetup').mockResolvedValue(undefined)
        expect(await rec.preload()).toBe(true)
        expect(rec.state).toBe('ready')
        expect(complete).toHaveBeenCalledTimes(1)
        expect(rec.isActive).toBe(false)
    })

    test('preload refuses a recording whose load fails', async () => {
        const rec = new EegRecording('r', studyOf(1, 100), () => null)
        const complete = vi.spyOn(rec as unknown as Internals, '_completeSetup')
        expect(await rec.preload()).toBe(false)
        expect(complete).not.toHaveBeenCalled()
    })
})

describe('the memory budget, checked when the recording loads', () => {
    const load = async (seconds: number, count: number, cacheMiB: number | null, blockCap = 3600) => {
        vi.spyOn(EegService.prototype, 'setupWorker').mockResolvedValue(seconds)
        const getWorker = vi.fn(() => worker)
        const rec = new EegRecording('r', studyOf(count, seconds), getWorker)
        setRuntime(cacheMiB, blockCap)
        const loaded = await rec.load()
        return { getWorker, loaded, rec }
    }

    test('a recording that fits whole is loaded', async () => {
        // One channel, 100 s at 256 Hz — 100 kB of floats.
        expect((await load(100, 1, 100)).loaded).toBe(true)
    })

    test('a recording too large to hold whole is still loaded, through the rolling cache', async () => {
        // 32 channels of 24 h is far past a 64 MiB budget, but three blocks of it are not.
        expect((await load(24*3600, 32, 64)).loaded).toBe(true)
    })

    test('the block cap bounds the working set of a recording that would otherwise fit whole', async () => {
        // A generous budget stops growing the block at the configured ceiling rather than at the
        // recording length, which is what keeps the two sides of the cache agreeing.
        expect((await load(8*3600, 4, 512, 600)).loaded).toBe(true)
    })

    test('a recording whose rolling cache cannot fit is refused with a reason, before it starts a worker', async () => {
        // The floor is three 60 s blocks per channel, so a budget under that cannot open the recording
        // at any block size, and the refusal has to name itself rather than opening an empty view.
        const { getWorker, loaded, rec } = await load(24*3600, 64, 1)
        expect(loaded).toBe(false)
        expect(rec.state).toBe('error')
        expect(rec.errorReason).toContain('memory budget')
        expect(getWorker).not.toHaveBeenCalled()
    })

    test('no application runtime refuses the recording rather than opening an unchecked one', async () => {
        // The budget cannot be checked without the app settings, and a recording that went unchecked
        // would be opened as though it had passed.
        const { loaded, rec } = await load(100, 1, null)
        expect(loaded).toBe(false)
        expect(rec.errorReason).toContain('runtime')
    })

    test('a listed recording too large for the budget fails only when it loads', async () => {
        // A recording nobody opens is never refused: the check needs the channels, which a listed recording reads
        // only when it loads.
        setRuntime(1)
        const rec = new EegRecording('r', undefined, () => worker)
        rec.setListing(listingOf(studyOf(64, 24*3600)) as never)
        expect(rec.state).toBe('added')
        expect(await rec.load()).toBe(false)
        expect(rec.errorReason).toContain('memory budget')
    })
})

describe('activation', () => {
    /** A recording with the ACTIVATE listener its constructor registers, and a way to activate it. */
    const withActivation = (rec: () => EegRecording) => {
        const listeners: Record<string, () => unknown> = {}
        const add = vi.spyOn(GenericBiosignalResource.prototype, 'addEventListener')
            .mockImplementation(function (event: unknown, callback: unknown) {
                if (typeof event === 'string') {
                    listeners[event] = callback as () => unknown
                }
            })
        const recording = rec()
        add.mockRestore()
        const complete = vi.spyOn(recording as unknown as Internals, '_completeSetup').mockResolvedValue(undefined)
        const activate = () => {
            ;(recording as unknown as { _isActive: boolean })._isActive = true
            listeners['activate'].call(recording)
        }
        return { activate, complete, recording }
    }

    test('loads a recording that has not loaded and completes its setup once the load has succeeded', async () => {
        let answer = (_length: number) => undefined as void
        vi.spyOn(EegService.prototype, 'setupWorker').mockReturnValue(new Promise(resolve => {
            answer = resolve
        }))
        const { activate, complete, recording } = withActivation(
            () => new EegRecording('r', undefined, () => worker)
        )
        recording.setListing(listingOf(studyOf(1, 100)) as never)
        activate()
        await flush()
        expect(recording.state).toBe('loading')
        // The cache is not commissioned against a worker that has not answered.
        expect(complete).not.toHaveBeenCalled()
        answer(100)
        await flush()
        expect(recording.state).toBe('ready')
        expect(complete).toHaveBeenCalledTimes(1)
    })

    test('commissions the cache of a loaded recording within the activation itself', () => {
        const { activate, complete, recording } = withActivation(
            () => new EegRecording('r', studyOf(1, 100), () => worker)
        )
        ;(recording as unknown as { _state: string })._state = 'ready'
        // No await: the plot requests signals as soon as the recording is active, and the setup has to reach the
        // worker before that request does.
        activate()
        expect(complete).toHaveBeenCalledTimes(1)
    })

    test('leaves the setup of a recording deactivated while it loaded', async () => {
        let answer = (_length: number) => undefined as void
        vi.spyOn(EegService.prototype, 'setupWorker').mockReturnValue(new Promise(resolve => {
            answer = resolve
        }))
        const { activate, complete, recording } = withActivation(
            () => new EegRecording('r', studyOf(1, 100), () => worker)
        )
        activate()
        await flush()
        ;(recording as unknown as { _isActive: boolean })._isActive = false
        answer(100)
        await flush()
        expect(recording.state).toBe('ready')
        expect(complete).not.toHaveBeenCalled()
    })

    test('commissions no cache when the load fails', async () => {
        const { activate, complete, recording } = withActivation(
            () => new EegRecording('r', studyOf(1, 100), () => null)
        )
        activate()
        await flush()
        expect(recording.state).toBe('error')
        expect(complete).not.toHaveBeenCalled()
    })

    test('does nothing for a recording that has no study and no listing', async () => {
        const { activate, complete, recording } = withActivation(() => new EegRecording('r'))
        activate()
        await flush()
        expect(recording.state).toBe('added')
        expect(complete).not.toHaveBeenCalled()
    })
})
