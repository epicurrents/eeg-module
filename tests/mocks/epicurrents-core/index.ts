// Minimal mocks for @epicurrents/core used in unit tests.
// The vocabulary loaders are the real ones, reached through the core checkout beside this package: EegEvent stacks
// its table on the base one with them, and a stand-in would hide a mismatch between the two.
import { codedEventsFromVocabulary, mergeCodedEvents } from '../../../../core/src/assets/annotation/vocabulary'
import biosignalVocabulary from '../../../../core/src/assets/annotation/vocabulary/biosignal-events.json'
import { resolveTrendEpochStep } from './util'

/** The shared acquisition set, loaded from the core checkout beside this package, so an EEG test
 *  sees the real merged view. */
const BIOSIGNAL_CODED_EVENTS = codedEventsFromVocabulary(biosignalVocabulary as any)

export { codedEventsFromVocabulary, mergeCodedEvents }

export class GenericBiosignalEvent {
    /** The shared table; the statics below read `this.CODED_EVENTS` the way the real base class does. */
    static get CODED_EVENTS (): Record<string, Record<string, any>> {
        return BIOSIGNAL_CODED_EVENTS
    }
    static addStandardEventCodes (standard: string, codes: Record<string, Record<string, number | string>>) {
        for (const [category, events] of Object.entries(codes)) {
            const categoryEvents = this.CODED_EVENTS[category]
            if (!categoryEvents) {
                continue
            }
            for (const [eventName, eventCode] of Object.entries(events)) {
                const event = categoryEvents[eventName]
                if (!event) {
                    continue
                }
                if (!event.standardCodes) {
                    Object.assign(event, { standardCodes: {} })
                } else if (Object.hasOwn(event.standardCodes, standard)) {
                    continue
                }
                Object.assign(event.standardCodes, { [standard]: eventCode })
            }
        }
    }
    static extendEvents (category: string, events: Record<string, any>) {
        const categoryEvents = this.CODED_EVENTS[category]
        if (!categoryEvents) {
            throw new Error(`Category '${category}' does not exist in CODED_EVENTS.`)
        }
        for (const eventKey of Object.keys(events)) {
            if (Object.hasOwn(categoryEvents, eventKey)) {
                throw new Error(`Event key '${eventKey}' already exists in category '${category}'.`)
            }
        }
        Object.assign(categoryEvents, events)
    }
    static getEventForCode (code: string, standard?: string) {
        for (const category of Object.values(this.CODED_EVENTS)) {
            for (const event of Object.values(category)) {
                if (standard && event.standardCodes && event.standardCodes[standard] === code) {
                    return event
                } else if (event.code === code) {
                    return event
                }
            }
        }
        return null
    }
    static getEventForLabel (label: string, labelMatchers: Record<string, RegExp> = {}) {
        for (const category of Object.values(this.CODED_EVENTS)) {
            for (const event of Object.values(category)) {
                const matcher = labelMatchers[event.code]
                if (matcher && matcher.test(label)) {
                    return event
                } else if (event.name.toLowerCase() === label.toLowerCase()) {
                    return event
                }
            }
        }
        return null
    }
    scope: string
    start: number
    duration: number
    label: string
    options: any
    // Resolved with the real base class's defaults. The two that matter are `visible`, which means
    // visible when absent, and `opacity`, which is assigned unguarded and so reaches the renderer as
    // undefined — passing undefined for a `false` or a `0` is not a no-op in either case.
    annotator: string
    background: boolean
    channels: (number | string)[]
    class: string
    codes: Record<string, number | string>
    color: number[] | undefined
    locked: boolean
    opacity: number | undefined
    priority: number
    text: string
    type: string | undefined
    visible: boolean
    constructor(scope: string, start: number, duration: number, label: string, options?: any) {
        this.scope = scope
        this.start = start
        this.duration = duration
        this.label = label
        this.options = options
        this.annotator = options?.annotator ?? ''
        this.background = options?.background ?? false
        this.channels = options?.channels ?? []
        this.class = options?.class ?? 'event'
        this.codes = options?.codes ?? {}
        this.color = options?.color
        this.locked = options?.locked ?? false
        this.opacity = options?.opacity
        this.priority = options?.priority ?? 0
        this.text = options?.text ?? ''
        this.type = options?.type
        this.visible = options?.visible ?? true
    }
    static labelFromTemplate(template: any): string {
        if (template.label) {
            return template.label
        }
        if (template.value === null || template.value === undefined) {
            return ''
        }
        return Array.isArray(template.value) ? template.value.join(', ') : String(template.value)
    }
}

