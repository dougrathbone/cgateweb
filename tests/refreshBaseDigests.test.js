'use strict';

const fs = require('fs');
const path = require('path');
const { parseBuildFrom, resolveDigest, refreshText } = require('../tools/refresh-base-digests');

const BUILD_YAML = fs.readFileSync(path.join(__dirname, '..', 'homeassistant-addon', 'build.yaml'), 'utf8');
const CURRENT = 'sha256:995fc8a44059b3bac015603f63b56b1bf935c2227c5176823d9bb76b45fc2249';
const NEWER = 'sha256:' + 'a'.repeat(64);

function fakeRegistry(digestsByImage) {
    return jest.fn(async (url, init) => {
        if (url.includes('/token?')) {
            return { ok: true, status: 200, json: async () => ({ token: 'tok' }) };
        }
        const image = /home-assistant\/([a-z0-9-]+)\/manifests/.exec(url)[1];
        const digest = digestsByImage[image];
        if (!digest) return { ok: false, status: 404, headers: new Map() };
        expect(init.method).toBe('HEAD');
        expect(init.headers.Authorization).toBe('Bearer tok');
        return { ok: true, status: 200, headers: new Map([['docker-content-digest', digest]]) };
    });
}

describe('refresh-base-digests', () => {
    it('parses the five Home Assistant base entries from build.yaml', () => {
        const entries = parseBuildFrom(BUILD_YAML);

        expect(entries.map((e) => e.arch).sort()).toEqual(['aarch64', 'amd64', 'armhf', 'armv7', 'i386']);
        expect(entries.every((e) => /^sha256:[0-9a-f]{64}$/.test(e.digest))).toBe(true);
        expect(entries.every((e) => e.tag === '3.21')).toBe(true);
    });

    it('ignores lines outside build_from', () => {
        const text = 'other:\n  amd64: "ghcr.io/home-assistant/amd64-base:3.21@sha256:' + 'b'.repeat(64) + '"\n';

        expect(parseBuildFrom(text)).toEqual([]);
    });

    it('leaves the file untouched when every digest is current', async () => {
        const digests = Object.fromEntries(parseBuildFrom(BUILD_YAML).map((e) => [e.image, e.digest]));

        const { text, changes } = await refreshText(BUILD_YAML, fakeRegistry(digests));

        expect(changes).toEqual([]);
        expect(text).toBe(BUILD_YAML);
    });

    it('rewrites only the entry whose digest moved and keeps the tag', async () => {
        const digests = {
            'aarch64-base': parseBuildFrom(BUILD_YAML).find((e) => e.arch === 'aarch64').digest,
            'amd64-base': NEWER,
            'armhf-base': parseBuildFrom(BUILD_YAML).find((e) => e.arch === 'armhf').digest,
            'armv7-base': parseBuildFrom(BUILD_YAML).find((e) => e.arch === 'armv7').digest,
            'i386-base': parseBuildFrom(BUILD_YAML).find((e) => e.arch === 'i386').digest,
        };

        const { text, changes } = await refreshText(BUILD_YAML, fakeRegistry(digests));

        expect(changes).toEqual([
            expect.objectContaining({ arch: 'amd64', image: 'amd64-base', tag: '3.21', from: CURRENT, to: NEWER }),
        ]);
        expect(text).toContain(`ghcr.io/home-assistant/amd64-base:3.21@${NEWER}"`);
        expect(text).not.toContain(CURRENT);
        expect(text.split('\n')).toHaveLength(BUILD_YAML.split('\n').length);
    });

    it('fails loudly when the registry will not answer for a tag', async () => {
        const fetchImpl = fakeRegistry({});

        await expect(resolveDigest('amd64-base', '3.99', fetchImpl)).rejects.toThrow(/HTTP 404/);
    });

    it('refuses a manifest response without a usable digest header', async () => {
        const fetchImpl = jest.fn(async (url) => {
            if (url.includes('/token?')) {
                return { ok: true, status: 200, json: async () => ({ token: 'tok' }) };
            }
            return { ok: true, status: 200, headers: new Map() };
        });

        await expect(resolveDigest('amd64-base', '3.21', fetchImpl)).rejects.toThrow(/no usable digest/);
    });
});
