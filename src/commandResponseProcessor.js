// @ts-check
const CBusEvent = require('./cbusEvent');
const { createLogger } = require('./logger');
const {
    CGATE_RESPONSE_SERVICE_READY,
    CGATE_RESPONSE_OBJECT_STATUS,
    CGATE_RESPONSE_TREE_START,
    CGATE_RESPONSE_TREE_DATA,
    CGATE_RESPONSE_TREE_END,
    CGATE_RESPONSE_SYSTEM_EVENT,
    CGATE_RESPONSE_NETWORK_SYNC_OK,
    CGATE_RESPONSE_SESSION_OPENED,
    CGATE_RESPONSE_SESSION_CLOSED
} = require('./constants');
const { redactCgateLine } = require('./utils');
const { resolveSetting } = require('./config/schema');

// Strips C-Gate's leading async-event timestamp ("20260504-193110.569 " or
// "20260720-102130 " — milliseconds are optional, §4.3 event format).
const CGATE_TIMESTAMP_PREFIX = /^\d{8}-\d{6}(?:\.\d+)?\s+/;
// Strips the async-event channel prefix a session gets when its EVENT
// event-mode uses a digit level (§4.5.83: e6 → "#e# ", s1 → "#s# ", c1 →
// "#c# "). EVENT ON's '+' mode is unprefixed, which is why the parser never
// needed this before the level-6 opt-in.
const CGATE_ASYNC_CHANNEL_PREFIX = /^#[esc]#\s+/;
// Extracts the numeric network id from a C-Gate object path "//PROJECT/254 ...".
const CGATE_NETWORK_PATH = /\/\/[^/]+\/(\d+)\b/;
// Distinct command errors tracked for repeat collapsing before the tracker is
// pruned. Generous: one entry per group of a large network still fits.
const MAX_TRACKED_ERROR_REPEATS = 500;

/**
 * Handles processing of C-Gate command responses.
 * 
 * This class processes responses from the C-Gate command connection,
 * parsing response lines and routing them to appropriate handlers
 * for object status updates, tree data, and error responses.
 */