export class ResourceLabel {
    scope: string
    value: any
    options: any
    // Same defaults as `GenericBiosignalEvent` above, for the same reason.
    annotator: string
    class: string
    codes: Record<string, number | string>
    label: string | undefined
    locked: boolean
    priority: number
    text: string
    visible: boolean
    constructor(scope: string, value: any, options?: any) {
        this.scope = scope
        this.value = value
        this.options = options
        this.annotator = options?.annotator ?? ''
        this.class = options?.class ?? 'event'
        this.codes = options?.codes ?? {}
        this.label = options?.label
        this.locked = options?.locked ?? false
        this.priority = options?.priority ?? 0
        this.text = options?.text ?? ''
        this.visible = options?.visible ?? true
    }
}

export class GenericBiosignalMontage {
    name: string
    recording: any
    _setup: any
    _config: any
    /** The template the montage was given, as the recording passed it. */
    _template: any
    channels: any[] = []
    _isActive: boolean = false
    pageLength: number | null = null
    pageStep: number | null = null
    timebaseUnit: string | null = null
    constructor(name: string, recording: any, setup: any, template?: any, manager?: any, config?: any) {
        this.name = name
        this.recording = recording
        this._setup = setup
        this._config = config || {}
        this._template = template
    }
    get label() { return this._config.label || this.name }
    set label(value: string) { this._config.label = value }
    get setup() { return this._setup }
    get sideOrder() { return this._config.sideOrder || 'left' }
    async setSideOrder(_order: string) { return false }
    /** Takes any template, as the real montage takes a resolved one. */
    async setTemplate(template: any) {
        this._template = template
        return true
    }
    setInterruptions() {}
    get isActive() { return this._isActive }
    // Dispatches the primitive activation events as the real asset base does, so a caller that must
    // not deactivate an already-inactive resource can be told apart from one that does.
    set isActive(v: boolean) {
        this.dispatchEvent(v ? AssetEvents.ACTIVATE : AssetEvents.DEACTIVATE, 'before')
        this._isActive = v
        this.dispatchEvent(v ? AssetEvents.ACTIVATE : AssetEvents.DEACTIVATE, 'after')
    }
    getMainProperties() { return new Map() }
    async getAllSignals(_range: number[], _config?: any): Promise<any> { return null }
    async destroy() { return Promise.resolve() }
    async releaseBuffers() { return Promise.resolve() }
    async unload() { return Promise.resolve() }
    async setupServiceWithInputMutex(_props: any) { return true }
    setupServiceWithCache(_props: any) { return true }
}

