/**
 * Epicurrents EEG recording.
 * @package    epicurrents/eeg-module
 * @copyright  2023 Sampsa Lohi
 * @license    Apache-2.0
 */

import {
    BiosignalMutex,
    GenericBiosignalHeader,
    GenericBiosignalResource,
} from '@epicurrents/core'
import { AssetEvents, BiosignalResourceEvents } from '@epicurrents/core/events'
import type { BufferRangeMove } from 'asymmetric-io-mutex'
import { TrendService } from '@epicurrents/core/assets'
import {
    calculateSignalOffsets,
    INDEX_NOT_ASSIGNED,
    isGroupedTemplate,
    markChannelVariants,
    MB_BYTES,
    resolveMontageTemplate,
    resolveTrendEpochLength,
    trendCoveredEnd,
    trendCoveredStart,
    validateMontageTemplate,
} from '@epicurrents/core/util'
import type {
    AnnotationEventTemplate,
    AnnotationLabelTemplate,
    BiosignalAnnotationEvent,
    BiosignalChannel,
    BiosignalConfig,
    BiosignalDataService,
    BiosignalMontage,
    BiosignalMontageGroupedTemplate,
    BiosignalMontageTemplate,
    BiosignalSetup,
    BiosignalTrend,
    BiosignalTrendType,
    ConfigBiosignalSetup,
    ConfigMapChannels,
    ConfigStudyLoader,
    MemoryManager,
    PropertyChangeContext,
    SafeObject,
    StudyContext,
    SourceChannel,
} from '@epicurrents/core/types'
import EegEvent from './components/EegEvent'
import EegLabel from './components/EegLabel'
import EegService from './service/EegService'
import {
    EegAmplitudeIntegratedTrend,
    EegCascadeMontage,
    EegFrequencyRatioTrend,
    EegPdBsiTrend,
    EegSpectrogramTrend,
    EegMontage,
    EegSetup,
    EegSourceChannel,
    EegTrend,
    EegVideo,
} from './components'
import type { EegModuleSettings, EegResource, EegUserMontage, TrendDerivation } from './types'
import Log from 'scoped-event-log'

const SCOPE = 'EegRecording'
/** The error reason of a recording whose signal cache could not be filled, with the likely cause as a hint. */
const SIGNAL_CACHING_FAILED =
    'Signal caching failed; the recording may be too large for the configured memory budget'
/** Pause before a trend computation that stopped at signal still being written is asked to continue. */
const TREND_RETRY_DELAY_MS = 250

/** Narrow the `unknown` of a rejection or a caught throw to what the logger's error slot takes. */
const asError = (reason: unknown) => {
    return reason instanceof Error ? reason : new Error(String(reason))
}

import DEFAULT_1010 from '#config/defaults/10-10/setup.json'
import DEFAULT_1010_REC from '#config/defaults/10-10/montages/rec.json'
import DEFAULT_1020 from '#config/defaults/10-20/setup.json'
import DEFAULT_1020_AVG from '#config/defaults/10-20/montages/avg.json'
import DEFAULT_1020_LON from '#config/defaults/10-20/montages/lon.json'
import DEFAULT_1020_REC from '#config/defaults/10-20/montages/rec.json'
import DEFAULT_1020_TRV from '#config/defaults/10-20/montages/trv.json'

// Additional montages.
import EXTRA_1020_CZREF from '#config/extra/montages/10-20-cz-ref.json'
import EXTRA_1020_LAPLACIAN from '#config/extra/montages/10-20-laplacian.json'

/** A montage template, flat or grouped. */
type MontageTemplate = BiosignalMontageTemplate | BiosignalMontageGroupedTemplate

/**
 * EEG recording resource.
 */
export default class EegRecording extends GenericBiosignalResource implements EegResource {
    static readonly DEFAULT_MONTAGES = new Map<string, {
        setup: ConfigBiosignalSetup,
        montages: { [montage: string]: MontageTemplate },
    }>([
        ['default:10-20', {
            setup: DEFAULT_1020 as ConfigBiosignalSetup,
            montages: {
                avg: DEFAULT_1020_AVG as MontageTemplate,
                lon: DEFAULT_1020_LON as MontageTemplate,
                rec: DEFAULT_1020_REC as MontageTemplate,
                trv: DEFAULT_1020_TRV as MontageTemplate,
            }
        }],
        // The 10-10 array, for a recording whose montages reach past the 19 electrodes of the 10-20
        // system. Registered but not in the shipped `defaultSetups`: a deployment that wants it names
        // it there, and one that does not is not given 74 electrodes of channel matching it has no
        // signals for.
        ['default:10-10', {
            setup: DEFAULT_1010 as ConfigBiosignalSetup,
            montages: {
                rec: DEFAULT_1010_REC as MontageTemplate,
            }
        }]
    ])
    /** Name of the montage a template being edited is previewed in; see {@link setDraftMontage}. */
    static readonly DRAFT_MONTAGE = 'user:draft'
    static readonly EXTRA_MONTAGES = new Map<string, MontageTemplate[]>([
        ['default:10-20', [
            EXTRA_1020_CZREF as MontageTemplate,
            EXTRA_1020_LAPLACIAN as MontageTemplate,
        ]],
    ])
    static readonly EXTRA_SETUPS = [] as ConfigBiosignalSetup[]
    /** Prefix of the name of every montage a user has defined; it keeps their names apart from the shipped ones. */
    static readonly USER_MONTAGE_PREFIX = 'user:'

    /**
     * Whether `study` carries what a recording is built from: a name, and the channels and the header in `meta`.
     * @param study - The study context to check.
     */
    static isCompleteStudy (study: StudyContext) {
        const meta = study.meta as { channels?: unknown, header?: unknown } | undefined
        return !!study.name && Array.isArray(meta?.channels) && !!meta?.header
    }

    /** The display view start can be optionally updated here after signals are processed and actually displayed. */
    protected _displayViewStart: number = 0
    protected _formatHeader: object | null = null
    /** Gives the worker the service runs on, asked for only when the recording loads. */
    protected _getWorker: (() => Worker | null) | null
    /** Header of the recording's file, read from the study; null until the study has been read. */
    protected _headers: GenericBiosignalHeader | null = null
    /** Set once initial setup has added every montage the recording makes for itself; see {@link montagesReady}. */
    protected _montagesReady = false
    /**
     * Templates of the montages added to the recording, by setup name and template name, so that a grouped template
     * naming a base can be resolved against a montage added before it.
     */
    protected _montageTemplates = new Map<string, Map<string, MontageTemplate>>()
    /**
     * In-flight teardown started by deactivation, or `null` when no teardown is pending. The
     * `isActive` setter flips the active flag synchronously and runs {@link unload} in the
     * background; this holds that promise so {@link awaitDeactivation} can let a caller block on
     * the real release completing.
     */
    protected _pendingDeactivation: Promise<void> | null = null
    /** A shorthand for accessing EEG module settings from the global runtime. */
    protected _SETTINGS = (window.__EPICURRENTS__?.RUNTIME?.SETTINGS.modules.eeg as EegModuleSettings) || null
    /**
     * Identifies the current setup run. {@link _supersedeSetup} moves it on, so a run that started under an earlier
     * value has been superseded; {@link _isSetupSuperseded} is the check.
     */
    protected _setupGeneration = 0
    /** Set once the listeners that follow the signal cache are attached; they belong to the recording, not a run. */
    protected _setupListenersAttached = false
    /**
     * The generation the newest setup run started under. Equal to {@link _setupGeneration} while a run that has not
     * been superseded holds what a setup commissions, which a superseded run then leaves alone.
     */
    protected _setupOwnerGeneration = -1
    /** The setup in progress, shared by every call to {@link _completeSetup} made while it runs. */
    protected _setupRun: Promise<void> | null = null
    protected _setups: BiosignalSetup[] = []
    /** Tracks whether signal caching has completed at least once for this recording. */
    protected _signalCachingComplete = false
    /**
     * The range each trend's latest computation was asked to cover, by trend name. A computation that leaves part of
     * it uncomputed stopped at signal not yet readable.
     */
    protected _trendRequested = new Map<string, number[]>()
    /** Trends waiting to retry a computation that stopped short, by name. */
    protected _trendRetries = new Map<string, ReturnType<typeof setTimeout>>()
    /**
     * Set of trend types that have been explicitly requested via {@link ensureTrendSetup}.
     * Once a type is in this set every subsequent `_setupTrend` invocation proceeds regardless
     * of `autoCompute` — so montage changes and recompute requests always rebuild trends for
     * types the user has already opened. The on-demand semantics still hold: nothing happens
     * until the UI first requests setup for a given type.
     */
    protected _trendsEnabled = new Set<BiosignalTrendType>()
    /** Dedicated trend service — created on first activation, shared by all trends. */
    protected _trendService: import('@epicurrents/core/types').BiosignalTrendService | null = null
    /** Counts the setups and the destroy of the trend service, so a setup can tell that it was superseded while
     *  it waited. */
    protected _trendServiceRun = 0
    /** Why the trend service could not be created, once setup has given up on it. While this is
     *  null and the service is missing, setup has simply not reached it yet. */
    protected _trendServiceUnavailable: string | null = null
    /** Set when a `_setupTrend` call is already scheduled for the next microtask.
     *  Prevents double-computation when `SIGNAL_CACHING_COMPLETE` and the `activeMontage`
     *  property-change handler both fire in the same synchronous turn. */
    protected _trendSetupScheduled = false
    /**
     * Changes to the user's montages and the draft, run one at a time: each removes and adds montages, which would
     * interleave if a second change started while the first awaits its montages.
     */
    protected _userMontageQueue = Promise.resolve() as Promise<unknown>
    /** The user's montages on this recording by name, each with the setup and template it was last made from. */
    protected _userMontages = new Map<string, string>()
    protected _videos: EegVideo[] = []

