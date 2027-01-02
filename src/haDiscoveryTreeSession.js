// @ts-check
const parseString = require('xml2js').parseString;
const { findNetworkData, networkHasDeviceData, networkHasUnsyncedUnits, unsyncedUnitSummaries, treeGroupSignature } = require('./haDiscoveryTree');
const { buildOriginBlock } = require('./haDiscoveryPayloads');
const { backoffDelay } = require('./backoff');
const { assertSafeXmlDocument, DEFAULT_MAX_XML_BYTES } = require('./xmlSafety');
const {
    MQTT_TOPIC_PREFIX_READ,
    MQTT_TOPIC_SUFFIX_DISCOVERY_STATUS,
    MQTT_TOPIC_STATUS,
    MQTT_RETAINED_STATE_OPTIONS,
    HA_COMPONENT_SENSOR,
    HA_DISCOVERY_SUFFIX,
    HA_DEVICE_VIA,
    HA_DEVICE_MANUFACTURER,
    DISCOVERY_STATE_DISCOVERING,
    DISCOVERY_STATE_OK,
    DISCOVERY_STATE_PAUSED,
    CGATE_CMD_TREEXML,
    NEWLINE,
    entityIdFields
} = require('./constants');

class _HaDiscoveryTreeSession {
    // Host-provided instance state. This class is never instantiated: its
    // prototype methods are copied onto HaDiscovery (see the Object.assign in
    // haDiscovery.js), which supplies every member declared below. The field
    // declarations exist purely so @ts-check can resolve them; they never run.

    /** @type {ReturnType<typeof import('./logger').createLogger>} */
    logger;

    /** @type {Object} */
    settings;

    /** @type {(topic: string, payload: string, options: Object) => void} */
    _publish;

    /** @type {(command: string) => void} */
    _sendCommand;

    /**
     * Publish the HA Discovery messages for a parsed tree (implemented in
     * haDiscovery.js).
     * @type {(networkId: string, treeData: *) => void}
     */
    _publishDiscoveryFromTree;

    /** @type {string[]} */
    pendingTreeNetworks;

    /** @type {Map<string, { attempts: number, watchdogHandle: NodeJS.Timeout | null, retryHandle: NodeJS.Timeout | null }>} */
    _treeRequestState;

    /** @type {Map<string, { attempts: number, handle: NodeJS.Timeout | null, signature: string | null }>} */
    _treeResyncState;

    /** @type {Map<string, number>} */
    _treeParseEpoch;

    /** @type {Set<string>} */
    _parsingNetworks;

    /** @type {Map<string, { status: string | null, configPublished: boolean }>} */
    _networkDiscoveryEntities;

    /** @type {number} */
    _maxTreeRetryAttempts;

    /** @type {number} */
    _treeRetryInitialDelayMs;

    /** @type {number} */
    _treeRetryMaxDelayMs;

    /** @type {number} */
    _treeRequestTimeoutMs;
    _treeStreamStallMs;

    /**
     * Optional test seam that overrides DEFAULT_MAX_XML_BYTES for streaming
     * TreeXML accumulation. Production leaves this unset.
     * @type {number|undefined}
     */
    _treeXmlMaxBytes;

    /**
     * Deadline for a mid-stream TreeXML stall (343 received, 344 never
     * arrives). Set in handleTreeStart, cleared in handleTreeEnd.
     * @type {NodeJS.Timeout | null}
     */
    _treeStreamDeadlineHandle;

    /** @type {number} */
    _maxTreeResyncAttempts;

    /** @type {number} */
    _treeResyncInitialDelayMs;

    /** @type {number} */
    _treeResyncMaxDelayMs;

    /** @type {((networkId: string) => boolean)|null} */
    isNetworkInterfaceDown;

    /** @type {(() => boolean)|null} */
    isTreeChannelBusy;