class CommandResponseProcessor {
    /**
     * Creates a new CommandResponseProcessor instance.
     * 
     * @param {Object} options - Configuration options
     * @param {Object} options.eventPublisher - EventPublisher instance for publishing events
     * @param {Object} options.haDiscovery - HaDiscovery instance for handling tree responses
     * @param {Object} [options.unitOnlineStatusMonitor] - Claims 343/347/344 while a TREEXMLDETAIL poll is in flight
     * @param {Function} options.onObjectStatus - Callback for object status events
     * @param {Function} [options.onCommandError] - Callback for C-Gate command error responses
     * @param {Function} [options.onNetworkState] - Callback for network-level interface/state readings: (networkId, reading) => void
     * @param {Function} [options.onNetworkSyncComplete] - Callback for C-Gate 762 network-sync-complete events: (networkId) => void
     * @param {Function} [options.onNetworkCreated] - Callback for C-Gate 742 "Network created" events: (networkId) => void
     * @param {Function} [options.getNetworkInterfaceState] - Last CNI/PCI reading for a network: (networkId) => ({online, interfaceState}|null)
     * @param {Function} [options.onGreeting] - Callback for the 201 connection greeting, which carries the C-Gate version: (statusData) => void
     * @param {number} [options.maxPendingTreeMessages] - Cap on TREEXML fragments buffered before HA Discovery is ready
     * @param {number} [options.errorRepeatWindowMs] - Window in which an identical command error is counted instead of logged again
     * @param {number} [options.sessionEventCoalesceMs] - Window in which a repeated C-Gate session opened/closed notice is logged once
     * @param {Object} [options.logger] - Logger instance (optional)
     */
    constructor({ eventPublisher, haDiscovery, unitOnlineStatusMonitor, onObjectStatus, onCommandError, onNetworkState, onNetworkSyncComplete, onNetworkCreated, getNetworkInterfaceState, onGreeting, maxPendingTreeMessages, errorRepeatWindowMs, sessionEventCoalesceMs, logger }) {
        this.eventPublisher = eventPublisher;
        this._haDiscovery = haDiscovery || null;
        this.unitOnlineStatusMonitor = unitOnlineStatusMonitor || null;
        this._pendingTreeMessages = [];
        const pendingCap = Number(maxPendingTreeMessages);
        this._maxPendingTreeMessages = Number.isFinite(pendingCap) && pendingCap > 0
            ? pendingCap
            : resolveSetting({}, 'commandResponseMaxPendingTreeMessages');
        this._pendingTreeOverflowLogged = false;
        // Once a tree no longer fits, the rest of that tree is discarded too.
        // Keeping the head and dropping the tail is what used to replay a
        // truncated TREEXML into discovery.
        this._pendingTreeDiscarding = false;
        this.onObjectStatus = onObjectStatus;
        this.onCommandError = onCommandError || null;
        // Called for network-level interface/state responses
        // ("//PROJECT/254: InterfaceState=running"), used to track CNI/PCI
        // connectivity. Signature: (networkId, { interfaceState?|state? }).
        this.onNetworkState = onNetworkState || null;
        // Called when C-Gate reports a network finished synchronising (762),
        // so the bridge can refresh entity levels with the tree now fully
        // populated. Signature: (networkId).
        this.onNetworkSyncComplete = onNetworkSyncComplete || null;
        // Called when C-Gate reports a network created (742), which is when it
        // starts opening the interface. Signature: (networkId).
        this.onNetworkCreated = onNetworkCreated || null;
        // Reads the CNI/PCI state the interface monitor last polled, so an
        // error on a network whose C-Bus link is down can say so.
        this.getNetworkInterfaceState = typeof getNetworkInterfaceState === 'function'
            ? getNetworkInterfaceState
            : null;
        this.onGreeting = typeof onGreeting === 'function' ? onGreeting : null;
        // network/app pairs already reported as having no groups, so the
        // explanation is logged once rather than on every poll (#51).
        this._emptyApplicationsSeen = new Set();
        // Identical command errors already logged: key → { loggedAt, count }.
        // A C-Bus network that cannot be reached fails every command with the
        // same 408, thousands of lines of it, which buries everything else.
        this._errorRepeats = new Map();
        const repeatWindow = Number(errorRepeatWindowMs);
        this._errorRepeatWindowMs = Number.isFinite(repeatWindow) && repeatWindow >= 0
            ? repeatWindow
            : resolveSetting({}, 'commandErrorRepeatWindowMs');
        this._sessionEvents = new Map();
        const sessionWindow = Number(sessionEventCoalesceMs);
        this._sessionEventCoalesceMs = Number.isFinite(sessionWindow) && sessionWindow >= 0
            ? sessionWindow
            : resolveSetting({}, 'commandSessionEventCoalesceMs');
        this.logger = logger || createLogger({
            component: 'CommandResponseProcessor',
            level: 'info',
            enabled: true
        });
        // Optional handler called for every parsed response during network discovery.
        // Set by BridgeInitializationService._discoverNetworks() and cleared when done.
        this.networkDiscoveryHandler = null;
    }

    get haDiscovery() {
        return this._haDiscovery;
    }

    set haDiscovery(value) {
        this._haDiscovery = value;
        if (value && this._pendingTreeMessages.length > 0) {
            this.logger.info(`Replaying ${this._pendingTreeMessages.length} buffered tree response(s) after HA Discovery initialized`);
            for (const { code, data } of this._pendingTreeMessages) {
                if (code === CGATE_RESPONSE_TREE_START) value.handleTreeStart(data);
                else if (code === CGATE_RESPONSE_TREE_DATA) value.handleTreeData(data);
                else if (code === CGATE_RESPONSE_TREE_END) value.handleTreeEnd(data);
            }
            this._pendingTreeMessages = [];
        }
        this._pendingTreeOverflowLogged = false;
        this._pendingTreeDiscarding = false;
    }

