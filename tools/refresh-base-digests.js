#!/usr/bin/env node
'use strict';

/*
 * refresh-base-digests.js
 * -----------------------
 * Keeps the digests in homeassistant-addon/build.yaml current for the Home
 * Assistant base images. Dependabot refreshes the Dockerfile base, but it does
 * not read build.yaml, so these five pins would otherwise drift silently.
 *
 * For each build_from entry it asks the registry what digest the tag resolves
 * to today, and rewrites the @sha256 suffix. The tag is kept for humans.
 *
 * USAGE:
 *   node tools/refresh-base-digests.js            rewrite build.yaml in place
 *   node tools/refresh-base-digests.js --check    exit 1 if any digest is stale
 */

const fs = require('node:fs');
const path = require('node:path');

const REGISTRY = 'https://ghcr.io';
const DEFAULT_FILE = path.join(__dirname, '..', 'homeassistant-addon', 'build.yaml');

const MANIFEST_ACCEPT = [
    'application/vnd.oci.image.index.v1+json',
    'application/vnd.docker.distribution.manifest.list.v2+json',
    'application/vnd.oci.image.manifest.v1+json',
    'application/vnd.docker.distribution.manifest.v2+json'
].join(',');

const ENTRY_RE = /^(\s*)(\w+):\s*"ghcr\.io\/home-assistant\/([a-z0-9-]+-base):([^@"]+)@(sha256:[0-9a-f]{64})"\s*$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

/**
 * @param {string} text - Contents of build.yaml.
 * @returns {Array<{line: number, arch: string, image: string, tag: string, digest: string}>}
 */
function parseBuildFrom(text) {
    const entries = [];
    const lines = text.split('\n');
    let inBuildFrom = false;
    lines.forEach((raw, index) => {
        if (/^build_from:\s*$/.test(raw)) {
            inBuildFrom = true;
            return;
        }
        if (inBuildFrom && /^\S/.test(raw)) {
            inBuildFrom = false;
        }
        if (!inBuildFrom) return;
        const match = ENTRY_RE.exec(raw);
        if (!match) return;
        entries.push({ line: index, arch: match[2], image: match[3], tag: match[4], digest: match[5] });
    });
    return entries;
}

/**
 * Resolves the digest a tag points at right now, using the registry's
 * manifest HEAD. Anonymous pull tokens are enough for public base images.
 *
 * @param {string} image - Repository name, e.g. "amd64-base".
 * @param {string} tag - Tag, e.g. "3.21".
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<string>} sha256 digest.
 */
async function resolveDigest(image, tag, fetchImpl = fetch) {
    const tokenRes = await fetchImpl(
        `${REGISTRY}/token?scope=repository:home-assistant/${image}:pull&service=ghcr.io`
    );
    if (!tokenRes.ok) {
        throw new Error(`token request for ${image} failed: HTTP ${tokenRes.status}`);
    }
    const { token } = await tokenRes.json();

    const res = await fetchImpl(`${REGISTRY}/v2/home-assistant/${image}/manifests/${tag}`, {
        method: 'HEAD',
        headers: { Authorization: `Bearer ${token}`, Accept: MANIFEST_ACCEPT }
    });
    if (!res.ok) {
        throw new Error(`manifest ${image}:${tag} failed: HTTP ${res.status}`);
    }
    const digest = res.headers.get('docker-content-digest');
    if (!digest || !DIGEST_RE.test(digest)) {
        throw new Error(`manifest ${image}:${tag} returned no usable digest`);
    }
    return digest;
}

/**
 * @param {string} text - Contents of build.yaml.
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<{text: string, changes: Array<{arch: string, image: string, tag: string, from: string, to: string}>}>}
 */
async function refreshText(text, fetchImpl = fetch) {
    const lines = text.split('\n');
    const changes = [];
    for (const entry of parseBuildFrom(text)) {
        const latest = await resolveDigest(entry.image, entry.tag, fetchImpl);
        if (latest === entry.digest) continue;
        lines[entry.line] = lines[entry.line].replace(entry.digest, latest);
        changes.push({ arch: entry.arch, image: entry.image, tag: entry.tag, from: entry.digest, to: latest });
    }
    return { text: lines.join('\n'), changes };
}

async function main(argv) {
    const check = argv.includes('--check');
    const fileArg = argv.indexOf('--file');
    const file = fileArg !== -1 ? argv[fileArg + 1] : DEFAULT_FILE;

    const original = fs.readFileSync(file, 'utf8');
    const { text, changes } = await refreshText(original);

    if (changes.length === 0) {
        process.stdout.write('Base image digests are current.\n');
        return 0;
    }
    for (const c of changes) {
        process.stdout.write(`${c.arch} ${c.image}:${c.tag}\n  ${c.from}\n  -> ${c.to}\n`);
    }
    if (check) {
        process.stderr.write(
            `${changes.length} base image digest(s) are stale. Run: node tools/refresh-base-digests.js\n`
        );
        return 1;
    }
    fs.writeFileSync(file, text);
    process.stdout.write(`Updated ${changes.length} digest(s) in ${path.relative(process.cwd(), file)}.\n`);
    return 0;
}

module.exports = { parseBuildFrom, resolveDigest, refreshText };

if (require.main === module) {
    main(process.argv.slice(2))
        .then((code) => { process.exitCode = code; })
        .catch((err) => {
            process.stderr.write(`${err.message}\n`);
            process.exitCode = 2;
        });
}