    /**
     * Create a new EEG recording. It starts no worker and reserves no memory: the recording is checked against the
     * memory budget and its service is created and set up when it loads, and the signal cache is commissioned when it
     * is first activated after that.
     * @param name - Recording name; this will be displayed in the UI.
     * @param source - Recording source as a study context carrying the channels and the header in `meta`; absent for a listed recording until its study is read.
     * @param getWorker - Gives the worker for the EEG service when the recording loads; without one the load fails.
     * @param memoryManager - Shared-memory manager; kept only while `eeg.useMemoryManager` is on.
     * @param config - Resource overrides: `modality`, and `formatHeader` in place of the one in the study.
     */
    constructor (
        name: string,
        source?: StudyContext,
        getWorker?: () => Worker | null,
        memoryManager?: MemoryManager,
        config = {} as BiosignalConfig
    ) {
        super(name, config?.modality || 'eeg', source)
        if (!this._SETTINGS) {
            Log.error(`EEG settings not found in the global Epicurrents runtime.`, SCOPE)
        }
        this._getWorker = getWorker ?? null
        if (memoryManager && this._SETTINGS?.useMemoryManager) {
            this.setMemoryManager(memoryManager)
        }
        if (config.formatHeader) {
            this._formatHeader = config.formatHeader
        }
        // Grouped montages follow the reader's side order; the handler is removed with the recording.
        window.__EPICURRENTS__?.RUNTIME?.SETTINGS.addPropertyUpdateHandler(
            'eeg.montageSideOrder',
            () => this._applyMontageSideOrder(),
            this.id,
        )
        // Listen to is-active changes.
        this.addEventListener(AssetEvents.ACTIVATE, () => {
            // The ACTIVATE event fires for both 'before' and 'after' phases. Skip 'before':
            // _isActive is false then, so cacheSignals() would return immediately, and the
            // 'after' handler would see isReady=true (set by 'before' setup) and skip everything
            // — leaving the SAB initialized but never populated with actual signal data.
            if (!this._isActive) {
                return
            }
            // A load already reading the study of a listed recording is joined: its state is `loading`, which is
            // neither listed nor, until the read lands, holding a source.
            if (!this._source && !this.isListed && this._state !== 'loading') {
                return
            }
            // The listener slot is synchronous, so the setup's failure has to be caught here or it surfaces as an
            // unhandled rejection with the recording left half set up and nothing said about it.
            const completeSetup = () => this._completeSetup().catch((e: unknown) => {
                Log.error(`Completing setup of the EEG recording failed.`, SCOPE, asError(e))
            })
            // A loaded recording commissions its cache within this dispatch. The plot asks for signals as soon as it
            // sees the recording active, and a setup deferred past the dispatch reaches the worker after that request,
            // which then fails and leaves the window short of data.
            if (this._state === 'ready') {
                completeSetup()
                return
            }
            // A recording that has not loaded is loaded first, and its cache is commissioned only once that load has
            // succeeded, on a recording still active by then.
            this.load().then(async loaded => {
                if (loaded && this._isActive) {
                    await completeSetup()
                }
            }).catch((e: unknown) => {
                Log.error(`Loading the EEG recording on activation failed.`, SCOPE, asError(e))
            })
        }, this.id)
        if (source && EegRecording.isCompleteStudy(source)) {
            this._readSource(source)
        }
    }

    get channels () {
        return this._channels
    }
    set channels (value: SourceChannel[]) {
        this._channels = value
        this._relaySourceChannelChanges(value)
    }

    get events () {
        return super.events
    }
    set events (events: BiosignalAnnotationEvent[]) {
        if (!this._SETTINGS) {
            return
        }
        annotation_loop:
        for (let i=0; i<events.length; i++) {
            const evt = events[i]
            for (const ignorePat of this._SETTINGS.events.ignorePatterns) {
                const patRegExp = new RegExp(ignorePat)
                if (evt.label.match(patRegExp)) {
                    events.splice(i, 1)
                    i--
                    continue annotation_loop
                }
            }
            for (const [convertPat, replaceProps] of this._SETTINGS.events.convertPatterns) {
                const patRegExp = new RegExp(convertPat)
                if (evt.label.match(patRegExp)) {
                    evt.annotator = replaceProps.annotator || evt.annotator
                    evt.channels = replaceProps.channels
                    evt.class = replaceProps.class
                    evt.label = evt.label.replace(patRegExp, replaceProps.label)
                    evt.priority = replaceProps.priority
                    evt.text = replaceProps.text
                    evt.type = replaceProps.type
                    // Don't break after first, label may match multiple patterns.
                }
            }
        }
        super.events = events
    }

    get hasVideo () {
        return (this._videos.length > 0)
    }
    get isActive () {
        return this._isActive
    }
    set isActive (value: boolean) {
        // Check if disabling has side effects.
        if (this._SETTINGS?.unloadOnClose && this._service?.isReady) {
            // `_isActive` must flip synchronously, before the teardown starts: the guarantee this
            // setter makes is that no observer can see a deactivating recording as active, not even
            // for a microtask. A resource lookup that lands in such a window binds to a recording
            // whose mutex is about to be nulled, and every signal request against it then fails.
            // The release itself is asynchronous and runs in the background; a caller that needs to
            // know when it has finished awaits `awaitDeactivation` or watches the service's
            // `isReady` property.
            const prev = this._isActive
            this.dispatchEvent(value ? AssetEvents.ACTIVATE : AssetEvents.DEACTIVATE, 'before')
            this.dispatchPropertyChangeEvent('isActive', value, prev, 'before')
            this._isActive = value
            this.dispatchPropertyChangeEvent('isActive', value, prev, 'after')
            this.dispatchEvent(value ? AssetEvents.ACTIVATE : AssetEvents.DEACTIVATE, 'after')
            // The synchronous flip above lets the runtime iteration see the new active resource
            // immediately, but the actual buffer release runs here in the background. Hold the
            // promise so `awaitDeactivation` can block a following allocation (the resource switch
            // under the memory manager) until this resource has finished releasing and rearranging
            // the shared buffer — otherwise the next recording's caching races the rearrange and
            // reads a moved/zeroed buffer region.
            const deactivation = this.unload().catch((e: unknown) => {
                Log.error(`Async unload failed: ${(e as Error)?.message ?? e}`, SCOPE)
            })
            this._pendingDeactivation = deactivation
            void deactivation.finally(() => {
                // Only clear if a newer deactivation hasn't already replaced this one.
                if (this._pendingDeactivation === deactivation) {
                    this._pendingDeactivation = null
                }
            })
        } else {
            // Default to base class implementation.
            super.isActive = value
        }
    }
    get montagesReady () {
        return this._montagesReady
    }
    get videos () {
        return this._videos
    }
    set videos (videos: EegVideo[]) {
        this._videos = videos
    }

    /**
     * Apply default + extra montages to the recording. Runs from the ACTIVATE handler after the
     * SAB is in place — `addMontage` needs the worker mutex to commission the montage processor.
     */
    protected async _applyDefaultMontages (): Promise<void> {
        if (!this._SETTINGS || this._SETTINGS.skipDefaultSetups) {
            return
        }
        // Every default montage is commissioned before any is published, and they are published together: each
        // change of `montages` is a synchronous dispatch that listeners answer by re-rendering, so publishing them one
        // at a time repeats that work once per montage.
        const created: EegMontage[] = []
        try {
            await this._prepareDefaultMontages(created)
        } finally {
            // Also when one of them throws: the montages made before it are commissioned, and unpublished they
            // would be neither usable nor destroyed with the recording.
            if (created.length) {
                this._setPropertyValue('montages', [...this.montages, ...created])
            }
        }
    }

    /**
     * Apply the deployment's default + extra setups to the recording. Runs from the load so
     * the setups (and their `SetupDerivation` entries) are attached before the resource is
     * activated and the SAB is sized — that lets the activation-time memory budgeter count
     * derivation slots alongside source channels.
     *
     * Idempotent: `addSetup` already short-circuits on a name collision, so a second load is safe.
     */
    // eslint-disable-next-line @typescript-eslint/require-await -- overrides an async base method.
    protected override async _applyDefaultSetups (): Promise<void> {
        if (!this._SETTINGS) {
            return
        }
        // Calculate raw channel offset properties. Setup-independent — runs even when default
        // setups are disabled.
        calculateSignalOffsets(this._channels, Object.assign({ isRaw: true, layout: [] }, this._SETTINGS))
        if (this._SETTINGS.skipDefaultSetups || !this._SETTINGS.defaultSetups?.length) {
            return
        }
        for (const name of this._SETTINGS.defaultSetups || []) {
            const template = EegRecording.DEFAULT_MONTAGES.get(name)?.setup
            if (!template) {
                Log.error(`Default setup '${name}' not found.`, SCOPE)
                continue
            }
            this.addSetup(template, this._channels)
            Log.debug(`Added default setup '${name}'.`, SCOPE)
        }
        for (const setup of EegRecording.EXTRA_SETUPS) {
            this.addSetup(setup, this._channels)
            Log.debug(`Added extra setup '${setup.name}'.`, SCOPE)
        }
    }

    /** Give every montage of the recording the side order the settings hold. */
    protected _applyMontageSideOrder () {
        const order = this._SETTINGS?.montageSideOrder
        if (order !== 'left' && order !== 'right') {
            Log.warn(`Montage side order '${String(order)}' is neither 'left' nor 'right'; it was ignored.`, SCOPE)
            return
        }
        for (const montage of this.montages) {
            montage.setSideOrder(order).catch((e: unknown) => {
                Log.error(`Changing the side order of montage '${montage.name}' failed.`, SCOPE, asError(e))
            })
        }
    }