    queueTreeRequest(networkId) {
        const normalizedNetwork = String(networkId);
        const state = this._getOrCreateTreeState(normalizedNetwork);

        // Sending a fresh request: clear any pending retry but keep the
        // attempts counter so backoff continues if this attempt also fails.
        this._clearTimer(state, 'retryHandle');

        this._setDiscoveryStatus(normalizedNetwork, /** @type {'discovering'} */ (DISCOVERY_STATE_DISCOVERING));

        // If a TREEXML for this network is already in flight (queued, streaming,
        // or parsing), don't send another. Overlapping trees for the same
        // network race the async parse callback and can corrupt retry state.
        if (this.pendingTreeNetworks.includes(normalizedNetwork)
            || (this.activeTreeSession && this.activeTreeSession.network === normalizedNetwork)
            || this._parsingNetworks.has(normalizedNetwork)) {
            this.logger.debug(`TreeXML for network ${normalizedNetwork} already in flight; skipping duplicate request`);
            return;
        }

        if (typeof this.isTreeChannelBusy === 'function' && this.isTreeChannelBusy()) {
            this.logger.debug(`TreeXML for network ${normalizedNetwork} deferred; unit OnlineStatus poll is using the tree channel`);
            this._clearTimer(state, 'retryHandle');
            state.retryHandle = this._setTimer(this._treeRetryInitialDelayMs, () => {
                state.retryHandle = null;
                this.queueTreeRequest(normalizedNetwork);
            });
            return;
        }

        this.logger.info(`Requesting TreeXML for network ${normalizedNetwork}...`);
        this.pendingTreeNetworks.push(normalizedNetwork);

        const nextEpoch = (this._treeParseEpoch.get(normalizedNetwork) || 0) + 1;
        this._treeParseEpoch.set(normalizedNetwork, nextEpoch);

        this._clearTimer(state, 'watchdogHandle');
        state.watchdogHandle = this._setTimer(this._treeRequestTimeoutMs, () => {
            state.watchdogHandle = null;
            this._handleTreeRequestFailure(normalizedNetwork, 'no response within timeout');
        });

        // Project-qualify the network address (//PROJECT/NET). C-Gate 3.7.1
        // rejects a bare network number ("TREEXML 254" -> 401 Bad object or
        // device ID); the qualified form is what every other cgateweb command
        // already uses and works on 3.3.2 too (#23).
        this._sendCommand(`${CGATE_CMD_TREEXML} //${this.settings.cbusname}/${normalizedNetwork}${NEWLINE}`);
    }

    _getOrCreateTreeState(networkId) {
        let state = this._treeRequestState.get(networkId);
        if (!state) {
            state = { attempts: 0, watchdogHandle: null, retryHandle: null };
            this._treeRequestState.set(networkId, state);
        }
        return state;
    }

    _clearTreeState(networkId) {
        const state = this._treeRequestState.get(networkId);
        if (state) {
            this._clearTimer(state, 'watchdogHandle');
            this._clearTimer(state, 'retryHandle');
        }
        if (this.activeTreeSession && this.activeTreeSession.network === String(networkId)) {
            this._clearTreeStreamDeadline();
        }
        this._treeRequestState.delete(networkId);
    }

    _clearTimer(state, key) {
        if (state[key]) {
            clearTimeout(state[key]);
            state[key] = null;
        }
    }

    _setTimer(delayMs, fn) {
        const handle = setTimeout(fn, delayMs);
        if (typeof handle.unref === 'function') handle.unref();
        return handle;
    }

    /**
     * Receives a 4xx/5xx C-Gate command error and, if it indicates that an
     * in-flight TreeXML request failed because the network isn't loaded yet,
     * fast-fails the head of the pending queue and schedules a retry.
     *
     * Tree-related "Network not found" errors come back without a path
     * ("401 Bad object or device ID: Network not found"), whereas getall errors
     * include a path ("401 Bad object or device ID: //PROJECT/254/56/* (...)").
     * That difference lets us distinguish the two.
     */
    handleCommandError(code, statusData) {
        if (code !== '401') return;
        const data = statusData || '';
        if (!/Network not found/i.test(data)) return;
        if (/\/\/[^/]+\/\d+/.test(data)) return;
        if (this.pendingTreeNetworks.length === 0) return;

        const failedNetwork = this.pendingTreeNetworks.shift();
        const state = this._treeRequestState.get(failedNetwork);
        if (state) this._clearTimer(state, 'watchdogHandle');
        this._handleTreeRequestFailure(failedNetwork, '401 Network not found');
    }

