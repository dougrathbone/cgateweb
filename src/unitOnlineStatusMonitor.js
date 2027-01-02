// @ts-check
const parseString = require('xml2js').parseString;
const { createLogger } = require('./logger');
const { findNetworkData } = require('./haDiscoveryTree');
const { assertSafeXmlDocument } = require('./xmlSafety');
const { resolveClampedSetting, resolveSetting } = require('./config/schema');
const {
    buildOriginBlock,
    buildAvailabilityBlock,
    buildDeviceBlock
} = require('./haDiscoveryPayloads');
const {
    CGATE_CMD_TREEXMLDETAIL,
    NEWLINE,
    MQTT_RETAINED_STATE_OPTIONS,
    MQTT_TOPIC_PREFIX_READ,
    MQTT_STATE_ON,
    MQTT_STATE_OFF,
    HA_COMPONENT_BINARY_SENSOR,
    HA_DISCOVERY_SUFFIX,
    entityIdFields
} = require('./constants');

/** C-Gate documents OnlineStatus "online" as the healthy occupied-address state. */
const ONLINE_STATUS_ONLINE = 'online';

/**
 * @param {unknown} value
 * @returns {string}
 */
function textField(value) {
    if (value === null || value === undefined) return '';
    if (typeof value === 'object') return '';
    return String(value).trim();
}

/**
 * Units from a parsed TREEXMLDETAIL document. Units with no address, or no
 * OnlineStatus field, are skipped: a missing field is not treated as offline.
 *
 * @param {any} treeData
 * @param {string|number} networkId
 * @returns {Array<{ address: string, type: string, state: string, onlineStatus: string }>}
 */
function collectUnitOnlineStatuses(treeData, networkId) {
    const networkData = findNetworkData(networkId, treeData) || treeData;
    if (!networkData) return [];

    let units = networkData.Unit || [];
    if (!Array.isArray(units)) units = [units];

    /** @type {Array<{ address: string, type: string, state: string, onlineStatus: string }>} */
    const collected = [];
    for (const unit of units) {
        if (!unit || typeof unit !== 'object') continue;
        const rawAddress = (unit.UnitAddress !== null && unit.UnitAddress !== undefined)
            ? unit.UnitAddress
            : unit.Address;
        const address = textField(rawAddress);
        if (!address) continue;
        const onlineStatus = textField(unit.OnlineStatus).toLowerCase();
        if (!onlineStatus) continue;
        collected.push({
            address,
            type: textField(unit.Type),
            state: textField(unit.State),
            onlineStatus
        });
    }
    return collected;
}

/**
 * Parse a TREEXMLDETAIL body. Same XML safety gates as HA Discovery trees.
 *
 * @param {string} xml
 * @param {(err: Error|null, result?: any) => void} callback
 */
function parseTreeXmlDetail(xml, callback) {
    try {
        assertSafeXmlDocument(xml);
    } catch (e) {
        callback(e instanceof Error ? e : new Error(String(e)));
        return;
    }
    parseString(xml, { explicitArray: false }, callback);
}

/**
 * Periodically asks C-Gate for TREEXMLDETAIL and publishes each unit's
 * OnlineStatus. Opt-in via ha_unit_online_status_enabled.
 *
 * TREEXMLDETAIL uses the same 343/347/344 stream as TREEXML, so this monitor
 * claims that channel while a poll is in flight. HA Discovery defers its own
 * TREEXML until the claim is released.
 */
class UnitOnlineStatusMonitor {
    /**
     * @param {Object} options
     * @param {Object} options.settings
     * @param {{ publish: Function }} options.mqttClient
     * @param {(command: string) => void} options.sendCommand
     * @param {() => string[]} options.getNetworkIds
     * @param {() => boolean} [options.isDiscoveryTreeBusy]
     * @param {Object} [options.logger]
     */
    constructor({ settings, mqttClient, sendCommand, getNetworkIds, isDiscoveryTreeBusy, logger }) {
        this.settings = settings || {};
        this.mqttClient = mqttClient;
        this.sendCommand = sendCommand;
        this.getNetworkIds = getNetworkIds;
        this.isDiscoveryTreeBusy = typeof isDiscoveryTreeBusy === 'function' ? isDiscoveryTreeBusy : () => false;
        this.logger = logger || createLogger({ component: 'UnitOnlineStatusMonitor' });

        this._intervalId = null;
        this._claiming = false;
        this._awaitingStart = false;
        this._session = null;
        this._watchdogHandle = null;
        this._stallHandle = null;
        this._queue = [];
        this._pollInProgress = false;
        this._currentNetwork = null;
        /** @type {Map<string, { address: string, type: string, uniqueId: string, networkId: string }>} */
        this._announced = new Map();
        this._discoveryPublished = false;
    }

    /**
     * True while this monitor owns the C-Gate tree response stream.
     * @returns {boolean}
     */
    claimsTreeResponses() {
        return this._claiming === true;
    }

