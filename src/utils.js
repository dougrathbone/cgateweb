// @ts-check
const { CBUS_ADDRESS_MAX } = require('./constants');

/**
 * Is a single C-Bus address component within its permitted range?
 *
 * The one place the bound is applied, so every route into a C-Gate command
 * agrees on what an address is. CBusCommand has always range-checked the
 * addresses it parses, but three write topics (security arm, security bypass,
 * measurement data) are matched by their own regexes and returned before
 * CBusCommand was ever constructed, so they reached C-Gate unchecked — the
 * mirror image of the gap CBusEvent closed on the inbound side. Sharing the
 * check rather than repeating it is what stops the next dedicated topic
 * inheriting the same hole.
 *
 * Callers pass the raw captured string; a non-numeric or empty value is out of
 * range by construction.
 *
 * @param {string|null|undefined} value - Raw address component from a topic.
 * @param {number} max - Inclusive upper bound (see CBUS_ADDRESS_MAX).
 * @returns {boolean}
 */
function isCbusAddressComponentInRange(value, max) {
    const parsed = parseInt(value, 10);
    return !isNaN(parsed) && parsed >= 0 && parsed <= max;
}

/**
 * Range-check a whole C-Bus address given as named components, returning a
 * ready-to-log description of the first component that is out of range.
 *
 * Keyed by component name so the bound and the wording both come from the same
 * place no matter which topic supplied the address — a measurement topic
 * carries network/application/device/channel, a panel topic only
 * network/application, and neither has to know the numbers.
 *
 * @param {Object<string, string|null|undefined>} components - e.g. { network: '254', application: '208' }.
 *   Keys must be CBUS_ADDRESS_MAX keys; components checked in insertion order.
 * @returns {string|null} Description of the first failure, or null when the whole address is in range.
 */
function describeCbusAddressRangeError(components) {
    for (const [name, value] of Object.entries(components)) {
        const max = CBUS_ADDRESS_MAX[name];
        if (max === undefined) {
            // A caller naming a component the table doesn't know is a bug in the
            // caller, not bad input - failing loudly beats silently skipping the
            // check, which is how an unvalidated address gets to C-Gate.
            throw new Error(`Unknown C-Bus address component "${name}"`);
        }
        if (!isCbusAddressComponentInRange(value, max)) {
            return `C-Bus ${name} address "${value}" is out of range (expected 0-${max})`;
        }
    }
    return null;
}

/**
 * Clamp a settings value to a minimum, falling back to a default when the
 * configured value is missing, NaN, or zero. Encodes the canonical pattern
 * for reading numeric settings (Math.max(floor, Number(value) || default))
 * used throughout the bridge.
 *
 * @param {*} value         The raw configured value (any type; coerced via Number).
 * @param {number} floor    Hard lower bound enforced regardless of value or default.
 * @param {number} defaultValue Value used when Number(value) is falsy (0, NaN, undefined, etc).
 * @returns {number}
 */
function clampSetting(value, floor, defaultValue) {
    return Math.max(floor, Number(value) || defaultValue);
}

/**
 * Remove the oldest key from a Map (FIFO order matches insertion order in JS)
 * and return the evicted key. Used by the bounded caches across the bridge to
 * keep size at or below configured limits.
 *
 * @param {Map} map
 * @returns {*} the evicted key (undefined if map was empty)
 */
function evictOldestFifo(map) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
    return oldestKey;
}

/**
 * Encode a temperature (°C) as an 8-bit C-Bus level for the lighting-style HVAC
 * application, which uses 0.5°C resolution (level = temperature × 2), clamped to
 * the valid 0-255 range. Inverse of {@link cbusLevelToTemperature}.
 *
 * Note: the native C-Bus air-conditioning application uses a different 16-bit
 * (×256) encoding and is intentionally not handled here.
 *
 * @param {number} tempCelsius
 * @returns {number} C-Bus raw level (0-255)
 */
function temperatureToCbusLevel(tempCelsius) {
    return Math.max(0, Math.min(255, Math.round(tempCelsius * 2)));
}

/**
 * Decode a lighting-style HVAC C-Bus level back to °C (temp = level / 2).
 * Inverse of {@link temperatureToCbusLevel}; does not clamp — callers pass a
 * level already known to be in 0-255.
 *
 * @param {number} rawLevel - C-Bus raw level (0-255)
 * @returns {number} Temperature in °C
 */
function cbusLevelToTemperature(rawLevel) {
    return rawLevel / 2;
}

// TLS record content types: change_cipher_spec, alert, handshake,
// application_data. A plaintext client hitting a TLS listener normally gets an
// alert (0x15) as its first bytes.
const TLS_CONTENT_TYPES = new Set([0x14, 0x15, 0x16, 0x17]);

/**
 * Does this look like the start of a TLS record rather than C-Gate protocol?
 *
 * Safe to test against C-Gate traffic: its ports speak a line-based ASCII
 * protocol, so a leading byte in 0x14-0x17 followed by a 0x03 major version
 * cannot occur legitimately. Only worth checking on the first chunk of a
 * connection, where a TLS server's alert or handshake would appear.
 *
 * Exists because pointing cgateweb at one of C-Gate's SSL ports used to surface
 * only as unparseable control characters and an endless reconnect loop (#52).
 *
 * @param {Buffer|string} data - First chunk received on the socket.
 * @returns {boolean}
 */
function looksLikeTlsRecord(data) {
    if (!Buffer.isBuffer(data) || data.length < 3) return false;
    // data[1]/data[2] are the record's protocol version: 0x03 0x00 (SSL 3.0)
    // through 0x03 0x04 (TLS 1.3).
    return TLS_CONTENT_TYPES.has(data[0]) && data[1] === 0x03 && data[2] <= 0x04;
}