    /**
     * Processes command data by parsing lines and routing responses.
     * 
     * @param {string} line - Command response line to process
     */
    processLine(line) {
        if (this.logger.isLevelEnabled && this.logger.isLevelEnabled('debug')) {
            // Redacted: C-Gate echoes our keypad commands back here, and each
            // one carries a digit of the user's alarm PIN (#51).
            this.logger.debug(`C-Gate Recv (Cmd): ${redactCgateLine(line)}`);
        }

        try {
            const parsedResponse = this._parseCommandResponseLine(line);
            if (!parsedResponse) return;

            this._processCommandResponse(parsedResponse.responseCode, parsedResponse.statusData);
        } catch (e) {
            this.logger.error(`Error processing command data line: ${e.message}`, { line: redactCgateLine(line) }); 
        }
    }

    /**
     * Parses a C-Gate command response line into response code and status data.
     * 
     * @param {string} line - Raw response line from C-Gate
     * @returns {Object|null} Parsed response with responseCode and statusData, or null if invalid
     */
    _parseCommandResponseLine(line) {
        // Strip the async channel prefix ("#e# "/"#s# "/"#c# ") present when the
        // session event-mode uses a digit level (§4.5.83), then the leading
        // C-Gate timestamp (e.g. "20260504-193110.569 " or "20260720-102130 ").
        // Asynchronous notifications enabled by the session EVENT command
        // (e6s0c0) arrive on the command port in that shape; without stripping
        // both, the response-code check below rejects them.
        const stripped = (line || '')
            .replace(CGATE_ASYNC_CHANNEL_PREFIX, '')
            .replace(CGATE_TIMESTAMP_PREFIX, '');

        // C-Gate response codes are exactly 3 digits at the start of the line,
        // followed by either '-' (e.g. "200-OK") or ' ' (e.g. "742 //PROJECT
        // /254 ... Network created ..."), or end-of-string. Pinning to
        // positions 0-2 avoids mis-parsing payloads with later hyphens (UUIDs).
        const trimmed = stripped.trim();
        const responseCode = trimmed.substring(0, 3);
        if (trimmed.length < 3 || !this._isValidResponseCode(responseCode)) {
            this.logger.debug(`Skipping non-response line: ${redactCgateLine(line)}`);
            return null;
        }
        const separator = trimmed.charAt(3);
        if (separator && separator !== '-' && separator !== ' ') {
            // Position 3 must be the start of the data section, not another
            // digit (which would mean the "code" is part of a 4+ digit number).
            this.logger.debug(`Skipping non-response line: ${redactCgateLine(line)}`);
            return null;
        }
        // Strip the separator and any surrounding whitespace.
        const statusData = trimmed.substring(3).replace(/^\s*-?\s*/, '');
        return { responseCode, statusData: statusData.trim() };
    }

    _isValidResponseCode(responseCode) {
        if (!responseCode || responseCode.length !== 3) {
            return false;
        }
        // C-Gate codes span 1xx-9xx: 1xx informational, 2xx success, 3xx
        // multi-line (tree), 4xx/5xx errors, 7xx/8xx async system events
        // (network created, connection events), 9xx job lifecycle.
        const c0 = responseCode.charCodeAt(0);
        const c1 = responseCode.charCodeAt(1);
        const c2 = responseCode.charCodeAt(2);
        return c0 >= 49 && c0 <= 57 && c1 >= 48 && c1 <= 57 && c2 >= 48 && c2 <= 57;
    }