export class GenericBiosignalCascadeMontage extends GenericBiosignalMontage {
    protected _rowCount: number
    protected _sourceLabel: string
    constructor(
        name: string,
        recording: any,
        setup: any,
        sourceLabel: string,
        rowCount: number,
        pageLength: number,
        manager?: any,
        config?: any,
    ) {
        super(name, recording, setup, undefined, manager, config)
        this._rowCount = rowCount
        this._sourceLabel = sourceLabel
        this.pageLength = pageLength
        this.pageStep = rowCount * pageLength
        this.timebaseUnit = 'secPerPage'
    }
    protected _createChannel(_src: any, _rowIndex: number): any {
        // Modality subclasses override.
        return null
    }
    protected _resolveSourceChannel(): any {
        return this._setup?.channels?.find(
            (c: any) => c.label === this._sourceLabel || c.name === this._sourceLabel
        ) ?? null
    }
    mapChannels(): any[] {
        const src = this._resolveSourceChannel()
        if (!src) {
            return []
        }
        const channels = Array.from(
            { length: this._rowCount },
            (_, i) => this._createChannel(src, i),
        )
        this.channels = channels
        return channels
    }
    // Mirror of production slice logic so tests exercise the same shape — fetches one source
    // channel from the recording's raw-signal path (no montage worker) and slices into rowCount.
    async getAllSignals(range: number[], _config?: any): Promise<any> {
        if (!this.channels.length) {
            return null
        }
        const pageLength = this.pageLength ?? (range[1] - range[0])
        const expandedRange = [range[0], range[0] + this._rowCount * pageLength]
        const sourceIdx = this.channels[0]?.active
        if (typeof sourceIdx !== 'number') {
            return null
        }
        const response = await this.recording?.getAllRawSignals?.(expandedRange, { include: [sourceIdx] })
        if (!response?.signals?.length) {
            return null
        }
        const src = response.signals[0]
        const samplesPerRow = Math.round(pageLength * src.samplingRate)
        const signals: { data: Float32Array, samplingRate: number }[] = []
        for (let i = 0; i < this._rowCount; i++) {
            const startSample = i * samplesPerRow
            const endSample = startSample + samplesPerRow
            signals.push({
                data: src.data.subarray(startSample, endSample),
                samplingRate: src.samplingRate,
            })
        }
        return { start: range[0], end: range[1], signals }
    }
}

export class GenericBiosignalHeader {
    recordingStartTime: number = 0
    dataUnitCount: number = 0
    dataUnitDuration: number = 1
    sampleRate: number = 256
    constructor(init: Partial<GenericBiosignalHeader> = {}) {
        Object.assign(this, init)
    }
}

export class GenericMontageChannel {
    montage: any
    name: string
    label: string
    modality: string
    active: any
    reference: any
    averaged: boolean
    samplingRate: number
    unit: string
    visible: boolean
    extra: any
    constructor(
        montage: any, name: string, label: string, modality: string, active: any, reference: any,
        averaged: boolean, samplingRate: number, unit: string, visible: boolean,
        extraProperties: any = {}
    ) {
        this.montage = montage
        this.name = name
        this.label = label
        this.modality = modality
        this.active = active
        this.reference = reference
        this.averaged = averaged
        this.samplingRate = samplingRate
        this.unit = unit
        this.visible = visible
        this.extra = extraProperties
    }
}

export class GenericBiosignalSetup {
    name: string
    channels: any[]
    config: any
    constructor(name: string, channels: any[], config: any) {
        this.name = name
        this.channels = channels
        this.config = config
    }
}

export class GenericSourceChannel {
    name: string
    label: string
    modality: string
    index: number
    averaged: boolean
    samplingRate: number
    unit: string
    visible: boolean
    _laterality: string | undefined
    sampleCount: number = 0
    constructor(
        name: string, label: string, modality: string, index: number, averaged: boolean,
        samplingRate: number, unit: string, visible: boolean, extraProperties: any = {}
    ) {
        this.name = name
        this.label = label
        this.modality = modality
        this.index = index
        this.averaged = averaged
        this.samplingRate = samplingRate
        this.unit = unit
        this.visible = visible
        // Taken from the extra properties as the real base takes it: a setup that states a channel's
        // side is what the EEG subclass's own derivation defers to.
        this._laterality = extraProperties.laterality || ''
        this.sampleCount = extraProperties.sampleCount ?? 0
    }
    addEventListener(_ev: any, _cb: any, _id?: any) { }
}

/** The shape test the real resource uses to tell a property-change context from a first annotation. */
function _isPropertyChangeContext (value: unknown) {
    if (value === null) {
        return true
    }
    if (typeof value !== 'object') {
        return false
    }
    return 'source' in value || 'callback' in value || 'event' in value
}