// `security emulate_keypad <address> <key>` — the key argument is one character
// of the user's alarm PIN. Anchored on the verb so only that argument is
// touched; the address and C-Gate's trailing metadata are left readable.
const EMULATE_KEYPAD_KEY = /(security\s+emulate_keypad\s+\S+\s+)(\S+)/gi;
// `LOGIN <user> <password>` — C-Gate echoes failed auth on the command port.
// Same shape as the keypad pattern: keep the verb and username, hide the secret.
const LOGIN_PASSWORD = /(login\s+\S+\s+)(\S+)/gi;

/**
 * Strip secrets from a raw C-Gate protocol line before it is logged.
 *
 * Disarming types the PIN at the panel one keypress per command (#51), and
 * C-Gate echoes each of those commands back on both the command and event
 * ports. Those echoes are logged verbatim at debug level, so a debug log
 * captured while disarming contained the whole PIN, one digit per line — even
 * though none of the security code paths log the code themselves. Reported by
 * the user who found it in his own logs.
 *
 * Applied wherever a raw C-Gate line is logged, published or written to disk,
 * rather than at each caller, so a future sensitive command cannot bypass it by
 * appearing somewhere new. Keypad PIN digits and LOGIN passwords are stripped;
 * the rest of the line stays readable.
 *
 * @param {string} line - Raw C-Gate line, inbound or outbound.
 * @returns {string} The line with any keypad key replaced by `***`.
 */
function redactCgateLine(line) {
    if (typeof line !== 'string' || !line) return line;
    // No cheap indexOf pre-check here: it has to match the case-insensitive
    // regex below or an echo in a different case slips through unredacted,
    // which is exactly the leak this exists to close. Only reached when debug
    // logging is on, so one regex per line costs nothing that matters.
    return line
        .replace(EMULATE_KEYPAD_KEY, '$1***')
        .replace(LOGIN_PASSWORD, '$1***');
}

// The `code` field of a Home Assistant alarm command payload
// ({"action":"DISARM","code":"1234"}), and `pin` in case a hand-rolled panel
// uses that name. Only the value is replaced, so the action stays readable --
// which is the whole point of logging the payload in the first place.
//
// One-or-more, not zero-or-more: an arm carries `"code":""` because the template
// always emits the field, and rewriting that to `***` would suggest a PIN was
// sent when none was. An empty code is not a secret, so it is left alone.
const MQTT_SECRET_FIELD = /("(?:code|pin)"\s*:\s*)(?:"(?:[^"\\]|\\.)+"|-?\d+(?:\.\d+)?)/gi;
// Query keys that are typically bearer tokens, signatures, or access keys.
// Catalogue identifiers such as p_Doc_Ref stay readable.
const URL_QUERY_SECRET = /(?:token|secret|password|passwd|signature|access[_-]?key|^sig$|^key$|^auth$)/i;

/**
 * Strip secrets from an inbound MQTT payload before it is logged.
 *
 * The counterpart to redactCgateLine, for the other direction. 1.24.3 closed
 * the C-Gate echo paths but left the payload Home Assistant sends us: a disarm
 * arrives as JSON carrying the PIN, and both the "MQTT Recv" debug line and the
 * "Invalid MQTT command" warning printed it verbatim. The warning is the worse
 * of the two, since it fires at the default log level -- any topic typo on a
 * hand-built alarm card put the PIN straight into an ordinary log (#51).
 *
 * @param {string} payload - Raw MQTT payload.
 * @returns {string} The payload with any code/pin value replaced by `***`.
 */
function redactMqttPayload(payload) {
    if (typeof payload !== 'string' || !payload) return payload;
    return payload.replace(MQTT_SECRET_FIELD, '$1"***"');
}

/**
 * Strip URL userinfo and sensitive query values before a URL is logged.
 * Broker strings without a scheme (host:port) are returned unchanged unless
 * they carry userinfo.
 *
 * @param {string} value
 * @returns {string}
 */
function redactUrl(value) {
    if (typeof value !== 'string' || !value) return value;
    let parsed;
    let bare = false;
    try {
        parsed = new URL(value);
        if (!['http:', 'https:', 'mqtt:', 'mqtts:', 'ws:', 'wss:'].includes(parsed.protocol)) {
            throw new Error('not a network url');
        }
    } catch {
        try {
            parsed = new URL(`http://${value}`);
            bare = true;
        } catch {
            return value;
        }
    }

    const hadUserinfo = parsed.username !== '' || parsed.password !== '';
    let queryChanged = false;
    for (const key of [...parsed.searchParams.keys()]) {
        if (URL_QUERY_SECRET.test(key)) {
            parsed.searchParams.set(key, '***');
            queryChanged = true;
        }
    }
    if (!hadUserinfo && !queryChanged) return value;

    if (hadUserinfo) {
        parsed.username = parsed.username ? '***' : '';
        parsed.password = parsed.password ? '***' : '';
    }
    let out = parsed.toString();
    if (bare) {
        out = out.replace(/^http:\/\//i, '');
        if (!value.endsWith('/') && out.endsWith('/')) {
            out = out.slice(0, -1);
        }
    }
    return out;
}

module.exports = {
    clampSetting,
    evictOldestFifo,
    isCbusAddressComponentInRange,
    describeCbusAddressRangeError,
    temperatureToCbusLevel,
    cbusLevelToTemperature,
    looksLikeTlsRecord,
    redactCgateLine,
    redactMqttPayload,
    redactUrl
};
