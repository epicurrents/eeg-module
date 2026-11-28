/**
 * Unit tests for what a failed or interrupted attempt leaves behind on an EEG recording: a retry after a failed load
 * starts from nothing the failure left, and a setup overtaken by an unload stops where it is.
 * @package    epicurrents/eeg-module
 * @copyright  2026 Sampsa Lohi
 * @license    Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { GenericBiosignalResource } from '@epicurrents/core'
import EegRecording from '../src/EegRecording'
import EegService from '../src/service/EegService'
import { eegStudy } from './eegStudy'
import { SETTINGS_HANDLERS } from './mocks/settings'

const MB = 1024*1024

const channels = Array.from({ length: 2 }, (_, i) => ({
    name: `C${i}`, label: `C${i}`, modality: 'eeg', averaged: false, samplingRate: 256,
    unit: 'uV', visible: true, sampleCount: 100*256,
}))

const study = () => eegStudy(channels, { recordingStartTime: 0, dataUnitCount: 100, dataUnitDuration: 1 })

const worker = () => ({ addEventListener: () => undefined }) as unknown as Worker

/** A promise and the function that resolves it. */
const gate = <T>() => {
    let open = (_value: T) => {}
    const closed = new Promise<T>(resolve => {
        open = resolve
    })
    return { closed, open }
}

type Internals = {
    _completeSetup: () => Promise<void>
    _memoryManager: unknown
    _service: unknown
    _setupListenersAttached: boolean
    _setupRun: Promise<void> | null
    _trendService: unknown
}

beforeEach(() => {
    ;(window as unknown as { __EPICURRENTS__: unknown }).__EPICURRENTS__ = {
        RUNTIME: {
            SETTINGS: {
                ...SETTINGS_HANDLERS,
                modules: { eeg: { events: { ignorePatterns: [], convertPatterns: [] }, skipDefaultSetups: true } },
                app: { maxLoadCacheSize: 100*MB, dataBlockDuration: 3600 },
            },
        },
    }
    ;(EegRecording as unknown as { EVENTS: unknown }).EVENTS =
        (EegRecording as unknown as { EVENTS?: unknown }).EVENTS ?? { INITIAL_SETUP: 'initial-setup' }
})

afterEach(() => {
    vi.restoreAllMocks()
})

describe('retrying a failed load', () => {
    test('loads on a new service, with nothing of the failed attempt left alive', async () => {
        const setupWorker = vi.spyOn(EegService.prototype, 'setupWorker')
            .mockResolvedValueOnce(0)
            .mockResolvedValueOnce(100)
        const destroy = vi.spyOn(EegService.prototype, 'destroy')
        const getWorker = vi.fn(worker)
        const rec = new EegRecording('r', study(), getWorker)
        const internals = rec as unknown as Internals
        expect(await rec.load()).toBe(false)
        expect(rec.state).toBe('error')
        expect(rec.errorReason).toBe('Setting up resource failed')
        // The failed load shut down the service it created.
        expect(internals._service).toBeNull()
        expect(destroy).toHaveBeenCalledTimes(1)
        expect(rec.canRetryLoad).toBe(true)
        const retry = rec.retryLoad()
        expect(rec.state).toBe('loading')
        expect(rec.errorReason).toBe('')
        expect(await retry).toBe(true)
        expect(rec.state).toBe('ready')
        expect(rec.totalDuration).toBe(100)
        expect(getWorker).toHaveBeenCalledTimes(2)
        expect(setupWorker).toHaveBeenCalledTimes(2)
        expect(internals._service).toBeInstanceOf(EegService)
        expect(destroy).toHaveBeenCalledTimes(1)
        expect(internals._setupRun).toBeNull()
    })

    test('replaces the service and the trend worker of a setup that failed after the load', async () => {
        vi.spyOn(EegService.prototype, 'setupWorker').mockResolvedValue(100)
        const rec = new EegRecording('r', study(), worker)
        const internals = rec as unknown as Internals
        expect(await rec.load()).toBe(true)
        const failed = internals._service as EegService
        const destroy = vi.spyOn(failed, 'destroy')
        const trendService = { destroy: vi.fn(async () => undefined) }
        internals._trendService = trendService
        // What a refused allocation leaves: the service in place and the recording in error.
        rec.errorReason = 'Memory allocation failed'
        rec.state = 'error'
        expect(await rec.retryLoad()).toBe(true)
        expect(destroy).toHaveBeenCalledTimes(1)
        expect(trendService.destroy).toHaveBeenCalledTimes(1)
        expect(internals._trendService).toBeNull()
        expect(internals._service).toBeInstanceOf(EegService)
        expect(internals._service).not.toBe(failed)
        expect(rec.state).toBe('ready')
    })

    test('completes the setup of a recording activated while it is retried', async () => {
        vi.spyOn(EegService.prototype, 'setupWorker').mockResolvedValue(100)
        // The mock asset delivers no events, so the listener the constructor registers is kept and called as the bus
        // would call it.
        const listeners: Record<string, () => unknown> = {}
        const add = vi.spyOn(GenericBiosignalResource.prototype, 'addEventListener')
            .mockImplementation(function (event: unknown, callback: unknown) {
                if (typeof event === 'string') {
                    listeners[event] = callback as () => unknown
                }
            })
        // Listed without a study, so the failed read leaves nothing but the listing to retry from.
        const rec = new EegRecording('r', undefined, worker)
        add.mockRestore()
        const readStudy = vi.fn<() => Promise<unknown>>().mockResolvedValueOnce(null).mockResolvedValue(study())
        rec.setListing({ options: {}, readStudy } as never)
        const completeSetup = vi.spyOn(rec as unknown as Internals, '_completeSetup').mockResolvedValue(undefined)
        expect(await rec.load()).toBe(false)
        expect(rec.errorReason).toBe('Reading the study failed')
        // The runtime starts the retry before it activates, so the activation finds the recording loading.
        const retry = rec.retryLoad()
        ;(rec as unknown as { _isActive: boolean })._isActive = true
        listeners['activate'].call(rec)
        expect(await retry).toBe(true)
        await new Promise(resolve => setTimeout(resolve, 0))
        expect(readStudy).toHaveBeenCalledTimes(2)
        expect(rec.state).toBe('ready')
        expect(completeSetup).toHaveBeenCalledTimes(1)
    })
})

