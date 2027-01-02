// @ts-check
const { createLogger, resolveLogLevelFromSettings } = require('./logger');
const { evictOldestFifo, cbusLevelToTemperature } = require('./utils');
const { resolveClampedSetting } = require('./config/schema');
const CoverRampTracker = require('./coverRampTracker');
const {
    MQTT_TOPIC_PREFIX_READ,
    MQTT_TOPIC_SUFFIX_STATE,
    MQTT_TOPIC_SUFFIX_LEVEL,
    MQTT_TOPIC_SUFFIX_JSON,
    MQTT_TOPIC_SUFFIX_POSITION,
    MQTT_TOPIC_SUFFIX_TILT,
    MQTT_TOPIC_SUFFIX_EVENT,
    MQTT_TOPIC_SUFFIX_ACTION_SELECTOR,
    MQTT_TOPIC_SUFFIX_HVAC_CURRENT_TEMP,
    MQTT_TOPIC_SUFFIX_HVAC_SETPOINT,
    MQTT_TOPIC_SUFFIX_HVAC_MODE,
    MQTT_TOPIC_SUFFIX_SOURCE_UNIT,
    MQTT_STATE_ON,
    MQTT_STATE_OFF,
    MQTT_RETAINED_STATE_OPTIONS,
    CGATE_CMD_ON,
    CGATE_LEVEL_MAX
} = require('./constants');

/**
 * True when this address is the configured Trigger Control application.
 * Trims and compares numerically so "202", 202 and " 202 " are the same app.
 * @param {Object} settings
 * @param {string} application
 * @returns {boolean}
 */
function isConfiguredTriggerApp(settings, application) {
    const configured = settings && settings.ha_discovery_trigger_app_id;
    if (configured === null || configured === undefined || configured === '') return false;
    const left = String(configured).trim();
    const right = String(application).trim();
    if (left === '' || right === '') return false;
    if (left === right) return true;
    const leftNum = Number(left);
    const rightNum = Number(right);
    return Number.isInteger(leftNum) && Number.isInteger(rightNum) && leftNum === rightNum;
}

/**
 * Trigger Control lines are either device-type "trigger" or lighting-shaped
 * ramps on the configured trigger application. Either one carries an action
 * selector, not a lighting percentage.
 * @param {Object} settings
 * @param {{ getDeviceType?: Function }} event
 * @param {string} application
 * @returns {boolean}
 */
function isTriggerPublication(settings, event, application) {
    const deviceType = typeof event.getDeviceType === 'function' ? event.getDeviceType() : null;
    if (typeof deviceType === 'string' && deviceType.toLowerCase() === 'trigger') return true;
    return isConfiguredTriggerApp(settings, application);
}

/**
 * Dispatch table for publishReading: kind → handler(ep, base, reading).
 * Handlers keep the historical publish semantics (skip nulls, pre-rendered
 * security payloads, etc.); domain modules only remove the monolith.
 */
const READING_KIND_HANDLERS = {
    ...require('./eventPublisherReadingsAircon'),
    ...require('./eventPublisherReadingsSecurity'),
    ...require('./eventPublisherReadingsSensors')
};

/**
 * Dispatch table for publishEvent after shared classification/setup:
 * kind → handler(ep, ctx). Handlers keep the historical publish semantics;
 * the table only removes the if/else chain among trigger / hvac / tilt / status.
 */