export class GenericBiosignalResource {
    name: string
    modality: string
    _channels: any[] = []
    _service: any = null
    _memoryManager: any = null
    _resources: any[] = []
    _events: any[] = []
    _labels: any[] = []
    _interruptions: Set<any> = new Set()
    id: string | number = -1
    _state: string = 'added'
    _errorReason = ''
    _source: any = null
    _listing: any = null
    _loadGeneration = 0
    _loadRun: Promise<boolean> | null = null
    _releasingFailedLoad = false
    _retryRun: Promise<boolean> | null = null
    montages: any[] = []
    activeMontage: any = null
    // Additional internal properties sometimes accessed by the EEG module
    _mutexProps: any = null
    _cacheProps: any = null
    _recordMontage: any = null
    _startTime: number = 0
    _dataDuration: number = 0
    _totalDuration: number = 0
    _isActive: boolean = false
    maxSampleCount: number = 0
    maxSamplingRate: number = 0
    _setup: any = null
    _setups: any[] = []
    _signalCacheStatus: number[] = [0, 0]
    _trends: Map<string, any> = new Map()
    _trustedInterruptions: any = null
    _isPreloading = false
    _samplingRate: number | null = null
    constructor(name: string, modality: string, source?: any) {
        this.name = name
        this.modality = modality
        if (source) {
            this._source = source
        }
    }
    get dataDuration() { return this._dataDuration }
    get errorReason() { return this._errorReason }
    set errorReason(value: string) { this._errorReason = value }
    get isListed() { return this._listing !== null && this._state === 'added' }
    get source() { return this._source }
    set source(value: any) { this._source = value }
    get state() { return this._state }
    set state(value: string) { this._state = value }
    // The load contract of core's `GenericResource`, kept to what the EEG recording relies on: one shared run held
    // before it starts, a listed resource reading its study first, `ready` set by the run once `_load` succeeds, a
    // failure keeping the reason `_load` gave, and a run superseded by an unload or a destroy resolving false with
    // the state left to whatever superseded it.
    _failLoad(reason: string) {
        if (!this._errorReason) {
            this._errorReason = reason
        }
        this.state = 'error'
    }
    _isLoadSuperseded(generation: number) {
        return generation !== this._loadGeneration || this._state === 'destroyed'
    }
    async _load(options?: any): Promise<boolean> { return this.prepare(options) }
    async _runLoad(options?: any): Promise<boolean> {
        const generation = this._loadGeneration
        try {
            if (this._state !== 'loading') {
                this.state = 'loading'
            }
            if (!this._source && this._listing) {
                const study = await this._listing.readStudy()
                if (this._isLoadSuperseded(generation)) {
                    return false
                }
                if (!study) {
                    this._failLoad('Reading the study failed')
                    return false
                }
                this.source = study
            }
            if (this._isLoadSuperseded(generation)) {
                return false
            }
            const loaded = await this._load({ ...this._listing?.options, ...options })
            if (this._isLoadSuperseded(generation)) {
                return false
            }
            if (!loaded || this._state === 'error') {
                this._failLoad('Loading the study failed')
                return false
            }
            this.state = 'ready'
            return true
        } catch {
            if (!this._isLoadSuperseded(generation)) {
                this._failLoad('Loading the study failed')
            }
            return false
        }
    }
    _supersedeLoad() {
        this._loadGeneration++
        this._loadRun = null
        if (!this._releasingFailedLoad) {
            this._retryRun = null
        }
    }
    // The retry contract of core's `GenericResource` and its biosignal subclass: the reason cleared and `loading` set
    // within the call, the failed attempt released through `unload` with its service shut down and dropped, then the
    // load run again, the whole shared with `load`.
    get canRetryLoad() { return this._state === 'error' && (this._listing !== null || this._source !== null) }
    async awaitDeactivation() { }
    async _releaseFailedLoad(): Promise<void> {
        await this.unload()
        const service = this._service
        this._cacheProps = null
        this._mutexProps = null
        if (!service) {
            return
        }
        this._service = null
        void Promise.resolve(service.destroy?.()).catch(() => {})
    }
    async _runRetry(options?: any): Promise<boolean> {
        this._errorReason = ''
        this.state = 'loading'
        this._releasingFailedLoad = true
        try {
            await this.awaitDeactivation()
            await this._releaseFailedLoad()
        } catch {
            // A failed release leaves the load to run.
        } finally {
            this._releasingFailedLoad = false
        }
        return this._startLoad(options)
    }
    retryLoad(options?: any): Promise<boolean> {
        if (this._retryRun) {
            return this._retryRun
        }
        if (this._state !== 'error') {
            return this.load(options)
        }
        if (!this.canRetryLoad) {
            return Promise.resolve(false)
        }
        let settle = (_loaded: boolean) => {}
        const retry = new Promise<boolean>(resolve => {
            settle = resolve
        })
        this._retryRun = retry
        this._runRetry(options).then(settle, () => settle(false))
        void retry.then(() => {
            if (this._retryRun === retry) {
                this._retryRun = null
            }
        })
        return retry
    }
    load(options?: any): Promise<boolean> {
        return this._retryRun ?? this._startLoad(options)
    }
    _startLoad(options?: any): Promise<boolean> {
        if (this._loadRun) {
            return this._loadRun
        }
        if (this._state === 'ready') {
            return Promise.resolve(true)
        }
        if (this._state === 'error' || this._state === 'destroyed') {
            return Promise.resolve(false)
        }
        // Held before the run starts, as the real method holds it.
        let settle = (_loaded: boolean) => {}
        const load = new Promise<boolean>(resolve => {
            settle = resolve
        })
        this._loadRun = load
        this._runLoad(options).then(settle, () => settle(false))
        void load.then(() => {
            if (this._loadRun === load) {
                this._loadRun = null
            }
        })
        return load
    }
    async prepare(..._args: any[]) {
        this.state = 'ready'
        return true
    }
    setListing(listing: any) { this._listing = listing }
    get setup() { return this._setup }
    set setup(value: any) { this._setup = value }
    get signalCacheStatus() { return this._signalCacheStatus }
    set signalCacheStatus(value: number[]) { this._signalCacheStatus = value }
    get totalDuration() { return this._totalDuration }
    set totalDuration(value: number) { this._totalDuration = value }
    get trends() { return Object.fromEntries(this._trends) }
    // A name collision is refused rather than overwritten, which is what the EEG builders rely on to
    // stay idempotent across repeated setup passes.
    addTrend(trend: any) {
        if (this._trends.has(trend.name)) {
            return false
        }
        this._trends.set(trend.name, trend)
        return true
    }
    getTrend(name: string) { return this._trends.get(name) ?? null }
    removeTrend(name: string) {
        const trend = this._trends.get(name)
        if (!trend) {
            return false
        }
        trend.cancelTrendComputation()
        return this._trends.delete(name)
    }
    removeAllTrends() {
        for (const trend of this._trends.values()) {
            trend.cancelTrendComputation()
        }
        this._trends.clear()
    }
    _derivationCacheSlots(): any[] { return [] }
    addEventListener(_ev: any, _cb: any, _id?: any) { }
    dispatchEvent(_ev: any, _phase?: any) { }
    dispatchPropertyChangeEvent(_prop: string, _value: any, _old: any, _phase?: any) { }
    onPropertyChange(_prop: any, _cb: any, _id?: any) { }
    async setupMutex() { return {} }
    async setupCache() { return {} }
    async cacheSignals() { return true }
    _relaySourceChannelChanges(channels: any[]) {
        for (const chan of channels) {
            chan.addEventListener(/^property-change:/, () => {
                this.dispatchPropertyChangeEvent('channels', this._channels, this._channels)
            }, this.id)
        }
    }
    async removeMontage(name: string) {
        const montage = this.montages.find(m => m.name === name)
        if (!montage) {
            return false
        }
        if (this.activeMontage === montage) {
            this.activeMontage = null
        }
        this._setPropertyValue('montages', this.montages.filter(m => m !== montage))
        await montage.destroy()
        return true
    }
    async setActiveMontage(name: string | null) {
        this.activeMontage = this.montages.find(m => m.name === name) || null
    }
    // The mock keeps most properties as plain fields and writes those directly. A read-only accessor has no setter
    // to go through, so for one the protected field is written, as the real method does for every property.
    _setPropertyValue(prop: string, value: any) {
        let proto = Object.getPrototypeOf(this)
        let accessor: PropertyDescriptor | undefined
        while (proto && !accessor) {
            accessor = Object.getOwnPropertyDescriptor(proto, prop)
            proto = Object.getPrototypeOf(proto)
        }
        if (accessor?.get && !accessor.set) {
            const prev = (this as any)[`_${prop}`]
            ;(this as any)[`_${prop}`] = value
            this.dispatchPropertyChangeEvent(prop, value, prev)
        } else {
            (this as any)[prop] = value
        }
    }
    setMemoryManager(mgr: any) { this._memoryManager = mgr }
    get events() { return this._events }
    set events(e: any[]) { this._events = e }
    // Both overloads of the real methods take an optional leading property-change context, detected
    // by shape. A stub that stored it alongside the annotations would put it in `_events`, where a
    // test reading the stored annotations back would find one it did not add.
    addEvents(contextOrFirst: any, ...rest: any[]) {
        this._events.push(...(_isPropertyChangeContext(contextOrFirst) ? rest : [contextOrFirst, ...rest]))
    }
    addLabels(contextOrFirst: any, ...rest: any[]) {
        this._labels.push(...(_isPropertyChangeContext(contextOrFirst) ? rest : [contextOrFirst, ...rest]))
    }
    // Both supersede the load in progress in the call itself, as the real methods do; an interrupted load goes back
    // to `added`.
    async destroy() {
        this._supersedeLoad()
        await this._service?.destroy?.()
        this._service = null
        this.state = 'destroyed'
    }
    async releaseBuffers(): Promise<boolean> { return true }
    async unload() {
        const wasLoading = this._loadRun !== null
        this._supersedeLoad()
        if (wasLoading && this._state === 'loading') {
            this.state = 'added'
        }
        await this.releaseBuffers()
    }
    get isActive() { return this._isActive }
    // Dispatches the primitive activation events as the real asset base does, so a caller that must
    // not deactivate an already-inactive resource can be told apart from one that does.
    set isActive(v: boolean) {
        this.dispatchEvent(v ? AssetEvents.ACTIVATE : AssetEvents.DEACTIVATE, 'before')
        this._isActive = v
        this.dispatchEvent(v ? AssetEvents.ACTIVATE : AssetEvents.DEACTIVATE, 'after')
    }
    getMainProperties() { return new Map() }
}

