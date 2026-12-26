const {
    clampSetting,
    evictOldestFifo,
    temperatureToCbusLevel,
    cbusLevelToTemperature,
    redactCgateLine,
    redactMqttPayload,
    redactUrl,
    isCbusAddressComponentInRange,
    describeCbusAddressRangeError
} = require('../src/utils');
const { CBUS_ADDRESS_MAX } = require('../src/constants');

describe('clampSetting', () => {
    it('uses default when value is undefined', () => {
        expect(clampSetting(undefined, 100, 5000)).toBe(5000);
    });

    it('uses default when value is 0 (treated as "not configured")', () => {
        expect(clampSetting(0, 100, 5000)).toBe(5000);
    });

    it('uses default when value is NaN', () => {
        expect(clampSetting(NaN, 100, 5000)).toBe(5000);
    });

    it('returns configured value when above floor', () => {
        expect(clampSetting(2000, 100, 5000)).toBe(2000);
    });

    it('clamps to floor when configured value is below it', () => {
        expect(clampSetting(50, 100, 5000)).toBe(100);
    });

    it('coerces string values via Number()', () => {
        expect(clampSetting('3000', 100, 5000)).toBe(3000);
    });

    it('clamps to floor when default is below floor', () => {
        expect(clampSetting(undefined, 100, 0)).toBe(100);
    });
});

describe('evictOldestFifo', () => {
    it('removes and returns the oldest inserted key', () => {
        const m = new Map([['a', 1], ['b', 2], ['c', 3]]);
        expect(evictOldestFifo(m)).toBe('a');
        expect([...m.keys()]).toEqual(['b', 'c']);
    });

    it('returns undefined for an empty map (no-op)', () => {
        const m = new Map();
        expect(evictOldestFifo(m)).toBeUndefined();
        expect(m.size).toBe(0);
    });

    it('FIFO order matches insertion order even after updates', () => {
        const m = new Map();
        m.set('a', 1);
        m.set('b', 2);
        m.set('a', 99); // update in place; does NOT move to end
        expect(evictOldestFifo(m)).toBe('a');
    });
});

describe('temperatureToCbusLevel', () => {
    it('encodes at 0.5°C resolution (level = temp * 2)', () => {
        expect(temperatureToCbusLevel(0)).toBe(0);
        expect(temperatureToCbusLevel(21)).toBe(42);
        expect(temperatureToCbusLevel(21.5)).toBe(43);
    });

    it('rounds to the nearest level', () => {
        expect(temperatureToCbusLevel(21.2)).toBe(42); // 42.4 -> 42
        expect(temperatureToCbusLevel(21.3)).toBe(43); // 42.6 -> 43
    });

    it('clamps to the valid 0-255 range', () => {
        expect(temperatureToCbusLevel(-5)).toBe(0);
        expect(temperatureToCbusLevel(200)).toBe(255);
    });
});

describe('cbusLevelToTemperature', () => {
    it('decodes at 0.5°C resolution (temp = level / 2)', () => {
        expect(cbusLevelToTemperature(0)).toBe(0);
        expect(cbusLevelToTemperature(42)).toBe(21);
        expect(cbusLevelToTemperature(43)).toBe(21.5);
    });

    it('is the inverse of temperatureToCbusLevel for representable temps', () => {
        for (const temp of [0, 21, 21.5, 50]) {
            expect(cbusLevelToTemperature(temperatureToCbusLevel(temp))).toBe(temp);
        }
    });
});