const EVENT_KIND_HANDLERS = {
    trigger(ep, ctx) {
        const eventPayload = ctx.rawLevel !== null
            ? JSON.stringify({ event_type: 'trigger', level: ctx.rawLevel })
            : JSON.stringify({ event_type: 'trigger' });

        if (ep.logger.isLevelEnabled && ep.logger.isLevelEnabled('debug')) {
            ep.logger.debug(
                `C-Bus Trigger ${ctx.source}: ${ctx.network}/${ctx.application}/${ctx.group}`
                + (ctx.rawLevel !== null ? ` level=${ctx.rawLevel}` : '')
            );
        }

        ep._publishIfNeeded(
            ctx.topics.event,
            eventPayload,
            ep._triggerMqttOptions
        );

        // Retained action selector for the HA number entity (and MQTT readers).
        // Omitted when the event carried no level — do not invent a selector.
        if (ctx.rawLevel !== null && ctx.topics.actionSelector) {
            ep._publishIfNeeded(
                ctx.topics.actionSelector,
                String(ctx.rawLevel),
                ep.mqttOptions
            );
        }

        // A previous build published this address as a light, so /level still
        // holds the lighting percentage (selector 2 retained as "1"). Clear
        // those retained values. The selector lives on action_selector.
        ep._publishIfNeeded(ctx.topics.level, '', MQTT_RETAINED_STATE_OPTIONS);
        ep._publishIfNeeded(ctx.topics.state, '', MQTT_RETAINED_STATE_OPTIONS);
        if (ctx.topics.json) {
            ep._publishIfNeeded(ctx.topics.json, '', MQTT_RETAINED_STATE_OPTIONS);
        }
    },

    hvac(ep, ctx) {
        ep._publishHvacEvent(
            ctx.network,
            ctx.application,
            ctx.group,
            ctx.rawLevel,
            ctx.action,
            ctx.source
        );
    },

    tilt(ep, ctx) {
        // Same 0-100 rounding as levelPercent (HA integer percent).
        if (ep.logger.isLevelEnabled && ep.logger.isLevelEnabled('debug')) {
            ep.logger.debug(
                `C-Bus Tilt ${ctx.source}: ${ctx.network}/${ctx.application}/${ctx.group} ${ctx.levelPercent}%`
            );
        }

        ep._publishIfNeeded(
            `${MQTT_TOPIC_PREFIX_READ}/${ctx.network}/${ctx.application}/${ctx.group}/${MQTT_TOPIC_SUFFIX_TILT}`,
            ctx.levelPercent.toString(),
            ep.mqttOptions
        );
    },

    // Lighting, cover, and PIR: state always; level/position unless PIR.
    status(ep, ctx) {
        if (ep.logger.isLevelEnabled && ep.logger.isLevelEnabled('debug')) {
            ep.logger.debug(
                `C-Bus Status ${ctx.source}: ${ctx.network}/${ctx.application}/${ctx.group} ${ctx.state}`
                + (ctx.isPirSensor ? '' : ` (${ctx.levelPercent}%)`)
            );
        }

        ep._publishIfNeeded(
            ctx.topics.state,
            ctx.state,
            ep.mqttOptions
        );

        if (!ctx.isPirSensor) {
            ep._publishIfNeeded(
                ctx.topics.level,
                ctx.levelPercent.toString(),
                ep.mqttOptions
            );

            // Position mirrors level on a separate topic for the HA cover entity.
            if (ctx.isCover) {
                ep._publishIfNeeded(
                    ctx.topics.position,
                    ctx.levelPercent.toString(),
                    ep.mqttOptions
                );
            } else {
                ep._publishHaJsonLightState(
                    ctx.network,
                    ctx.application,
                    ctx.group,
                    ctx.state,
                    ctx.levelPercent
                );
            }
        }
    }
};

class EventPublisher {
    /**
     * Creates a new EventPublisher instance.
     *
     * @param {Object}   options - Configuration options
     * @param {Object}   options.settings - Bridge settings containing PIR sensor config
     * @param {Function} options.publishFn - Direct MQTT publish function: (topic, payload, options) => void
     * @param {Object}   options.mqttOptions - MQTT publishing options (retain, qos, etc.)
     * @param {Object}   [options.labelLoader] - Optional LabelLoader for type override awareness
     * @param {Object}   [options.logger] - Optional logger instance
     * @param {Object}   [options.coverRampTracker] - Optional CoverRampTracker to cancel on real events
     * @param {Function} [options.onEventLog] - Optional callback receiving event-log entries for live streaming (SSE)
     */
    constructor(options) {
        this.settings = options.settings;
        this.publishFn = options.publishFn;
        this.mqttOptions = options.mqttOptions;
        // Trigger events must never be retained; prebuilt once (mqtt.js does
        // not mutate the options object) instead of spread per publish.
        this._triggerMqttOptions = Object.freeze({ ...this.mqttOptions, retain: false });
        this.labelLoader = options.labelLoader || null;
        this.coverRampTracker = options.coverRampTracker || null;
        // Separate tracker for lighting dim-up/dim-down holds (issue #129).
        // Do not share the cover tracker instance — cover cancel-on-event must
        // stay independent of lighting interpolation.
        this.lightRampTracker = new CoverRampTracker();
        /** @type {Map<string, number>} last raw C-Bus level (0-255) published per address */
        this._lastPublishedRawLevels = new Map();
        this.onEventLog = options.onEventLog || null;
        this.eventPublishDedupWindowMs = resolveClampedSetting(this.settings, 'eventPublishDedupWindowMs', { min: 0 });
        this.eventPublishDedupMaxEntries = resolveClampedSetting(this.settings, 'eventPublishDedupMaxEntries', { min: 100 });
        this.topicCacheMaxEntries = resolveClampedSetting(this.settings, 'topicCacheMaxEntries', { min: 100 });
        this.eventPublishCoalesce = this.settings.eventPublishCoalesce === true;
        this._recentPublishes = new Map();
        this._topicCache = new Map();
        this._coalesceBuffer = new Map();
        this._coalesceTimer = null;
        this._publishStats = {
            publishAttempts: 0,
            published: 0,
            dedupDropped: 0,
            dedupEvicted: 0,
            coalesced: 0,
            topicCacheHit: 0,
            topicCacheMiss: 0
        };
        
        this.logger = options.logger || createLogger({ 
            component: 'event-publisher', 
            level: resolveLogLevelFromSettings(this.settings),
            enabled: true 
        });
    }