export class GenericBiosignalService {
    _worker: any
    _manager: any
    _recording: any
    isReady: boolean = false
    bufferRangeStart: number = -1
    constructor(recording: any, worker: any, manager?: any) {
        this._recording = recording
        this._worker = worker
        this._manager = manager
    }
    onPropertyChange(_prop: any, _cb: any, _id?: any) { }
    async destroy() {
        this._recording = null
        this._worker = null
    }
    async handleMessage(message: any) {
        return true
    }
    async requestMemory(_size: number) { return true }
    async setupWorker(_headers: any, _source: any, _options?: any, _formatHeader?: any) { return Promise.resolve(0) }
    _commissionWorker(_name: string, _params: Map<string, unknown>) {
        return { promise: Promise.resolve(0) }
    }
}

export class BiosignalStudyLoader {
    _study: any = null
    _studyImporter: any = null
    _memoryManager: any = null
    _name: string
    _modalities: string[]
    _importer: any
    _resources: any[] = []
    constructor(name: string, modalities: string[], importer: any, exporter?: any) {
        this._name = name
        this._modalities = modalities
        this._importer = importer
    }
    // All three entry points return the study handed to them, so a subclass override can be tested
    // for what it does to the study rather than for how the base finds one.
    async loadFromDirectory(_dir: any, _config?: any) {
        return this._study
    }
    async loadFromFile(_file: any, _config?: any, preStudy?: any) {
        return preStudy || null
    }
    async loadFromUrl(_fileUrl: string, _config?: any, preStudy?: any) {
        return preStudy || null
    }
    async getResource(_idx: number | string = -1): Promise<any|null> {
        return null
    }
}