    /**
     * Routes parsed command responses to appropriate handlers.
     * 
     * @param {string} responseCode - 3-digit C-Gate response code
     * @param {string} statusData - Response data/payload
     */
    _processCommandResponse(responseCode, statusData) {
        // Forward all responses to the network discovery handler if one is active.
        // If the handler claims the response (returns true), skip default routing —
        // this avoids logging an ERROR for the 4xx that auto-discovery already handled.
        if (this.networkDiscoveryHandler) {
            if (this.networkDiscoveryHandler(responseCode, statusData) === true) {
                return;
            }
        }

        switch (responseCode) {
            case CGATE_RESPONSE_OBJECT_STATUS:
                this._processCommandObjectStatus(statusData);
                break;
            case CGATE_RESPONSE_TREE_START:
                this._dispatchTreeResponse(CGATE_RESPONSE_TREE_START, statusData);
                break;
            case CGATE_RESPONSE_TREE_DATA:
                this._dispatchTreeResponse(CGATE_RESPONSE_TREE_DATA, statusData);
                break;
            case CGATE_RESPONSE_TREE_END:
                this._dispatchTreeResponse(CGATE_RESPONSE_TREE_END, statusData);
                break;
            case CGATE_RESPONSE_SYSTEM_EVENT:
                this._processSystemEvent(statusData);
                break;
            case CGATE_RESPONSE_NETWORK_SYNC_OK:
                this._processNetworkSyncComplete(statusData);
                break;
            case CGATE_RESPONSE_SESSION_OPENED:
            case CGATE_RESPONSE_SESSION_CLOSED:
                this._logSessionEvent(responseCode, statusData);
                break;
            default:
                if (responseCode.startsWith('4') || responseCode.startsWith('5')) {
                    this._processCommandErrorResponse(responseCode, statusData);
                } else if (responseCode === '200' || responseCode === CGATE_RESPONSE_SERVICE_READY) {
                    this.logger.debug(`C-Gate info ${responseCode}: ${this._safeStatusData(statusData)}`);
                    if (responseCode === CGATE_RESPONSE_SERVICE_READY && this.onGreeting) {
                        this.onGreeting(statusData);
                    }
                } else {
                    this.logger.debug(`Unhandled C-Gate response ${responseCode}: ${this._safeStatusData(statusData)}`);
                }
        }
    }

    /**
     * Processes async system event lines (response code 742). C-Gate emits
     * these for tag/network changes; we route two sub-types to HaDiscovery:
     *
     *   "Network created"  — a network has finished loading; refresh discovery
     *                        immediately rather than waiting on the v1.8.1
     *                        retry backoff.
     *   "Network removed" / "Network deleted" — a network is gone; clear all
     *                        retained HA Discovery config topics for it so the
     *                        entities don't linger in HA forever.
     *
     * Example payload:
     *   "//12LESLIE/254 c2211b00-... Network created type=cni address=..."
     */
    _processSystemEvent(statusData) {
        const data = statusData || '';
        const lifecycle = data.match(/Network (created|removed|deleted)/i);
        if (!lifecycle) {
            this.logger.debug(`C-Gate system event 742 (no action): ${this._safeStatusData(data)}`);
            return;
        }
        const pathMatch = data.match(CGATE_NETWORK_PATH);
        if (!pathMatch) {
            this.logger.debug(`C-Gate system event 742 (${lifecycle[1]}, but no network id parsed): ${this._safeStatusData(data)}`);
            return;
        }
        const networkId = pathMatch[1];
        const created = /created/i.test(lifecycle[1]);
        if (created && this.onNetworkCreated) this.onNetworkCreated(networkId);
        if (!this._haDiscovery) return;

        if (created) {
            this._haDiscovery.handleNetworkCreated(networkId);
        } else {
            this._haDiscovery.handleNetworkRemoved(networkId);
        }
    }

    /**
     * Processes async "Network sync ok" events (response code 762). C-Gate
     * emits one when a network finishes synchronising with the C-Bus
     * interface; the tree is only fully populated after that point, so HA
     * Discovery re-fetches it to pick up groups that were still empty
     * (unsynced) at startup (issue #25).
     *
     * Every pooled command connection subscribes at event level 6, so C-Gate
     * delivers one 762 once per connection and this runs pool-size times for
     * a single network sync. Downstream handling has to be idempotent and
     * rate-limited; see CgateWebBridge._handleNetworkSyncComplete.
     *
     * Example payload: "//PROJECT/254 Network sync ok"
     */
    _processNetworkSyncComplete(statusData) {
        const data = statusData || '';
        const pathMatch = data.match(CGATE_NETWORK_PATH);
        if (!pathMatch) {
            this.logger.debug(`C-Gate sync complete event 762 (no network id parsed): ${this._safeStatusData(data)}`);
            return;
        }
        // One dispatch only. When the bridge has wired onNetworkSyncComplete it
        // owns every post-sync effect, HA Discovery included, and rate-limits
        // them per network; calling discovery from here as well doubled the
        // tree re-fetches and bypassed that limit. Without the callback (an
        // MQTT-only embedder) discovery is still refreshed directly.
        if (this.onNetworkSyncComplete) {
            this.onNetworkSyncComplete(pathMatch[1]);
        } else if (this._haDiscovery) {
            this._haDiscovery.handleNetworkSyncComplete(pathMatch[1]);
        }
    }