    /**
     * Publishes a C-Bus event to MQTT topics for Home Assistant and other consumers.
     * 
     * Publishes directly to MQTT without throttling -- QoS 0 publishes are
     * near-instant TCP buffer writes handled asynchronously by the mqtt library.
     * 
     * @param {import('./cbusEvent')} event - Parsed C-Bus event to publish
     * @param {string} [source=''] - Source identifier for logging (e.g., '(Evt)', '(Cmd)')
     */
    publishEvent(event, source = '') {
        if (!event || !event.isValid()) {
            return;
        }

        const network = event.getNetwork();
        const application = event.getApplication();
        const group = event.getGroup();
        const action = event.getAction();
        const rawLevel = event.getLevel();
        const actionIsOn = action === CGATE_CMD_ON.toLowerCase();

        // Specialised application decoders (e.g. Temperature Broadcast, app 25)
        // attach a structured reading to the event. Publish it to the dedicated
        // reading topic and skip the lighting/state path entirely.
        const reading = /** @type {{kind?: string}|null} */ (event.getReading && event.getReading());
        if (reading) {
            if (this.logger.isLevelEnabled && this.logger.isLevelEnabled('debug')) {
                this.logger.debug(`C-Bus Reading ${source}: ${network}/${application}/${group} ${reading.kind}`);
            }
            this.publishReading(network, application, group, reading);
            return;
        }

        const ctx = this._buildEventPublishContext({ event, source, network, application, group, action, rawLevel, actionIsOn });

        if (this._publishTerminateRampHold(ctx)) return;
        if (this._maybeHandleLightRamp(ctx)) return;

        this._computeLevelPercentAndState(ctx);
        this._emitLiveEventLogEntry(ctx);
        this._rememberLastPublishedLevel(ctx);
        this._dispatchEventKindHandler(ctx);
    }

    /**
     * Resolves MQTT topics, publishes the source-unit side effect, and
     * classifies the event's entity type (PIR/trigger/cover/HVAC/tilt) —
     * the shared context every later publishEvent phase branches on. Also
     * cancels any active interpolated cover ramp, since a real C-Gate event
     * for a cover address should take over immediately.
     *
     * @param {{event: Object, source: string, network: string, application: string, group: string, action: string, rawLevel: number|null, actionIsOn: boolean}} fields
     * @returns {Object} ctx, threaded through the rest of publishEvent's
     *   pipeline and into the trigger/hvac/tilt/status handlers below.
     * @private
     */
    _buildEventPublishContext({ event, source, network, application, group, action, rawLevel, actionIsOn }) {
        const topics = this._getTopicsForAddress(network, application, group);

        // The event's origin unit (#sourceunit metadata) — which C-Bus unit
        // changed the group. Lets automations react to physical switch presses
        // and distinguish them from bridge/CNI-originated writes (issue #35).
        const sourceUnit = event.getSourceUnit && event.getSourceUnit();
        if (sourceUnit !== null && sourceUnit !== undefined) {
            this._publishIfNeeded(
                `${MQTT_TOPIC_PREFIX_READ}/${network}/${application}/${group}/${MQTT_TOPIC_SUFFIX_SOURCE_UNIT}`,
                sourceUnit,
                this.mqttOptions
            );
        }

        const isPirSensor = application === this.settings.ha_discovery_pir_app_id;
        const isTrigger = isTriggerPublication(this.settings, event, application);
        const isCoverApp = application === this.settings.ha_discovery_cover_app_id;
        const isCoverOverride = this._isTypeOverride(network, application, group, 'cover');
        const isCover = isCoverApp || isCoverOverride;
        const addressKey = `${network}/${application}/${group}`;

        // Cancel any active interpolated ramp for this cover address so the real
        // C-Gate event value takes over immediately without further estimated updates.
        if (isCover && this.coverRampTracker) {
            this.coverRampTracker.cancelRamp(addressKey);
        }

        const isHvac = this.settings.ha_discovery_hvac_app_id &&
            application === String(this.settings.ha_discovery_hvac_app_id);
        const isTiltApp = this.settings.ha_discovery_cover_tilt_app_id &&
            application === String(this.settings.ha_discovery_cover_tilt_app_id);

        const rampTimeMs = typeof event.getRampTimeMs === 'function' ? event.getRampTimeMs() : null;
        const isSpecialEntity = isPirSensor || isTrigger || isCover || Boolean(isHvac) || Boolean(isTiltApp);

        return {
            event, source, network, application, group, action, rawLevel, actionIsOn,
            topics, addressKey, rampTimeMs,
            isPirSensor, isTrigger, isCover, isHvac, isTiltApp, isSpecialEntity
        };
    }