    /**
     * Make or update the user montage its template names, after checking the template against the setup. A montage of
     * that name already on the same setup takes the new template in place, which keeps its worker; otherwise the
     * montage is made anew, and made active again if the one it replaces was.
     * @param setup - Name of the setup the montage is for.
     * @param template - The montage's grouped template, as the user defined it.
     * @returns The montage, or null if it could not be made, and what was wrong with the template.
     */
    protected async _applyUserMontage (
        setup: string,
        template: BiosignalMontageGroupedTemplate,
    ): Promise<{ montage: BiosignalMontage | null, problems: string[] }> {
        const known = this._setups.find(s => s.name === setup)
        if (!known) {
            return { montage: null, problems: [`Setup '${setup}' is not part of this recording.`] }
        }
        // The setup's channels this recording lacks are still the setup's, and a montage of it simply goes without them.
        const channels = [...known.channels, ...known.missingChannels].map(c => c.name)
        const { problems, template: valid } = validateMontageTemplate(template, channels)
        if (!valid) {
            return { montage: null, problems }
        }
        const name = valid.name
        const resolved = resolveMontageTemplate(valid, base => this._findMontageTemplate(setup, base))
        if (!resolved) {
            return { montage: null, problems: [...problems, `Base montage '${valid.base}' is not available.`] }
        }
        // The draft is not one of the user's montages, which `setUserMontages` removes when its list leaves them out.
        const track = (made: string) => {
            if (made !== EegRecording.DRAFT_MONTAGE) {
                this._userMontages.set(made, JSON.stringify([setup, template]))
            }
        }
        const existing = this.montages.find(m => m.name === name)
        if (existing?.setup.name === setup && (await existing.setTemplate(resolved))) {
            existing.label = valid.label
            this._registerMontageTemplate(setup, valid)
            track(name)
            return { montage: existing, problems }
        }
        const wasActive = !!existing && this.activeMontage === existing
        if (existing) {
            await this.removeMontage(name)
        }
        const montage = await this.addMontage(name, valid.label, setup, valid)
        if (montage) {
            track(name)
            if (wasActive) {
                await this.setActiveMontage(name)
            }
        }
        return { montage, problems }
    }

    /**
     * Attach the listeners that follow the signal cache and drive progressive trend computation: trends start as soon
     * as the first full epoch is cached and extend as caching advances. Attached once however many setups run, since
     * they belong to the recording rather than to a run, and a second pair would build and extend every trend twice.
     *
     * Trends read raw signals from the shared buffer directly and are montage-independent, so nothing here follows
     * `activeMontage`: a montage switch must not trigger a trend rebuild.
     */
    protected _attachCacheListeners () {
        if (this._setupListenersAttached) {
            return
        }
        this._setupListenersAttached = true
        // Each change either builds the trend objects (first time) or extends existing ones.
        this.onPropertyChange('signalCacheStatus', () => {
            if (!this._trendService) {
                return
            }
            // Forward interruptions whenever we have new ones — the processor needs
            // them to map recording time → data time correctly for gap-containing files.
            if (this._interruptions.size > 0) {
                this._trendService.setInterruptions(this._interruptions)
            }
            if (this._trends.size === 0) {
                // First epoch available — try to build trend objects now.
                this._scheduleTrendSetup()
            } else {
                // Trends already exist — extend to cover newly cached signal.
                this._extendTrendsToCache()
            }
        }, this.id)
        this.addEventListener(BiosignalResourceEvents.SIGNAL_CACHING_COMPLETE, () => {
            this._signalCachingComplete = true
            if (this._trendService) {
                if (this._interruptions.size > 0) {
                    this._trendService.setInterruptions(this._interruptions)
                }
                // Final pass to catch any epochs between the last cache update
                // and the true recording end.
                this._extendTrendsToCache()
            }
            // Schedule setup for the case where trends were not yet built
            // (e.g. autoCompute=false and the user toggled the strip on late).
            this._scheduleTrendSetup()
        }, this.id)
    }

    /**
     * Create and register `EegAmplitudeIntegratedTrend` objects for each entry in
     * `settings.aeeg.derivations` that can be resolved against the recording setup.
     * Computation starts immediately up to the currently cached signal end and is
     * extended automatically as caching progresses.
     */
    protected _buildAmplitudeTrends () {
        const settings = this._SETTINGS
        if (!settings?.aeeg || !this._setup) {
            return
        }
        if (!settings.aeeg.autoCompute && !this._trendsEnabled.has('amplitude')) {
            return
        }
        // Skip if amplitude trends already exist. Check the type explicitly so that
        // spectrogram (or other) trends already in the map don't block amplitude builds
        // — the two types can coexist briefly during a type switch.
        const hasAmplitude = [...this._trends.values()].some(t => t.derivation.type === 'amplitude')
        if (hasAmplitude) {
            return
        }
        const epochLength = resolveTrendEpochLength(this.totalDuration, settings.trends?.amplitude)
        if (!epochLength) {
            Log.warn(`Cannot build amplitude trends: no epoch length configured or derivable.`, SCOPE)
            return
        }
        if (!this._trendService) {
            this._reportMissingTrendService('amplitude trends')
            return
        }
        const cachedEnd = this._signalCacheStatus[1]
        if (cachedEnd < epochLength) {
            Log.debug(
                `Not enough signal cached yet (${cachedEnd}s < ${epochLength}s epoch); deferring trend setup.`,
                SCOPE
            )
            return
        }
        const service = this._trendService
        for (const entry of settings.aeeg.derivations) {
            const trend = new EegAmplitudeIntegratedTrend(
                `aeeg-${entry.id}`,
                entry.label,
                service,
                { epochLength, epochStep: settings.trends?.amplitude?.epochStep },
            )
            const resolved = trend.tryResolveDerivation(this._setup, entry.candidates)
            if (!resolved) {
                Log.debug(`No aEEG candidate resolved for '${entry.label}'.`, SCOPE)
                continue
            }
            this._setupTrend(trend)
        }
    }

    /**
     * Create and register a single `EegPdBsiTrend` covering all configured homologous
     * electrode pairs (`settings.pdbsi.pairs`). One trend, one composite per-epoch value.
     */
    protected _buildPdBsiTrends () {
        const settings = this._SETTINGS
        if (!settings?.pdbsi || !this._setup) {
            return
        }
        if (!this._trendsEnabled.has('pdbsi')) {
            return
        }
        const hasPdbsi = [...this._trends.values()].some(t => t.derivation.type === 'pdbsi')
        if (hasPdbsi) {
            return
        }
        const mathCfg = settings.trends?.pdbsi
        const epochLength = resolveTrendEpochLength(this.totalDuration, mathCfg)
        if (!epochLength) {
            Log.warn(`Cannot build pdBSI trend: no epoch length configured or derivable.`, SCOPE)
            return
        }
        // Same Proxy-cloning workaround as in `_buildRatioTrends`.
        const band: [number, number] = [
            mathCfg?.band?.[0] ?? 1,
            mathCfg?.band?.[1] ?? 4,
        ]
        const averageReference = mathCfg?.averageReference ?? true
        const pairs = settings.pdbsi.pairs
        if (!pairs?.length) {
            Log.debug(`Cannot build pdBSI trend: no pair config in settings.pdbsi.pairs.`, SCOPE)
            return
        }
        if (!this._trendService) {
            this._reportMissingTrendService('the pdBSI trend')
            return
        }
        const cachedEnd = this._signalCacheStatus[1]
        if (cachedEnd < epochLength) {
            return
        }
        const trend = new EegPdBsiTrend(
            'pdbsi',
            'pdBSI',
            this._trendService,
            { epochLength, epochStep: mathCfg?.epochStep, band },
        )
        const resolved = trend.tryResolvePairs(this._setup, pairs, { averageReference })
        if (!resolved) {
            Log.debug(`pdBSI trend: no configured pair resolves against the recording setup.`, SCOPE)
            return
        }
        this._setupTrend(trend)
    }

    /**
     * Create and register `EegFrequencyRatioTrend` objects for each entry in
     * `settings.ratio.derivations` (falling back to the aEEG derivations). Follows the same
     * progressive-caching pattern as the other build hooks.
     */
    protected _buildRatioTrends () {
        const settings = this._SETTINGS
        const derivations = this._trendDerivations(settings?.ratio?.derivations)
        if (!derivations.length || !this._setup) {
            return
        }
        if (!this._trendsEnabled.has('ratio')) {
            return
        }
        const hasRatio = [...this._trends.values()].some(t => t.derivation.type === 'ratio')
        if (hasRatio) {
            return
        }
        const ratioCfg = settings.trends?.ratio
        const epochLength = resolveTrendEpochLength(this.totalDuration, ratioCfg)
        if (!epochLength) {
            Log.warn(`Cannot build ratio trends: no epoch length configured or derivable.`, SCOPE)
            return
        }
        // Index-copy the band arrays into plain tuples. The settings store is a Vue
        // reactive Proxy and arrays on it are Proxy-wrapped — passing one through
        // postMessage triggers a DataCloneError because Proxies aren't structured-clonable.
        const numeratorBand: [number, number] = [
            ratioCfg?.numeratorBand?.[0] ?? 4,
            ratioCfg?.numeratorBand?.[1] ?? 8,
        ]
        const denominatorBand: [number, number] = [
            ratioCfg?.denominatorBand?.[0] ?? 8,
            ratioCfg?.denominatorBand?.[1] ?? 13,
        ]
        const averageReference = ratioCfg?.averageReference ?? true
        if (!this._trendService) {
            this._reportMissingTrendService('ratio trends')
            return
        }
        const cachedEnd = this._signalCacheStatus[1]
        if (cachedEnd < epochLength) {
            return
        }
        const service = this._trendService
        for (const entry of derivations) {
            const trend = new EegFrequencyRatioTrend(
                `ratio-${entry.id}`,
                entry.label,
                service,
                { epochLength, epochStep: ratioCfg?.epochStep, numeratorBand, denominatorBand },
            )
            const resolved = trend.tryResolveDerivation(this._setup, entry.candidates, { averageReference })
            if (!resolved) {
                Log.debug(`No ratio candidate resolved for '${entry.label}'.`, SCOPE)
                continue
            }
            this._setupTrend(trend)
        }
    }

