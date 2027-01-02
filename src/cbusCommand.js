// @ts-check
const { createLogger } = require('./logger');
const {
    COMMAND_TOPIC_REGEX,
    MQTT_CMD_TYPE_GETALL,
    MQTT_CMD_TYPE_GETTREE,
    MQTT_CMD_TYPE_SWITCH,
    MQTT_CMD_TYPE_RAMP,
    MQTT_CMD_TYPE_POSITION,
    MQTT_CMD_TYPE_TILT,
    MQTT_CMD_TYPE_STOP,
    MQTT_CMD_TYPE_TRIGGER,
    MQTT_CMD_TYPE_HVAC_SETPOINT,
    MQTT_CMD_TYPE_HVAC_MODE,
    MQTT_CMD_TYPE_HVAC_FAN_MODE,
    MQTT_CMD_TYPE_TEMPERATURE,
    MQTT_CMD_TYPE_PLAY,
    MQTT_CMD_TYPE_RECORD,
    MQTT_CMD_TYPE_SET,
    MQTT_CMD_TYPE_LABEL,
    MQTT_CMD_TYPE_REMOVE,
    MQTT_STATE_ON,
    MQTT_STATE_OFF,
    MQTT_COMMAND_STOP,
    MQTT_COMMAND_INCREASE,
    MQTT_COMMAND_DECREASE,
    CGATE_LEVEL_MIN,
    CGATE_LEVEL_MAX,
    CBUS_ADDRESS_MAX
} = require('./constants');
const { isCbusAddressComponentInRange, redactMqttPayload } = require('./utils');

const logger = createLogger({ component: 'CBusCommand' });

// HA transition is seconds. Cap at a day so a hostile payload cannot emit an
// unbounded C-Gate time token, and reject anything that would not match the
// existing MQTT ramp-time pattern.
const HA_TRANSITION_MAX_SECONDS = 86400;
const RAMP_TIME_PATTERN = /^\d+(\.\d+)?s$/;

/**
 * @param {number} seconds
 * @returns {string|null} C-Gate ramp time such as "2s" or "2.5s", or null
 */
function formatHaTransitionSeconds(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0 || seconds > HA_TRANSITION_MAX_SECONDS) {
        return null;
    }
    if (seconds === 0) return null;
    const millis = Math.round(seconds * 1000);
    if (millis <= 0) return null;
    const text = millis % 1000 === 0
        ? String(millis / 1000)
        : (millis / 1000).toFixed(3).replace(/\.?0+$/, '');
    const rampTime = `${text}s`;
    return RAMP_TIME_PATTERN.test(rampTime) ? rampTime : null;
}

// Command types accepted on cbus/write topics, hoisted so validating an
// inbound message doesn't allocate the list each time.
const VALID_COMMAND_TYPES = new Set([
    MQTT_CMD_TYPE_GETALL,
    MQTT_CMD_TYPE_GETTREE,
    MQTT_CMD_TYPE_SWITCH,
    MQTT_CMD_TYPE_RAMP,
    MQTT_CMD_TYPE_POSITION,       // Cover position (0-100%)
    MQTT_CMD_TYPE_TILT,           // Cover tilt angle (0-100%)
    MQTT_CMD_TYPE_STOP,           // Stop cover movement
    MQTT_CMD_TYPE_TRIGGER,        // Fire a C-Bus trigger group
    MQTT_CMD_TYPE_HVAC_SETPOINT,  // HVAC temperature setpoint
    MQTT_CMD_TYPE_HVAC_MODE,      // HVAC operating mode
    MQTT_CMD_TYPE_HVAC_FAN_MODE,  // HVAC fan mode
    MQTT_CMD_TYPE_TEMPERATURE,    // Temperature Broadcast inject
    MQTT_CMD_TYPE_PLAY,           // Scene Module play
    MQTT_CMD_TYPE_RECORD,         // Scene Module record
    MQTT_CMD_TYPE_SET,            // Enable Control SET
    MQTT_CMD_TYPE_LABEL,          // Enable Control LABEL
    MQTT_CMD_TYPE_REMOVE          // Enable Control REMOVE
]);