    /**
     * terminateramp carries no level. Keep the last published position for
     * lights and covers instead of letting a missing level become "fully
     * closed".
     *
     * @param {Object} ctx
     * @returns {boolean} true if this event was fully handled (caller should return)
     * @private
     */
    _publishTerminateRampHold(ctx) {
        const { action, rawLevel, isCover, isSpecialEntity, addressKey, topics, source, network, application, group } = ctx;
        if (!(action === 'terminateramp' && rawLevel === null && (isCover || !isSpecialEntity))) {
            return false;
        }

        if (this.lightRampTracker.isRamping(addressKey)) {
            this.lightRampTracker.cancelRamp(addressKey);
        }
        if (this._lastPublishedRawLevels.has(addressKey)) {
            const lastLevel = /** @type {number} */ (this._lastPublishedRawLevels.get(addressKey));
            if (this.onEventLog) {
                this.onEventLog({
                    ts: Date.now(),
                    network: network,
                    app: application,
                    group: group,
                    level: lastLevel,
                    type: 'update'
                });
            }
            this._publishLightingLevel(topics, lastLevel, source, network, application, group);
            if (isCover) {
                const levelPercent = Math.round(lastLevel / CGATE_LEVEL_MAX * 100);
                this._publishIfNeeded(topics.position, levelPercent.toString(), this.mqttOptions);
            }
        }
        return true;
    }

    /**
     * Positive-duration lighting ramps: publish interpolated levels so HA
     * tracks the real rising/falling brightness instead of jumping to the
     * target (issue #129 — eDLT dim-up hold). When no interpolated ramp
     * applies, cancels any stale light-ramp tracker left over from a prior
     * event for this address instead.
     *
     * @param {Object} ctx
     * @returns {boolean} true if an interpolated ramp was started and
     *   publishEvent should return without publishing a state/level update
     *   for this event (the ramp tracker's own callback will do that).
     * @private
     */
    _maybeHandleLightRamp(ctx) {
        const { action, rawLevel, rampTimeMs, isSpecialEntity, addressKey, topics, source, network, application, group } = ctx;

        const isInProgressLightRamp = action === 'ramp'
            && rampTimeMs !== null
            && rampTimeMs > 0
            && rawLevel !== null
            && !isSpecialEntity;

        if (isInProgressLightRamp) {
            let startLevel;
            if (this._lastPublishedRawLevels.has(addressKey)) {
                startLevel = /** @type {number} */ (this._lastPublishedRawLevels.get(addressKey));
            } else {
                // Unknown prior level: ramp up from 0, otherwise start at target
                // (only way to interpolate toward a zero target without a prior).
                startLevel = rawLevel > 0 ? 0 : rawLevel;
            }

            if (startLevel !== rawLevel) {
                if (this.onEventLog) {
                    this.onEventLog({
                        ts: Date.now(),
                        network: network,
                        app: application,
                        group: group,
                        level: rawLevel,
                        type: 'ramp'
                    });
                }

                // Publish the start level immediately so HA does not keep a stale value.
                this._publishLightingLevel(topics, startLevel, source, network, application, group);
                this.lightRampTracker.startRamp(
                    addressKey,
                    startLevel,
                    rawLevel,
                    rampTimeMs,
                    (level) => {
                        this._publishLightingLevel(topics, level, source, network, application, group);
                    }
                );
                return true;
            }
            // start === target: cancel any leftover tracker and publish normally.
            this.lightRampTracker.cancelRamp(addressKey);
        } else if (!isSpecialEntity) {
            // A later non-interpolated event for this address cancels any
            // in-progress lighting ramp, then publishes with today's rules.
            if (this.lightRampTracker.isRamping(addressKey)) {
                this.lightRampTracker.cancelRamp(addressKey);
            }
        }

        return false;
    }