describe('a setup overtaken by an unload', () => {
    /** A loaded recording under a memory manager whose allocation request is held open. */
    const heldSetup = () => {
        const rec = new EegRecording('r', study(), worker)
        const internals = rec as unknown as Internals & Record<string, unknown>
        const request = gate<boolean>()
        const requestMemory = vi.fn<() => Promise<boolean>>()
            .mockReturnValueOnce(request.closed)
            .mockResolvedValue(true)
        internals._state = 'ready'
        internals._memoryManager = {}
        internals._service = { isReady: false, requestMemory, onPropertyChange: () => undefined }
        const setupMutex = vi.spyOn(rec, 'setupMutex')
        const cacheSignals = vi.spyOn(rec, 'cacheSignals')
        const releaseBuffers = vi.spyOn(rec, 'releaseBuffers')
        const dispatched = vi.spyOn(rec, 'dispatchEvent')
        vi.spyOn(rec as unknown as { _initTrendService: () => Promise<void> }, '_initTrendService')
            .mockResolvedValue(undefined)
        vi.spyOn(rec as unknown as { _wireMontageDataSources: () => Promise<void> }, '_wireMontageDataSources')
            .mockResolvedValue(undefined)
        return { cacheSignals, dispatched, internals, rec, releaseBuffers, request, requestMemory, setupMutex }
    }

    const phasesOf = (dispatched: ReturnType<typeof heldSetup>['dispatched'], event: string) => {
        return dispatched.mock.calls.filter(call => call[0] === event).map(call => call[1] ?? 'after')
    }

    test('commissions, attaches and dispatches nothing more, and gives back what it had asked for', async () => {
        const { cacheSignals, dispatched, internals, rec, releaseBuffers, request, setupMutex } = heldSetup()
        const setup = internals._completeSetup()
        expect(phasesOf(dispatched, 'initial-setup')).toEqual(['before'])
        await rec.unload()
        expect(releaseBuffers).toHaveBeenCalledTimes(1)
        expect(internals._setupRun).toBeNull()
        // The allocation lands after the unload released the buffers.
        request.open(true)
        await setup
        expect(setupMutex).not.toHaveBeenCalled()
        expect(cacheSignals).not.toHaveBeenCalled()
        expect(internals._setupListenersAttached).toBe(false)
        expect(phasesOf(dispatched, 'initial-setup')).toEqual(['before'])
        expect(phasesOf(dispatched, 'signal-caching-complete')).toEqual([])
        expect(rec.montagesReady).toBe(false)
        expect(rec.state).toBe('ready')
        // Released again, for the allocation that landed late.
        expect(releaseBuffers).toHaveBeenCalledTimes(2)
    })

    test('does not read a request the unload made fail as a failure of the recording', async () => {
        const { internals, rec, request } = heldSetup()
        const setup = internals._completeSetup()
        await rec.unload()
        request.open(false)
        await setup
        expect(rec.state).toBe('ready')
        expect(rec.errorReason).toBe('')
    })

    test('leaves the next activation a setup that runs to completion', async () => {
        const { cacheSignals, dispatched, internals, rec, request, requestMemory, setupMutex } = heldSetup()
        const setup = internals._completeSetup()
        await rec.unload()
        request.open(true)
        await setup
        await internals._completeSetup()
        expect(requestMemory).toHaveBeenCalledTimes(2)
        expect(setupMutex).toHaveBeenCalledTimes(1)
        expect(cacheSignals).toHaveBeenCalledTimes(1)
        expect(internals._setupListenersAttached).toBe(true)
        expect(phasesOf(dispatched, 'initial-setup')).toEqual(['before', 'before', 'after'])
        expect(rec.montagesReady).toBe(true)
    })

    test('leaves alone what a newer setup has commissioned', async () => {
        const { cacheSignals, internals, rec, releaseBuffers, request } = heldSetup()
        const overtaken = internals._completeSetup()
        await rec.unload()
        const newer = internals._completeSetup()
        expect(newer).not.toBe(overtaken)
        request.open(true)
        await Promise.all([overtaken, newer])
        // Only the unload released; the overtaken run found a newer one holding the buffers.
        expect(releaseBuffers).toHaveBeenCalledTimes(1)
        expect(cacheSignals).toHaveBeenCalledTimes(1)
    })

    test('stops on a recording destroyed under it', async () => {
        const { cacheSignals, internals, rec, request, setupMutex } = heldSetup()
        const setup = internals._completeSetup()
        await rec.destroy()
        request.open(true)
        await setup
        expect(setupMutex).not.toHaveBeenCalled()
        expect(cacheSignals).not.toHaveBeenCalled()
        expect(rec.state).toBe('destroyed')
    })

    test('attaches the cache listeners once across setups', async () => {
        const { internals, rec, request } = heldSetup()
        const onPropertyChange = vi.spyOn(rec, 'onPropertyChange')
        request.open(true)
        await internals._completeSetup()
        await rec.unload()
        await internals._completeSetup()
        expect(onPropertyChange.mock.calls.filter(call => call[0] === 'signalCacheStatus')).toHaveLength(1)
    })
})