    _handleTreeRequestFailure(networkId, reason) {
        // Drop any in-flight queue entry for this network (the watchdog-timeout
        // path leaves one behind) so the scheduled retry's queueTreeRequest is
        // not suppressed by the duplicate-request guard. Idempotent for the
        // 401/empty-tree paths, which already removed it in handleCommandError /
        // handleTreeStart.
        const pendingIdx = this.pendingTreeNetworks.indexOf(String(networkId));
        if (pendingIdx >= 0) this.pendingTreeNetworks.splice(pendingIdx, 1);

        const state = this._getOrCreateTreeState(networkId);
        state.attempts += 1;

        if (state.attempts > this._maxTreeRetryAttempts) {
            this.logger.warn(
                `HA Discovery: TreeXML for network ${networkId} failed after ${this._maxTreeRetryAttempts} attempts (${reason}). ` +
                `Auto-discovery for this network is paused. ` +
                `Verify the network is configured and reachable in C-Gate, then restart the bridge or publish to cbus/write/${networkId}///gettree to retry.`
            );
            this._clearTreeState(networkId);
            this._setDiscoveryStatus(networkId, /** @type {'paused'} */ (DISCOVERY_STATE_PAUSED));
            return;
        }

        const delay = backoffDelay(state.attempts - 1, {
            initialMs: this._treeRetryInitialDelayMs,
            maxMs: this._treeRetryMaxDelayMs,
            jitter: false
        });

        this.logger.warn(
            `HA Discovery: TreeXML for network ${networkId} failed (${reason}). ` +
            `Retrying in ${Math.round(delay / 1000)}s (attempt ${state.attempts}/${this._maxTreeRetryAttempts}). ` +
            `This typically means C-Gate is still loading networks at startup.`
        );

        this._clearTimer(state, 'retryHandle');
        state.retryHandle = this._setTimer(delay, () => {
            state.retryHandle = null;
            this.queueTreeRequest(networkId);
        });
    }

    /**
     * An empty tree from a network whose interface is known not to be
     * running says nothing about whether discovery will work, so it does not
     * count toward the pause. Keep checking at the slowest retry interval;
     * handleNetworkInterfaceUp fetches straight away once the interface runs.
     * @param {string} networkId
     */
    _deferTreeUntilInterfaceUp(networkId) {
        const state = this._getOrCreateTreeState(networkId);
        this._clearTimer(state, 'watchdogHandle');
        this._clearTimer(state, 'retryHandle');
        const delay = this._treeRetryMaxDelayMs;
        this.logger.info(
            `HA Discovery: tree for network ${networkId} is empty while its C-Bus interface is down; ` +
            `checking again in ${Math.round(delay / 1000)}s without counting it as a failed attempt.`
        );
        state.retryHandle = this._setTimer(delay, () => {
            state.retryHandle = null;
            this.queueTreeRequest(networkId);
        });
    }

    /**
     * Schedules one more TREEXML for a network whose accepted tree still
     * contains units with empty <Groups> (C-Gate has not finished syncing
     * group bindings — issue #25). Unlike the failure retry this does not
     * affect discovery status (the partial tree was already published); it is
     * bounded so networks with legitimately group-less units stop re-fetching
     * after a few attempts.
     * @param {string} networkId
     * @param {string} signature - treeGroupSignature of the tree that
     * triggered this attempt; stored so the next tree can be compared against
     * it (an identical tree means no progress and stops the cycle early).
     * @param {string[]} [unsyncedSummaries] - "address TYPE" labels of the
     * group-less units (for diagnostics).
     */
    _scheduleTreeResync(networkId, signature, unsyncedSummaries = []) {
        const unassigned = unsyncedSummaries.join(', ') || 'none identified';
        const resync = this._getOrCreateTreeResyncState(networkId);
        resync.attempts += 1;

        if (resync.attempts > this._maxTreeResyncAttempts) {
            this.logger.info(
                `HA Discovery: tree for network ${networkId} still has units without group addresses ` +
                `after ${this._maxTreeResyncAttempts} extra fetch(es); assuming those units have no groups (${unassigned}). ` +
                `If groups appear later, publish to cbus/write/${networkId}///gettree to refresh.`
            );
            this._clearTreeResyncState(networkId);
            return;
        }

        resync.signature = signature;

        const delay = backoffDelay(resync.attempts - 1, {
            initialMs: this._treeResyncInitialDelayMs,
            maxMs: this._treeResyncMaxDelayMs,
            jitter: false
        });

        this.logger.info(
            `HA Discovery: tree for network ${networkId} has units with no group addresses yet (${unassigned}; ` +
            `C-Gate still syncing?); re-fetching in ${Math.round(delay / 1000)}s ` +
            `(attempt ${resync.attempts}/${this._maxTreeResyncAttempts}).`
        );

        this._clearTimer(resync, 'handle');
        resync.handle = this._setTimer(delay, () => {
            resync.handle = null;
            this.queueTreeRequest(networkId);
        });
    }