// #51: disarming types the PIN one keypress per command, and C-Gate echoes each
// command back on both ports where raw lines are logged at debug level. A debug
// log captured during a disarm therefore held the whole PIN, one digit per line.
describe('redactCgateLine', () => {
    it('hides the key on a keypad command echo', () => {
        expect(redactCgateLine('security emulate_keypad //MIDSTRM/254/208 $31'))
            .toBe('security emulate_keypad //MIDSTRM/254/208 ***');
    });

    it('keeps the address and trailing metadata readable', () => {
        // Losing the address or session id would make the redaction useless for
        // debugging the very feature it protects.
        const line = 'security emulate_keypad //MIDSTRM/254/208 $31 #sourceunit=0 OID= sessionId=cmd9 commandId={none}';
        expect(redactCgateLine(line))
            .toBe('security emulate_keypad //MIDSTRM/254/208 *** #sourceunit=0 OID= sessionId=cmd9 commandId={none}');
    });

    it('hides a decimal key too, not just the hex form', () => {
        expect(redactCgateLine('security emulate_keypad //P/254/208 49')).toBe('security emulate_keypad //P/254/208 ***');
    });

    it('redacts every occurrence if several share a line', () => {
        const out = redactCgateLine('security emulate_keypad //P/254/208 $31 | security emulate_keypad //P/254/208 $32');
        expect(out).not.toContain('$31');
        expect(out).not.toContain('$32');
    });

    it('leaves other security traffic untouched', () => {
        // Arm mode and zone state are not secrets and are needed in logs.
        for (const line of [
            'security arm //MIDSTRM/254/208 day',
            '# security zone_sealed //MIDSTRM/254/208/1 #sourceunit=18',
            'security status_request //MIDSTRM/254/208 1'
        ]) {
            expect(redactCgateLine(line)).toBe(line);
        }
    });

    it('passes through ordinary lines and non-strings unchanged', () => {
        expect(redactCgateLine('300 //P/254/56/1: level=255')).toBe('300 //P/254/56/1: level=255');
        expect(redactCgateLine('')).toBe('');
        expect(redactCgateLine(undefined)).toBeUndefined();
        expect(redactCgateLine(null)).toBeNull();
    });

    it('is case-insensitive, since C-Gate echoes verbs as sent', () => {
        expect(redactCgateLine('SECURITY EMULATE_KEYPAD //P/254/208 $31')).toContain('***');
    });

    it('hides the password on a LOGIN command echo', () => {
        expect(redactCgateLine('LOGIN admin s3cret!'))
            .toBe('LOGIN admin ***');
        expect(redactCgateLine('401 LOGIN admin hunter2 (Not authorized)'))
            .toBe('401 LOGIN admin *** (Not authorized)');
    });

    it('is case-insensitive for LOGIN as well', () => {
        expect(redactCgateLine('login admin hunter2')).toBe('login admin ***');
    });
});

// #51 follow-up: 1.24.3 closed the C-Gate echo paths but left the payload Home
// Assistant sends us. The "Invalid MQTT command" warning is the worst of these
// because it fires at the default log level.
describe('redactMqttPayload', () => {
    it('hides the code in an alarm command payload', () => {
        expect(redactMqttPayload('{"action":"DISARM","code":"1234"}'))
            .toBe('{"action":"DISARM","code":"***"}');
    });

    it('keeps the action readable, which is why the payload is logged at all', () => {
        expect(redactMqttPayload('{"action":"DISARM","code":"1234"}')).toContain('DISARM');
    });

    it('handles pin as well as code, for hand-rolled panels', () => {
        expect(redactMqttPayload('{"pin":"9999"}')).toBe('{"pin":"***"}');
    });

    it('redacts numeric code and pin values (not just quoted strings)', () => {
        expect(redactMqttPayload('{"action":"DISARM","code":1234}'))
            .toBe('{"action":"DISARM","code":"***"}');
        expect(redactMqttPayload('{"pin": 9999}')).toBe('{"pin": "***"}');
    });

    it('copes with whitespace and key order from a Jinja template', () => {
        const out = redactMqttPayload('{ "code" : "4321", "action": "DISARM" }');
        expect(out).not.toContain('4321');
        expect(out).toContain('DISARM');
    });

    it('redacts a code containing an escaped quote', () => {
        expect(redactMqttPayload('{"code":"12\\"34"}')).not.toContain('34');
    });

    it('leaves ordinary payloads alone', () => {
        for (const p of ['ON', 'OFF', '50,4s', 'ARM_AWAY', '{"action":"ARM_AWAY","code":""}']) {
            expect(redactMqttPayload(p)).toBe(p);
        }
    });

    it('passes through non-strings unchanged', () => {
        expect(redactMqttPayload('')).toBe('');
        expect(redactMqttPayload(undefined)).toBeUndefined();
        expect(redactMqttPayload(null)).toBeNull();
    });
});