/**
 * Represents an MQTT command that will be translated to a C-Gate command.
 * 
 * MQTT commands follow the format: "cbus/write/network/application/group/command"
 * Examples:
 * - "cbus/write/254/56/4/switch" with payload "ON" → turns on light
 * - "cbus/write/254/56/4/ramp" with payload "50" → dims light to 50%
 * - "cbus/write/254/56/4/ramp" with payload "75,2s" → dims to 75% over 2 seconds
 * 
 * This class parses MQTT topics and payloads into structured C-Bus commands.
 * 
 * @example
 * const cmd = new CBusCommand("cbus/write/254/56/4/switch", "ON");
 * console.log(cmd.getNetwork()); // "254"
 * console.log(cmd.getCommandType()); // "switch"
 * console.log(cmd.getLevel()); // 255 (C-Gate level for ON)
 */
class CBusCommand {
    /**
     * Creates a new CBusCommand by parsing an MQTT topic and payload.
     * 
     * @param {string|Buffer} topic - MQTT topic (e.g., "cbus/write/254/56/4/switch")
     * @param {string|Buffer} payload - MQTT payload (e.g., "ON", "50", "75,2s")
     */
    constructor(topic, payload) {
        // Handle both Buffer and string inputs
        const topicStr = Buffer.isBuffer(topic) ? topic.toString() : topic;
        const payloadStr = Buffer.isBuffer(payload) ? payload.toString() : payload;
        this._topic = topicStr ? topicStr.trim() : '';
        this._payload = payloadStr ? payloadStr.trim() : '';
        this._parsed = false;
        this._isValid = false;
        this._network = null;
        this._application = null;
        this._group = null;
        this._commandType = null;
        this._level = null;
        this._rampTime = null;
        this._haJsonLight = false;
        this._haJsonState = null;
        this._haJsonHasBrightness = false;
        this._logger = logger;

        if (this._topic) {
            this._parse();
        } else {
            // Handle empty/null topic
            this._logger.warn(`Empty MQTT command topic`);
            this._parsed = true;
            this._isValid = false;
        }
    }

    _parse() {
        try {
            const match = this._topic.match(COMMAND_TOPIC_REGEX);
            if (!match) {
                this._logger.debug(`Invalid MQTT command topic format: ${redactMqttPayload(this._topic)}`);
                this._isValid = false;
                this._parsed = true;
                return;
            }

            this._network = match[1] !== undefined ? match[1] : null;
            this._application = match[2] !== undefined ? match[2] : null;
            this._group = match[3] !== undefined ? match[3] : null;
            this._commandType = match[4] !== undefined ? match[4] : null;

            // Validate address ranges. The bound for each component comes from
            // the shared table rather than being spelled out here, so this and
            // the topics that never reach CBusCommand (security panel,
            // measurement data) cannot disagree about what a valid address is.
            //
            // The empty-segment rules are this class's own and stay here: the
            // documented getall/gettree forms omit application and group
            // (cbus/write/254///gettree), but an absent network has nothing to
            // address at all.
            if (this._network !== null
                && !isCbusAddressComponentInRange(this._network, CBUS_ADDRESS_MAX.network)) {
                this._logger.warn(`Invalid C-Bus network address: ${this._network} (expected 0-${CBUS_ADDRESS_MAX.network})`);
                this._isValid = false;
                this._parsed = true;
                return;
            }
            if (this._application !== null && this._application !== ''
                && !isCbusAddressComponentInRange(this._application, CBUS_ADDRESS_MAX.application)) {
                this._logger.warn(`Invalid C-Bus application address: ${this._application} (expected 0-${CBUS_ADDRESS_MAX.application})`);
                this._isValid = false;
                this._parsed = true;
                return;
            }
            if (this._group !== null && this._group !== ''
                && !isCbusAddressComponentInRange(this._group, CBUS_ADDRESS_MAX.group)) {
                this._logger.warn(`Invalid C-Bus group address: ${this._group} (expected 0-${CBUS_ADDRESS_MAX.group})`);
                this._isValid = false;
                this._parsed = true;
                return;
            }

            // Validate command type
            if (!VALID_COMMAND_TYPES.has(this._commandType)) {
                this._logger.warn(`Invalid MQTT command type: ${this._commandType}`);
                this._isValid = false;
                this._parsed = true;
                return;
            }

            // Enforce per-command required address segments: only gettree may
            // omit application, and only gettree/getall may omit group.
            if (this._commandType !== MQTT_CMD_TYPE_GETTREE && !this._application) {
                this._logger.warn(`Missing C-Bus application address for MQTT command type: ${this._commandType}`);
                this._isValid = false;
                this._parsed = true;
                return;
            }
            if (this._commandType !== MQTT_CMD_TYPE_GETTREE && this._commandType !== MQTT_CMD_TYPE_GETALL && !this._group) {
                this._logger.warn(`Missing C-Bus group address for MQTT command type: ${this._commandType}`);
                this._isValid = false;
                this._parsed = true;
                return;
            }

            // Topic parsed successfully - payload validation may override
            this._isValid = true;
            this._parsePayload();
            this._parsed = true;
        } catch (error) {
            this._logger.debug(`Error parsing MQTT command topic: ${redactMqttPayload(this._topic)}`, { error });
            this._isValid = false;
            this._parsed = true;
        }
    }