    _getOrCreateTreeResyncState(networkId) {
        let resync = this._treeResyncState.get(networkId);
        if (!resync) {
            resync = { attempts: 0, handle: null, signature: null };
            this._treeResyncState.set(networkId, resync);
        }
        return resync;
    }

    _clearTreeResyncTimer(networkId) {
        const resync = this._treeResyncState.get(networkId);
        if (resync) this._clearTimer(resync, 'handle');
    }

    _clearTreeResyncState(networkId) {
        this._clearTreeResyncTimer(networkId);
        this._treeResyncState.delete(networkId);
    }

    /**
     * Cancels all retry timers and watchdogs and clears per-network state.
     * Call on bridge shutdown.
     */
    stop() {
        for (const networkId of [...this._treeRequestState.keys()]) {
            this._clearTreeState(networkId);
        }
        for (const networkId of [...this._treeResyncState.keys()]) {
            this._clearTreeResyncState(networkId);
        }
        // _clearTreeState only cancels the stream deadline when the active
        // session's network matches a tracked request, so a stream that
        // outlived its request state (or one whose network is unknown) would
        // survive stop() and fire a "tree stream stalled" retry afterwards.
        // stop() has to mean stopped, so cancel it unconditionally.
        this._clearTreeStreamDeadline();
        this._networkDiscoveryEntities.clear();
    }

    /**
     * Publishes a per-network "Discovery (Network N)" diagnostic sensor to HA
     * via MQTT Discovery. Idempotent — only publishes the config payload once
     * per network for the lifetime of this instance.
     */
    _publishDiscoveryStatusConfig(entry, networkKey) {
        if (entry.configPublished) return;

        const uniqueId = `cgateweb_discovery_${networkKey}`;
        const stateTopic = `${MQTT_TOPIC_PREFIX_READ}/${networkKey}///${MQTT_TOPIC_SUFFIX_DISCOVERY_STATUS}`;
        const configTopic = `${this.settings.ha_discovery_prefix}/${HA_COMPONENT_SENSOR}/${uniqueId}/${HA_DISCOVERY_SUFFIX}`;
        const payload = {
            name: `Discovery (Network ${networkKey})`,
            unique_id: uniqueId,
            ...entityIdFields(HA_COMPONENT_SENSOR, uniqueId),
            state_topic: stateTopic,
            availability_topic: MQTT_TOPIC_STATUS,
            payload_available: 'Online',
            payload_not_available: 'Offline',
            entity_category: 'diagnostic',
            enabled_by_default: false,
            icon: 'mdi:radar',
            device: {
                identifiers: [HA_DEVICE_VIA],
                name: 'cgateweb Bridge',
                manufacturer: HA_DEVICE_MANUFACTURER,
                model: 'Bridge Diagnostics'
            },
            origin: buildOriginBlock()
        };

        this._publish(configTopic, JSON.stringify(payload), MQTT_RETAINED_STATE_OPTIONS);
        entry.configPublished = true;
    }

    /**
     * Updates the per-network discovery status. Publishes the HA Discovery
     * config the first time a network is seen, then publishes the state to the
     * sensor's state topic. Skips republishes when the state hasn't changed.
     *
     * @param {string|number} networkId
     * @param {('discovering'|'ok'|'paused')} status
     */
    _setDiscoveryStatus(networkId, status) {
        if (!this.settings.ha_discovery_enabled) return;
        const networkKey = String(networkId);
        let entry = this._networkDiscoveryEntities.get(networkKey);
        if (!entry) {
            entry = { status: null, configPublished: false };
            this._networkDiscoveryEntities.set(networkKey, entry);
        }
        if (entry.status === status) return;

        this._publishDiscoveryStatusConfig(entry, networkKey);
        const previous = entry.status;
        entry.status = status;

        const stateTopic = `${MQTT_TOPIC_PREFIX_READ}/${networkKey}///${MQTT_TOPIC_SUFFIX_DISCOVERY_STATUS}`;
        this._publish(stateTopic, status, MQTT_RETAINED_STATE_OPTIONS);
        this.logger.debug(`Discovery status for network ${networkKey}: ${previous || 'init'} -> ${status}`);
    }