    /**
     * Create and register `EegSpectrogramTrend` objects for each entry in
     * `settings.spectrogram.derivations` (falling back to the aEEG derivations).
     * Follows the same progressive-caching pattern as `_buildAmplitudeTrends`.
     */
    protected _buildSpectrogramTrends () {
        const settings = this._SETTINGS
        const derivations = this._trendDerivations(settings?.spectrogram?.derivations)
        if (!derivations.length || !this._setup) {
            return
        }
        if (!this._trendsEnabled.has('spectrogram')) {
            return
        }
        const hasSpectrogram = [...this._trends.values()].some(t => t.derivation.type === 'spectrogram')
        if (hasSpectrogram) {
            return
        }
        const specCfg = settings.trends?.spectrogram
        const epochLength = resolveTrendEpochLength(this.totalDuration, specCfg)
        if (!epochLength) {
            Log.warn(`Cannot build spectrogram trends: no epoch length configured or derivable.`, SCOPE)
            return
        }
        const maxFreqHz   = specCfg?.maxFreqHz   ?? 30
        if (!this._trendService) {
            this._reportMissingTrendService('spectrogram trends')
            return
        }
        const cachedEnd = this._signalCacheStatus[1]
        if (cachedEnd < epochLength) {
            return
        }
        if (!(this._samplingRate ?? 0)) {
            Log.warn(`Cannot build spectrogram trends: input sampling rate unknown.`, SCOPE)
            return
        }
        // Fixed output bin count: one per Hz, matching maxFreqHz.
        // TrendProcessor aggregates raw FFT bins into these output bins so the
        // signal layout is epoch-length-independent (always maxFreqHz bins/epoch).
        const frequencyBins = maxFreqHz
        const averageReference = specCfg?.averageReference ?? false
        const service = this._trendService
        for (const entry of derivations) {
            const trend = new EegSpectrogramTrend(
                `spectrogram-${entry.id}`,
                entry.label,
                service,
                { epochLength, epochStep: specCfg?.epochStep, maxFreqHz, frequencyBins },
            )
            const resolved = trend.tryResolveDerivation(this._setup, entry.candidates, { averageReference })
            if (!resolved) {
                Log.debug(`No spectrogram candidate resolved for '${entry.label}'.`, SCOPE)
                continue
            }
            this._setupTrend(trend)
        }
    }

    /**
     * Run the one-time setup that turns a loaded recording into a displayable one: allocate the
     * shared buffer (or the JS-heap cache), start the trend service, build the montages, and fill
     * the cache with signal data.
     *
     * Idempotent: a ready service means the work is already done, and a resource that has not
     * finished loading is not yet set up to receive it. Both callers rely on that — activation
     * runs this after every ACTIVATE, and {@link preload} may be called on a recording that is about
     * to be activated anyway. Calls made while a setup runs share it: the service reports ready only once the
     * setup's first steps have landed, so a second run started before then would request the memory, commission
     * the cache and attach the setup's listeners again.
     */
    protected _completeSetup (): Promise<void> {
        if (this._setupRun) {
            return this._setupRun
        }
        // Held before the run starts: its first step dispatches an event synchronously, and a listener that asks for
        // the setup from that dispatch has to find this run rather than start a second one.
        let settle = () => {}
        let fail = (_reason: unknown) => {}
        const run = new Promise<void>((resolve, reject) => {
            settle = resolve
            fail = reject
        })
        this._setupRun = run
        // Cleared whatever the outcome, so a recording unloaded and activated again is set up again.
        const clear = () => {
            if (this._setupRun === run) {
                this._setupRun = null
            }
        }
        run.then(clear, clear)
        this._runSetup().then(settle, fail)
        return run
    }

    /**
     * Override of `GenericBiosignalResource._constructCascadeMontage` so the EEG resource's `addCascadeMontage`
     * produces `EegCascadeMontage` instances — channels wrapped in `EegMontageChannel`, worker pinned to
     * `eeg-montage`.
     */
    protected _constructCascadeMontage (
        name: string,
        setup: BiosignalSetup,
        sourceLabel: string,
        rowCount: number,
        pageLength: number,
        config?: { label: string },
    ) {
        return new EegCascadeMontage(
            name, this, setup, sourceLabel, rowCount, pageLength,
            this._memoryManager || undefined, config,
        )
    }

    /**
     * Compute the next part of `trend` the cached signal allows: the first range within the cached signal that the
     * trend has not computed. A range the cache skipped earlier, the view having jumped past it, is filled in once the
     * cache holds it. The range holds whole epochs only, and the final partial ones once the cache reaches the end of
     * the recording. Does nothing while the trend is computing or when nothing is left within the cache.
     * @param trend - The trend to extend.
     */
    protected _extendTrend (trend: BiosignalTrend) {
        const computing = (trend as unknown as { _computing?: boolean })._computing
        if (computing) {
            return
        }
        const [cachedStart, cachedEnd] = this._signalCacheStatus
        const computable = [
            trendCoveredStart(cachedStart, trend.epochLength, trend.epochStep),
            this._trendComputeEnd(trend, cachedEnd),
        ]
        const target = computable[1] > computable[0] ? trend.uncomputedWithin(computable) : null
        const next = target ? `[${target[0]}, ${target[1]}]s` : 'nothing'
        Log.debug(
            `[trend] _extendTrend '${trend.name}' cached=[${cachedStart}, ${cachedEnd}]s ` +
            `computable=[${computable[0]}, ${computable[1]}]s → ${next}`,
            SCOPE
        )
        if (!target) {
            return
        }
        this._trendRequested.set(trend.name, target)
        trend.computeTrend(target).catch((error: unknown) => {
            Log.warn(`Computing trend '${trend.name}' failed: ${asError(error).message}`, SCOPE)
        })
    }

    /**
     * Extend every registered trend over the cached signal; see {@link _extendTrend}.
     */
    protected _extendTrendsToCache () {
        for (const trend of this._trends.values()) {
            this._extendTrend(trend)
        }
    }

    /**
     * Leave the recording in `error` after a setup step failed. The reason goes first, so whatever reacts to the state
     * finds it in place. The runtime deactivates a dataset member that enters `error`; the recording deactivates
     * itself as well when it is still active after that, as one outside a dataset is, and only then: a failed preload
     * is already inactive, and assigning false again would dispatch DEACTIVATE and start a background unload of a
     * recording that was never up.
     * @param reason - What failed, as shown to the user.
     */
    protected _failSetup (reason: string) {
        this.errorReason = reason
        this.state = 'error'
        if (this._isActive) {
            this.isActive = false
        }
    }

    /**
     * The template named `name` in the setup `setup`: one a montage of the recording was made from, or failing that a
     * default or an extra montage of the setup.
     * @param setup - Name of the setup.
     * @param name - Name of the template.
     */
    protected _findMontageTemplate (setup: string, name: string): MontageTemplate | null {
        const added = this._montageTemplates.get(setup)?.get(name)
        if (added) {
            return added
        }
        const defaults = EegRecording.DEFAULT_MONTAGES.get(setup)?.montages
        const fromDefaults = defaults
                             ? Object.values(defaults).find(t => t.name === name) || defaults[name]
                             : undefined
        return fromDefaults || EegRecording.EXTRA_MONTAGES.get(setup)?.find(t => t.name === name) || null
    }

    /**
     * Forward a rearrange of the shared buffer to the trend worker. Its input views couple directly to the reader's
     * region, but the trend service holds no managed allocation, so the memory manager does not reposition it.
     * @param moves - The region moves of the rearrange, in 32-bit element indices.
     * @returns Promise that settles once the trend worker has taken the moves; it never rejects.
     */
    protected _followRearrange (moves: BufferRangeMove[]) {
        return this._trendService?.shiftInputPositions(moves).catch((e: unknown) => {
            Log.error(`Forwarding buffer move to the trend worker failed: ${(e as Error)?.message ?? e}.`, SCOPE)
        })
    }

    /**
     * Create and connect the dedicated trend service using the EDF reader's output SAB.
     * Trends require SharedArrayBuffer: `TrendProcessor` reads raw electrode signals
     * directly from the SAB. When that is unavailable the reason is logged once and kept in
     * `_trendServiceUnavailable`, so a later request for a trend can say why it cannot be built.
     */
    protected async _initTrendService () {
        const cache = this.dataCache
        if (!cache || !('buffer' in cache)) {
            this._trendServiceUnavailable = globalThis.crossOriginIsolated
                ? 'the signal cache is not backed by shared memory'
                : 'trends need SharedArrayBuffer, which the browser provides only on a cross-origin isolated '
                    + 'page (Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp)'
            Log.warn(`Trends are unavailable for this recording: ${this._trendServiceUnavailable}.`, SCOPE)
            return
        }
        // Setup runs again on every reactivation, against a new signal cache. The service set up against the previous
        // one is shut down rather than dropped, since dropping it leaves its worker running, and the trends built on it
        // go with it; the next cached epoch builds them again on the new service.
        // A setup or a destroy that begins while this one waits makes its result stale; the run number tells.
        const run = ++this._trendServiceRun
        const previous = this._trendService
        if (previous) {
            this.removeAllTrends()
            // Cleared before the wait, so nothing builds a trend on a service that is shutting down.
            this._trendService = null
            await previous.destroy().catch((e: unknown) => {
                Log.warn(`Shutting down the previous trend worker failed: ${asError(e).message}`, SCOPE)
            })
        }
        const service = new TrendService()
        // Per-channel modality list lets the trend worker restrict Common Average Reference
        // to EEG channels only. Without this, a single non-EEG channel (EKG, photic, status)
        // with rail-scale voltages dominates the mean and turns every derived signal into
        // essentially −CAR, collapsing the spectral asymmetry that ratio and pdBSI rely on. A kept variant carries its
        // channel's modality and is left out by name, or the channel would count twice in the mean.
        const signalModalities = this._channels.map(c => c.variantOf ? 'variant' : c.modality)
        const result = await service.setupWorker(
            cache,
            this.dataDuration,
            this.totalDuration,
            'eeg',
            undefined,
            signalModalities,
        )
        if (run !== this._trendServiceRun) {
            // Nothing holds this service, so it is shut down here or its worker runs for the life of the page.
            await service.destroy().catch(() => {})
            return
        }
        if (result) {
            this._trendService = service
        } else {
            await service.destroy().catch(() => {})
            this._trendServiceUnavailable = 'the trend worker could not be set up'
            Log.warn(`Trends are unavailable for this recording: ${this._trendServiceUnavailable}.`, SCOPE)
        }
    }

    /**
     * Has the setup run that started under `generation` been superseded: the recording was unloaded or destroyed
     * while the run was awaiting something. {@link _runSetup} checks after every await and stops without
     * commissioning, attaching or dispatching anything more.
     * @param generation - The value of `_setupGeneration` read when the run started.
     */
    protected _isSetupSuperseded (generation: number) {
        return generation !== this._setupGeneration || (this._state as string) === 'destroyed'
    }