    _parsePayload() {
        switch (this._commandType) {
            case MQTT_CMD_TYPE_SWITCH:
                this._parseSwitchPayload();
                break;
            case MQTT_CMD_TYPE_RAMP:
                this._parseRampPayload();
                break;
            case MQTT_CMD_TYPE_POSITION:
                this._parsePositionPayload();
                break;
            case MQTT_CMD_TYPE_TILT:
                this._parseTiltPayload();
                break;
            case MQTT_CMD_TYPE_STOP:
                // Stop command doesn't need payload - it just stops movement
                break;
            case MQTT_CMD_TYPE_TRIGGER:
                this._parseTriggerPayload();
                break;
            case MQTT_CMD_TYPE_HVAC_SETPOINT:
            case MQTT_CMD_TYPE_HVAC_MODE:
            case MQTT_CMD_TYPE_HVAC_FAN_MODE:
            case MQTT_CMD_TYPE_TEMPERATURE:
            case MQTT_CMD_TYPE_PLAY:
            case MQTT_CMD_TYPE_RECORD:
            case MQTT_CMD_TYPE_SET:
            case MQTT_CMD_TYPE_LABEL:
            case MQTT_CMD_TYPE_REMOVE:
                // Payload is used as-is by the command router
                break;
            case MQTT_CMD_TYPE_GETALL:
            case MQTT_CMD_TYPE_GETTREE:
                // These commands don't need payload parsing
                break;
        }
    }

    _parseSwitchPayload() {
        const upperPayload = this._payload.toUpperCase();
        if (upperPayload === MQTT_STATE_ON) {
            this._level = CGATE_LEVEL_MAX;
        } else if (upperPayload === MQTT_STATE_OFF) {
            this._level = CGATE_LEVEL_MIN;
        } else if (upperPayload === MQTT_COMMAND_STOP) {
            // Home Assistant's MQTT cover platform has no separate stop topic; it
            // publishes payload_stop ("STOP") to the command (switch) topic. Keep
            // the command valid (level stays null) so the router can route STOP to
            // the cover-stop handler instead of dropping it as an invalid payload.
        } else {
            this._isValid = false;
        }
    }