    handleTreeStart(_statusData) {
        // A second network's tree can start while the first is still streaming.
        // The first was already taken off pendingTreeNetworks, so discarding
        // the session here used to lose that network until the next restart.
        const incoming = this.pendingTreeNetworks.length > 0
            ? String(this.pendingTreeNetworks[0])
            : (this.treeNetwork || 'unknown');
        if (this.activeTreeSession) {
            const dropped = this.activeTreeSession.network;
            const abandoned = this.activeTreeSession.bufferParts.length > 0
                || (dropped && dropped !== 'unknown' && dropped !== incoming);
            if (abandoned && dropped && dropped !== 'unknown') {
                this.logger.warn(`Received a new TreeXML start before previous tree completed; retrying incomplete tree for network ${dropped}`);
                this.activeTreeSession = null;
                this.treeBufferParts = [];
                this._clearTreeStreamDeadline();
                this._handleTreeRequestFailure(dropped, 'superseded by another tree');
            }
        }

        const nextNetwork = this.pendingTreeNetworks.shift() || this.treeNetwork || 'unknown';
        const networkKey = String(nextNetwork);

        // A response started arriving — drop the watchdog and any pending retry
        // so a late retry doesn't issue a redundant TREEXML. Keep the attempts
        // counter: an empty/unsynced tree (handled in handleTreeEnd) is not a
        // real success, so its backoff must keep progressing rather than reset
        // every time C-Gate returns another empty tree. The counter is reset
        // only once a tree with actual network data lands (handleTreeEnd).
        const startState = this._treeRequestState.get(networkKey);
        if (startState) {
            this._clearTimer(startState, 'watchdogHandle');
            this._clearTimer(startState, 'retryHandle');
        }

        // A tree is arriving for this network, so a pending empty-Groups
        // re-fetch (issue #25) is superseded — handleTreeEnd re-evaluates
        // completeness on the tree that is actually received.
        this._clearTreeResyncTimer(networkKey);

        this.activeTreeSession = {
            network: networkKey,
            bufferParts: [],
            bufferedBytes: 0
        };

        this._armTreeStreamDeadline(networkKey);

        this.treeNetwork = this.activeTreeSession.network;
        this.treeBufferParts = this.activeTreeSession.bufferParts;
        this.logger.info(`Started receiving TreeXML. Network: ${this.treeNetwork}`);
    }

    /**
     * Arm (or re-arm) the mid-stream stall deadline.
     *
     * The request watchdog only covers "no response at all". This covers a
     * stream that starts and then stops: 343 received, 344 never arrives. Left
     * unhandled that wedges the in-flight guard in queueTreeRequest for the rest
     * of the process, so a stall is failed and retried like any other tree
     * failure.
     *
     * Re-armed on every data chunk, which is the point. Armed once at stream
     * start it measured *total transfer time*, not idle time, so a legitimately
     * large TREEXML on a slow C-Gate or a serial PCI was killed part-way
     * through and — after the retry budget — left discovery paused, on exactly
     * the big installs that need it most.
     *
     * @param {string} [fallbackNetwork] - Used only if the session has gone by
     *   the time the timer fires.
     * @private
     */
    _armTreeStreamDeadline(fallbackNetwork) {
        this._clearTreeStreamDeadline();
        this._treeStreamDeadlineHandle = this._setTimer(this._treeStreamStallMs, () => {
            this._treeStreamDeadlineHandle = null;
            const stalledNetwork = this.activeTreeSession ? this.activeTreeSession.network : fallbackNetwork;
            this.activeTreeSession = null;
            this.treeBufferParts = [];
            this.treeNetwork = null;
            this._handleTreeRequestFailure(stalledNetwork, 'tree stream stalled');
        });
    }

    /**
     * Cancel the mid-stream stall deadline, if any.
     * @private
     */
    _clearTreeStreamDeadline() {
        if (this._treeStreamDeadlineHandle) {
            clearTimeout(this._treeStreamDeadlineHandle);
            this._treeStreamDeadlineHandle = null;
        }
    }