    /**
     * Command-interface open/close (803/804). Toolkit and other clients
     * produce these as they connect; every pooled cgateweb session also
     * receives a copy because each one is subscribed at EVENT e6s0c0.
     * Collapse identical copies so DEBUG does not look like a failure.
     *
     * @param {string} responseCode
     * @param {string} statusData
     * @private
     */
    _logSessionEvent(responseCode, statusData) {
        const key = `${responseCode}|${statusData || ''}`;
        const now = Date.now();
        const last = this._sessionEvents.get(key);
        if (last !== undefined && now - last < this._sessionEventCoalesceMs) {
            return;
        }
        this._sessionEvents.set(key, now);
        if (this._sessionEvents.size > MAX_TRACKED_ERROR_REPEATS) {
            for (const [seenKey, seenAt] of this._sessionEvents) {
                if (now - seenAt >= this._sessionEventCoalesceMs) this._sessionEvents.delete(seenKey);
            }
        }
        const action = responseCode === CGATE_RESPONSE_SESSION_OPENED ? 'opened' : 'closed';
        this.logger.debug(`C-Gate session ${action}: ${this._safeStatusData(statusData)}`);
    }

    /**
     * Processes object status responses from C-Gate commands.
     *
     * @param {string} statusData - Object status data from C-Gate
     */
    _processCommandObjectStatus(statusData) {
        // Network-level interface/state responses ("//PROJECT/254: InterfaceState=running",
        // "//PROJECT/254: State=ok") have no group address and are not CBusEvents —
        // route them to the network-interface monitor before attempting event parsing.
        const netState = this._parseNetworkStateStatus(statusData);
        if (netState) {
            if (this.onNetworkState) this.onNetworkState(netState.networkId, netState.reading);
            return;
        }

        const event = new CBusEvent(statusData, { statusDataOnly: true });
        if (event.isValid()) {
            this.eventPublisher.publishEvent(event, '(Cmd)');
            if (this._haDiscovery) {
                this._haDiscovery.ensureUnlistedGroupDiscovery?.(event.getNetwork(), event.getApplication(), event.getGroup());
            }
            if (this.onObjectStatus) {
                this.onObjectStatus(event);
            }
        } else {
            this.logger.warn(`Could not parse object status: ${this._safeStatusData(statusData)}`);
        }
    }

    /**
     * Parses a network-level interface/state status response, e.g.
     *   "//5COGAN/254: InterfaceState=running"
     *   "//5COGAN/254: State=ok"
     * Distinguished from object (group) status by having no group address after
     * the network id. Returns { networkId, reading } or null.
     *
     * @private
     */
    _parseNetworkStateStatus(statusData) {
        const m = /^\/\/[^/]+\/(\d+):\s*(InterfaceState|State)=(\S+)\s*$/.exec(statusData || '');
        if (!m) return null;
        const [, networkId, key, value] = m;
        const reading = key === 'InterfaceState' ? { interfaceState: value } : { state: value };
        return { networkId, reading };
    }

    /**
     * Processes error responses from C-Gate commands.
     * 
     * @param {string} responseCode - Error response code (4xx or 5xx)
     * @param {string} statusData - Error details from C-Gate
     */
    _processCommandErrorResponse(responseCode, statusData) {
        // Only the log line is replaced for this case, never the callback below:
        // that is what stops the periodic poll for the empty application.
        const handledQuietly = responseCode === '401' && this._reportEmptyApplication(statusData);

        if (!handledQuietly) {
            const baseMessage = `C-Gate Command Error ${responseCode}:`;
            let hint = '';

            let isWarn = false;
            switch (responseCode) {
                case '400': hint = ' (Bad Request/Syntax Error)'; break;
                case '401': hint = ' (Object Not Found or Unauthorized)'; isWarn = true; break;
                case '404': hint = ' (Not Found - Check Object Path)'; isWarn = true; break;
                case '406': hint = ' (Not Acceptable - Invalid Parameter Value)'; break;
                // C-Gate accepted the command and could not carry it out on the
                // bus. Almost always the C-Bus side rather than anything we
                // sent, and it used to print with no explanation at all.
                case '408': hint = ' (Operation Failed - C-Gate could not complete this on the C-Bus network)'; break;
                case '500': hint = ' (Internal Server Error)'; break;
                case '503': hint = ' (Service Unavailable)'; break;
            }

            const detail = statusData ? this._safeStatusData(statusData) : 'No details provided';
            const repeat = this._trackErrorRepeat(`${responseCode}|${detail}`);
            if (!repeat.suppressed) {
                const message = `${baseMessage}${hint} - ${detail}${this._networkOutageContext(statusData)}${repeat.summary}`;
                if (isWarn) {
                    this.logger.warn(message);
                } else {
                    this.logger.error(message);
                }
            }
        }

        if (this.onCommandError) {
            this.onCommandError(responseCode, statusData);
        }
    }

