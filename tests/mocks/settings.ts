/**
 * The property update handler methods of the runtime settings, which a recording registers its settings handlers with.
 * A test's settings stub spreads these in; the handlers are never called, since a test sets values directly.
 * @package    epicurrents/eeg-module
 * @copyright  2026 Sampsa Lohi
 * @license    Apache-2.0
 */
export const SETTINGS_HANDLERS = {
    addPropertyUpdateHandler: () => undefined,
    removeAllPropertyUpdateHandlersFor: () => undefined,
}