    handleTreeData(statusData) {
        if (!this.activeTreeSession) {
            // A data chunk with no TREE_START used to open a fallback session
            // and attach the XML to whichever network was next in the queue,
            // or to the literal 'unknown'. That corrupts discovery for the
            // wrong network. Drop the chunk. The request watchdog still fails
            // a tree that never completes.
            this.logger.warn('Received TreeXML data without active tree session; ignoring it.');
            return;
        }
        const chunk = typeof statusData === 'string' ? statusData : String(statusData);
        // Cap while streaming so a compromised/runaway C-Gate cannot grow
        // memory until OOM; the same limit applies again at parse time.
        // `_treeXmlMaxBytes` is a test seam; production uses the shared default.
        const maxBytes = (typeof this._treeXmlMaxBytes === 'number' && this._treeXmlMaxBytes > 0)
            ? this._treeXmlMaxBytes
            : DEFAULT_MAX_XML_BYTES;
        const nextBytes = (this.activeTreeSession.bufferedBytes || 0) + chunk.length;
        if (nextBytes > maxBytes) {
            const network = this.activeTreeSession.network;
            this.logger.error(
                `TreeXML for network ${network} exceeded ${maxBytes} bytes while streaming; aborting`
            );
            this.activeTreeSession = null;
            this.treeBufferParts = [];
            this.treeNetwork = null;
            this._clearTreeStreamDeadline();
            this._handleTreeRequestFailure(network, 'tree XML exceeds size limit');
            return;
        }
        this.activeTreeSession.bufferParts.push(chunk);
        this.activeTreeSession.bufferedBytes = nextBytes;
        // Progress resets the stall clock, so the deadline measures silence
        // rather than how long a big tree takes to arrive.
        this._armTreeStreamDeadline(this.activeTreeSession.network);
    }

    handleTreeEnd(_statusData) {
        const finalized = this._finalizeTreeBuffer();
        if (!finalized) return;
        this._parseAndPublishTree(finalized.network, finalized.treeXmlData);
    }

    /**
     * Drain the in-flight TreeXML session into a single XML string and drop
     * responses that cannot be attributed to a real network (issue #25).
     * @returns {{ network: string, treeXmlData: string } | null}
     * @private
     */
    _finalizeTreeBuffer() {
        // The stream finished (complete or not) — cancel the stall deadline.
        this._clearTreeStreamDeadline();

        if (!this.activeTreeSession) {
            // Backward-compatibility fallback for existing tests/callers that
            // still set treeNetwork/treeBufferParts directly.
            if (this.treeNetwork && Array.isArray(this.treeBufferParts)) {
                this.activeTreeSession = {
                    network: String(this.treeNetwork),
                    bufferParts: [...this.treeBufferParts]
                };
            } else {
                this.logger.warn('Received TreeXML end (344) but no active tree session was set.');
                return null;
            }
        }

        const { network, bufferParts } = this.activeTreeSession;
        const treeXmlData = bufferParts.join(NEWLINE) + (bufferParts.length > 0 ? NEWLINE : '');
        this.logger.info(`Finished receiving TreeXML. Network: ${network}. Size: ${treeXmlData.length} bytes. Parsing...`);
        const networkForTree = network;

        // Clear buffer and network context immediately
        this.activeTreeSession = null;
        this.treeBufferParts = [];
        this.treeNetwork = null;

        if (!networkForTree || !treeXmlData) {
             this.logger.warn(`Received TreeXML end (344) but no buffer or network context was set.`);
             // A 343 followed by a 344 with no body has already cleared the
             // session and the stall deadline. Leaving it there keeps the
             // network on "discovering" with nothing scheduled to retry.
             // 'unknown' stays a drop: there is no network id worth retrying.
             if (networkForTree && networkForTree !== 'unknown') {
                 this._handleTreeRequestFailure(networkForTree, 'empty tree response');
             }
             return null;
        }

        // Defensive: a tree response we could not attribute to a real network
        // (pending queue empty and no prior treeNetwork) falls back to the
        // literal 'unknown' network in handleTreeStart. Publishing discovery for
        // it would create bogus cgateweb_unknown_* entities whose state topics
        // (cbus/read/unknown/...) never receive data. This should not happen now
        // that a gettree issues exactly one tracked TREEXML, but guard against
        // any stray/duplicate tree response rather than polluting HA (issue #25).
        if (networkForTree === 'unknown') {
            this.logger.warn(
                `Received a TreeXML response that could not be attributed to a requested network; ` +
                `dropping it instead of publishing 'unknown' entities. ` +
                `This usually means an unexpected/duplicate TREEXML response arrived.`
            );
            return null;
        }

        return { network: networkForTree, treeXmlData };
    }