    /**
     * Read the channels and the header from the study, check the recording against the memory budget, create the
     * service and set up its worker, and attach the default setups. The setups are attached before the load resolves,
     * so a recording that is ready has them: the cache activation requests is budgeted from their derivations, and a
     * derivation attached after the buffer is laid out has no slot in it.
     * @param options - Options to load with; passed to the worker, which reads the file with them.
     */
    protected async _load (options?: ConfigStudyLoader) {
        const source = this._source
        if (!source || !EegRecording.isCompleteStudy(source)) {
            Log.error(`Cannot load the EEG recording ${this.name}; its study is missing required properties.`, SCOPE)
            this._errorReason = 'Recording study is incomplete'
            return false
        }
        if (!this._headers) {
            this._readSource(source)
        }
        const refusal = this._memoryBudgetRefusal()
        if (refusal) {
            this._errorReason = refusal
            return false
        }
        // Read before the first await; every await below is followed by a check against it.
        const generation = this._loadGeneration
        let created: EegService | null = null
        if (!this._service) {
            const worker = this._getWorker?.() ?? null
            if (!worker) {
                Log.error(`Cannot load the EEG recording ${this.name}; there is no file worker for it.`, SCOPE)
                this._errorReason = 'No file worker'
                return false
            }
            created = new EegService(this, worker, this._memoryManager || undefined)
            this._watchService(created)
            this._service = created
        }
        const duration = await this._service.setupWorker(
            this._headers as GenericBiosignalHeader,
            source,
            options,
            this._formatHeader || undefined
        ).catch((e: unknown) => {
            Log.error(`Error when preparing the worker for the EEG recording.`, SCOPE, asError(e))
            return 0
        })
        // A recording unloaded or destroyed while its worker was being set up has nothing left to set up, and its state
        // belongs to whatever superseded the load.
        if (this._isLoadSuperseded(generation)) {
            this._releaseSupersededService(created)
            return false
        }
        if (!this._service) {
            return false
        }
        if (!duration) {
            // The worker's own reason, where it gave one, is logged by the service; this names what reached the
            // recording.
            Log.error(`Setting up the EEG recording failed: the worker reported a length of ${duration}.`, SCOPE)
            this._errorReason = 'Setting up resource failed'
            // A recording that failed to load is not loaded again, so a service created for this load would keep its
            // worker running for nothing. The shutdown is not awaited: it waits on an answer from a worker that has
            // just failed to give one, and the load's outcome does not depend on it.
            if (created && this._service === created) {
                this._service = null
                created.destroy().catch((e: unknown) => {
                    Log.warn(`Shutting down the EEG worker after a failed load failed: ${asError(e).message}`, SCOPE)
                })
            }
            return false
        }
        this.totalDuration = duration
        await this._applyDefaultSetups()
        if (this._isLoadSuperseded(generation)) {
            this._releaseSupersededService(created)
            return false
        }
        if (!this._service) {
            return false
        }
        return true
    }

    /**
     * Why the recording cannot be opened within the memory budget, or null when it can. A recording whose decoded
     * size exceeds `maxLoadCacheSize` is opened through the rolling three-block cache (see `_buildDataBlocks` in
     * `GenericSignalReader`), so it is refused only when even three blocks of the smallest size do not fit. The block
     * duration mirrors the computation in {@link _completeSetup} and in the reader, which have to agree on it.
     */
    protected _memoryBudgetRefusal () {
        if (!window.__EPICURRENTS__?.RUNTIME) {
            // The budget cannot be checked without the app settings, and a recording that went unchecked would be
            // opened as though it had passed.
            Log.error(`Reference to main application runtime was not found!`, SCOPE)
            return 'Application runtime not available.'
        }
        const appSettings = window.__EPICURRENTS__.RUNTIME.SETTINGS.app
        const blockDurationCap = appSettings.dataBlockDuration ?? 3600
        const maxCacheBytes = appSettings.maxLoadCacheSize
        let totalSamples = 0
        let bytesPerSecond = 0
        for (const chan of this._channels) {
            totalSamples += chan.sampleCount
            bytesPerSecond += chan.samplingRate * 4
        }
        const idealBlockDuration = bytesPerSecond > 0
            ? Math.floor(maxCacheBytes * 0.95 / (3 * bytesPerSecond))
            : blockDurationCap
        const ROLLING_BLOCK_FLOOR = 60
        const blockDuration = Math.max(
            ROLLING_BLOCK_FLOOR,
            Math.min(blockDurationCap, idealBlockDuration)
        )
        let rollingSamples = 0
        for (const chan of this._channels) {
            rollingSamples += Math.min(
                chan.sampleCount,
                Math.ceil(3 * blockDuration * chan.samplingRate)
            )
        }
        if (4 * rollingSamples > maxCacheBytes) {
            Log.error(
                [
                    `Recording's rolling cache (${(4 * rollingSamples / MB_BYTES).toFixed(2)} MiB at ` +
                    `${blockDuration} s blocks) exceeds maximum cache size ` +
                    `${(maxCacheBytes / MB_BYTES).toFixed(2)} MiB.`,
                    `Raise the app setting maxLoadCacheSize to open this recording.`
                ],
                SCOPE
            )
            return 'Rolling cache exceeds maximum memory budget.'
        }
        if (4 * totalSamples > maxCacheBytes) {
            Log.info(
                `Recording size ${(4 * totalSamples / MB_BYTES).toFixed(2)} MiB exceeds cache ` +
                `${(maxCacheBytes / MB_BYTES).toFixed(2)} MiB; opening via rolling cache ` +
                `(${blockDuration} s blocks, ` +
                `${(4 * rollingSamples / MB_BYTES).toFixed(2)} MiB working set).`,
                SCOPE
            )
        }
        return null
    }

    /**
     * Find or create every default and extra montage of the recording's setups, appending the new ones to `created`.
     * The default montages come first, in the order of the settings, each from the template its entry gives, under the
     * entry's name, or else the module's template of that name; the module's extra montages follow.
     * @param created - Montages created and not yet published.
     */
    protected async _prepareDefaultMontages (created: EegMontage[]): Promise<void> {
        if (!this._SETTINGS) {
            return
        }
        for (const name of this._SETTINGS.defaultSetups || []) {
            const setup = this._setups.find(s => s.name === name)
            if (!setup) {
                continue
            }
            const montages = this._SETTINGS.defaultMontages?.[
                setup.name as keyof EegModuleSettings['defaultMontages']
            ]
            for (const montage of montages || []) {
                // The montage is named by its entry, so the template is too: bases are looked up by template name.
                const template = montage[2]
                                 ? { ...montage[2], name: montage[0] }
                                 : EegRecording.DEFAULT_MONTAGES.get(name)?.montages[montage[0]]
                const newMontage = await this._prepareMontage(
                    `${setup.name}:${montage[0]}`, montage[1], setup, template, undefined, created
                )
                if (newMontage) {
                    Log.debug(`Added montage '${montage[0]}' for setup '${setup.name}'.`, SCOPE)
                    if (!this._recordMontage && montage[0] === 'rec') {
                        this._recordMontage = newMontage
                        Log.debug(`Set recording montage to '${newMontage.name}'.`, SCOPE)
                    }
                }
            }
        }
        for (const [setup, extraMontages] of EegRecording.EXTRA_MONTAGES) {
            for (const montage of extraMontages) {
                if (
                    this._setups.find(s => s.name === setup) &&
                    await this._prepareMontage(
                        `${setup}:${montage.name}`,
                        montage.label,
                        setup,
                        montage,
                        undefined,
                        created,
                    )
                ) {
                    Log.debug(`Added extra montage '${montage.label}' for setup '${setup}'.`, SCOPE)
                }
            }
        }
    }

    /**
     * Find or create the montage `name` and commission its worker-side cache, without publishing it on `montages`.
     * A montage this creates is appended to `created`, and the caller publishes the list; an existing one, in
     * `montages` or already in `created`, is wired again instead, since the cache may have been set up anew. A grouped
     * template naming a base is resolved against the templates of the same setup, so its base is added first.
     * @param created - Montages created by this caller and not yet published; checked for `name` and appended to.
     * @returns The montage, or null if it cannot be made.
     */
    protected async _prepareMontage (
        name: string,
        label: string,
        setup: BiosignalSetup | string,
        template: MontageTemplate | undefined,
        config: ConfigMapChannels | undefined,
        created: EegMontage[],
    ) {
        const existing = this.montages.find(m => m.name === name) || created.find(m => m.name === name) || null
        if (this._mutexProps && this._service?.bufferRangeStart === INDEX_NOT_ASSIGNED) {
            Log.error(`Cannot add a montage before buffer has been initialized.`, SCOPE)
            return null
        }
        if (existing) {
            Log.debug(`Montage '${name}' already exists.`, SCOPE)
            if (this._mutexProps) {
                await existing.setupServiceWithInputMutex(this._mutexProps)
            } else if (this._cacheProps) {
                await existing.setupServiceWithCache(this._cacheProps)
            }
            existing.setInterruptions(this._interruptions)
            return existing
        }
        if (typeof setup === 'string') {
            const cachedSetup = this._setups.find(s => s.name === setup)
            if (!cachedSetup) {
                Log.error(`Setup ${setup} not found.`, SCOPE)
                return null
            }
            setup = cachedSetup
        }
        const setupName = setup.name
        let resolved = template
        if (template && isGroupedTemplate(template)) {
            resolved = resolveMontageTemplate(template, base => this._findMontageTemplate(setupName, base)) ?? undefined
            if (!resolved) {
                Log.error(`Montage '${name}' could not be made from its template.`, SCOPE)
                return null
            }
        }
        if (template) {
            this._registerMontageTemplate(setupName, template)
        }
        const montage = new EegMontage(
            name, this, setup,
            resolved,
            this._memoryManager || undefined,
            { label: label, sideOrder: this._SETTINGS?.montageSideOrder }
        )
        montage.mapChannels(config)
        // The worker-side cache is commissioned before the montage is published on the `montages` property, and that
        // order is the contract: the property-change dispatch is synchronous, so a listener may request signals from
        // within it. A montage published ahead of its commission answers such a request while the worker-side
        // processor still holds no cache, which fails rather than waiting. Awaiting the commission here means every
        // listener sees a montage that can serve signals.
        //
        // With neither a mutex nor a cache available there is nothing to commission against; the montage is published
        // unwired and `_wireMontageDataSources` commissions it once the buffer exists.
        try {
            if (this._mutexProps) {
                await montage.setupServiceWithInputMutex(this._mutexProps)
            } else if (this._cacheProps) {
                await montage.setupServiceWithCache(this._cacheProps)
            }
        } catch (e) {
            // Nothing else holds the montage yet, so it is destroyed here or its service is never shut down.
            Log.error(`Commissioning montage '${name}' failed: ${asError(e).message}`, SCOPE)
            await montage.destroy().catch(() => undefined)
            return null
        }
        // Interruptions are set before publication too, so a listener that asks about gaps gets the same answer it
        // would after a full setup pass.
        montage.setInterruptions(this._interruptions)
        created.push(montage)
        return montage
    }