    /**
     * Computes the HA level percentage and ON/OFF state for this event and
     * sets `ctx.levelPercent` / `ctx.state` (read by the trigger/hvac/tilt/
     * status handlers dispatched at the end of publishEvent).
     * @param {Object} ctx
     * @private
     */
    _computeLevelPercentAndState(ctx) {
        const { rawLevel, actionIsOn, isPirSensor } = ctx;

        // Math.round is intentional: HA expects integer 0-100. This means two
        // adjacent C-Bus levels can map to the same percentage (e.g. 127 and
        // 128 both → 50).
        ctx.levelPercent = rawLevel !== null
            ? Math.round(rawLevel / CGATE_LEVEL_MAX * 100)
            : (actionIsOn ? 100 : 0);

        if (isPirSensor) {
            // PIR: ON/OFF from action (motion detected/cleared), not level.
            ctx.state = actionIsOn ? MQTT_STATE_ON : MQTT_STATE_OFF;
        } else {
            // Covers and lighting: state from raw level, not quantized percent —
            // rawLevel 1-2 rounds to 0% but the device IS on/open.
            ctx.state = rawLevel !== null
                ? ((rawLevel > 0) ? MQTT_STATE_ON : MQTT_STATE_OFF)
                : (actionIsOn ? MQTT_STATE_ON : MQTT_STATE_OFF);
        }
    }

    /**
     * Emits one entry to the live event-log stream (SSE), if a listener is
     * registered. Runs before the kind-specific publish dispatched at the
     * end of publishEvent, same as before this method was split out.
     * @param {Object} ctx
     * @private
     */
    _emitLiveEventLogEntry(ctx) {
        if (!this.onEventLog) return;

        const { action, rawLevel, actionIsOn, network, application, group } = ctx;
        let eventType = 'update';
        if (action === 'ramp') eventType = 'ramp';
        else if (action === 'on') eventType = 'on';
        else if (action === 'off') eventType = 'off';
        this.onEventLog({
            ts: Date.now(),
            network: network,
            app: application,
            group: group,
            level: rawLevel !== null ? rawLevel : (actionIsOn ? 255 : 0),
            type: eventType
        });
    }

    /**
     * Tracks the last published raw level for lighting (and covers) so a
     * later positive-duration ramp can interpolate from the real prior
     * value. PIR, trigger, HVAC and tilt addresses don't carry a lighting
     * level, so they're excluded here (mirrors `isSpecialEntity`).
     * @param {Object} ctx
     * @private
     */
    _rememberLastPublishedLevel(ctx) {
        const { isPirSensor, isTrigger, isHvac, isTiltApp, rawLevel, actionIsOn, addressKey } = ctx;
        if (isPirSensor || isTrigger || isHvac || isTiltApp) return;

        const publishedRaw = rawLevel !== null
            ? rawLevel
            : (actionIsOn ? CGATE_LEVEL_MAX : 0);
        this._lastPublishedRawLevels.set(addressKey, publishedRaw);
    }

    /**
     * Picks the trigger/hvac/tilt/status handler for this event and runs
     * it. `ctx` already carries every field those handlers read (plus a few
     * that only earlier phases needed), so it's passed straight through
     * rather than rebuilding a second object with the same values.
     * @param {Object} ctx
     * @private
     */
    _dispatchEventKindHandler(ctx) {
        const kind = ctx.isTrigger ? 'trigger'
            : ctx.isHvac ? 'hvac'
                : ctx.isTiltApp ? 'tilt'
                    : 'status';
        EVENT_KIND_HANDLERS[kind](this, ctx);
    }