export const BiosignalMutex = {
    SIGNAL_DATA_POS: 4,
    coveredLength: (dataLength: number, dataUnitDuration = 1) =>
        Math.ceil(dataLength/dataUnitDuration - 1e-6)*dataUnitDuration,
}

// Stub of the trend asset hierarchy. The trend math is not exercised here, but the registration
// behaviour is: the base registers with its service from the constructor only when the derivation
// already names source channels, and a subclass that resolves its derivation afterwards has to
// register itself. The eeg-module subclasses depend on exactly that split.
export class GenericBiosignalTrend {
    protected _band: [number, number] | undefined = undefined
    protected _denominatorBand: [number, number] | undefined = undefined
    protected _derivation: any
    protected _epochLength = 0
    protected _epochStep = 0
    protected _frequencyBins: number | undefined = undefined
    protected _label = ''
    protected _maxFreqHz: number | undefined = undefined
    protected _name = ''
    protected _numeratorBand: [number, number] | undefined = undefined
    protected _samplingRate = 0
    protected _service: any = null
    computedRanges: number[][] = []
    computedUpToSec = 0
    signal: any[] = []

    constructor (name: string, label: string, derivation: any, service: any, options: any = {}) {
        this._name = name
        this._label = label
        this._derivation = derivation
        this._epochLength = options.epochLength ?? 0
        this._epochStep = resolveTrendEpochStep(this._epochLength, options.epochStep)
        this._samplingRate = options.samplingRate ?? 0
        this._service = service
        if (service && derivation?.sourceChannels?.length) {
            this._registerWithService()
        }
    }