    /** Run a change to the user's montages or the draft once the changes before it have finished. */
    protected _queueUserMontageChange<T> (change: () => Promise<T>) {
        const next = this._userMontageQueue.then(change)
        this._userMontageQueue = next.catch(() => undefined)
        return next
    }

    /**
     * Build the source channels and take the header, the format header and the durations from the study's `meta`.
     * @param source - A study that passes {@link EegRecording.isCompleteStudy}.
     */
    protected _readSource (source: StudyContext) {
        const meta = source.meta as {
            channels: BiosignalChannel[]
            channelVariants?: Record<string, string>
            formatHeader?: SafeObject
            header: GenericBiosignalHeader
        }
        const channels = markChannelVariants(meta.channels, meta.channelVariants)
        this._headers = meta.header
        if (!this._formatHeader && meta.formatHeader) {
            this._formatHeader = meta.formatHeader
        }
        // Save sample counts and sampling rates (we need to pass these to the worker too).
        for (let i=0; i<channels.length; i++) {
            this._channels.push(new EegSourceChannel(
                channels[i].name,
                channels[i].label,
                channels[i].modality,
                i,
                channels[i].averaged,
                channels[i].samplingRate,
                channels[i].unit,
                channels[i].visible,
                channels[i]
            ))
        }
        // Raw-mode channel edits reach the plot through the resource; the montage relays its own.
        this._relaySourceChannelChanges(this._channels)
        this._startTime = meta.header.recordingStartTime
        this._dataDuration = meta.header.dataUnitCount*meta.header.dataUnitDuration
        this._totalDuration = this._dataDuration
    }

    /**
     * Make `template` available as a base to the grouped templates of the setup `setup`, without making a montage of
     * it. A montage that only exists to be built from, such as every sensor group of a helmet, is registered this way.
     * @param setup - Name of the setup.
     * @param template - The template, registered under its name.
     */
    protected _registerMontageTemplate (setup: string, template: MontageTemplate) {
        if (typeof template.name !== 'string' || !template.name) {
            Log.warn(`A montage template without a name cannot be registered for setup '${setup}'.`, SCOPE)
            return
        }
        const templates = this._montageTemplates.get(setup) || new Map<string, MontageTemplate>()
        templates.set(template.name, template)
        this._montageTemplates.set(setup, templates)
    }

    /**
     * Let the trend worker of the failed attempt go with the rest: it reads the buffer of the service the retry
     * replaces, and the setup that follows the retry starts another.
     */
    protected async _releaseFailedLoad (): Promise<void> {
        this.removeAllTrends()
        // A trend service still being set up finds its run superseded and shuts itself down.
        this._trendServiceRun++
        const trendService = this._trendService
        this._trendService = null
        trendService?.destroy().catch((e: unknown) => {
            Log.warn(`Shutting down the trend worker after a failed load failed: ${asError(e).message}`, SCOPE)
        })
        await super._releaseFailedLoad()
    }

    /**
     * Shut down the service a superseded load created, so its worker does not outlive a load that set nothing up. A
     * service the recording no longer holds has been released by whatever superseded the load, and one a later load
     * has taken up is that load's to keep.
     * @param created - The service the superseded load created; null when it used one the recording already had.
     */
    protected _releaseSupersededService (created: EegService | null) {
        if (!created || this._service !== created || this._loadRun || this._state === 'ready') {
            return
        }
        this._service = null
        created.destroy().catch((e: unknown) => {
            Log.warn(`Shutting down the EEG worker of a superseded load failed: ${asError(e).message}`, SCOPE)
        })
    }

    /**
     * Give back what a superseded setup run commissioned after the unload that superseded it had already released the
     * buffers: the memory request, the mutex or the cache. A newer run that has taken the recording up owns what is
     * commissioned now, and a destroyed recording has let go of its service, so both are left alone.
     */
    protected async _releaseSupersededSetup () {
        if ((this._state as string) === 'destroyed' || this._setupOwnerGeneration === this._setupGeneration) {
            return
        }
        try {
            await this.releaseBuffers()
        } catch (e: unknown) {
            Log.warn(`Releasing the buffers of a superseded setup failed: ${asError(e).message}`, SCOPE)
        }
    }

    /**
     * Report that a trend of the kind `what` cannot be built because the trend service is missing.
     * A service that setup gave up on is a warning naming the reason; one that setup has not reached
     * yet is only a debug note, since the setup that follows schedules the build again.
     */
    protected _reportMissingTrendService (what: string) {
        if (this._trendServiceUnavailable) {
            Log.warn(`Cannot build ${what}: ${this._trendServiceUnavailable}.`, SCOPE)
        } else {
            Log.debug(`Deferring ${what}: the trend service is still being set up.`, SCOPE)
        }
    }

    /**
     * Extend `trend` again after a pause, for a computation that stopped short at signal the reader was still writing.
     * A retry already waiting for the trend stands, and one for a trend removed meanwhile does nothing.
     * @param trend - The trend to extend.
     */
    protected _retryTrendLater (trend: EegTrend) {
        if (this._trendRetries.has(trend.name)) {
            return
        }
        this._trendRetries.set(trend.name, setTimeout(() => {
            this._trendRetries.delete(trend.name)
            if (this.getTrend(trend.name) === trend) {
                this._extendTrend(trend)
            }
        }, TREND_RETRY_DELAY_MS))
    }