    _parseRampPayload() {
        // Home Assistant MQTT JSON lights publish a single object that can
        // carry brightness and transition. Legacy MQTT users still send
        // "75" or "75,2s" on the same ramp topic.
        if (this._payload.startsWith('{')) {
            this._parseHaJsonLightPayload();
            return;
        }

        const upperPayload = this._payload.toUpperCase();
        
        if (upperPayload === MQTT_STATE_ON) {
            this._level = CGATE_LEVEL_MAX;
        } else if (upperPayload === MQTT_STATE_OFF) {
            this._level = CGATE_LEVEL_MIN;
        } else if (upperPayload === MQTT_COMMAND_INCREASE) {
            this._level = 'INCREASE';
        } else if (upperPayload === MQTT_COMMAND_DECREASE) {
            this._level = 'DECREASE';
        } else {
            // Try to parse as percentage or level with optional ramp time
            this._parseRampLevelAndTime();
        }
    }

    /**
     * Parse a Home Assistant MQTT JSON light command.
     * Brightness is on the discovery scale of 0-100, matching existing MQTT
     * ramp percentages. Transition is seconds and becomes a C-Gate ramp time.
     * @private
     */
    _parseHaJsonLightPayload() {
        let parsed;
        try {
            parsed = JSON.parse(this._payload);
        } catch {
            this._isValid = false;
            return;
        }

        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            this._isValid = false;
            return;
        }

        const state = typeof parsed.state === 'string' ? parsed.state.toUpperCase() : null;
        if (state !== MQTT_STATE_ON && state !== MQTT_STATE_OFF) {
            this._isValid = false;
            return;
        }

        if (parsed.transition !== undefined && parsed.transition !== null) {
            const seconds = Number(parsed.transition);
            const rampTime = formatHaTransitionSeconds(seconds);
            if (seconds !== 0 && !rampTime) {
                this._isValid = false;
                return;
            }
            this._rampTime = rampTime;
        }

        this._haJsonLight = true;
        this._haJsonState = state;

        const hasBrightness = Object.prototype.hasOwnProperty.call(parsed, 'brightness')
            && parsed.brightness !== null
            && parsed.brightness !== undefined;
        if (hasBrightness) {
            const brightnessValue = Number(parsed.brightness);
            if (!Number.isFinite(brightnessValue)) {
                this._isValid = false;
                return;
            }
            const clampedLevel = Math.max(0, Math.min(100, brightnessValue));
            this._level = Math.round((clampedLevel / 100) * CGATE_LEVEL_MAX);
            this._haJsonHasBrightness = true;
            return;
        }