    /**
     * Parse the joined TreeXML and publish discovery, retrying on empty or
     * malformed trees. Sync throws from xml2js still go through
     * _handleTreeRequestFailure so the in-flight guard cannot stick.
     * @param {string} networkForTree
     * @param {string} treeXmlData
     * @private
     */
    _parseAndPublishTree(networkForTree, treeXmlData) {
        this.logger.info(`Starting XML parsing for network ${networkForTree}...`);
        const startTime = Date.now();
        const parseEpoch = this._treeParseEpoch.get(networkForTree) || 0;
        this._parsingNetworks.add(networkForTree);

        // The try/finally in _onTreeParsed only runs once parseString has
        // called back. If it throws synchronously instead - which xml2js can
        // do on input it rejects before starting - _parsingNetworks keeps this
        // network forever, and queueTreeRequest's in-flight guard then silently
        // skips every future TREEXML for it, including a manual gettree.
        // Discovery for that network is dead until the process restarts, with
        // no error after the first. Same failure the parse-error path was
        // written to prevent, just reached a different way.
        try {
            this._parseTreeXml(treeXmlData, (err, result) => {
                this._onTreeParsed(err, result, { networkForTree, treeXmlData, parseEpoch, startTime });
            });
        } catch (e) {
            this._parsingNetworks.delete(networkForTree);
            this.logger.error(
                `TreeXML parse for network ${networkForTree} threw before completing: ${e && e.message ? e.message : e}`,
                { xmlLength: treeXmlData.length, xmlPreview: treeXmlData.slice(0, 200) }
            );
            this._handleTreeRequestFailure(networkForTree, 'tree parse threw');
        }
    }

    /**
     * xml2js completion for one TreeXML parse: stale-epoch ignore, parse
     * failure retry, empty-tree retry, or publish + optional group resync.
     * @param {*|null} err
     * @param {*} result
     * @param {{ networkForTree: string, treeXmlData: string, parseEpoch: number, startTime: number }} context
     * @private
     */
    _onTreeParsed(err, result, context) {
        const { networkForTree, treeXmlData, parseEpoch, startTime } = context;
        try {
            if ((this._treeParseEpoch.get(networkForTree) || 0) !== parseEpoch) {
                this.logger.debug(`Ignoring stale TreeXML parse for network ${networkForTree}`);
                return;
            }

            const duration = Date.now() - startTime;
            if (err) {
                this._handleTreeParseError(err, networkForTree, treeXmlData, duration);
                return;
            }

            this.logger.info(`Parsed TreeXML for network ${networkForTree} (took ${duration}ms)`);

            // Mid-sync C-Gate also returns a tree containing ONLY the network
            // interface/management unit (Application 255, no groups) before
            // the load units sync. findNetworkData finds that network, but it
            // carries no addressable devices — accepting it published 0
            // entities and stopped retrying, so real devices that synced
            // moments later never appeared (issue #17). networkHasDeviceData
            // treats a management-only tree as "still syncing" too.
            const networkData = findNetworkData(networkForTree, result);
            if (!networkData || !networkHasDeviceData(networkData)) {
                this._retryUnsyncedTree(networkForTree);
                return;
            }

            // Real tree data landed: this attempt succeeded, so clear the
            // retry/backoff state for the network before publishing.
            this._clearTreeState(networkForTree);

            this._publish(
                `${MQTT_TOPIC_PREFIX_READ}/${networkForTree}///tree`,
                JSON.stringify(result),
                MQTT_RETAINED_STATE_OPTIONS
            );

            this._publishDiscoveryFromTree(networkForTree, result);

            this._setDiscoveryStatus(networkForTree, /** @type {'ok'} */ (DISCOVERY_STATE_OK));

            this._maybeScheduleResync(networkForTree, networkData);
        } finally {
            this._parsingNetworks.delete(networkForTree);
        }
    }