    /**
     * Run one setup; see {@link _completeSetup}. A run superseded by an unload or a destroy stops at its next check.
     */
    protected async _runSetup (): Promise<void> {
        // No defensive `signalCacheStatus = [0, 0]` reset is needed here, and adding one would
        // hide a real fault rather than guard against one: `releaseSignalArrays` (Level 1 of the
        // cache lifecycle, reached through `releaseBuffers` on close) drains every in-flight
        // `_readAndCachePart` chunk before its ack reaches the main thread, so no stale
        // `cache-signals` progress message can land once this branch runs.
        if (!this._service?.isReady && this._state === 'ready') {
            // Read before the first await; every await below is followed by a check against it.
            const generation = this._setupGeneration
            this._setupOwnerGeneration = generation
            this.dispatchEvent(EegRecording.EVENTS.INITIAL_SETUP, 'before')
            if (this._memoryManager) {
                // Calculate needed memory. If the full recording fits in `maxLoadCacheSize`, allocate
                // its full sample count per channel and use the static-cache path. Otherwise allocate
                // only `3 × blockDuration` seconds per channel where `blockDuration` is computed
                // adaptively to maximise block size within the cache budget. Mirrors the
                // `_buildDataBlocks` computation on the worker side; both must agree on the value.
                const appSettings = window.__EPICURRENTS__?.RUNTIME?.SETTINGS.app
                const maxCacheBytes = appSettings?.maxLoadCacheSize ?? 0
                const blockDurationCap = appSettings?.dataBlockDuration ?? 3600
                // Lock cell (1) + mutex meta fields (5: allocated, start, end,
                // data_unit_duration, window_epoch). Must track the meta-field set in
                // BiosignalMutex.
                let totalMem = 6
                const dataFieldsLen = BiosignalMutex.SIGNAL_DATA_POS
                let fullSizeFloats = 0
                let bytesPerSecond = 0
                // Derivation cache slots participate in the budget exactly like source channels.
                // `_derivationCacheSlots` was resolved when `_applyDefaultSetups` ran during the
                // load, so by the time activation reaches here the setup (with its derivations) is
                // already attached to `_setup`.
                const derivationSlots = this._derivationCacheSlots()
                for (const chan of this.channels) {
                    fullSizeFloats += chan.sampleCount
                    // Annotation channels (samplingRate 0) carry no signal bytes.
                    bytesPerSecond += chan.samplingRate * 4
                }
                for (const slot of derivationSlots) {
                    fullSizeFloats += slot.sampleCount
                    bytesPerSecond += slot.samplingRate * 4
                }
                const useRolling = (fullSizeFloats * 4) > maxCacheBytes
                // Adaptive block duration: 3 × blockDuration seconds of channel data must fit
                // inside ~95 % of the cache budget. Clamp to [60 s, dataBlockDuration cap]
                // so a low cache budget still gets a workable (if small) block, and a huge
                // budget stops growing past the configured ceiling.
                const idealBlockDuration = bytesPerSecond > 0
                    ? Math.floor(maxCacheBytes * 0.95 / (3 * bytesPerSecond))
                    : blockDurationCap
                const ROLLING_BLOCK_FLOOR = 60
                const blockDuration = Math.max(
                    ROLLING_BLOCK_FLOOR,
                    Math.min(blockDurationCap, idealBlockDuration)
                )
                // A full cache covers the whole data units the mutex lays out, which exceeds the sample count of a
                // signal that does not end on a whole unit.
                const cachedSamples = (sampleCount: number, samplingRate: number) => {
                    const fullSamples = samplingRate
                        ? Math.ceil(BiosignalMutex.coveredLength(sampleCount/samplingRate) * samplingRate)
                        : sampleCount
                    return useRolling
                        ? Math.min(fullSamples, Math.ceil(3 * blockDuration * samplingRate))
                        : fullSamples
                }
                for (const chan of this.channels) {
                    totalMem += cachedSamples(chan.sampleCount, chan.samplingRate) + dataFieldsLen
                }
                for (const slot of derivationSlots) {
                    totalMem += cachedSamples(slot.sampleCount, slot.samplingRate) + dataFieldsLen
                }
                // TODO: Remove once rolling window cache is finalized.
                Log.info(
                    `EegRecording memory request: useRolling=${useRolling} ` +
                    `maxCache=${maxCacheBytes}B cap=${blockDurationCap}s ideal=${idealBlockDuration}s ` +
                    `blockDur=${blockDuration}s fullSize=${fullSizeFloats * 4}B totalMem=${totalMem * 4}B`,
                    SCOPE
                )
                const memorySuccess = await this._service?.requestMemory(totalMem)
                // Checked before the outcome is read: an unload that interrupted the request owns the state, and a
                // request it made fail is no failure of the recording.
                if (this._isSetupSuperseded(generation)) {
                    return this._releaseSupersededSetup()
                }
                if (!memorySuccess) {
                    Log.error(`Memory allocation failed.`, SCOPE)
                    this._failSetup('Memory allocation failed')
                    return
                }
                Log.debug(`Memory allocation complete.`, SCOPE)
                const mutex = await this.setupMutex()
                if (this._isSetupSuperseded(generation)) {
                    return this._releaseSupersededSetup()
                }
                if (!mutex) {
                    Log.error(`Mutex setup failed.`, SCOPE)
                    this._failSetup('Mutex setup failed')
                    return
                }
                Log.debug(`Buffer setup complete.`, SCOPE)
            } else {
                const dataCache = await this.setupCache()
                if (this._isSetupSuperseded(generation)) {
                    return this._releaseSupersededSetup()
                }
                if (!dataCache) {
                    Log.error(`Data cache setup failed.`, SCOPE)
                    this._failSetup('Data cache setup failed')
                    return
                }
                Log.debug(`Data cache setup complete.`, SCOPE)
            }
            if (this._trustedInterruptions) {
                // Deliver the complete trusted interruption table to the reader before anything can read: once the
                // default montages below are applied the recording can be drawn, and a cache fill may then start at
                // any view position. A read past a gap the reader does not yet know of maps that position to the
                // wrong data record and shifts every signal after it. Study setup has run by now, and its duration probe, which clears
                // the discovered table, cannot undo the delivery. Marks the table complete, lifting the
                // explored-span navigation restriction.
                await this._service?.setInterruptions(this._trustedInterruptions, true)
                if (this._isSetupSuperseded(generation)) {
                    return this._releaseSupersededSetup()
                }
            }
            // Set up the dedicated trend service, connecting it to the EDF SAB.
            // Use the real worker when SAB is available, substitute otherwise.
            await this._initTrendService()
            if (this._isSetupSuperseded(generation)) {
                return this._releaseSupersededSetup()
            }
            // Default + extra setups are applied during the load (so derivations make it
            // into the memory budget). Montages need the SAB to be in place, so they happen
            // here, after setupMutex / setupCache.
            //
            // A montage may be added before the SAB exists — a consumer is free to add one as
            // soon as the resource is constructed — and `addMontage` then publishes it without a
            // worker cache, because there is nothing to commission the montage processor against.
            // Snapshot those before applying the defaults, so that exactly they are wired below;
            // the montages `_applyDefaultMontages` adds are wired by `addMontage` itself.
            const montagesAddedBeforeSetup = [...this.montages]
            await this._applyDefaultMontages()
            if (this._isSetupSuperseded(generation)) {
                return this._releaseSupersededSetup()
            }
            // Wire the pre-setup montages now that the mutex / cache is in place. This also
            // covers the case where `_applyDefaultMontages` returns early (skipDefaultSetups),
            // which is the project-viewer path where every montage comes from the `created`
            // hook — without this, activating one errors with "signal cache has not been set
            // up yet" because its worker-side processor was never commissioned.
            await this._wireMontageDataSources(montagesAddedBeforeSetup)
            if (this._isSetupSuperseded(generation)) {
                return this._releaseSupersededSetup()
            }
            // Initial setup complete. The flag goes before the event, so a handler of either finds the other in place.
            this._setPropertyValue('montagesReady', true)
            Log.debug(`EEG recording initial setup complete.`, SCOPE)
            this.dispatchEvent(EegRecording.EVENTS.INITIAL_SETUP, 'after')
            this._attachCacheListeners()
            const cacheOk = await this.cacheSignals()
            if (this._isSetupSuperseded(generation)) {
                return this._releaseSupersededSetup()
            }
            if (cacheOk === false) {
                // `cacheSignals` returns false when the worker's cache fill
                // returned early — typically because mutex setup left the
                // cache "not ready" (e.g. SAB allocation succeeded but a
                // downstream init step failed on a recording too large for
                // the configured budget). Surfacing the failure on the
                // resource lets the renderer fall out of its "Loading data"
                // wait instead of hanging on signalCacheStatus = [0, 0].
                // The error reason is the one carrier of the user-facing wording, hint included: the log entry is
                // raised without `announce`, since a host that reports a failed resource from its reason, as the
                // interface does, would otherwise tell the user twice. Nothing is said about a failed preload,
                // which nobody is looking at; its reason waits on the resource.
                Log.error(
                    `Signal caching failed for ${this.name}.`,
                    SCOPE,
                    new Error(`Signal caching failed for ${this.name}.`),
                )
                this._failSetup(this._errorReason || SIGNAL_CACHING_FAILED)
            }
            this.dispatchEvent(BiosignalResourceEvents.SIGNAL_CACHING_COMPLETE)
        }
    }

    protected _scheduleTrendSetup () {
        if (this._trendSetupScheduled) {
            return
        }
        if (!this._trendsEnabled.size && !this._SETTINGS?.aeeg?.autoCompute) {
            // No type has been requested and none auto-computes, so all builders would exit on
            // their own guard. Cache progress calls this on every update, so returning here keeps
            // a closed trend strip from scheduling a microtask per update for the whole load.
            // `ensureTrendSetup` registers the type before scheduling, so opening the strip still
            // gets through.
            return
        }
        this._trendSetupScheduled = true
        queueMicrotask(() => {
            this._trendSetupScheduled = false
            this._buildAmplitudeTrends()
            this._buildSpectrogramTrends()
            this._buildRatioTrends()
            this._buildPdBsiTrends()
        })
    }

    /**
     * Register a trend on this recording and compute what the cached signal allows. After that,
     * {@link _extendTrendsToCache} drives subsequent updates as more signal arrives.
     */
    protected _setupTrend (trend: EegTrend) {
        // Remove any stale trend with the same name before re-adding.
        if (this.getTrend(trend.name)) {
            this.removeTrend(trend.name)
        }
        if (!this.addTrend(trend)) {
            return
        }
        // When a computation finishes, check whether more signal has arrived since it started, and if so queue the
        // next range. One that stopped short of its range met signal the reader had not finished writing, and asking
        // again at once would meet the same write, so it retries after a pause.
        trend.addEventListener('trend-complete', () => {
            const requested = this._trendRequested.get(trend.name)
            const left = requested ? trend.uncomputedWithin(requested) : null
            Log.debug(
                `[trend] '${trend.name}' complete; ` +
                (left ? `[${left[0]}, ${left[1]}]s of the requested range is left` : 'the requested range is done'),
                SCOPE
            )
            if (left) {
                this._retryTrendLater(trend)
                return
            }
            this._extendTrend(trend)
        }, this.id)
        Log.debug(
            `[trend] _setupTrend '${trend.name}' epochLen=${trend.epochLength}s step=${trend.epochStep}s ` +
            `cached=[${this._signalCacheStatus[0]}, ${this._signalCacheStatus[1]}]s`,
            SCOPE
        )
        this._extendTrend(trend)
    }

    /**
     * Supersede the setup in progress, if there is one: its run stops at its next check, and the next call to
     * {@link _completeSetup} starts a run of its own. `unload` and `destroy` call this before anything they await,
     * beside core's `_supersedeLoad`.
     */
    protected _supersedeSetup () {
        this._setupGeneration++
        this._setupRun = null
    }

    /**
     * The end, in seconds, up to which `trend` may be computed with signal cached up to `cachedEndSec`: the end of the
     * last whole epoch in the cache, or the end of the recording once the cache reaches it. Without the second case
     * the final epochs, which the step leaves partial, are never computed and the trend stops short of the end.
     * @param trend - The trend to compute.
     * @param cachedEndSec - End of the cached signal in seconds.
     */
    protected _trendComputeEnd (trend: BiosignalTrend, cachedEndSec: number) {
        if (this.totalDuration > 0 && cachedEndSec >= this.totalDuration) {
            return this.totalDuration
        }
        return trendCoveredEnd(cachedEndSec, trend.epochLength, trend.epochStep)
    }

    /**
     * Resolve the derivation list a trend type should build against. A type that declares none of
     * its own reuses the aEEG list, which is the common case — the trends conventionally describe
     * the same hemispheres, and only a deployment that wants them to differ has to say so.
     */
    protected _trendDerivations (own?: TrendDerivation[]): TrendDerivation[] {
        return own?.length ? own : (this._SETTINGS?.aeeg?.derivations ?? [])
    }

    /**
     * Subscribe to the service property the recording follows. Called once, when the service is created.
     * @param service - The recording's service.
     */
    protected _watchService (service: BiosignalDataService) {
        // A memory-manager eviction (`freeBy` → `service.unload()`) tears the cache down without
        // passing through this resource's own release chain, so the service's not-ready dispatch
        // is the resource's only notification. Zero the cache status on it — resource state must
        // never claim data the SAB no longer holds; reactivation re-establishes everything from
        // the ACTIVATE flow, which re-runs full setup when the service is not ready.
        service.onPropertyChange('isReady', (newValue) => {
            if (!newValue) {
                this.signalCacheStatus = [0, 0]
            }
        }, this.id)
    }