    start() {
        if (this.settings.ha_unit_online_status_enabled !== true) {
            return;
        }

        const intervalSeconds = resolveClampedSetting(this.settings, 'ha_unit_online_status_interval_sec', { min: 30 });
        if (this._intervalId) {
            clearInterval(this._intervalId);
        }
        this.pollNow();
        this._intervalId = setInterval(() => {
            this.pollNow();
        }, intervalSeconds * 1000).unref();
    }

    stop() {
        if (this._intervalId) {
            clearInterval(this._intervalId);
            this._intervalId = null;
        }
        this._clearWatchdogs();
        this._queue = [];
        this._pollInProgress = false;
        this._releaseClaim();
    }

    /**
     * Republish retained discovery configs after a broker restart.
     */
    republishDiscovery() {
        if (this.settings.ha_unit_online_status_enabled !== true) return;
        if (!this._discoveryPublished) return;
        for (const entry of this._announced.values()) {
            this._publishDiscovery(entry);
        }
    }

    pollNow() {
        if (this.settings.ha_unit_online_status_enabled !== true) return;
        if (this._pollInProgress || this._claiming) return;

        const networkIds = (this.getNetworkIds && this.getNetworkIds()) || [];
        if (networkIds.length === 0) {
            this.logger.debug('Unit OnlineStatus: no networks resolved; skipping poll.');
            return;
        }

        this._queue = networkIds.map(String);
        this._pollInProgress = true;
        this._requestNext();
    }

    handleTreeStart(_statusData) {
        if (!this._claiming) return;
        this._awaitingStart = false;
        this._clearWatchdog('request');
        this._session = { bufferParts: [] };
        this._armStallWatchdog();
    }

    handleTreeData(statusData) {
        if (!this._claiming || !this._session) return;
        if (statusData) this._session.bufferParts.push(String(statusData));
        this._armStallWatchdog();
    }

    handleTreeEnd(_statusData) {
        if (!this._claiming) return;
        const session = this._session;
        const networkId = this._currentNetwork;
        this._session = null;
        this._clearWatchdogs();

        if (!session || !networkId) {
            this._releaseClaim();
            this._requestNext();
            return;
        }

        const xml = session.bufferParts.join('');
        parseTreeXmlDetail(xml, (err, result) => {
            try {
                if (err) {
                    this.logger.warn(`Unit OnlineStatus: TREEXMLDETAIL parse failed for network ${networkId}: ${err.message}`);
                } else {
                    this._applyTree(networkId, result);
                }
            } finally {
                this._releaseClaim();
                this._requestNext();
            }
        });
    }

    /**
     * @param {string} networkId
     * @param {any} treeData
     * @private
     */
    _applyTree(networkId, treeData) {
        const units = collectUnitOnlineStatuses(treeData, networkId);
        const seen = new Set();

        for (const unit of units) {
            const key = `${networkId}/${unit.address}`;
            seen.add(key);
            const online = unit.onlineStatus === ONLINE_STATUS_ONLINE;
            this.mqttClient.publish(
                this._stateTopic(networkId, unit.address),
                online ? MQTT_STATE_ON : MQTT_STATE_OFF,
                MQTT_RETAINED_STATE_OPTIONS
            );
            this.mqttClient.publish(
                this._attributesTopic(networkId, unit.address),
                JSON.stringify({
                    online_status: unit.onlineStatus,
                    state: unit.state,
                    type: unit.type
                }),
                MQTT_RETAINED_STATE_OPTIONS
            );
            this._announce(networkId, unit);
        }

        for (const [key, entry] of this._announced.entries()) {
            if (entry.networkId !== String(networkId)) continue;
            if (seen.has(key)) continue;
            this.mqttClient.publish(
                this._stateTopic(networkId, entry.address),
                MQTT_STATE_OFF,
                MQTT_RETAINED_STATE_OPTIONS
            );
            this.mqttClient.publish(
                this._attributesTopic(networkId, entry.address),
                JSON.stringify({
                    online_status: 'unknown',
                    state: '',
                    type: entry.type
                }),
                MQTT_RETAINED_STATE_OPTIONS
            );
        }
    }

    /**
     * @private
     */
    _requestNext() {
        if (!this._pollInProgress) return;
        if (this._claiming) return;

        if (this.isDiscoveryTreeBusy()) {
            this.logger.debug('Unit OnlineStatus: HA Discovery tree in flight; deferring poll.');
            this._armWatchdog('busy', 1000, () => this._requestNext());
            return;
        }

        const networkId = this._queue.shift();
        if (!networkId) {
            this._pollInProgress = false;
            return;
        }

        const project = this.settings.cbusname || resolveSetting(this.settings, 'cbusname');
        this._currentNetwork = networkId;
        this._claiming = true;
        this._awaitingStart = true;
        this._session = null;
        const timeoutMs = resolveSetting(this.settings, 'haDiscoveryTreeRequestTimeoutMs');
        this._armWatchdog('request', timeoutMs, () => {
            this.logger.warn(`Unit OnlineStatus: no TREEXMLDETAIL response for network ${networkId} within timeout`);
            this._releaseClaim();
            this._requestNext();
        });
        this.sendCommand(`${CGATE_CMD_TREEXMLDETAIL} //${project}/${networkId}${NEWLINE}`);
    }