    /**
     * Names the real fault when the failed object's network has a C-Bus
     * interface that is known to be down: every command to that network fails
     * until the CNI/PCI link comes back, and the response code alone does not
     * say so.
     *
     * @param {string} statusData
     * @returns {string} suffix for the log line, empty when nothing is known
     * @private
     */
    _networkOutageContext(statusData) {
        if (!this.getNetworkInterfaceState) return '';
        const match = CGATE_NETWORK_PATH.exec(statusData || '');
        if (!match) return '';
        const reading = this.getNetworkInterfaceState(match[1]);
        if (!reading || reading.online !== false) return '';
        return ` — C-Bus network ${match[1]}'s interface is down (InterfaceState=${reading.interfaceState}), `
            + 'so no command to it can complete until the CNI/PCI link is back.';
    }

    /**
     * Collapses identical command errors: the first is logged, repeats inside
     * errorRepeatWindowMs are counted, and the count rides on the next line
     * that does get logged. An unreachable network fails every command with
     * the same message, and thousands of identical lines hide the events that
     * explain why.
     *
     * @param {string} key - response code plus redacted detail
     * @returns {{suppressed: boolean, summary: string}}
     * @private
     */
    _trackErrorRepeat(key) {
        if (this._errorRepeatWindowMs <= 0) return { suppressed: false, summary: '' };
        const now = Date.now();
        const entry = this._errorRepeats.get(key);
        if (entry && now - entry.loggedAt < this._errorRepeatWindowMs) {
            entry.count++;
            return { suppressed: true, summary: '' };
        }

        const repeats = entry ? entry.count : 0;
        this._errorRepeats.set(key, { loggedAt: now, count: 0 });
        this._pruneErrorRepeats(now);
        return {
            suppressed: false,
            summary: repeats > 0
                ? ` (plus ${repeats} identical error(s) in the last ${Math.round(this._errorRepeatWindowMs / 1000)}s)`
                : ''
        };
    }

    /**
     * Keep the repeat tracker bounded: a misconfigured install can produce a
     * distinct message per group.
     * @param {number} now
     * @private
     */
    _pruneErrorRepeats(now) {
        if (this._errorRepeats.size <= MAX_TRACKED_ERROR_REPEATS) return;
        for (const [key, entry] of this._errorRepeats) {
            if (now - entry.loggedAt >= this._errorRepeatWindowMs) this._errorRepeats.delete(key);
        }
        if (this._errorRepeats.size > MAX_TRACKED_ERROR_REPEATS) this._errorRepeats.clear();
    }

    /**
     * Route a 343/347/344 tree fragment. TREEXMLDETAIL uses the same codes as
     * TREEXML, so a unit OnlineStatus poll claims the stream while it is in
     * flight and HA Discovery must not consume those fragments.
     * @param {string} code
     * @param {string} statusData
     * @private
     */
    _dispatchTreeResponse(code, statusData) {
        const monitor = this.unitOnlineStatusMonitor;
        if (monitor && typeof monitor.claimsTreeResponses === 'function' && monitor.claimsTreeResponses()) {
            if (code === CGATE_RESPONSE_TREE_START) monitor.handleTreeStart(statusData);
            else if (code === CGATE_RESPONSE_TREE_DATA) monitor.handleTreeData(statusData);
            else if (code === CGATE_RESPONSE_TREE_END) monitor.handleTreeEnd(statusData);
            return;
        }
        if (this._haDiscovery) {
            if (code === CGATE_RESPONSE_TREE_START) this._haDiscovery.handleTreeStart(statusData);
            else if (code === CGATE_RESPONSE_TREE_DATA) this._haDiscovery.handleTreeData(statusData);
            else if (code === CGATE_RESPONSE_TREE_END) this._haDiscovery.handleTreeEnd(statusData);
            return;
        }
        this._bufferTreeMessage(code, statusData);
    }

