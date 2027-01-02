// @ts-check
'use strict';

const { DEFAULT_CBUS_APP_CLOCK } = require('./constants');
const { parseDate, parseTime } = require('./applicationDecoders/clockDecoder');

/**
 * Build a `clock request_refresh` command (C-Gate CLOCK REQUEST_REFRESH).
 * Asks the network clock application to rebroadcast date and time. Does not
 * set the clock.
 *
 * @param {Object} opts
 * @param {string} opts.cbusname - C-Gate project name.
 * @param {string|number} opts.network - C-Bus network id.
 * @param {string|number} [opts.application] - Clock application id (default 223).
 * @returns {string}
 */
function buildClockRequestRefresh({ cbusname, network, application = DEFAULT_CBUS_APP_CLOCK }) {
    return `clock request_refresh //${cbusname}/${network}/${application}`;
}

/**
 * Build C-Gate CLOCK DATE with an explicit YYYY-MM-DD from MQTT.
 * Rejects the C-Gate "system" keyword so a publish cannot silently copy the
 * host clock.
 *
 * @param {Object} opts
 * @param {string} opts.cbusname
 * @param {string|number} opts.network
 * @param {string} opts.date
 * @param {string|number} [opts.application]
 * @returns {{ok: true, command: string}|{ok: false, error: string}}
 */
function buildClockDateCommand({ cbusname, network, date, application = DEFAULT_CBUS_APP_CLOCK }) {
    const parsed = parseDate(String(date === undefined || date === null ? '' : date).trim());
    if (!parsed) {
        return { ok: false, error: 'expected YYYY-MM-DD' };
    }
    return { ok: true, command: `clock date //${cbusname}/${network}/${application} ${parsed}` };
}

/**
 * Build C-Gate CLOCK TIME with an explicit HH:MM:SS from MQTT.
 * The daylight-saving flag is omitted so C-Gate uses its documented default
 * of 255 (unknown). Rejects the C-Gate "system" keyword.
 *
 * @param {Object} opts
 * @param {string} opts.cbusname
 * @param {string|number} opts.network
 * @param {string} opts.time
 * @param {string|number} [opts.application]
 * @returns {{ok: true, command: string}|{ok: false, error: string}}
 */
function buildClockTimeCommand({ cbusname, network, time, application = DEFAULT_CBUS_APP_CLOCK }) {
    const parsed = parseTime(String(time === undefined || time === null ? '' : time).trim());
    if (!parsed) {
        return { ok: false, error: 'expected HH:MM:SS' };
    }
    return { ok: true, command: `clock time //${cbusname}/${network}/${application} ${parsed}` };
}

module.exports = {
    buildClockRequestRefresh,
    buildClockDateCommand,
    buildClockTimeCommand
};