        this._haJsonHasBrightness = false;
        this._level = state === MQTT_STATE_ON ? CGATE_LEVEL_MAX : CGATE_LEVEL_MIN;
    }

    _parseRampLevelAndTime() {
        // Handle formats like "50", "50,4s", "100,2m"
        const parts = this._payload.split(',');
        const levelPart = parts[0].trim();
        const timePart = parts[1] ? parts[1].trim() : null;

        // Parse level (percentage)
        const levelValue = parseFloat(levelPart);
        if (isNaN(levelValue)) {
            this._isValid = false;
            return;
        }

        // Clamp percentage to 0-100 range
        const clampedLevel = Math.max(0, Math.min(100, levelValue));
        
        // Convert MQTT percentage (0-100) to C-Gate level (0-255)  
        // C-Bus uses 8-bit values: 0 = off, 255 = full brightness
        this._level = Math.round((clampedLevel / 100) * CGATE_LEVEL_MAX);

        // Validate ramp time against strict pattern to prevent command injection.
        // C-Gate accepts time values like "4s", "2m", "500ms", or bare numbers.
        if (timePart) {
            if (/^\d+(\.\d+)?(ms|s|m|h)?$/.test(timePart)) {
                this._rampTime = timePart;
            } else {
                this._logger.debug(`Invalid ramp time format rejected: ${redactMqttPayload(String(timePart))}`);
                this._isValid = false;
            }
        }
    }

    /**
     * Parses position payload for cover control.
     * Position is specified as a percentage (0-100) where:
     * - 0 = fully closed
     * - 100 = fully open
     * 
     * For C-Bus Enable Control, this maps to level values (0-255)
     * @private
     */
    _parsePositionPayload() {
        // Parse position percentage
        const positionValue = parseFloat(this._payload);
        if (isNaN(positionValue)) {
            // Invalid position value - level stays null
            // Command topic is still valid, just can't determine position
            return;
        }

        // Clamp position to 0-100 range
        const clampedPosition = Math.max(0, Math.min(100, positionValue));
        
        // Convert position percentage (0-100) to C-Gate level (0-255)
        // 0% (closed) = level 0, 100% (open) = level 255
        this._level = Math.round((clampedPosition / 100) * CGATE_LEVEL_MAX);
    }

    /**
     * Parses tilt payload for cover tilt angle control.
     * Tilt is specified as a percentage (0-100) where:
     * - 0 = fully closed/flat
     * - 100 = fully open/angled
     *
     * For C-Bus Enable Control, this maps to level values (0-255)
     * @private
     */
    _parseTiltPayload() {
        const tiltValue = parseFloat(this._payload);
        if (isNaN(tiltValue)) {
            return;
        }

        const clampedTilt = Math.max(0, Math.min(100, tiltValue));
        this._level = Math.round((clampedTilt / 100) * CGATE_LEVEL_MAX);
    }

    /**
     * Parses trigger payload for firing a C-Bus Trigger Control action selector.
     * Action selectors are discrete 0–255 values (not lighting percent).
     * 'ON' / 'PRESS' fire selector 255. A trailing '%' keeps C-Gate's percent form.
     * JSON matching the event payload ({"level":N}) is also accepted.
     * @private
     */
    _parseTriggerPayload() {
        const payload = this._payload;
        const upperPayload = payload.toUpperCase();
        if (upperPayload === MQTT_STATE_ON || upperPayload === 'PRESS') {
            this._level = CGATE_LEVEL_MAX;
            return;
        }

        if (payload.startsWith('{')) {
            try {
                const parsed = JSON.parse(payload);
                if (parsed && typeof parsed.level === 'number' && Number.isFinite(parsed.level)) {
                    this._level = Math.round(Math.max(CGATE_LEVEL_MIN, Math.min(CGATE_LEVEL_MAX, parsed.level)));
                    return;
                }
            } catch {
                // Fall through to unrecognised → 255
            }
        }

        if (payload.endsWith('%')) {
            const percentValue = parseFloat(payload.slice(0, -1));
            if (!isNaN(percentValue)) {
                const clamped = Math.max(0, Math.min(100, percentValue));
                this._level = Math.round((clamped / 100) * CGATE_LEVEL_MAX);
                return;
            }
        }

        const levelValue = parseFloat(payload);
        if (!isNaN(levelValue)) {
            this._level = Math.round(Math.max(CGATE_LEVEL_MIN, Math.min(CGATE_LEVEL_MAX, levelValue)));
            return;
        }

        // Default to selector 255 for any unrecognised payload (matches button press)
        this._level = CGATE_LEVEL_MAX;
    }

    isValid() {
        return this._isValid;
    }

    isParsed() {
        return this._parsed;
    }

    // New-style getters for internal use
    getNetwork() {
        return this._network;
    }

    getApplication() {
        return this._application;
    }

    getGroup() {
        return this._group;
    }

    getCommandType() {
        return this._commandType;
    }

    getLevel() {
        return this._level;
    }

    getRampTime() {
        return this._rampTime;
    }

    isHaJsonLight() {
        return this._haJsonLight === true;
    }

    getHaJsonState() {
        return this._haJsonState;
    }

    haJsonHasBrightness() {
        return this._haJsonHasBrightness === true;
    }

    getTopic() {
        return this._topic;
    }

    getPayload() {
        return this._payload;
    }

    toString() {
        if (!this._isValid) {
            return `Invalid CBusCommand: ${redactMqttPayload(this._topic)} -> ${redactMqttPayload(this._payload)}`;
        }
        return `CBusCommand[${this._commandType} ${this._network}/${this._application}/${this._group}${this._level !== null ? ` level=${this._level}` : ''}${this._rampTime ? ` time=${this._rampTime}` : ''}]`;
    }
}

module.exports = CBusCommand;