    /**
     * Queue a TREEXML fragment until HA Discovery is constructed.
     *
     * A tree that does not fit is discarded whole. Replaying the fragments
     * that happened to fit publishes a partial tree, and discovery then
     * treats the missing groups as gone. The following startup request
     * fetches a complete one. A later TREE_START begins a new buffer.
     * @private
     */
    _bufferTreeMessage(code, data) {
        if (this._pendingTreeDiscarding) {
            if (code === CGATE_RESPONSE_TREE_START) {
                this._pendingTreeDiscarding = false;
            } else {
                if (code === CGATE_RESPONSE_TREE_END) this._pendingTreeDiscarding = false;
                return;
            }
        }
        if (this._pendingTreeMessages.length < this._maxPendingTreeMessages) {
            if (code === CGATE_RESPONSE_TREE_START) {
                this.logger.debug('Buffering tree start (HA Discovery not yet initialized)');
            }
            this._pendingTreeMessages.push({ code, data });
            return;
        }
        this._pendingTreeMessages = [];
        this._pendingTreeDiscarding = code !== CGATE_RESPONSE_TREE_END;
        if (this._pendingTreeOverflowLogged) return;
        this._pendingTreeOverflowLogged = true;
        this.logger.warn(
            `Discarding incomplete TREEXML: HA Discovery is not ready and the pending-tree buffer is full (${this._maxPendingTreeMessages} messages). Discovery will request a fresh tree once it starts.`
        );
    }

    /**
     * C-Gate 4xx/5xx bodies (and some 200/742/762 payloads) can echo the
     * command that failed, including keypad digits and LOGIN passwords.
     * Callbacks still receive the raw body; only the log line is redacted.
     * @param {string|null|undefined} statusData
     * @returns {string}
     * @private
     */
    _safeStatusData(statusData) {
        return redactCgateLine(String(statusData ?? ''));
    }

    /**
     * Absorb the 401 from a level getall against an application that has no
     * groups on this network, e.g.
     *
     *     401 Bad object or device ID: //MIDSTRM/254/203/* (Object not found)
     *
     * ha_discovery_cover_app_id defaults to 203, so every install without cover
     * groups got this warning at each startup and each periodic poll (#51). It
     * is not a fault: the wildcard simply matched nothing. Same family as the
     * 402 trigger-application spam fixed in 1.22.4, but 401 rather than 402
     * because the application has no objects at all rather than objects that
     * refuse level reads.
     *
     * Said once per network/application, at INFO, naming the setting to change.
     * Repeats are dropped so a periodic poll cannot reintroduce the noise.
     *
     * Only replaces the log line. The caller still fires onCommandError, which
     * is what stops the periodic poll for this application — swallowing it
     * would leave the poll running forever against nothing.
     *
     * @param {string} statusData
     * @returns {boolean} true when handled and the caller should not log.
     * @private
     */
    _reportEmptyApplication(statusData) {
        // The network itself is not loaded yet; nothing is known about the app.
        if (/\(Network not found\)/i.test(statusData || '')) return false;
        const match = /\/\/[^/\s]+\/(\d+)\/(\d+)\/\*/.exec(statusData || '');
        if (!match) return false;

        const [, networkId, appId] = match;
        const key = `${networkId}/${appId}`;
        if (this._emptyApplicationsSeen.has(key)) return true;
        this._emptyApplicationsSeen.add(key);

        this.logger.info(
            `C-Bus application ${appId} has no groups on network ${networkId}, so its state poll returns nothing. `
            + 'This is harmless. If you do not use that application, clearing its app-id setting stops the poll entirely.'
        );
        return true;
    }
}

module.exports = CommandResponseProcessor;