    /**
     * @param {string} networkId
     * @param {{ address: string, type: string }} unit
     * @private
     */
    _announce(networkId, unit) {
        const uniqueId = this._uniqueId(networkId, unit.address);
        const key = `${networkId}/${unit.address}`;
        const entry = { address: unit.address, type: unit.type, uniqueId, networkId: String(networkId) };
        const already = this._announced.has(key);
        this._announced.set(key, entry);
        if (!already && this.settings.ha_discovery_enabled === true) {
            this._publishDiscovery(entry);
            this._discoveryPublished = true;
        }
    }

    /**
     * @param {{ address: string, type: string, uniqueId: string, networkId: string }} entry
     * @private
     */
    _publishDiscovery(entry) {
        const prefix = resolveSetting(this.settings, 'ha_discovery_prefix');
        const uniqueId = entry.uniqueId;
        const name = entry.type
            ? `Unit ${entry.address} ${entry.type} Online`
            : `Unit ${entry.address} Online`;
        const device = buildDeviceBlock({
            identifiers: [`cgateweb_network_${entry.networkId}`],
            name: `C-Bus Network ${entry.networkId}`,
            model: 'C-Bus Network Interface'
        });
        const payload = {
            name,
            unique_id: uniqueId,
            ...entityIdFields(HA_COMPONENT_BINARY_SENSOR, uniqueId),
            device_class: 'connectivity',
            entity_category: 'diagnostic',
            state_topic: this._stateTopic(entry.networkId, entry.address),
            json_attributes_topic: this._attributesTopic(entry.networkId, entry.address),
            payload_on: MQTT_STATE_ON,
            payload_off: MQTT_STATE_OFF,
            qos: 0,
            ...buildAvailabilityBlock(),
            device,
            origin: buildOriginBlock()
        };
        this.mqttClient.publish(
            `${prefix}/${HA_COMPONENT_BINARY_SENSOR}/${uniqueId}/${HA_DISCOVERY_SUFFIX}`,
            JSON.stringify(payload),
            MQTT_RETAINED_STATE_OPTIONS
        );
    }

    _uniqueId(networkId, address) {
        return `cgateweb_${networkId}_unit_${address}`;
    }

    _stateTopic(networkId, address) {
        return `${MQTT_TOPIC_PREFIX_READ}/${networkId}/unit/${address}/online`;
    }

    _attributesTopic(networkId, address) {
        return `${MQTT_TOPIC_PREFIX_READ}/${networkId}/unit/${address}/attributes`;
    }

    _armStallWatchdog() {
        const stallMs = resolveSetting(this.settings, 'haDiscoveryTreeStreamStallMs');
        this._armWatchdog('stall', stallMs, () => {
            this.logger.warn(`Unit OnlineStatus: TREEXMLDETAIL stream stalled for network ${this._currentNetwork}`);
            this._releaseClaim();
            this._requestNext();
        });
    }

    /**
     * @param {'request'|'stall'|'busy'} kind
     * @param {number} ms
     * @param {() => void} fn
     * @private
     */
    _armWatchdog(kind, ms, fn) {
        const delay = Number(ms);
        if (!Number.isFinite(delay) || delay <= 0) return;
        if (kind === 'stall') {
            if (this._stallHandle) clearTimeout(this._stallHandle);
            this._stallHandle = setTimeout(fn, delay);
            if (this._stallHandle.unref) this._stallHandle.unref();
            return;
        }
        if (this._watchdogHandle) clearTimeout(this._watchdogHandle);
        this._watchdogHandle = setTimeout(fn, delay);
        if (this._watchdogHandle.unref) this._watchdogHandle.unref();
    }

    /**
     * @param {'request'|'stall'} [kind]
     * @private
     */
    _clearWatchdog(kind) {
        if (!kind || kind === 'request') {
            if (this._watchdogHandle) {
                clearTimeout(this._watchdogHandle);
                this._watchdogHandle = null;
            }
        }
        if (!kind || kind === 'stall') {
            if (this._stallHandle) {
                clearTimeout(this._stallHandle);
                this._stallHandle = null;
            }
        }
    }

    _clearWatchdogs() {
        this._clearWatchdog();
    }

    _releaseClaim() {
        this._claiming = false;
        this._awaitingStart = false;
        this._session = null;
        this._currentNetwork = null;
        this._clearWatchdogs();
    }
}

module.exports = {
    UnitOnlineStatusMonitor,
    collectUnitOnlineStatuses,
    parseTreeXmlDetail
};