describe('redactUrl', () => {
    it('hides userinfo in an mqtt URL', () => {
        expect(redactUrl('mqtt://alice:hunter2@broker.example:1883'))
            .toBe('mqtt://***:***@broker.example:1883');
    });

    it('hides userinfo in a scheme-less broker string', () => {
        expect(redactUrl('alice:hunter2@broker.example:1883'))
            .toBe('***:***@broker.example:1883');
    });

    it('hides token query values and leaves catalogue params', () => {
        expect(redactUrl('https://example.com/cgate.zip?token=abc&p_Doc_Ref=C-Gate'))
            .toBe('https://example.com/cgate.zip?token=***&p_Doc_Ref=C-Gate');
        expect(redactUrl('https://download.se.com/files?p_Doc_Ref=C-Gate_3_Linux_Package_V3.3.2'))
            .toBe('https://download.se.com/files?p_Doc_Ref=C-Gate_3_Linux_Package_V3.3.2');
    });

    it('leaves host:port broker strings unchanged', () => {
        expect(redactUrl('localhost:1883')).toBe('localhost:1883');
        expect(redactUrl('127.0.0.1:1883')).toBe('127.0.0.1:1883');
    });

    it('passes through non-strings unchanged', () => {
        expect(redactUrl('')).toBe('');
        expect(redactUrl(undefined)).toBeUndefined();
        expect(redactUrl(null)).toBeNull();
    });
});

// The single range check behind every C-Bus address that reaches C-Gate. It
// exists so the write topics that bypass CBusCommand (security panel,
// measurement data) apply the same bounds CBusCommand and CBusEvent already do.
describe('isCbusAddressComponentInRange', () => {
    it('accepts the whole valid network range, including both boundaries', () => {
        // Arrange / Act / Assert - 255 is reserved, hence a network max of 254.
        expect(isCbusAddressComponentInRange('0', CBUS_ADDRESS_MAX.network)).toBe(true);
        expect(isCbusAddressComponentInRange('254', CBUS_ADDRESS_MAX.network)).toBe(true);
        expect(isCbusAddressComponentInRange('255', CBUS_ADDRESS_MAX.network)).toBe(false);
    });

    it('accepts the whole valid single-byte range, including both boundaries', () => {
        expect(isCbusAddressComponentInRange('0', CBUS_ADDRESS_MAX.application)).toBe(true);
        expect(isCbusAddressComponentInRange('255', CBUS_ADDRESS_MAX.application)).toBe(true);
        expect(isCbusAddressComponentInRange('256', CBUS_ADDRESS_MAX.application)).toBe(false);
    });

    it('rejects values that are not a number at all', () => {
        // Empty is what an omitted topic segment looks like; the callers that
        // permit omission check for it themselves rather than relying on this.
        expect(isCbusAddressComponentInRange('', 255)).toBe(false);
        expect(isCbusAddressComponentInRange('abc', 255)).toBe(false);
        expect(isCbusAddressComponentInRange(null, 255)).toBe(false);
        expect(isCbusAddressComponentInRange(undefined, 255)).toBe(false);
    });

    it('rejects a negative component', () => {
        expect(isCbusAddressComponentInRange('-1', 255)).toBe(false);
    });
});

describe('describeCbusAddressRangeError', () => {
    it('returns null when every component is in range', () => {
        expect(describeCbusAddressRangeError({ network: '254', application: '208' })).toBeNull();
        expect(describeCbusAddressRangeError({
            network: '0', application: '228', device: '0', channel: '0'
        })).toBeNull();
    });

    it('names the offending component and its bound so the log says what to fix', () => {
        const message = describeCbusAddressRangeError({ network: '999', application: '208' });
        expect(message).toContain('network');
        expect(message).toContain('999');
        expect(message).toContain('0-254');
    });

    it('reports the first failure in the order the caller listed the components', () => {
        // Both are bad; the network is listed first, so that is what the user is
        // told about rather than an arbitrary one.
        const message = describeCbusAddressRangeError({ network: '999', application: '999' });
        expect(message).toContain('network');
        expect(message).not.toContain('application');
    });

    it('applies the correct per-component bound', () => {
        // 255 is a legal application but not a legal network - the table, not
        // the caller, is what knows the difference.
        expect(describeCbusAddressRangeError({ application: '255' })).toBeNull();
        expect(describeCbusAddressRangeError({ network: '255' })).toContain('0-254');
        expect(describeCbusAddressRangeError({ device: '256' })).toContain('device');
        expect(describeCbusAddressRangeError({ channel: '256' })).toContain('channel');
    });

    it('throws on a component the bounds table does not know', () => {
        // A silent skip here would be an unvalidated address reaching C-Gate,
        // which is the bug this helper exists to prevent.
        expect(() => describeCbusAddressRangeError({ ward: '1' })).toThrow(/Unknown C-Bus address component/);
    });
});