    /**
     * Publish lighting state + level for a raw C-Bus level and remember it as
     * the last published value for that address (used as the ramp start).
     *
     * @param {{state: string, level: string}} topics
     * @param {number} rawLevel - C-Bus level 0-255
     * @param {string} source
     * @param {string} network
     * @param {string} application
     * @param {string} group
     * @private
     */
    _publishLightingLevel(topics, rawLevel, source, network, application, group) {
        const levelPercent = Math.round(rawLevel / CGATE_LEVEL_MAX * 100);
        const state = rawLevel > 0 ? MQTT_STATE_ON : MQTT_STATE_OFF;
        const addressKey = `${network}/${application}/${group}`;
        this._lastPublishedRawLevels.set(addressKey, rawLevel);

        if (this.logger.isLevelEnabled && this.logger.isLevelEnabled('debug')) {
            this.logger.debug(
                `C-Bus Status ${source}: ${network}/${application}/${group} ${state} (${levelPercent}%)`
            );
        }

        this._publishIfNeeded(topics.state, state, this.mqttOptions);
        this._publishIfNeeded(topics.level, levelPercent.toString(), this.mqttOptions);
        this._publishHaJsonLightState(network, application, group, state, levelPercent);
    }

    /**
     * HA MQTT JSON lights subscribe to a single JSON state topic. MQTT-only
     * readers keep using the existing state and level topics.
     * @param {string} network
     * @param {string} application
     * @param {string} group
     * @param {string} state
     * @param {number} levelPercent
     * @private
     */
    _publishHaJsonLightState(network, application, group, state, levelPercent) {
        if (this.settings.ha_discovery_enabled !== true) return;
        if (application === this.settings.ha_discovery_cover_app_id) return;
        if (this._isTypeOverride(network, application, group, 'cover')) return;
        this._publishIfNeeded(
            `${MQTT_TOPIC_PREFIX_READ}/${network}/${application}/${group}/${MQTT_TOPIC_SUFFIX_JSON}`,
            JSON.stringify({ state, brightness: Number(levelPercent) }),
            this.mqttOptions
        );
    }

    /**
     * Publishes a structured reading produced by a specialised application
     * decoder (e.g. Air Conditioning). Routes by reading.kind:
     *
     *   temperature → cbus/read/{net}/{app}/{group}/current_temperature (if celsius non-null)
     *               → cbus/read/{net}/{app}/{group}/sensor_status + sensor_problem (if decoded)
     *   mode        → cbus/read/{net}/{app}/{group}/mode  (if mode non-null)
     *               → cbus/read/{net}/{app}/{group}/setpoint (if setpoint non-null)
     *               → cbus/read/{net}/{app}/{group}/fan_mode + fan_speed (if aux level decoded)
     *   state       → cbus/read/{net}/{app}/{group}/state  ('ON'|'OFF')
     *   action      → cbus/read/{net}/{app}/{group}/action + problem
     *               → cbus/read/{net}/{app}/{group}/error + error_description (if error code decoded)
     *               → cbus/read/{net}/{app}/{group}/damper|busy|expansion (§25.6.6 bits, if decoded)
     *               → cbus/read/{net}/{app}/{group}/plant_type + plant_type_description (§25.6.4)
     *   humidity       → cbus/read/{net}/{app}/{group}/current_humidity (if non-null)
     *   humidity_mode  → cbus/read/{net}/{app}/{group}/humidity_mode + humidity_setpoint
     *   humidity_action → cbus/read/{net}/{app}/{group}/humidity_action
     *   security_zone  → cbus/read/{net}/{app}/{zone}/state (ON for unsealed/open/short)
     *                  → cbus/read/{net}/{app}/{zone}/attributes (raw 2-bit state
     *                    name, plus `isolated` while the panel has the zone bypassed)
     *   security_bypassed_zones → cbus/read/{net}/{app}/panel/bypassed_zones/state
     *                  → .../attributes (`zones` ids and `names` for dashboards)
     *   measurement    → cbus/read/{net}/{app}/{device}/{channel}/value (decoded number)
     *                  → cbus/read/{net}/{app}/{device}/{channel}/unit (unit string, '' if none)
     *   clock          → cbus/read/{net}/{app}/clock/date ('YYYY-MM-DD') or
     *                    cbus/read/{net}/{app}/clock/time ('HH:MM:SS'), whichever
     *                    the broadcast carried — the two arrive separately
     */
    publishReading(network, application, group, reading) {
        if (!reading) return;

        const base = `${MQTT_TOPIC_PREFIX_READ}/${network}/${application}/${group}`;
        const handler = READING_KIND_HANDLERS[reading.kind];
        if (handler) {
            handler(this, base, reading);
        }
    }