    get derivation () { return this._derivation }
    get epochLength () { return this._epochLength }
    get epochStep () { return this._epochStep }
    get frequencyBins () { return this._frequencyBins }
    get label () { return this._label }
    get name () { return this._name }
    get samplingRate () { return this._samplingRate }

    protected _registerWithService () {
        void this._service.setupTrend(
            this._name,
            this._derivation,
            this._samplingRate,
            this._epochLength,
            {
                maxFreqHz: this._maxFreqHz,
                numeratorBand: this._numeratorBand,
                denominatorBand: this._denominatorBand,
                band: this._band,
                epochStep: this._epochStep,
            },
        )
    }

    // Inherited from the asset base in core; the recording subscribes to 'trend-complete' on every
    // trend it registers and cancels a trend it is replacing.
    addEventListener (_ev: any, _cb: any, _id?: any) {}
    cancelTrendComputation () {}
    async computeTrend (..._args: any[]) { return Promise.resolve() }
    uncomputedWithin (range: number[]) { return uncomputedWithin(this.computedRanges, range) }
}

/** Core's `GenericBiosignalTrend.uncomputedWithin`, over a list of computed ranges. */
export function uncomputedWithin (computedRanges: number[][], range: number[]) {
    let start = range[0]
    for (const computed of computedRanges) {
        if (computed[1] <= start) {
            continue
        }
        if (computed[0] > start) {
            break
        }
        start = computed[1]
    }
    if (!(start < range[1])) {
        return null
    }
    const next = computedRanges.find(computed => computed[0] > start)
    return [start, next ? Math.min(next[0], range[1]) : range[1]]
}

// util stubs
export const MB_BYTES = 1024*1024
export const INDEX_NOT_ASSIGNED = -1
export function calculateSignalOffsets() { return null }
export function markChannelVariants(channels: any[]) { return channels }
export function secondsToTimeString(s: number) { return [s] }
export function timePartsToShortString(parts: any) { return 'short' }

export const AssetEvents = { ACTIVATE: 'activate', DEACTIVATE: 'deactivate' }
export const BiosignalResourceEvents = { SIGNAL_CACHING_COMPLETE: 'signal_caching_complete' }

export default {}
