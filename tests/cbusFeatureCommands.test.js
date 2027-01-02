'use strict';

const { buildClockRequestRefresh, buildClockDateCommand, buildClockTimeCommand } = require('../src/clockCommand');
const { buildTemperatureBroadcastCommand, celsiusToTemperatureBroadcastByte } = require('../src/temperatureCommand');
const { buildScenePlayCommand, buildSceneRecordCommand } = require('../src/sceneCommand');
const {
    buildEnableSetCommand,
    buildEnableLabelCommand,
    buildEnableRemoveCommand,
    encodeUtf8ToCgateHex
} = require('../src/enableCommand');

describe('clockCommand', () => {
    it('builds CLOCK REQUEST_REFRESH for the network clock app', () => {
        expect(buildClockRequestRefresh({ cbusname: 'HOME', network: 254 }))
            .toBe('clock request_refresh //HOME/254/223');
    });

    it('builds CLOCK DATE with an explicit MQTT date, not the C-Gate system keyword', () => {
        expect(buildClockDateCommand({ cbusname: 'HOME', network: 254, date: '2027-01-02' }))
            .toEqual({ ok: true, command: 'clock date //HOME/254/223 2027-01-02' });
    });

    it('builds CLOCK TIME with an explicit MQTT time and omits the daylight flag', () => {
        expect(buildClockTimeCommand({ cbusname: 'HOME', network: 254, time: '23:54:01' }))
            .toEqual({ ok: true, command: 'clock time //HOME/254/223 23:54:01' });
    });

    it('rejects a date or time C-Gate would not accept, including the system keyword', () => {
        expect(buildClockDateCommand({ cbusname: 'HOME', network: 254, date: 'system' }).ok).toBe(false);
        expect(buildClockDateCommand({ cbusname: 'HOME', network: 254, date: '2026-02-30' }).ok).toBe(false);
        expect(buildClockTimeCommand({ cbusname: 'HOME', network: 254, time: 'system' }).ok).toBe(false);
        expect(buildClockTimeCommand({ cbusname: 'HOME', network: 254, time: '24:00:00' }).ok).toBe(false);
    });
});

describe('temperatureCommand', () => {
    it('encodes 21.5 °C as raw 86', () => {
        expect(celsiusToTemperatureBroadcastByte(21.5)).toBe(86);
        expect(buildTemperatureBroadcastCommand({
            cbusname: 'HOME', network: 254, application: 25, group: 3, rawByte: 86
        })).toBe('TEMPERATURE BROADCAST //HOME/254/25/3 86');
    });

    it('rejects values outside 0–63.75 °C', () => {
        expect(celsiusToTemperatureBroadcastByte(-0.1)).toBeNull();
        expect(celsiusToTemperatureBroadcastByte(64)).toBeNull();
        expect(celsiusToTemperatureBroadcastByte(Number.NaN)).toBeNull();
    });
});

describe('sceneCommand', () => {
    it('builds play and record commands', () => {
        expect(buildScenePlayCommand({ set: 1, scene: 4 })).toBe('scene play 1 4');
        expect(buildSceneRecordCommand({ set: 1, scene: 4 })).toBe('scene record 1 4');
    });
});

describe('enableCommand', () => {
    const base = { cbusname: 'HOME', network: 254, application: 203, group: 7 };

    it('builds ENABLE SET with a native 0–255 byte', () => {
        expect(buildEnableSetCommand({ ...base, payload: '128' }))
            .toEqual({ ok: true, command: 'enable set //HOME/254/203/7 128' });
        expect(buildEnableSetCommand({ ...base, payload: 'ON' }))
            .toEqual({ ok: true, command: 'enable set //HOME/254/203/7 255' });
        expect(buildEnableSetCommand({ ...base, payload: 'off' }))
            .toEqual({ ok: true, command: 'enable set //HOME/254/203/7 0' });
    });

    it('rejects SET values outside 0–255', () => {
        expect(buildEnableSetCommand({ ...base, payload: '256' }).ok).toBe(false);
        expect(buildEnableSetCommand({ ...base, payload: '-1' }).ok).toBe(false);
        expect(buildEnableSetCommand({ ...base, payload: '1.5' }).ok).toBe(false);
        expect(buildEnableSetCommand({ ...base, payload: '' }).ok).toBe(false);
    });

    it('hex-encodes LABEL text and keeps group out of the object path', () => {
        expect(encodeUtf8ToCgateHex('Hello')).toBe('48 65 6C 6C 6F');
        expect(buildEnableLabelCommand({ ...base, payload: 'Hello' }))
            .toEqual({ ok: true, command: 'enable label //HOME/254/203 1 7 hex 48 65 6C 6C 6F' });
        expect(buildEnableLabelCommand({ ...base, payload: 'a#b' }).command)
            .toContain('hex 61 23 62');
    });

    it('clips LABEL to 32 characters and rejects empty labels', () => {
        const long = 'a'.repeat(33);
        const result = buildEnableLabelCommand({ ...base, payload: long });
        expect(result.ok).toBe(true);
        expect(result.command).toMatch(/hex (?:61 ){31}61$/);
        expect(buildEnableLabelCommand({ ...base, payload: '   ' }).ok).toBe(false);
    });

    it('builds ENABLE REMOVE only when the payload is ON', () => {
        expect(buildEnableRemoveCommand({ ...base, payload: 'ON' }))
            .toEqual({ ok: true, command: 'enable remove //HOME/254/203/7' });
        expect(buildEnableRemoveCommand({ ...base, payload: '' }).ok).toBe(false);
        expect(buildEnableRemoveCommand({ ...base, payload: 'OFF' }).ok).toBe(false);
    });
});