    /**
     * Wire each of the given montages' worker-side processors to the currently active signal
     * source — the SAB mutex when present, otherwise the JS-heap cache. For montages added before
     * the buffer existed, which `addMontage` therefore published without a cache. A montage is left
     * untouched when neither a mutex nor a cache is available.
     */
    protected async _wireMontageDataSources (montages: BiosignalMontage[]): Promise<void> {
        for (const montage of montages) {
            if (this._mutexProps) {
                await montage.setupServiceWithInputMutex(this._mutexProps)
            } else if (this._cacheProps) {
                await montage.setupServiceWithCache(this._cacheProps)
            }
        }
    }

    async addCascadeMontagesFromEntries (entriesBySetup: {
        [setup: string]: {
            id: string,
            label: string,
            candidates: string[],
            rowCount: number,
            pageLength: number,
            sensitivity?: number,
            highpass?: number,
            lowpass?: number,
            notch?: number,
        }[]
    }) {
        if (!entriesBySetup || !this._setups.length) {
            return
        }
        for (const [setupName, entries] of Object.entries(entriesBySetup)) {
            const setup = this._setups.find(s => s.name === setupName)
            if (!setup) {
                Log.debug(
                    `Cascade montage setup '${setupName}' not found on this recording; skipping ` +
                    `${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}.`,
                    SCOPE,
                )
                continue
            }
            for (const entry of entries) {
                const montageName = `cascade:${entry.id}`
                if (this.montages.find(m => m.name === montageName)) {
                    continue
                }
                // Pick the first candidate that matches a channel in the keyed setup.
                const chosenSource = entry.candidates.find(c => setup.channels.some(
                    chan => chan.name === c || chan.label === c
                ))
                if (!chosenSource) {
                    Log.debug(
                        `No cascade source resolved for '${entry.label}' in setup '${setupName}' ` +
                        `from candidates [${entry.candidates.join(', ')}].`,
                        SCOPE,
                    )
                    continue
                }
                const created = await this.addCascadeMontage(
                    montageName,
                    entry.label,
                    setup,
                    chosenSource,
                    entry.rowCount,
                    entry.pageLength,
                )
                if (created) {
                    // Apply per-entry display defaults. Cascade montages have `applyToMontage`
                    // true so these values stay on the montage; reader sites surface them while
                    // the montage is active.
                    if (typeof entry.sensitivity === 'number') {
                        created.sensitivity = entry.sensitivity
                    }
                    if (typeof entry.highpass === 'number') {
                        await created.setHighpassFilter(entry.highpass)
                    }
                    if (typeof entry.lowpass === 'number') {
                        await created.setLowpassFilter(entry.lowpass)
                    }
                    if (typeof entry.notch === 'number') {
                        await created.setNotchFilter(entry.notch)
                    }
                    Log.debug(
                        `Added cascade montage '${entry.label}' for source '${chosenSource}' in setup '${setupName}'.`,
                        SCOPE,
                    )
                }
            }
        }
    }

    // Both template methods return what they constructed, which is not the same as what was
    // stored: addEvents/addLabels skip an annotation that duplicates one already present, and
    // assign an id only to those they keep. A caller that needs to correlate its own records
    // with the stored annotations — the id is generated here, so it has no other way to learn
    // it — reads the id back off these objects, where a falsy id marks a skipped duplicate.
    addEventsFromTemplates (_context: PropertyChangeContext | null, ...templates: AnnotationEventTemplate[]) {
        const events = [] as EegEvent[]
        for (const tpl of templates) {
            events.push(EegEvent.fromTemplate(tpl))
        }
        this.addEvents({ source: 'system' }, ...events)
        return events
    }

    addLabelsFromTemplates (_context: PropertyChangeContext | null, ...templates: AnnotationLabelTemplate[]) {
        const labels = [] as EegLabel[]
        for (const tpl of templates) {
            labels.push(EegLabel.fromTemplate(tpl))
        }
        this.addLabels({ source: 'system' }, ...labels)
        return labels
    }

    async addMontage (
        name: string,
        label: string,
        setup: BiosignalSetup | string,
        template?: MontageTemplate,
        config?: ConfigMapChannels
    ) {
        const created: EegMontage[] = []
        const montage = await this._prepareMontage(name, label, setup, template, config, created)
        if (created.length) {
            this._setPropertyValue('montages', [...this.montages, ...created])
        }
        return montage
    }

    addSetup (config: ConfigBiosignalSetup, channels?: BiosignalChannel[]) {
        const existing = this._setups.find(s => s.name === config.name)
        if (existing) {
            Log.debug(`Setup '${config.name}' already exists.`, SCOPE)
            return existing
        }
        const setup = new EegSetup(channels || this._channels, config)
        this._setups.push(setup)
        if (!this._setup) {
            // Store common sampling rate.
            let sr = 0
            for (const chan of setup.channels) {
                if (chan.modality === 'eeg') {
                    if (!sr && chan.samplingRate) {
                        sr = chan.samplingRate
                    } else if (sr !== chan.samplingRate) {
                        sr = 0
                        break
                    }
                }
            }
            if (!sr) {
                this._setPropertyValue('samplingRate', null)
            } else {
                this._setPropertyValue('samplingRate', sr)
            }
            this.setup = setup
        }
        return setup
    }

    async awaitDeactivation () {
        await this._pendingDeactivation
    }

    clearTrendTypes () {
        this._trendsEnabled.clear()
    }

    async destroy (): Promise<void> {
        // Before anything is awaited: a load still running must not finish its setup on what is released below, and a
        // setup still running is not one a later call may join.
        this._supersedeLoad()
        this._supersedeSetup()
        // The trend worker is the recording's own, outside the montages the base class tears down. A refused shutdown
        // still lets the rest of the recording go.
        this.removeAllTrends()
        window.__EPICURRENTS__?.RUNTIME?.SETTINGS.removeAllPropertyUpdateHandlersFor(this.id)
        this._getWorker = null
        // A trend service still being set up finds its run superseded and shuts itself down.
        this._trendServiceRun++
        const trendService = this._trendService
        this._trendService = null
        try {
            await trendService?.destroy()
        } catch (e) {
            Log.warn(`Shutting down the trend worker of ${this.name} failed: ${asError(e).message}`, SCOPE)
        }
        await super.destroy()
    }

    ensureTrendSetup (type: BiosignalTrendType = 'amplitude') {
        this._trendsEnabled.add(type)
        // Scheduled immediately rather than on SIGNAL_CACHING_COMPLETE: the builders work from
        // whatever is cached, and a request made mid-load should not wait for the whole file.
        this._scheduleTrendSetup()
    }

    getMainProperties () {
        const props = super.getMainProperties()
        if (props.size) {
            return props
        } else if (this.state === 'ready') {
            props.set('duration', this._totalDuration)
            props.set('signals', this._channels.length)
        }
        return props
    }

    async preload (): Promise<boolean> {
        if (!await this.load()) {
            Log.warn(`Cannot preload ${this.name}; it did not load.`, SCOPE)
            return false
        }
        // The setup below was written for the activation path and reads as "we are active" in
        // places — `cacheSignals` refuses outright on an inactive resource, which would leave the
        // buffer allocated and empty and, because the service is ready by then, make the later
        // ACTIVATE skip the whole block and never fill it. The flag tells those checks this is a
        // deliberate preparation rather than a background resource jumping the queue.
        this._isPreloading = true
        try {
            await this._completeSetup()
        } finally {
            this._isPreloading = false
        }
        // Read the state back through the getter: `_completeSetup` flips it to 'error' when
        // allocation or caching fails, which the narrowing from the guard above would hide.
        return this.state !== 'error'
    }

    /**
     * Load the recording; see {@link load}.
     */
    prepare (options?: ConfigStudyLoader) {
        return this.load(options)
    }

    async releaseBuffers () {
        await super.releaseBuffers()
        this._events.length = 0
        this._interruptions.clear()
        this._labels.length = 0
        this._videos.length = 0
        Log.debug(`All buffers released from ${this.name}`, SCOPE)
    }

    async removeMontage (name: string) {
        const montage = this.montages.find(m => m.name === name)
        if (!(await super.removeMontage(name))) {
            return false
        }
        this._montageTemplates.get(montage?.setup.name || '')?.delete(name)
        this._userMontages.delete(name)
        return true
    }

    async setDraftMontage (setup: string, template: BiosignalMontageGroupedTemplate | null) {
        return this._queueUserMontageChange(async () => {
            const name = EegRecording.DRAFT_MONTAGE
            if (template === null) {
                await this.removeMontage(name)
                return { montage: null, problems: [] as string[] }
            }
            const draft = this.montages.find(m => m.name === name) || null
            const made = await this._applyUserMontage(setup, { ...template, name })
            return { montage: made.montage || draft, problems: made.problems }
        })
    }

    async setUserMontages (montages: EegUserMontage[]) {
        return this._queueUserMontageChange(async () => {
            const problems = {} as Record<string, string[]>
            const wanted = new Map<string, EegUserMontage>()
            for (const montage of montages) {
                const name = montage?.template?.name
                if (
                    typeof name !== 'string' || !name.startsWith(EegRecording.USER_MONTAGE_PREFIX)
                    || name === EegRecording.DRAFT_MONTAGE
                ) {
                    Log.warn(
                        `A user montage must be named '${EegRecording.USER_MONTAGE_PREFIX}<id>'; it was ignored.`,
                        SCOPE,
                    )
                    continue
                }
                // A montage for a setup the recording does not have is for another recording.
                if (this._setups.some(s => s.name === montage.setup)) {
                    wanted.set(name, montage)
                }
            }
            for (const name of [...this._userMontages.keys()]) {
                if (!wanted.has(name)) {
                    await this.removeMontage(name)
                }
            }
            // A montage built on another of the user's montages is made after its base, which it is resolved against.
            const ordered = [...wanted].sort(([, a], [, b]) => Number(!!a.template.base) - Number(!!b.template.base))
            for (const [name, { setup, template }] of ordered) {
                if (this._userMontages.get(name) === JSON.stringify([setup, template])) {
                    continue
                }
                problems[name] = (await this._applyUserMontage(setup, template)).problems
            }
            return problems
        })
    }

    unload () {
        // A setup still running was commissioning what the unload releases: it stops at its next check, and the next
        // activation starts its own rather than joining it.
        this._supersedeSetup()
        return super.unload()
    }
}