    /**
     * Publish a decoded boolean flag as an ON/OFF binary state, or publish
     * nothing at all when the decoder didn't produce the field.
     *
     * The absent case matters: the flag topics are retained, so emitting OFF for
     * a field a reading never carried would assert "this is off" about something
     * we simply don't know, and would then stick in the broker.
     *
     * @param {*} value - Decoded flag; only true/false publish.
     * @param {string} topic - Full topic to publish to.
     * @private
     */
    _publishBooleanIfPresent(value, topic) {
        if (value === null || value === undefined) return;
        this._publishIfNeeded(topic, value ? MQTT_STATE_ON : MQTT_STATE_OFF, this.mqttOptions);
    }

    /**
     * Publish HVAC events to climate-specific MQTT topics.
     *
     * When C-Gate reports a level change on an HVAC group address, we interpret it
     * as both a current temperature reading and a setpoint update (the C-Bus HVAC
     * thermostat reports both via the same group address in most implementations).
     *
     * Mode is not updated by standard level events — mode changes require separate
     * C-Gate events that are not yet captured in this implementation.
     *
     * TODO: Hardware validation required for mode detection. If the hardware reports
     * mode changes on a separate group address, this will need extending.
     *
     * @param {string} network - C-Bus network number
     * @param {string} application - C-Bus application number
     * @param {string} group - C-Bus group number
     * @param {number|null} rawLevel - C-Bus level value (0-255), or null if not present
     * @param {string} action - C-Gate action ('on', 'off', 'ramp', etc.)
     * @param {string} source - Source identifier for logging
     * @private
     */
    _publishHvacEvent(network, application, group, rawLevel, action, source) {
        const readBase = `${MQTT_TOPIC_PREFIX_READ}/${network}/${application}/${group}`;

        if (rawLevel !== null) {
            // HVAC-via-lighting temperature encoding: level / 2 across a
            // 0-50C range at 0.5C resolution (level 0 = 0.0C, 100 = 50.0C).
            const tempCelsius = cbusLevelToTemperature(rawLevel);
            const tempStr = tempCelsius.toFixed(1);

            if (this.logger.isLevelEnabled && this.logger.isLevelEnabled('debug')) {
                this.logger.debug(`C-Bus HVAC ${source}: ${network}/${application}/${group} level=${rawLevel} temp=${tempStr}°C`);
            }

            this._publishIfNeeded(
                `${readBase}/${MQTT_TOPIC_SUFFIX_HVAC_CURRENT_TEMP}`,
                tempStr,
                this.mqttOptions
            );

            // Same value — C-Bus level represents the controlled setpoint.
            this._publishIfNeeded(
                `${readBase}/${MQTT_TOPIC_SUFFIX_HVAC_SETPOINT}`,
                tempStr,
                this.mqttOptions
            );
        }

        // Publish mode based on action only. C-Gate sends explicit 'off' action when
        // the HVAC unit is turned off. rawLevel=0 is NOT used because it maps to 0°C
        // setpoint, which is a valid (if unusual) temperature, not an off state.
        // off/auto is all this path can ever report, which is why discovery advertises
        // only those two — see _createHvacDiscovery. Anything richer needs the native
        // Air Conditioning application (cbus_aircon_app_id).
        // TODO: Hardware validation — real HVAC units may report heat/cool/fan_only via
        // dedicated group addresses or extended C-Gate event fields not yet handled here.
        const mode = (action === 'off') ? 'off' : 'auto';
        this._publishIfNeeded(
            `${readBase}/${MQTT_TOPIC_SUFFIX_HVAC_MODE}`,
            mode,
            this.mqttOptions
        );
    }

    /**
     * Checks whether the event's group has a type override matching the given type.
     * Falls back to false when no labelLoader is configured.
     */
    _isTypeOverride(network, application, group, type) {
        if (!this.labelLoader) return false;
        const typeOverrides = this.labelLoader.getTypeOverrides();
        if (!typeOverrides) return false;
        const labelKey = `${network}/${application}/${group}`;
        return typeOverrides.get(labelKey) === type;
    }

