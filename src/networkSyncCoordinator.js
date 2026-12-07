// @ts-check
'use strict';

const { resolveSetting } = require('./config/schema');

/**
 * Collapses C-Gate "Network sync ok" (762) notifications into one post-sync
 * refresh per network, and defers refreshes that arrive too soon after the
 * last one.
 *
 * One network sync produces several notifications - one per pooled command
 * connection, since each subscribes at event level 6, plus the event port -
 * and a network whose CNI/PCI link is flapping re-syncs every few seconds.
 * The post-sync work is not free (a TREEXML, a level getall, a security
 * status_request pair and a clock refresh, the last two being real C-Bus
 * traffic), so running it per notification turned one unstable interface
 * into a permanent flood that C-Gate answered with 408s on everything,
 * including the switch commands the user was pressing.
 *
 * Repeats within networkSyncCoalesceMs are the same sync arriving on the other
 * connections, and anything sooner than networkSyncMinIntervalMs after the
 * last refresh is deferred to that boundary and collapsed into one run.
 *
 * Collaborators are read through getters because several are assigned after
 * this object is built, and the bridge may replace them during teardown.
 */
class NetworkSyncCoordinator {
    /**
     * @param {Object} deps
     * @param {() => Object} deps.getSettings
     * @param {{info: Function, debug: Function}} deps.logger
     * @param {(message: string) => void} deps.warn
     * @param {() => {handleNetworkSyncComplete: Function}|null|undefined} deps.getHaDiscovery
     * @param {() => {resumeStoppedPolls: Function}} deps.getInitializationService
     * @param {() => {requestStatusSync: Function}} deps.getSecurityEventHandler
     * @param {() => {requestResync: Function}} deps.getStateResyncCoordinator
     */
    constructor({ getSettings, logger, warn, getHaDiscovery, getInitializationService, getSecurityEventHandler, getStateResyncCoordinator }) {
        this._getSettings = getSettings;
        this._logger = logger;
        this._warn = warn;
        this._getHaDiscovery = getHaDiscovery;
        this._getInitializationService = getInitializationService;
        this._getSecurityEventHandler = getSecurityEventHandler;
        this._getStateResyncCoordinator = getStateResyncCoordinator;

        /**
         * Per network: when the last refresh ran, when the current burst of
         * notifications started, how many distinct syncs have been reported
         * since the last refresh, and the deferred-run timer.
         * @type {Map<string, {lastRunAt: number, burstStartedAt: number, syncs: number, deferHandle: (NodeJS.Timeout|null)}>}
         */
        this._state = new Map();
    }

    /**
     * Entry point for every 762 notification. Logs it, then runs the refresh
     * unless it is a duplicate or has been deferred.
     * @param {string} networkId
     */
    handleSyncComplete(networkId) {
        this._logger.info(`C-Gate event: network ${networkId} sync complete`);
        if (this._accept(networkId)) {
            this._runRefresh(networkId);
        }
    }

    /** Cancel any deferred refresh (bridge shutdown). */
    clearTimers() {
        for (const state of this._state.values()) {
            if (state.deferHandle) {
                clearTimeout(state.deferHandle);
                state.deferHandle = null;
            }
        }
    }

    /**
     * Rate-limits post-sync refreshes for one network. Returns true when the
     * caller should refresh now; false when this notification was a duplicate
     * of the last sync or has been deferred into a pending run.
     *
     * @param {string} networkId
     * @returns {boolean}
     * @private
     */
    _accept(networkId) {
        const key = String(networkId);
        const now = Date.now();
        const settings = this._getSettings();
        const coalesceMs = resolveSetting(settings, 'networkSyncCoalesceMs');
        const minIntervalMs = resolveSetting(settings, 'networkSyncMinIntervalMs');

        let state = this._state.get(key);
        if (!state) {
            state = { lastRunAt: 0, burstStartedAt: 0, syncs: 0, deferHandle: null };
            this._state.set(key, state);
        }

        // Copies of one sync from the other pooled connections and the event
        // port. Measured from the start of the burst rather than from the last
        // copy, so a network that reports faster than the window cannot keep
        // extending it and starve the refresh entirely.
        if (state.burstStartedAt > 0 && now - state.burstStartedAt < coalesceMs) {
            this._logger.debug(`Duplicate network ${key} sync notification; already counted`);
            return false;
        }
        state.burstStartedAt = now;
        state.syncs++;

        if (state.deferHandle) {
            this._logger.debug(`Network ${key} sync folded into the pending post-sync refresh`);
            return false;
        }

        const sinceLastRun = now - state.lastRunAt;
        if (state.lastRunAt > 0 && sinceLastRun < minIntervalMs) {
            const waitMs = minIntervalMs - sinceLastRun;
            this._warn(
                `C-Bus network ${key} has reported sync complete ${state.syncs} times since the last refresh ` +
                `(${Math.round(sinceLastRun / 1000)}s ago); deferring the next refresh ${Math.round(waitMs / 1000)}s to ` +
                'avoid flooding C-Gate. Repeated syncs usually mean the CNI/PCI interface is dropping.'
            );
            state.deferHandle = setTimeout(() => {
                state.deferHandle = null;
                this._runRefresh(key);
            }, waitMs);
            if (typeof state.deferHandle.unref === 'function') state.deferHandle.unref();
            return false;
        }

        return true;
    }

    /**
     * Runs every post-sync effect once for a network:
     *   - HA Discovery re-fetches the now fully-populated tree to pick up
     *     groups that were still empty (unsynced) at startup (issue #25)
     *   - security zone-state refresh, deduplicated inside the handler
     *     (one post-762 pair per network per session)
     *   - lighting level resync: any startup getall that ran before the sync
     *     missed state (issue #44); debounced inside the coordinator
     *   - periodic polls a pre-sync 401 retired: before the network synced,
     *     C-Gate answered "Object not found" for apps that do exist (#122)
     *
     * @param {string} networkId
     * @private
     */
    _runRefresh(networkId) {
        const state = this._state.get(String(networkId));
        if (state) {
            state.lastRunAt = Date.now();
            state.syncs = 0;
        }
        const haDiscovery = this._getHaDiscovery();
        if (haDiscovery) {
            haDiscovery.handleNetworkSyncComplete(networkId);
        }
        this._getInitializationService().resumeStoppedPolls(networkId);
        this._getSecurityEventHandler().requestStatusSync(networkId, 'sync');
        this._getStateResyncCoordinator().requestResync('network-sync');
    }
}

module.exports = { NetworkSyncCoordinator };
