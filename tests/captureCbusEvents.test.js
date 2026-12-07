'use strict';

const { redactCapturedLine } = require('../tools/capture-cbus-events');

describe('capture tool redaction', () => {
    it('hides the password from a LOGIN line echoed on the command port', () => {
        const line = 'LOGIN admin hunter2';

        expect(redactCapturedLine(line)).toBe('LOGIN admin ***');
    });

    it('matches LOGIN regardless of case', () => {
        expect(redactCapturedLine('login Admin Secret123')).toBe('login Admin ***');
    });

    it('hides the keypad digit from an emulate_keypad line', () => {
        const line = 'security emulate_keypad 12 7';

        expect(redactCapturedLine(line)).toBe('security emulate_keypad 12 ***');
    });

    it('leaves ordinary C-Bus event lines unchanged', () => {
        const line = '20260401-155917.864 730 //CB/254/56/5 new level=0 sourceunit=8';

        expect(redactCapturedLine(line)).toBe(line);
    });

    it('returns non-string and empty input unchanged', () => {
        expect(redactCapturedLine('')).toBe('');
        expect(redactCapturedLine(undefined)).toBeUndefined();
    });
});