    _publishIfNeeded(topic, payload, options) {
        this._publishStats.publishAttempts += 1;
        if (this.eventPublishCoalesce) {
            const hadExisting = this._coalesceBuffer.has(topic);
            this._coalesceBuffer.set(topic, { payload, options });
            if (hadExisting) {
                this._publishStats.coalesced += 1;
            }
            this._scheduleCoalesceFlush();
            return;
        }

        this._publishNow(topic, payload, options);
    }

    _publishNow(topic, payload, options) {
        if (!this.eventPublishDedupWindowMs) {
            this.publishFn(topic, payload, options);
            this._publishStats.published += 1;
            return;
        }

        const now = Date.now();
        const previous = this._recentPublishes.get(topic);
        if (previous && previous.payload === payload && (now - previous.atMs) <= this.eventPublishDedupWindowMs) {
            this._publishStats.dedupDropped += 1;
            return;
        }

        this._recentPublishes.set(topic, { payload, atMs: now });
        this._pruneDedupCache(now);
        this.publishFn(topic, payload, options);
        this._publishStats.published += 1;
    }

    _scheduleCoalesceFlush() {
        if (this._coalesceTimer) return;
        this._coalesceTimer = setImmediate(() => {
            this._coalesceTimer = null;
            this._flushCoalesceBuffer();
        });
    }

    _flushCoalesceBuffer() {
        if (this._coalesceBuffer.size === 0) {
            return;
        }
        const entries = [...this._coalesceBuffer.entries()];
        this._coalesceBuffer.clear();
        for (const [topic, value] of entries) {
            this._publishNow(topic, value.payload, value.options);
        }
    }

    _getTopicsForAddress(network, application, group) {
        const key = `${network}/${application}/${group}`;
        const cached = this._topicCache.get(key);
        if (cached) {
            this._publishStats.topicCacheHit += 1;
            return cached;
        }

        const topicBase = `${MQTT_TOPIC_PREFIX_READ}/${key}`;
        const topics = {
            state: `${topicBase}/${MQTT_TOPIC_SUFFIX_STATE}`,
            level: `${topicBase}/${MQTT_TOPIC_SUFFIX_LEVEL}`,
            json: `${topicBase}/${MQTT_TOPIC_SUFFIX_JSON}`,
            position: `${topicBase}/${MQTT_TOPIC_SUFFIX_POSITION}`,
            event: `${topicBase}/${MQTT_TOPIC_SUFFIX_EVENT}`,
            actionSelector: `${topicBase}/${MQTT_TOPIC_SUFFIX_ACTION_SELECTOR}`
        };

        if (this._topicCache.size >= this.topicCacheMaxEntries) {
            evictOldestFifo(this._topicCache);
        }
        this._topicCache.set(key, topics);
        this._publishStats.topicCacheMiss += 1;
        return topics;
    }

    _pruneDedupCache(now) {
        if (this._recentPublishes.size <= this.eventPublishDedupMaxEntries) {
            return;
        }

        // First pass: remove expired entries.
        const expiryCutoff = now - this.eventPublishDedupWindowMs;
        for (const [key, value] of this._recentPublishes) {
            if (value.atMs < expiryCutoff) {
                this._recentPublishes.delete(key);
                this._publishStats.dedupEvicted += 1;
            }
        }

        // Second pass: enforce max size by oldest insertion order.
        while (this._recentPublishes.size > this.eventPublishDedupMaxEntries) {
            const oldestKey = evictOldestFifo(this._recentPublishes);
            if (oldestKey === undefined) break;
            this._publishStats.dedupEvicted += 1;
        }
    }

    shutdown() {
        if (this._coalesceTimer) {
            clearImmediate(this._coalesceTimer);
            this._coalesceTimer = null;
        }
        this._coalesceBuffer.clear();
        this._recentPublishes.clear();
        this._topicCache.clear();
        if (this.lightRampTracker) {
            this.lightRampTracker.cancelAll();
        }
        this._lastPublishedRawLevels.clear();
    }

    getStats() {
        return {
            ...this._publishStats,
            dedupWindowMs: this.eventPublishDedupWindowMs,
            dedupCacheSize: this._recentPublishes.size,
            topicCacheSize: this._topicCache.size,
            coalesceEnabled: this.eventPublishCoalesce,
            coalesceBufferSize: this._coalesceBuffer.size
        };
    }
}

module.exports = EventPublisher;