    /**
     * Logs a TreeXML parse failure and hands it to the retry mechanism, so a
     * malformed response from C-Gate (truncated, mid-restart, encoding glitch)
     * doesn't leave discovery silently stuck. Same backoff budget as
     * 401-on-tree applies; we'll PAUSE after the retry limit.
     * @private
     */
    _handleTreeParseError(err, networkForTree, treeXmlData, duration) {
        this.logger.error(`Error parsing TreeXML for network ${networkForTree} (took ${duration}ms): ${err.message || err}`, {
            xmlLength: treeXmlData.length,
            xmlPreview: treeXmlData.slice(0, 200),
            line: err.line,
            column: err.column
        });
        this._handleTreeRequestFailure(networkForTree, `parse error: ${err.message || err}`);
    }

    /**
     * A network that exists in C-Gate but hasn't finished syncing its units
     * yet returns an empty <Network></Network> (the network's State is still
     * "new"), or only its management unit. Treat it as transient and retry with
     * backoff rather than marking discovery ok with zero devices — otherwise no
     * entities appear at startup until a manual gettree once the network has
     * synced. When the interface itself is down, wait for it to come back up
     * instead of burning retries.
     * @private
     */
    _retryUnsyncedTree(networkForTree) {
        if (typeof this.isNetworkInterfaceDown === 'function' && this.isNetworkInterfaceDown(networkForTree)) {
            this._deferTreeUntilInterfaceUp(networkForTree);
            return;
        }
        this.logger.info(
            `TreeXML for network ${networkForTree} contained no device data yet ` +
            `(only network-management units present — network still syncing?); scheduling a retry.`
        );
        this._handleTreeRequestFailure(networkForTree, 'empty tree - network not synced yet');
    }

    /**
     * A tree can carry real device data while OTHER units still have empty
     * <Groups> because C-Gate has not finished syncing their group bindings
     * (issue #25). Those groups would stay undiscovered until a manual
     * gettree, so schedule a bounded re-fetch; a C-Gate 762 sync-complete
     * event (handleNetworkSyncComplete) re-fetches immediately and a
     * fully-populated tree clears the state.
     * @param {string} networkForTree
     * @param {*} networkData
     * @private
     */
    _maybeScheduleResync(networkForTree, networkData) {
        if (networkHasUnsyncedUnits(networkData)) {
            // Progress check: if this tree's group data is identical to the
            // tree that scheduled the pending re-fetch, nothing is still
            // syncing — the group-less units are genuinely unassigned. Stop
            // the cycle early instead of running out the remaining attempts
            // on trees that change nothing (issue #25 field report).
            const signature = treeGroupSignature(networkData);
            const resync = this._treeResyncState.get(networkForTree);
            if (resync && resync.signature !== null && resync.signature === signature) {
                this.logger.info(
                    `HA Discovery: tree for network ${networkForTree} unchanged since last fetch; ` +
                    `treating units without groups as unassigned (${unsyncedUnitSummaries(networkData).join(', ') || 'none identified'}). ` +
                    `If groups appear later, publish to cbus/write/${networkForTree}///gettree to refresh.`
                );
                this._clearTreeResyncState(networkForTree);
            } else {
                this._scheduleTreeResync(networkForTree, signature, unsyncedUnitSummaries(networkData));
            }
        } else {
            this._clearTreeResyncState(networkForTree);
        }
    }

    /**
     * Parse TreeXML via xml2js. Extracted so tests can defer the callback and
     * exercise stale-parse / in-flight dedupe without fighting the module-level
     * parseString binding.
     * @param {string} treeXmlData
     * @param {Function} callback
     * @private
     */
    _parseTreeXml(treeXmlData, callback) {
        try {
            // Same DTD / size / element-token gates as project-file uploads.
            assertSafeXmlDocument(treeXmlData);
        } catch (e) {
            callback(e);
            return;
        }
        parseString(treeXmlData, { explicitArray: false }, callback);
    }
}

const methods = {};
for (const name of Object.getOwnPropertyNames(_HaDiscoveryTreeSession.prototype)) {
    if (name === 'constructor') continue;
    methods[name] = _HaDiscoveryTreeSession.prototype[name];
}
module.exports = methods;
