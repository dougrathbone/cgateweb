const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { posixBashAvailable } = require('./helpers/posixBash');
const { BASHIO_STUB, BASHIO_STUB_WITH_LOGS } = require('./helpers/bashioStub');
const { addonBin, addonLib, addonInit } = require('./helpers/addonPaths');

// These tests source the Linux rootfs shell script via bash; only run where a
// POSIX bash is usable (Linux CI, macOS). Skipped on Windows (see helper).
const describeBash = posixBashAvailable() ? describe : describe.skip;

const SCRIPT = addonInit('cgate-install.sh');

// The shared serial-device helper the script sources (issue #28). Points at
// the repo copy so the test never depends on the add-on's real install path.
const SERIAL_DEVICE_LIB = addonLib('serial-device.sh');

// Same for the shared supervisor-wait helper the script's main flow sources.
const SUPERVISOR_WAIT_LIB = addonLib('supervisor-wait.sh');

const DEFAULT_DOWNLOAD_URL = 'https://download.se.com/files?p_Doc_Ref=C-Gate_3_Linux_Package_V3.3.2';
// sha256 of the zip the default URL serves, pinned in cgate-install.sh as
// CGATEWEB_DEFAULT_DOWNLOAD_SHA256. Duplicated here so a regression in the
// script's constant fails the unit tests.
const DEFAULT_DOWNLOAD_SHA256 = '8dfb6f9f6d65b4a0242df8a247259a99b781206bf0792167e063a99686617b26';
// sha256 of the payload nested inside that zip (cgate-3.3.2_1855.zip), pinned
// as CGATEWEB_DEFAULT_PAYLOAD_SHA256. Same duplication rationale: the two pins
// must keep describing one C-Gate build, and drift between them is silent.
const DEFAULT_PAYLOAD_SHA256 = 'b135a367f435b63ec0a08e5cde0b96735da23c8a48f3f48da7b47e118c057379';

// macOS has shasum but not coreutils sha256sum; the add-on image and CI have
// sha256sum. Shim it so the production script runs unmodified on dev machines.
const SHA256SUM_SHIM = `
            if ! command -v sha256sum >/dev/null 2>&1; then
                sha256sum() { shasum -a 256 "$@"; }
            fi
`;

function callHelper(helperName, configObject) {
    const env = {
        ...process.env,
        CGATEWEB_INSTALL_SOURCE_ONLY: '1',
        CGW_INSTALL_SCRIPT: SCRIPT,
        CGATEWEB_SERIAL_DEVICE_LIB: SERIAL_DEVICE_LIB
    };
    for (const [k, v] of Object.entries(configObject || {})) {
        env[`CGW_TEST_${k}`] = v;
    }
    // Pass the script path via the environment rather than interpolating it into
    // the bash -c command text, so the absolute path is never part of the
    // executed command string.
    const script = `
        set -u
        ${BASHIO_STUB}
        source "$CGW_INSTALL_SCRIPT"
        ${helperName}
    `;
    return execFileSync('bash', ['-c', script], { encoding: 'utf8', env });
}

// Run _cgateweb_apply_cgate_config against a temp config file and return its
// resulting contents. The config path and call args are passed via the
// environment so they are never interpolated into the executed command string.
function applyCgateConfig({ initialConfig, project, commandPort, allowFailure = false }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgate-install-'));
    const cfg = path.join(dir, 'C-GateConfig.txt');
    // initialConfig === null models a fresh install where C-Gate has not yet
    // generated its config file.
    if (initialConfig !== null) fs.writeFileSync(cfg, initialConfig);
    const env = {
        ...process.env,
        CGATEWEB_INSTALL_SOURCE_ONLY: '1',
        CGW_INSTALL_SCRIPT: SCRIPT,
        CGATEWEB_SERIAL_DEVICE_LIB: SERIAL_DEVICE_LIB,
        CGW_CFG_FILE: cfg,
        CGW_CFG_PROJECT: project,
        CGW_CFG_CMD_PORT: String(commandPort)
    };
    // event-port is intentionally not passed: the helper no longer sets it (#21).
    const script = `
        set -u
        ${BASHIO_STUB}
        source "$CGW_INSTALL_SCRIPT"
        _cgateweb_apply_cgate_config "$CGW_CFG_FILE" "$CGW_CFG_PROJECT" "$CGW_CFG_CMD_PORT"
    `;
    if (!allowFailure) {
        execFileSync('bash', ['-c', script], { encoding: 'utf8', env });
        const result = fs.readFileSync(cfg, 'utf8');
        fs.rmSync(dir, { recursive: true, force: true });
        return result;
    }
    const run = spawnSync('bash', ['-c', script], { encoding: 'utf8', env });
    const contents = fs.existsSync(cfg) ? fs.readFileSync(cfg, 'utf8') : null;
    fs.rmSync(dir, { recursive: true, force: true });
    return { status: run.status, contents };
}

// Run a helper that takes positional arguments. Args are passed through the
// environment (CGW_ARG_N) and referenced by variable inside the bash -c body,
// so absolute paths are never interpolated into the executed command string —
// matching the no-interpolation philosophy of callHelper/applyCgateConfig.
function runHelperWithArgs(helperName, args = [], configObject = {}) {
    const env = {
        ...process.env,
        CGATEWEB_INSTALL_SOURCE_ONLY: '1',
        CGW_INSTALL_SCRIPT: SCRIPT,
        CGATEWEB_SERIAL_DEVICE_LIB: SERIAL_DEVICE_LIB
    };
    for (const [k, v] of Object.entries(configObject)) {
        env[`CGW_TEST_${k}`] = v;
    }
    args.forEach((a, i) => { env[`CGW_ARG_${i}`] = a; });
    const argRefs = args.map((_, i) => `"$CGW_ARG_${i}"`).join(' ');
    const script = `
        set -u
        ${BASHIO_STUB}
        source "$CGW_INSTALL_SCRIPT"
        ${helperName} ${argRefs}
    `;
    return execFileSync('bash', ['-c', script], { encoding: 'utf8', env });
}

// The identity-aware resolver the serial check shells out to (issue #28).
// Installed at /usr/bin in the add-on image; the tests point the script at the
// repo copy through CGATEWEB_RESOLVE_SERIAL_JS.
const RESOLVER = addonBin('cgateweb-resolve-serial.js');

// Temp dirs handed out to serial tests, removed once the suite finishes.
const serialTmpDirs = [];
function makeSerialTmpDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgate-serial-'));
    serialTmpDirs.push(dir);
    return dir;
}
afterAll(() => {
    for (const dir of serialTmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// Run _cgateweb_check_serial_device with the given config and capture both
// the exit status and everything it logged. execFileSync throws on non-zero
// exit, so status/output are recovered from the thrown error.
//
// The resolver's two bookkeeping files are redirected into a per-call temp dir
// so no test ever reads or writes the real /run/cgateweb/serial-device or
// /data/serial-identity.json. `dir` reuses a caller-made temp dir (needed when
// the test also has to build a stub-binary dir inside it), extraEnv layers on
// top (PATH surgery), and bashCmd allows an absolute bash when PATH is
// stripped down.
function checkSerialDevice(configObject, { dir = null, extraEnv = {}, bashCmd = 'bash' } = {}) {
    const tmp = dir || makeSerialTmpDir();
    const deviceFile = path.join(tmp, 'serial-device');
    const env = {
        ...process.env,
        CGATEWEB_INSTALL_SOURCE_ONLY: '1',
        CGW_INSTALL_SCRIPT: SCRIPT,
        CGATEWEB_SERIAL_DEVICE_LIB: SERIAL_DEVICE_LIB,
        CGATEWEB_RESOLVE_SERIAL_JS: RESOLVER,
        CGATEWEB_SERIAL_DEVICE_FILE: deviceFile,
        CGATEWEB_SERIAL_IDENTITY_FILE: path.join(tmp, 'serial-identity.json')
    };
    for (const [k, v] of Object.entries(configObject || {})) {
        env[`CGW_TEST_${k}`] = v;
    }
    Object.assign(env, extraEnv);
    const script = `
        set -u
        ${BASHIO_STUB_WITH_LOGS}
        source "$CGW_INSTALL_SCRIPT"
        _cgateweb_check_serial_device
    `;
    try {
        const output = execFileSync(bashCmd, ['-c', script], { encoding: 'utf8', env });
        return { status: 0, output, deviceFile, dir: tmp };
    } catch (err) {
        return {
            status: err.status,
            output: `${err.stdout || ''}${err.stderr || ''}`,
            deviceFile,
            dir: tmp
        };
    }
}

// A bin dir containing only the listed system tools, for tests that strip PATH
// down to prove a "tool is missing" branch really fires.
function makeStubBinDir(tmp, tools) {
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    for (const tool of tools) {
        fs.symlinkSync(fs.realpathSync(`/bin/${tool}`), path.join(binDir, tool));
    }
    return binDir;
}

describeBash('cgate-install.sh helpers', () => {
    describe('_cgateweb_resolve_download_url', () => {
        test('falls back to default URL when cgate_download_url is unset', () => {
            const url = callHelper('_cgateweb_resolve_download_url', {});
            expect(url).toBe(DEFAULT_DOWNLOAD_URL);
        });

        test('uses configured URL when cgate_download_url is set', () => {
            const url = callHelper('_cgateweb_resolve_download_url', {
                cgate_download_url: 'https://example.com/cgate.zip'
            });
            expect(url).toBe('https://example.com/cgate.zip');
        });
    });

    describe('_cgateweb_resolve_download_sha256', () => {
        test('returns empty string when cgate_download_sha256 is unset and no URL context is given', () => {
            // Upload mode calls the helper without a URL: the user setting
            // only, never the pinned default-download checksum.
            const sha = callHelper('_cgateweb_resolve_download_sha256', {});
            expect(sha).toBe('');
        });

        test('returns configured checksum when cgate_download_sha256 is set', () => {
            const expected = 'a'.repeat(64);
            const sha = callHelper('_cgateweb_resolve_download_sha256', {
                cgate_download_sha256: expected
            });
            expect(sha).toBe(expected);
        });

        test('falls back to the pinned checksum for the built-in default URL', () => {
            const sha = runHelperWithArgs('_cgateweb_resolve_download_sha256', [DEFAULT_DOWNLOAD_URL]);
            expect(sha).toBe(DEFAULT_DOWNLOAD_SHA256);
        });

        test('user-configured checksum wins over the pin for the default URL', () => {
            // The explicit setting is the escape hatch if Clipsal re-releases
            // the zip and the pinned checksum goes stale.
            const expected = 'b'.repeat(64);
            const sha = runHelperWithArgs('_cgateweb_resolve_download_sha256', [DEFAULT_DOWNLOAD_URL], {
                cgate_download_sha256: expected
            });
            expect(sha).toBe(expected);
        });

        test('returns empty string for a custom URL with no configured checksum', () => {
            // Resolving to empty here is what makes
            // _cgateweb_custom_url_without_sha256 reject the install before
            // anything is downloaded.
            const sha = runHelperWithArgs('_cgateweb_resolve_download_sha256', ['https://example.com/cgate.zip']);
            expect(sha).toBe('');
        });
    });

    describe('_cgateweb_custom_url_without_sha256', () => {
        // A custom download URL is only installed when pinned to a checksum;
        // the built-in default URL is covered by the script's pinned checksum
        // instead, so it needs nothing from the user.
        test('returns 1 for a custom URL with no sha256', () => {
            const out = runHelperWithArgs('_cgateweb_custom_url_without_sha256', ['https://example.com/cgate.zip', '']);
            expect(out).toBe('1');
        });

        test('returns 0 for a custom URL with a sha256 set', () => {
            const out = runHelperWithArgs('_cgateweb_custom_url_without_sha256', ['https://example.com/cgate.zip', 'a'.repeat(64)]);
            expect(out).toBe('0');
        });

        test('returns 0 for the built-in default URL with no sha256', () => {
            const out = runHelperWithArgs('_cgateweb_custom_url_without_sha256', [DEFAULT_DOWNLOAD_URL, '']);
            expect(out).toBe('0');
        });
    });

    describe('_cgateweb_redact_url', () => {
        test('hides userinfo and token query values', () => {
            const out = runHelperWithArgs('_cgateweb_redact_url', [
                'https://user:pass@example.com/cgate.zip?token=abc&p_Doc_Ref=keep'
            ]);
            expect(out).toBe('https://***@example.com/cgate.zip?***');
        });

        test('leaves the built-in catalogue URL readable', () => {
            const out = runHelperWithArgs('_cgateweb_redact_url', [DEFAULT_DOWNLOAD_URL]);
            expect(out).toBe(DEFAULT_DOWNLOAD_URL);
        });
    });

    describe('_cgateweb_curl_failure_is_transient', () => {
        const isTransient = (curlExit, httpCode) => {
            try {
                runHelperWithArgs('_cgateweb_curl_failure_is_transient', [String(curlExit), httpCode]);
                return true;
            } catch {
                return false;
            }
        };

        test.each([
            [6, '000'], [7, '000'], [28, '000'], [35, '000'], [52, '000'], [56, '000'],
            [22, '500'], [22, '503'], [22, '408'], [22, '429']
        ])('retries curl exit %i with HTTP %s', (curlExit, httpCode) => {
            expect(isTransient(curlExit, httpCode)).toBe(true);
        });

        test.each([
            [22, '404'], [22, '403'], [22, '410'], [1, '000'], [3, '000']
        ])('does not retry curl exit %i with HTTP %s', (curlExit, httpCode) => {
            expect(isTransient(curlExit, httpCode)).toBe(false);
        });
    });

    describe('_cgateweb_installed_version', () => {
        function withBuildInfo(contents, callback) {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgate-build-info-'));
            try {
                fs.writeFileSync(path.join(dir, 'BuildInfo.txt'), contents);
                callback(dir);
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        }

        test('reads the version and build from C-Gate metadata', () => {
            withBuildInfo([
                'Schneider Electric C-Gate',
                'Version: 3.3.2',
                'Build:\t1855',
                'Date:\t20240524-0410'
            ].join('\r\n'), (dir) => {
                const out = runHelperWithArgs('_cgateweb_installed_version', [dir]);
                expect(out).toBe('3.3.2_1855');
            });
        });

        test('returns the version when older metadata has no build field', () => {
            withBuildInfo('Version: 2.11.12\n', (dir) => {
                const out = runHelperWithArgs('_cgateweb_installed_version', [dir]);
                expect(out).toBe('2.11.12');
            });
        });

        test('fails when BuildInfo.txt has no version', () => {
            withBuildInfo('Build: 2287\n', (dir) => {
                expect(() => runHelperWithArgs('_cgateweb_installed_version', [dir]))
                    .toThrow();
            });
        });

        test('repairs an unknown diagnostics marker from installed metadata', () => {
            withBuildInfo('Version: 3.7.1\nBuild: 2287\n', (dir) => {
                const marker = path.join(dir, '.version');
                fs.writeFileSync(marker, 'unknown\n');
                runHelperWithArgs('_cgateweb_record_installed_version', [dir]);
                expect(fs.readFileSync(marker, 'utf8')).toBe('3.7.1_2287\n');
            });
        });

        test('uses the archive version only when build metadata is unavailable', () => {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgate-build-info-'));
            try {
                runHelperWithArgs('_cgateweb_record_installed_version', [dir, '3.3.2_1855']);
                expect(fs.readFileSync(path.join(dir, '.version'), 'utf8')).toBe('3.3.2_1855\n');
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });
    });

    describe('_cgateweb_force_reinstall_requested', () => {
        test('returns 0 when cgate_force_reinstall is unset (default off)', () => {
            const out = callHelper('_cgateweb_force_reinstall_requested', {});
            expect(out).toBe('0');
        });

        test('returns 1 when cgate_force_reinstall is true', () => {
            const out = callHelper('_cgateweb_force_reinstall_requested', {
                cgate_force_reinstall: 'true'
            });
            expect(out).toBe('1');
        });

        test('returns 0 when cgate_force_reinstall is false', () => {
            const out = callHelper('_cgateweb_force_reinstall_requested', {
                cgate_force_reinstall: 'false'
            });
            expect(out).toBe('0');
        });
    });

    describe('_cgateweb_upload_zip_is_newer', () => {
        // Models upload-mode auto-upgrade: when the user drops a newer C-Gate zip
        // into /share/cgate, the installer must reinstall instead of keeping the
        // version frozen on the /data volume (issue #16 follow-up: stuck on 3.3.2).
        function makeShareAndMarker({ zipMtime, markerMtime }) {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgate-upgrade-'));
            const shareDir = path.join(dir, 'share');
            fs.mkdirSync(shareDir);
            const marker = path.join(dir, '.version');
            if (zipMtime !== null) {
                const zip = path.join(shareDir, 'cgate-3.7.1_2222.zip');
                fs.writeFileSync(zip, 'x');
                fs.utimesSync(zip, zipMtime, zipMtime);
            }
            if (markerMtime !== null) {
                fs.writeFileSync(marker, '3.3.2_1855\n');
                fs.utimesSync(marker, markerMtime, markerMtime);
            }
            return { dir, shareDir, marker };
        }

        test('returns 0 when no zip is present in the share dir', () => {
            const { dir, shareDir, marker } = makeShareAndMarker({ zipMtime: null, markerMtime: 1000 });
            try {
                const out = runHelperWithArgs('_cgateweb_upload_zip_is_newer', [shareDir, marker]);
                expect(out).toBe('0');
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });

        test('returns 1 when the uploaded zip is newer than the install marker', () => {
            const { dir, shareDir, marker } = makeShareAndMarker({ zipMtime: 5000, markerMtime: 1000 });
            try {
                const out = runHelperWithArgs('_cgateweb_upload_zip_is_newer', [shareDir, marker]);
                expect(out).toBe('1');
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });

        test('returns 0 when the uploaded zip is older than the install marker', () => {
            const { dir, shareDir, marker } = makeShareAndMarker({ zipMtime: 1000, markerMtime: 5000 });
            try {
                const out = runHelperWithArgs('_cgateweb_upload_zip_is_newer', [shareDir, marker]);
                expect(out).toBe('0');
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });

        test('returns 1 when a zip is present but no install marker exists', () => {
            const { dir, shareDir, marker } = makeShareAndMarker({ zipMtime: 1000, markerMtime: null });
            try {
                const out = runHelperWithArgs('_cgateweb_upload_zip_is_newer', [shareDir, marker]);
                expect(out).toBe('1');
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });

        test('treats the newest zip as the one that would be installed', () => {
            const { dir, shareDir, marker } = makeShareAndMarker({ zipMtime: 1000, markerMtime: 3000 });
            const newer = path.join(shareDir, 'cgate-older-name.zip');
            fs.writeFileSync(newer, 'y');
            fs.utimesSync(newer, 4000, 4000);
            try {
                // The original zip is older than the marker. An unordered find
                // could select it and skip the upgrade. The newer file must win.
                expect(runHelperWithArgs('_cgateweb_select_upload_zip', [shareDir])).toBe(newer);
                expect(runHelperWithArgs('_cgateweb_upload_zip_is_newer', [shareDir, marker])).toBe('1');
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });

        test('uses an uploaded zip when install source is unset', () => {
            const { dir, shareDir } = makeShareAndMarker({ zipMtime: 1000, markerMtime: null });
            try {
                expect(runHelperWithArgs('_cgateweb_resolve_install_source', [shareDir], {})).toBe('upload');
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });

        test('downloads when install source is unset and no zip is present', () => {
            const { dir, shareDir } = makeShareAndMarker({ zipMtime: null, markerMtime: null });
            try {
                expect(runHelperWithArgs('_cgateweb_resolve_install_source', [shareDir], {})).toBe('download');
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });

        test('keeps an explicit download even when a zip is present', () => {
            const { dir, shareDir } = makeShareAndMarker({ zipMtime: 1000, markerMtime: null });
            try {
                expect(runHelperWithArgs('_cgateweb_resolve_install_source', [shareDir], {
                    cgate_install_source: 'download'
                })).toBe('download');
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });

        test('breaks an equal mtime by name so the choice stays put', () => {
            const { dir, shareDir } = makeShareAndMarker({ zipMtime: 2000, markerMtime: null });
            const earlier = path.join(shareDir, 'a.zip');
            fs.writeFileSync(earlier, 'a');
            fs.utimesSync(earlier, 2000, 2000);
            const chosen = path.join(shareDir, 'cgate-3.7.1_2222.zip');
            try {
                expect(runHelperWithArgs('_cgateweb_select_upload_zip', [shareDir])).toBe(chosen);
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });
    });

    describe('_cgateweb_cgate_below_recommended', () => {
        test.each([
            ['3.3.2_1855', '1'],
            ['3.7.1', '1'],
            ['3.8.0', '0'],
            ['3.8.0_1', '0'],
            ['4.0', '0'],
            ['unknown', '0'],
            ['', '0']
        ])('%s -> %s', (version, expected) => {
            expect(runHelperWithArgs('_cgateweb_cgate_below_recommended', [version])).toBe(expected);
        });
    });

    describe('_cgateweb_mark_project_resync', () => {
        let dir;
        beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgw-resync-')); });
        afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
        const marker = () => path.join(dir, '.project-resync-pending');

        test('marks the project for reload when the version changed', () => {
            runHelperWithArgs('_cgateweb_mark_project_resync', [dir, '3.3.2_1855', '3.8.0_2348']);
            expect(fs.readFileSync(marker(), 'utf8').trim()).toBe('3.3.2_1855');
        });

        test.each([
            ['same version', '3.3.2_1855', '3.3.2_1855'],
            ['fresh install', '', '3.8.0_2348'],
            ['new version unknown', '3.3.2_1855', '']
        ])('does not mark on %s', (_label, previous, current) => {
            runHelperWithArgs('_cgateweb_mark_project_resync', [dir, previous, current]);
            expect(fs.existsSync(marker())).toBe(false);
        });

        test('does not mark on a downgrade, so C-Gate keeps its own project copy (#202)', () => {
            runHelperWithArgs('_cgateweb_mark_project_resync', [dir, '3.7.1_2287', '3.3.2_1855']);
            expect(fs.existsSync(marker())).toBe(false);
        });
    });

    describe('_cgateweb_version_compare', () => {
        test.each([
            ['3.3.2_1855', '3.7.1_2287', '-1'],
            ['3.7.1_2287', '3.3.2_1855', '1'],
            ['3.8.0', '3.7.1_2287', '1'],
            ['3.10.0', '3.9.9', '1'],
            ['2.11.12', '3.3.2', '-1'],
            ['3.7.1_2287', '3.7.1', '0'],
            ['3.7.1_2287', '3.7.1_2290', '-1'],
            ['3.7', '3.7.0', '0']
        ])('%s vs %s -> %s', (a, b, expected) => {
            expect(runHelperWithArgs('_cgateweb_version_compare', [a, b])).toBe(expected);
        });

        test.each([['unknown', '3.3.2'], ['', '3.3.2'], ['3.3.2', 'cgate-latest']])(
            'fails without output for %j vs %j', (a, b) => {
                expect(() => runHelperWithArgs('_cgateweb_version_compare', [a, b])).toThrow();
            });
    });

    describe('_cgateweb_is_downgrade', () => {
        test.each([
            ['3.7.1_2287', '3.3.2_1855', '1'],
            ['3.3.2_1855', '3.7.1_2287', '0'],
            ['3.7.1_2287', '3.7.1_2287', '0'],
            ['', '3.3.2_1855', '0'],
            ['3.7.1_2287', '', '0']
        ])('installed %j, incoming %j -> %s', (installed, incoming, expected) => {
            expect(runHelperWithArgs('_cgateweb_is_downgrade', [installed, incoming])).toBe(expected);
        });
    });

    describe('_cgateweb_downgrade_allowed', () => {
        test.each([
            ['upload', '1', '1'],
            ['upload', '0', '0'],
            ['download', '1', '0'],
            ['download', '0', '0']
        ])('source %s, forced %s -> %s', (source, forced, expected) => {
            expect(runHelperWithArgs('_cgateweb_downgrade_allowed', [source, forced])).toBe(expected);
        });
    });

    describe('_cgateweb_apply_cgate_config', () => {
        const BASE_CONFIG = [
            '#### project.default:',
            'project.default=',
            'project.default.dir=Projects/',
            '#### project.start:',
            'project.start=',
            ''
        ].join('\n');

        test('sets project.default to the configured project', () => {
            const out = applyCgateConfig({
                initialConfig: BASE_CONFIG, project: 'HOME', commandPort: 20023, eventPort: 20025
            });
            expect(out).toMatch(/^project\.default=HOME$/m);
        });

        test('sets project.start so C-Gate auto-loads the project on boot', () => {
            const out = applyCgateConfig({
                initialConfig: BASE_CONFIG, project: 'HOME', commandPort: 20023, eventPort: 20025
            });
            // project.default alone does not load a project; project.start is what
            // makes managed C-Gate start it at boot. This is the issue #16 fix.
            expect(out).toMatch(/^project\.start=HOME$/m);
        });

        test('does not disturb project.default.dir when setting project.default', () => {
            const out = applyCgateConfig({
                initialConfig: BASE_CONFIG, project: 'HOME', commandPort: 20023, eventPort: 20025
            });
            expect(out).toMatch(/^project\.default\.dir=Projects\/$/m);
        });

        test('appends command-port but does not write event-port (#21)', () => {
            // Managed C-Gate must keep event-port at its default (20024) so the
            // load-change/status stream stays on 20025 where cgateweb reads it.
            // Writing event-port=20025 collided with the load-change-port and
            // broke light status updates (#21).
            const out = applyCgateConfig({
                initialConfig: BASE_CONFIG, project: 'HOME', commandPort: 21000, eventPort: 21001
            });
            expect(out).toMatch(/^command-port=21000$/m);
            expect(out).not.toMatch(/^event-port=/m);
        });

        test('updates command-port in place and strips any event-port (#21 self-heal)', () => {
            // A previously broken install persisted event-port=20025; applying
            // config must remove it so C-Gate falls back to its default
            // event-port (20024) and the status stream returns to 20025.
            const cfg = BASE_CONFIG + 'command-port=20023\nevent-port=20025\n';
            const out = applyCgateConfig({
                initialConfig: cfg, project: 'HOME', commandPort: 30000, eventPort: 30001
            });
            expect(out).toMatch(/^command-port=30000$/m);
            expect(out).not.toMatch(/^event-port=/m);
            // No duplicate lines left behind.
            expect(out.match(/^command-port=/gm)).toHaveLength(1);
        });

        test('strips legacy invalid CommandInterface.port / EventInterface.port keys', () => {
            const cfg = BASE_CONFIG + 'CommandInterface.port=20023\nEventInterface.port=20025\n';
            const out = applyCgateConfig({
                initialConfig: cfg, project: 'HOME', commandPort: 20023, eventPort: 20025
            });
            expect(out).not.toMatch(/CommandInterface\.port=/);
            expect(out).not.toMatch(/EventInterface\.port=/);
        });

        test('seeds a config with project.start when none exists yet (fresh install)', () => {
            // C-Gate generates C-GateConfig.txt only on its first start, which is
            // after cont-init runs — so on a fresh install there is no file to
            // edit. The helper must create one carrying our project settings so
            // C-Gate auto-loads the project on its very first start (issue #16).
            const out = applyCgateConfig({
                initialConfig: null, project: 'HOME', commandPort: 20023, eventPort: 20025
            });
            expect(out).toMatch(/^project\.start=HOME$/m);
            expect(out).toMatch(/^project\.default=HOME$/m);
            expect(out).toMatch(/^project\.default\.dir=Projects\/$/m);
            expect(out).toMatch(/^command-port=20023$/m);
            expect(out).not.toMatch(/^event-port=/m);
        });

        test('is idempotent across repeated runs (no duplicate keys)', () => {
            const once = applyCgateConfig({
                initialConfig: BASE_CONFIG, project: 'HOME', commandPort: 20023, eventPort: 20025
            });
            const twice = applyCgateConfig({
                initialConfig: once, project: 'HOME', commandPort: 20023, eventPort: 20025
            });
            expect(twice.match(/^project\.start=/gm)).toHaveLength(1);
            expect(twice.match(/^project\.default=/gm)).toHaveLength(1);
        });

        test('enables rotated C-Gate event-file logging with bounded retention (#81)', () => {
            const out = applyCgateConfig({
                initialConfig: BASE_CONFIG, project: 'HOME', commandPort: 20023, eventPort: 20025
            });
            expect(out).toMatch(/^event-file\.split=yes$/m);
            expect(out).toMatch(/^event-file\.split-size=5000000$/m);
            expect(out).toMatch(/^event-file\.split-count=50$/m);
        });

        test('accepts a 32-character project name of letters, digits and underscores', () => {
            const project = 'My_Project_2026_' + 'A'.repeat(16);
            const out = applyCgateConfig({ initialConfig: BASE_CONFIG, project, commandPort: 20023 });
            expect(out).toMatch(new RegExp(`^project\\.start=${project}$`, 'm'));
        });

        test.each([
            ['a sed delimiter', 'HOME|x'],
            ['an embedded newline', 'HOME\nproject.start=OTHER'],
            ['a space', 'MY HOME'],
            ['an ampersand', 'HOME&'],
            ['an empty name', ''],
            ['33 characters', 'A'.repeat(33)]
        ])('refuses a project name with %s and leaves the config untouched', (_label, project) => {
            const result = applyCgateConfig({
                initialConfig: BASE_CONFIG, project, commandPort: 20023, allowFailure: true
            });
            expect(result.status).not.toBe(0);
            expect(result.contents).toBe(BASE_CONFIG);
        });
    });

    describe('_cgateweb_prune_cgate_logs', () => {
        function runPruneLogs({ files, maxBytes = 1000, maxAgeDays = 7, now = Date.now() }) {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgate-prune-'));
            const cgateDir = path.join(dir, 'cgate');
            const procRoot = path.join(dir, 'proc');
            fs.mkdirSync(path.join(cgateDir, 'logs'), { recursive: true });
            fs.mkdirSync(procRoot, { recursive: true });
            for (const spec of files) {
                const rel = spec.path || spec;
                const full = path.join(cgateDir, rel);
                fs.mkdirSync(path.dirname(full), { recursive: true });
                const content = 'x'.repeat(spec.size || 1);
                fs.writeFileSync(full, content);
                const ageDays = spec.ageDays ?? 0;
                const mtime = new Date(now - ageDays * 24 * 60 * 60 * 1000);
                fs.utimesSync(full, mtime, mtime);
            }
            const env = {
                ...process.env,
                CGATEWEB_INSTALL_SOURCE_ONLY: '1',
                CGW_INSTALL_SCRIPT: SCRIPT,
                CGATEWEB_SERIAL_DEVICE_LIB: SERIAL_DEVICE_LIB,
                CGATEWEB_PROC_ROOT: procRoot,
                CGW_ARG_0: cgateDir,
                CGW_ARG_1: String(maxBytes),
                CGW_ARG_2: String(maxAgeDays)
            };
            const script = `
                set -u
                ${BASHIO_STUB_WITH_LOGS}
                source "$CGW_INSTALL_SCRIPT"
                _cgateweb_prune_cgate_logs "$CGW_ARG_0" "$CGW_ARG_1" "$CGW_ARG_2"
            `;
            const output = execFileSync('bash', ['-c', script], { encoding: 'utf8', env });
            const remaining = [];
            const walk = (base) => {
                if (!fs.existsSync(base)) return;
                for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
                    const full = path.join(base, entry.name);
                    if (entry.isDirectory()) walk(full);
                    else remaining.push(path.relative(cgateDir, full));
                }
            };
            walk(cgateDir);
            fs.rmSync(dir, { recursive: true, force: true });
            return { output, remaining };
        }

        test('removes log files older than the age limit', () => {
            const r = runPruneLogs({
                files: [
                    { path: 'logs/old.log', ageDays: 10, size: 100 },
                    { path: 'logs/recent.log', ageDays: 1, size: 100 }
                ],
                maxBytes: 100000,
                maxAgeDays: 7
            });
            expect(r.remaining).toEqual(['logs/recent.log']);
            expect(r.output).toMatch(/Pruned C-Gate log files/);
        });

        test('removes oldest files when total size exceeds the cap', () => {
            const r = runPruneLogs({
                files: [
                    { path: 'logs/a.log', ageDays: 3, size: 300 },
                    { path: 'logs/b.log', ageDays: 2, size: 300 },
                    { path: 'logs/c.log', ageDays: 1, size: 300 }
                ],
                maxBytes: 700,
                maxAgeDays: 30
            });
            expect(r.remaining.sort()).toEqual(['logs/b.log', 'logs/c.log']);
        });

        test('prunes rotated event-file segments but keeps the active event.log', () => {
            const r = runPruneLogs({
                files: [
                    { path: 'event.log', ageDays: 30, size: 400 },
                    { path: 'event.11.log', ageDays: 30, size: 400 }
                ],
                maxBytes: 100,
                maxAgeDays: 30
            });
            expect(r.remaining).toEqual(['event.log']);
        });

        test('does not unlink a log file that a process has open', () => {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgate-prune-open-'));
            const cgateDir = path.join(dir, 'cgate');
            const procRoot = path.join(dir, 'proc');
            const logFile = path.join(cgateDir, 'logs', 'active.log');
            const closedLogFile = path.join(cgateDir, 'logs', 'closed.log');
            fs.mkdirSync(path.dirname(logFile), { recursive: true });
            fs.mkdirSync(path.join(procRoot, '123', 'fd'), { recursive: true });
            fs.writeFileSync(logFile, 'x'.repeat(5000));
            fs.writeFileSync(closedLogFile, 'x'.repeat(5000));
            fs.symlinkSync(logFile, path.join(procRoot, '123', 'fd', '4'));

            const env = {
                ...process.env,
                CGATEWEB_INSTALL_SOURCE_ONLY: '1',
                CGW_INSTALL_SCRIPT: SCRIPT,
                CGATEWEB_SERIAL_DEVICE_LIB: SERIAL_DEVICE_LIB,
                CGATEWEB_PROC_ROOT: procRoot,
                CGW_ARG_0: cgateDir
            };
            const script = `
                set -u
                ${BASHIO_STUB_WITH_LOGS}
                source "$CGW_INSTALL_SCRIPT"
                _cgateweb_prune_cgate_logs "$CGW_ARG_0" 100 0
            `;
            execFileSync('bash', ['-c', script], { encoding: 'utf8', env });
            expect(fs.existsSync(logFile)).toBe(true);
            expect(fs.existsSync(closedLogFile)).toBe(false);
            fs.rmSync(dir, { recursive: true, force: true });
        });

        test('does not touch project databases or config', () => {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgate-prune-safe-'));
            const cgateDir = path.join(dir, 'cgate');
            const procRoot = path.join(dir, 'proc');
            fs.mkdirSync(procRoot, { recursive: true });
            fs.mkdirSync(path.join(cgateDir, 'Projects', 'HOME'), { recursive: true });
            fs.mkdirSync(path.join(cgateDir, 'config'), { recursive: true });
            fs.writeFileSync(path.join(cgateDir, 'Projects', 'HOME', 'HOME.db'), 'db');
            fs.writeFileSync(path.join(cgateDir, 'config', 'C-GateConfig.txt'), 'x');
            fs.mkdirSync(path.join(cgateDir, 'logs'), { recursive: true });
            fs.writeFileSync(path.join(cgateDir, 'logs', 'big.log'), 'x'.repeat(5000));
            const env = {
                ...process.env,
                CGATEWEB_INSTALL_SOURCE_ONLY: '1',
                CGW_INSTALL_SCRIPT: SCRIPT,
                CGATEWEB_SERIAL_DEVICE_LIB: SERIAL_DEVICE_LIB,
                CGATEWEB_PROC_ROOT: procRoot,
                CGW_ARG_0: cgateDir,
                CGW_ARG_1: '100',
                CGW_ARG_2: '7'
            };
            const script = `
                set -u
                ${BASHIO_STUB_WITH_LOGS}
                source "$CGW_INSTALL_SCRIPT"
                _cgateweb_prune_cgate_logs "$CGW_ARG_0" "$CGW_ARG_1" "$CGW_ARG_2"
            `;
            execFileSync('bash', ['-c', script], { encoding: 'utf8', env });
            expect(fs.existsSync(path.join(cgateDir, 'Projects', 'HOME', 'HOME.db'))).toBe(true);
            expect(fs.existsSync(path.join(cgateDir, 'config', 'C-GateConfig.txt'))).toBe(true);
            fs.rmSync(dir, { recursive: true, force: true });
        });
    });

    describe('_cgateweb_check_serial_device (USB-serial PCI, #28)', () => {
        // The helper signals failure with `return 1`; sourced and invoked as
        // the last command of the bash process, that return code becomes the
        // process exit code, which checkSerialDevice captures.
        test('is a silent no-op when cgate_serial_device is unset', () => {
            const r = checkSerialDevice({});
            expect(r.status).toBe(0);
            expect(r.output).not.toMatch(/ALPHA/);
        });

        test('is a silent no-op when cgate_serial_device is empty', () => {
            const r = checkSerialDevice({ cgate_serial_device: '' });
            expect(r.status).toBe(0);
            expect(r.output).not.toMatch(/ALPHA/);
        });

        test('fails when the value does not start with /dev/', () => {
            const r = checkSerialDevice({ cgate_serial_device: 'ttyUSB0', cgate_mode: 'managed' });
            expect(r.status).toBe(1);
            expect(r.output).toMatch(/must be a device path starting with \/dev\//);
        });

        test('fails when the /dev/ path does not exist', () => {
            const r = checkSerialDevice({
                cgate_serial_device: '/dev/cgw-no-such-serial-device', cgate_mode: 'managed'
            });
            expect(r.status).toBe(1);
            expect(r.output).toMatch(/Serial device not found/);
        });

        test('succeeds and logs the beta banner for an existing device', () => {
            // /dev/null: exists, is a character device, and starts with /dev/
            // on every POSIX host these bash tests run on. (A regular temp
            // file cannot stand in here: it lives outside /dev/ and would
            // trip the prefix check tested above.)
            const r = checkSerialDevice({ cgate_serial_device: '/dev/null', cgate_mode: 'managed' });
            expect(r.status).toBe(0);
            expect(r.output).toMatch(/USB-serial PC Interface support \(beta\)/);
        });

        test('warns but does not fail when the path is not a character device', () => {
            // /dev/. resolves to the /dev directory on every POSIX host: it
            // exists and matches the /dev/ prefix but is not a character
            // device — the exotic-setup branch must be warn-only.
            const r = checkSerialDevice({ cgate_serial_device: '/dev/.', cgate_mode: 'managed' });
            expect(r.status).toBe(0);
            expect(r.output).toMatch(/not a character device/);
        });

        test('warns but does not fail in remote mode (local device is meaningless)', () => {
            const r = checkSerialDevice({ cgate_serial_device: '/dev/null', cgate_mode: 'remote' });
            expect(r.status).toBe(0);
            expect(r.output).toMatch(/only takes effect in managed mode/);
        });

        test('logs an inventory of detected serial devices when the option is set', () => {
            // The inventory runs on every configured boot — both branches
            // (devices listed vs. none found) prove it fired.
            const r = checkSerialDevice({ cgate_serial_device: '/dev/null', cgate_mode: 'managed' });
            expect(r.status).toBe(0);
            expect(r.output).toMatch(
                /Detected serial devices on this host|No \/dev\/ttyUSB\* or \/dev\/ttyACM\* devices found/
            );
        });

        test('logs the device inventory even when the configured device is missing', () => {
            // A user who picked the wrong path needs the inventory most —
            // it must appear before the hard failure, not be skipped by it.
            const r = checkSerialDevice({
                cgate_serial_device: '/dev/cgw-no-such-serial-device', cgate_mode: 'managed'
            });
            expect(r.status).toBe(1);
            expect(r.output).toMatch(/Serial device not found/);
            expect(r.output).toMatch(
                /Detected serial devices on this host|No \/dev\/ttyUSB\* or \/dev\/ttyACM\* devices found/
            );
        });

        test('logs ls -l details and the resolved target of the selected device', () => {
            // readlink -f resolution is what lets a /dev/serial/by-id/ path
            // show its real ttyUSB*/ttyACM* target in the log. /dev/null is
            // not a symlink, so it resolves to itself on every POSIX host.
            const r = checkSerialDevice({ cgate_serial_device: '/dev/null', cgate_mode: 'managed' });
            expect(r.status).toBe(0);
            expect(r.output).toMatch(/Selected device: .*\/dev\/null/);
            expect(r.output).toMatch(/resolves to \/dev\/null/);
        });
    });

    describe('_cgateweb_check_serial_device resolver wiring (#28)', () => {
        // A stand-in resolver that answers the way the real one does after a
        // replug: the chosen path on stdout, diagnostics on stderr. stdout is
        // written FIRST so a caller that merged the two streams and took the
        // last line would pick the message instead of the path.
        const NODE_STUB_RECOVERED = `#!/usr/bin/env bash
printf '/dev/ttyUSB7\\n'
printf 'WARN: Recovered: the previously-used device is now at /dev/ttyUSB7\\n' >&2
printf 'INFO: Update cgate_serial_device to /dev/serial/by-id/usb-x so this survives future replugs\\n' >&2
exit 0
`;
        // A resolver that resolved a device but could not publish it (exit 2).
        // Only the exit-status mapping is stubbed here; that the real resolver
        // exits 2 in this situation is proven end-to-end in
        // cgateResolveSerial.test.js ("fails naming the write when a recovered
        // path cannot be published").
        const NODE_STUB_PUBLISH_FAILED = `#!/usr/bin/env bash
printf 'WARN: Could not write /run/cgateweb/serial-device: EROFS\\n' >&2
printf 'WARN: The device was recovered at /dev/ttyUSB7, but that could not be shared\\n' >&2
exit 2
`;

        function withNodeStub(body) {
            const dir = makeSerialTmpDir();
            const binDir = path.join(dir, 'bin');
            fs.mkdirSync(binDir, { recursive: true });
            fs.writeFileSync(path.join(binDir, 'node'), body, { mode: 0o755 });
            return { dir, binDir };
        }

        test('publishes the resolved path so the later boot scripts agree on it', () => {
            const r = checkSerialDevice({ cgate_serial_device: '/dev/null', cgate_mode: 'managed' });
            expect(r.status).toBe(0);
            expect(fs.readFileSync(r.deviceFile, 'utf8')).toBe('/dev/null');
        });

        test('surfaces the resolver messages through the add-on log', () => {
            // /dev/null has no /dev/serial/by-id link and no sysfs USB parent
            // on any host these tests run on, so the real resolver reports
            // that identity-based recovery will not be possible.
            const r = checkSerialDevice({ cgate_serial_device: '/dev/null', cgate_mode: 'managed' });
            expect(r.status).toBe(0);
            expect(r.output).toMatch(/WARNING: No stable identity found for \/dev\/null/);
        });

        test('adopts the path the resolver printed, not the configured one', () => {
            const { dir, binDir } = withNodeStub(NODE_STUB_RECOVERED);
            const r = checkSerialDevice(
                { cgate_serial_device: '/dev/ttyUSB0', cgate_mode: 'managed' },
                { dir, extraEnv: { PATH: `${binDir}${path.delimiter}${process.env.PATH}` } }
            );
            expect(r.status).toBe(0);
            expect(fs.readFileSync(r.deviceFile, 'utf8')).toBe('/dev/ttyUSB7');
            expect(r.output).toMatch(/WARNING: Recovered: .*\/dev\/ttyUSB7/);
        });

        test('logs the configured and resolved paths as separate facts after a recovery', () => {
            // "/dev/ttyUSB0 resolves to /dev/ttyUSB7" reads as a symlink
            // relationship that does not exist; the readlink target belongs to
            // the resolved path alone.
            const { dir, binDir } = withNodeStub(NODE_STUB_RECOVERED);
            const r = checkSerialDevice(
                { cgate_serial_device: '/dev/ttyUSB0', cgate_mode: 'managed' },
                { dir, extraEnv: { PATH: `${binDir}${path.delimiter}${process.env.PATH}` } }
            );
            expect(r.status).toBe(0);
            expect(r.output).toMatch(
                /Resolved to a different device: \/dev\/ttyUSB7 \(the configured \/dev\/ttyUSB0 renumbered\)/
            );
            expect(r.output).not.toMatch(/Serial device \/dev\/ttyUSB0 resolves to/);
        });

        test('logs resolver advice as info rather than as a warning', () => {
            // All resolver stderr used to become a warning, including "here is
            // a nicer path you could configure" — noise that teaches users to
            // ignore the warnings that matter.
            const { dir, binDir } = withNodeStub(NODE_STUB_RECOVERED);
            const r = checkSerialDevice(
                { cgate_serial_device: '/dev/ttyUSB0', cgate_mode: 'managed' },
                { dir, extraEnv: { PATH: `${binDir}${path.delimiter}${process.env.PATH}` } }
            );
            expect(r.status).toBe(0);
            expect(r.output).toMatch(/INFO: Update cgate_serial_device to/);
            expect(r.output).not.toMatch(/WARNING: Update cgate_serial_device to/);
        });

        test('replays a final resolver line that has no trailing newline', () => {
            const { dir, binDir } = withNodeStub(`#!/usr/bin/env bash
printf '/dev/null\\n'
printf 'WARN: truncated last line' >&2
exit 0
`);
            const r = checkSerialDevice(
                { cgate_serial_device: '/dev/null', cgate_mode: 'managed' },
                { dir, extraEnv: { PATH: `${binDir}${path.delimiter}${process.env.PATH}` } }
            );
            expect(r.status).toBe(0);
            expect(r.output).toMatch(/WARNING: truncated last line/);
        });

        test('fails when the resolver cannot resolve the device', () => {
            const r = checkSerialDevice({
                cgate_serial_device: '/dev/cgw-no-such-serial-device', cgate_mode: 'managed'
            });
            expect(r.status).toBe(1);
            // The resolver's own diagnosis, plus the script's guidance.
            expect(r.output).toMatch(/No previously-recorded device identity/);
            expect(r.output).toMatch(/ERROR: Serial device not found/);
            expect(fs.existsSync(r.deviceFile)).toBe(false);
        });

        test('leaves the device file untouched when cgate_serial_device is unset', () => {
            const r = checkSerialDevice({ cgate_mode: 'managed' });
            expect(r.status).toBe(0);
            expect(fs.existsSync(r.deviceFile)).toBe(false);
        });

        test('falls back to a plain existence check when node is unavailable', () => {
            // PATH is cut down to the handful of externals the fallback path
            // uses, so `command -v node` fails the way it would in an image
            // without node rather than being faked.
            const dir = makeSerialTmpDir();
            const binDir = makeStubBinDir(dir, ['ls', 'mkdir', 'rm']);
            const r = checkSerialDevice(
                { cgate_serial_device: '/dev/null', cgate_mode: 'managed' },
                { dir, extraEnv: { PATH: binDir }, bashCmd: '/bin/bash' }
            );
            expect(r.status).toBe(0);
            expect(r.output).toMatch(/WARNING: node is unavailable/);
            expect(fs.readFileSync(r.deviceFile, 'utf8')).toBe('/dev/null');
        });

        test('still fails on a missing device when node is unavailable', () => {
            const dir = makeSerialTmpDir();
            const binDir = makeStubBinDir(dir, ['ls', 'mkdir', 'rm']);
            const r = checkSerialDevice(
                { cgate_serial_device: '/dev/cgw-no-such-serial-device', cgate_mode: 'managed' },
                { dir, extraEnv: { PATH: binDir }, bashCmd: '/bin/bash' }
            );
            expect(r.status).toBe(1);
            expect(r.output).toMatch(/ERROR: Serial device not found/);
            expect(fs.existsSync(r.deviceFile)).toBe(false);
        });

        test('warns and continues when the resolved path cannot be recorded', () => {
            // Device file inside a path whose parent is a regular file: neither
            // the real resolver nor this script can publish there. Startup must
            // not fail — the configured path was not changed, so the consumers'
            // fallback to cgate_serial_device lands on the same device. This
            // runs the REAL resolver: the previous version of this test used a
            // stub that never wrote the file, hiding the fact that the resolver
            // used to hard-exit on exactly this condition.
            const dir = makeSerialTmpDir();
            const blocker = path.join(dir, 'blocker');
            fs.writeFileSync(blocker, '');
            const r = checkSerialDevice(
                { cgate_serial_device: '/dev/null', cgate_mode: 'managed' },
                {
                    dir,
                    extraEnv: { CGATEWEB_SERIAL_DEVICE_FILE: path.join(blocker, 'serial-device') }
                }
            );
            expect(r.status).toBe(0);
            // The resolver's own non-fatal verdict, then the script's.
            expect(r.output).toMatch(/WARNING: Could not write .*serial-device/);
            expect(r.output).toMatch(/WARNING: Could not record the resolved serial device/);
        });

        test('blames a broken image, not the device, when the resolver script is absent', () => {
            // node exits 1 for a missing script, and the exit-code contract
            // reads 1 as "the configured device is not present" — so a
            // packaging slip used to send users hunting for a device that was
            // plugged in the whole time.
            const r = checkSerialDevice(
                { cgate_serial_device: '/dev/null', cgate_mode: 'managed' },
                { extraEnv: { CGATEWEB_RESOLVE_SERIAL_JS: '/nonexistent/cgateweb-resolve-serial.js' } }
            );
            expect(r.status).toBe(1);
            expect(r.output).toMatch(/ERROR: The serial device resolver is missing or unreadable/);
            expect(r.output).toMatch(/broken add-on image, not a missing device/);
            expect(r.output).not.toMatch(/Serial device not found/);
        });

        test('reports a resolver failure other than a missing device accurately', () => {
            // Exit 2 means the resolver found the device but could not agree on
            // it with the later boot steps. Reporting that as "Serial device
            // not found" sent users hunting for hardware that was plugged in.
            const { dir, binDir } = withNodeStub(NODE_STUB_PUBLISH_FAILED);
            const r = checkSerialDevice(
                { cgate_serial_device: '/dev/ttyUSB0', cgate_mode: 'managed' },
                { dir, extraEnv: { PATH: `${binDir}${path.delimiter}${process.env.PATH}` } }
            );
            expect(r.status).toBe(1);
            expect(r.output).toMatch(/ERROR: Could not determine which serial device to use \(resolver exited 2\)/);
            expect(r.output).not.toMatch(/Serial device not found/);
        });
    });
});

// Download-failure guidance (main flow). Runs the real script body in managed
// download mode against a stubbed curl, so the failure exits are exercised
// end to end: each must print the standard "Clipsal may have changed the URL,
// download it yourself and use upload mode" guidance (the 2026-07-24
// Schneider repackage broke fresh installs and users had no useful pointer).
describeBash('cgate-install.sh download failure guidance (main flow)', () => {
    const GUIDANCE = [
        /Clipsal\/Schneider changing the download URL or repackaging the zip/,
        /updates\.clipsal\.com\/ClipsalSoftwareDownload/,
        /cgate_install_source to 'upload'/,
        /\/share\/cgate\//
    ];

    // Run the script body with a stubbed curl. `curlBody` is the bash body of
    // the stub: it receives the original arguments and must print the fake
    // HTTP status code on stdout (the script's -w "%{http_code}" capture).
    // Returns { status, output, attempts } — attempts is how often curl ran.
    function runDownloadFlow(curlBody) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgate-download-fail-'));
        const cgateDir = path.join(dir, 'cgate'); // no cgate.jar -> NEED_INSTALL=1
        const counterFile = path.join(dir, 'curl-count');
        const env = {
            ...process.env,
            CGW_INSTALL_SCRIPT: SCRIPT,
            CGATEWEB_SERIAL_DEVICE_LIB: SERIAL_DEVICE_LIB,
            CGATEWEB_SUPERVISOR_WAIT_LIB: SUPERVISOR_WAIT_LIB,
            CGATE_DIR: cgateDir,
            CGW_CURL_COUNTER: counterFile,
            CGW_TEST_cgate_mode: 'managed',
            CGW_TEST_cgate_install_source: 'download'
        };
        const script = `
            set -u
            ${BASHIO_STUB_WITH_LOGS}
            sleep() { :; }
            ${SHA256SUM_SHIM}
            curl() {
                local n out=""
                n=$(cat "$CGW_CURL_COUNTER" 2>/dev/null || echo 0)
                n=$((n + 1))
                echo "$n" > "$CGW_CURL_COUNTER"
                while [[ $# -gt 0 ]]; do
                    case "$1" in
                        -o) out="$2"; shift 2 ;;
                        *) shift ;;
                    esac
                done
                ${curlBody}
            }
            source "$CGW_INSTALL_SCRIPT"
        `;
        let status = 0;
        let output;
        try {
            output = execFileSync('bash', ['-c', script], { encoding: 'utf8', env, stdio: 'pipe' });
        } catch (err) {
            status = err.status;
            output = `${err.stdout || ''}${err.stderr || ''}`;
        }
        const attempts = parseInt(fs.readFileSync(counterFile, 'utf8').trim(), 10) || 0;
        fs.rmSync(dir, { recursive: true, force: true });
        return { status, output, attempts };
    }

    test('HTTP failure (e.g. 404 after a Schneider URL change) logs the guidance', () => {
        // curl -f exits 22 on an HTTP error and still prints the status code.
        const r = runDownloadFlow('printf "404"; exit 22');
        expect(r.status).toBe(1);
        expect(r.output).toMatch(/Failed to download C-Gate \(HTTP 404/);
        expect(r.output).toMatch(/no longer at that location/);
        for (const re of GUIDANCE) expect(r.output).toMatch(re);
        // A hard HTTP failure exits immediately; retrying a 404 is pointless.
        expect(r.attempts).toBe(1);
    });

    test.each([
        ['a refused connection', 'printf "000"; exit 7', /HTTP 000, curl exit 7/],
        ['a timeout', 'printf "000"; exit 28', /HTTP 000, curl exit 28/],
        ['an HTTP 503', 'printf "503"; exit 22', /HTTP 503, curl exit 22/],
        ['an HTTP 429', 'printf "429"; exit 22', /HTTP 429, curl exit 22/]
    ])('retries %s before failing with the guidance', (_label, curlBody, detail) => {
        const r = runDownloadFlow(curlBody);
        expect(r.status).toBe(1);
        expect(r.attempts).toBe(3);
        expect(r.output).toMatch(/Retrying the download/);
        expect(r.output).toMatch(new RegExp(`Failed to download C-Gate \\(${detail.source}`));
        for (const re of GUIDANCE) expect(r.output).toMatch(re);
    });

    test('a network failure on the first attempt does not end the install', () => {
        // Attempt 1 cannot resolve the host; later attempts reach the server,
        // so the run gets as far as checksum verification.
        const r = runDownloadFlow(
            'if [[ "$n" -eq 1 ]]; then printf "000"; exit 6; fi; printf "PK\\x03\\x04 later-attempt" > "$out"; printf "200"'
        );
        expect(r.attempts).toBe(3);
        expect(r.output).toMatch(/Retrying the download/);
        expect(r.output).toMatch(/Expected: [0-9a-f]{64}/);
    });

    test('non-zip content (portal login/error page) retries, then logs the Schneider-login note and guidance', () => {
        const r = runDownloadFlow('printf "<html>login</html>" > "$out"; printf "200"');
        expect(r.status).toBe(1);
        expect(r.attempts).toBe(3);
        expect(r.output).toMatch(/not a zip archive/);
        expect(r.output).toMatch(/newer C-Gate versions require a Schneider login/);
        for (const re of GUIDANCE) expect(r.output).toMatch(re);
    });

    test('checksum mismatch (repackaged zip) retries, then logs expected/actual and the guidance', () => {
        // Real zip magic so the PK check passes; sha256sum then runs for real
        // and mismatches the pinned default checksum.
        const r = runDownloadFlow('printf "PK\\x03\\x04 repackaged-by-schneider" > "$out"; printf "200"');
        expect(r.status).toBe(1);
        expect(r.attempts).toBe(3);
        expect(r.output).toMatch(/Expected: [0-9a-f]{64}/);
        expect(r.output).toMatch(/Actual: {3}[0-9a-f]{64}/);
        expect(r.output).toMatch(/changed the C-Gate build itself/);
        for (const re of GUIDANCE) expect(r.output).toMatch(re);
    });

    test('a file with no nested C-Gate zip is called out as not being a C-Gate package', () => {
        // Distinguishes "wrong file entirely" from "same C-Gate, re-zipped":
        // only the latter would have matched on the payload.
        const r = runDownloadFlow('printf "PK\\x03\\x04 not-a-cgate-package" > "$out"; printf "200"');
        expect(r.status).toBe(1);
        expect(r.output).toMatch(/contains no nested C-Gate zip/);
    });
});

// Payload-checksum verification. Schneider re-zipped the wrapper on 2026-07-24
// without touching the C-Gate inside it, which changed the outer checksum and
// broke every fresh managed install until this add-on shipped a new pin.
// Verifying the nested payload as well as the wrapper means the next re-zip
// costs users nothing, while the wrapper pin stays the exact-file canary the
// scheduled CI download check watches.
describeBash('cgate-install.sh payload checksum verification', () => {
    const AdmZip = require('adm-zip');
    const crypto = require('crypto');

    const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

    // The bytes Schneider ships inside the wrapper: a zip of the C-Gate tree.
    // Built once so every wrapper below embeds an identical payload, which is
    // what makes the re-zip test meaningful.
    function makePayloadBuffer(entryPath = 'cgate/cgate.jar', contents = 'cgate-jar-bytes') {
        const payload = new AdmZip();
        payload.addFile(entryPath, Buffer.from(contents));
        return payload.toBuffer();
    }

    // A Schneider-shaped wrapper: release notes plus one nested cgate-*.zip.
    // `notes` is what a re-zip changes in practice (the PDF came back named
    // "C-Gate 3 Release Notes (3).pdf"), so varying it models the real event.
    function writeWrapper(dir, name, { payloadBuffer, payloadName = 'cgate-3.3.2_1855.zip', notes = 'release notes v1', extra = null }) {
        const wrapper = new AdmZip();
        wrapper.addFile('C-Gate 3 Release Notes.pdf', Buffer.from(notes));
        if (payloadBuffer) wrapper.addFile(payloadName, payloadBuffer);
        if (extra) wrapper.addFile(extra.name, extra.buffer);
        const file = path.join(dir, name);
        fs.writeFileSync(file, wrapper.toBuffer());
        return { file, archiveSha: sha256(fs.readFileSync(file)) };
    }

    const tmpDirs = [];
    function tmpDir() {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgate-payload-'));
        tmpDirs.push(dir);
        return dir;
    }
    afterAll(() => {
        for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    });

    // Run one of the pin helpers, returning its exit status and stdout. Paths
    // travel via the environment, never interpolated into the command text,
    // matching the other helper runners in this file.
    function runPinHelper(helperName, args = [], configObject = {}) {
        const env = {
            ...process.env,
            CGATEWEB_INSTALL_SOURCE_ONLY: '1',
            CGW_INSTALL_SCRIPT: SCRIPT,
            CGATEWEB_SERIAL_DEVICE_LIB: SERIAL_DEVICE_LIB
        };
        for (const [k, v] of Object.entries(configObject)) env[`CGW_TEST_${k}`] = v;
        args.forEach((a, i) => { env[`CGW_ARG_${i}`] = a; });
        const argRefs = args.map((_, i) => `"$CGW_ARG_${i}"`).join(' ');
        const script = `
            set -u
            ${BASHIO_STUB}
            ${SHA256SUM_SHIM}
            source "$CGW_INSTALL_SCRIPT"
            ${helperName} ${argRefs}
        `;
        let status = 0;
        let out;
        try {
            out = execFileSync('bash', ['-c', script], { encoding: 'utf8', env });
        } catch (err) {
            status = err.status;
            out = `${err.stdout || ''}`;
        }
        return { status, out: out.trim() };
    }

    describe('_cgateweb_payload_sha256', () => {
        test('digests the nested C-Gate zip, not the wrapper around it', () => {
            const payloadBuffer = makePayloadBuffer();
            const { file, archiveSha } = writeWrapper(tmpDir(), 'wrapper.zip', { payloadBuffer });

            const r = runPinHelper('_cgateweb_payload_sha256', [file]);

            expect(r.out).toBe(sha256(payloadBuffer));
            expect(r.out).not.toBe(archiveSha);
        });

        test('yields nothing for a flat package with no nested C-Gate zip', () => {
            // C-Gate 3.4.1 ships this shape: cgate.jar at the top level and a
            // plain cgate.zip, neither matching the cgate-<version> pattern.
            const dir = tmpDir();
            const flat = new AdmZip();
            flat.addFile('cgate.jar', Buffer.from('jar'));
            flat.addFile('cgate.zip', Buffer.from('not the versioned payload'));
            const file = path.join(dir, 'flat.zip');
            fs.writeFileSync(file, flat.toBuffer());

            expect(runPinHelper('_cgateweb_payload_sha256', [file]).out).toBe('');
        });

        test('yields nothing when two nested C-Gate zips make the payload ambiguous', () => {
            const payloadBuffer = makePayloadBuffer();
            const { file } = writeWrapper(tmpDir(), 'two.zip', {
                payloadBuffer,
                extra: { name: 'cgate-3.3.1_1836.zip', buffer: makePayloadBuffer('cgate/other.jar', 'other') }
            });

            expect(runPinHelper('_cgateweb_payload_sha256', [file]).out).toBe('');
        });

        test('yields nothing for a file that is not a zip at all', () => {
            const dir = tmpDir();
            const file = path.join(dir, 'login-page.zip');
            fs.writeFileSync(file, '<html>login</html>');

            expect(runPinHelper('_cgateweb_payload_sha256', [file]).out).toBe('');
        });
    });

    describe('_cgateweb_zip_matches_pin', () => {
        test('accepts a wrapper whose own checksum matches, reporting the archive form', () => {
            const { file, archiveSha } = writeWrapper(tmpDir(), 'w.zip', { payloadBuffer: makePayloadBuffer() });

            const r = runPinHelper('_cgateweb_zip_matches_pin', [file, archiveSha]);

            expect(r.status).toBe(0);
            expect(r.out).toBe('archive');
        });

        test('accepts a re-zipped wrapper on the payload pin, which is the whole point', () => {
            // Same C-Gate, different wrapper bytes: exactly 2026-07-24. The
            // wrapper pin is stale, so only the payload pin can save the install.
            const payloadBuffer = makePayloadBuffer();
            const dir = tmpDir();
            const original = writeWrapper(dir, 'original.zip', { payloadBuffer, notes: 'release notes v1' });
            const rezipped = writeWrapper(dir, 'rezipped.zip', { payloadBuffer, notes: 'release notes v2 (3).pdf' });

            expect(rezipped.archiveSha).not.toBe(original.archiveSha);

            const r = runPinHelper('_cgateweb_zip_matches_pin', [
                rezipped.file, original.archiveSha, sha256(payloadBuffer)
            ]);

            expect(r.status).toBe(0);
            expect(r.out).toBe('payload');
        });

        test("accepts a user's own checksum given as the payload digest", () => {
            // Someone who computed the checksum of the inner zip rather than
            // the download should not be told their file is corrupt.
            const payloadBuffer = makePayloadBuffer();
            const { file } = writeWrapper(tmpDir(), 'w.zip', { payloadBuffer });

            const r = runPinHelper('_cgateweb_zip_matches_pin', [file, sha256(payloadBuffer)]);

            expect(r.status).toBe(0);
            expect(r.out).toBe('payload');
        });

        test('rejects a genuinely different C-Gate build', () => {
            // A new build changes the payload too, so neither pin matches and
            // the install must stop rather than silently accept new bytes.
            const { file } = writeWrapper(tmpDir(), 'w.zip', { payloadBuffer: makePayloadBuffer('cgate/cgate.jar', 'a-different-build') });

            const r = runPinHelper('_cgateweb_zip_matches_pin', [file, 'a'.repeat(64), 'b'.repeat(64)]);

            expect(r.status).toBe(1);
            expect(r.out).toBe('');
        });

        test('rejects a flat archive that matches neither pin, with no payload to fall back on', () => {
            const dir = tmpDir();
            const file = path.join(dir, 'flat.zip');
            const flat = new AdmZip();
            flat.addFile('cgate.jar', Buffer.from('jar'));
            fs.writeFileSync(file, flat.toBuffer());

            expect(runPinHelper('_cgateweb_zip_matches_pin', [file, 'a'.repeat(64)]).status).toBe(1);
        });
    });

    describe('_cgateweb_resolve_payload_sha256', () => {
        test('applies the payload pin to the built-in download', () => {
            const r = runPinHelper('_cgateweb_resolve_payload_sha256', [DEFAULT_DOWNLOAD_URL]);
            expect(r.out).toBe(DEFAULT_PAYLOAD_SHA256);
        });

        test('stands aside when the user pinned their own checksum', () => {
            // Explicit user intent must not fall back to our payload pin, or
            // the add-on would install a file they did not ask for.
            const r = runPinHelper('_cgateweb_resolve_payload_sha256', [DEFAULT_DOWNLOAD_URL], {
                cgate_download_sha256: 'c'.repeat(64)
            });
            expect(r.out).toBe('');
        });

        test('stands aside for a custom download URL', () => {
            const r = runPinHelper('_cgateweb_resolve_payload_sha256', ['https://example.com/cgate.zip']);
            expect(r.out).toBe('');
        });
    });

    test('the two pins are the wrapper and payload of the same C-Gate release', () => {
        // Guards against re-pinning one and forgetting the other: nothing at
        // runtime would notice, and the resilience would quietly be gone.
        const r = runPinHelper('_cgateweb_resolve_download_sha256', [DEFAULT_DOWNLOAD_URL]);
        expect(r.out).toBe(DEFAULT_DOWNLOAD_SHA256);
        expect(DEFAULT_PAYLOAD_SHA256).not.toBe(DEFAULT_DOWNLOAD_SHA256);
    });
});

// Downgrade guard (#202). A force reinstall from the built-in download put
// C-Gate 3.3.2 over a user's 3.7.1, and the project resync that followed
// swapped C-Gate's live project for an older copy in the share folder. These
// run the real script body against a temp /data/cgate and share folder.
describeBash('cgate-install.sh downgrade guard (main flow, #202)', () => {
    const AdmZip = require('adm-zip');

    const tmpDirs = [];
    afterAll(() => {
        for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
    });

    // An installed C-Gate at `version` (e.g. 3.7.1_2287) with a project DB.
    function setup(installedVersion) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgate-downgrade-'));
        tmpDirs.push(dir);
        const cgateDir = path.join(dir, 'cgate');
        const shareDir = path.join(dir, 'share');
        fs.mkdirSync(path.join(cgateDir, 'Projects', 'HOME'), { recursive: true });
        fs.mkdirSync(path.join(cgateDir, 'config'), { recursive: true });
        fs.mkdirSync(shareDir);
        const [version, build] = installedVersion.split('_');
        fs.writeFileSync(path.join(cgateDir, 'cgate.jar'), `jar-${installedVersion}`);
        fs.writeFileSync(path.join(cgateDir, 'BuildInfo.txt'), `Version: ${version}\nBuild: ${build}\n`);
        fs.writeFileSync(path.join(cgateDir, '.version'), `${installedVersion}\n`);
        fs.utimesSync(path.join(cgateDir, '.version'), 1000, 1000);
        fs.writeFileSync(path.join(cgateDir, 'Projects', 'HOME', 'HOME.db'), 'live-project');
        return { dir, cgateDir, shareDir };
    }

    // A Schneider-shaped upload zip carrying C-Gate `version`.
    function writeUploadZip(shareDir, fullVersion, mtime = 5000) {
        const [version, build] = fullVersion.split('_');
        const payload = new AdmZip();
        payload.addFile('cgate/cgate.jar', Buffer.from(`jar-${fullVersion}`));
        payload.addFile('cgate/BuildInfo.txt', Buffer.from(`Version: ${version}\nBuild: ${build}\n`));
        const wrapper = new AdmZip();
        wrapper.addFile('C-Gate 3 Release Notes.pdf', Buffer.from('notes'));
        wrapper.addFile(`cgate-${fullVersion}.zip`, payload.toBuffer());
        const file = path.join(shareDir, `C-Gate_${fullVersion}.zip`);
        fs.writeFileSync(file, wrapper.toBuffer());
        fs.utimesSync(file, mtime, mtime);
        return file;
    }

    function run({ dir, cgateDir, shareDir }, config) {
        const counterFile = path.join(dir, 'curl-count');
        const env = {
            ...process.env,
            CGW_INSTALL_SCRIPT: SCRIPT,
            CGATEWEB_SERIAL_DEVICE_LIB: SERIAL_DEVICE_LIB,
            CGATEWEB_SUPERVISOR_WAIT_LIB: SUPERVISOR_WAIT_LIB,
            CGATEWEB_SHARE_CGATE_DIR: shareDir,
            CGATE_DIR: cgateDir,
            CGW_CURL_COUNTER: counterFile,
            CGW_TEST_cgate_mode: 'managed'
        };
        for (const [k, v] of Object.entries(config)) env[`CGW_TEST_${k}`] = v;
        const script = `
            set -u
            ${BASHIO_STUB_WITH_LOGS}
            sleep() { :; }
            ${SHA256SUM_SHIM}
            curl() {
                echo 1 >> "$CGW_CURL_COUNTER"
                printf "000"; return 7
            }
            source "$CGW_INSTALL_SCRIPT"
        `;
        let status = 0;
        let output;
        try {
            output = execFileSync('bash', ['-c', script], { encoding: 'utf8', env, stdio: 'pipe' });
        } catch (err) {
            status = err.status;
            output = `${err.stdout || ''}${err.stderr || ''}`;
        }
        const curlCalls = fs.existsSync(counterFile)
            ? fs.readFileSync(counterFile, 'utf8').trim().split('\n').length
            : 0;
        return { status, output, curlCalls };
    }

    const read = (p) => fs.readFileSync(p, 'utf8');

    test('refuses a force reinstall from the built-in 3.3.2 download over 3.7.1, before downloading', () => {
        const env = setup('3.7.1_2287');
        const r = run(env, { cgate_install_source: 'download', cgate_force_reinstall: 'true' });
        expect(r.status).toBe(0);
        expect(r.curlCalls).toBe(0);
        expect(r.output).toMatch(/Not installing C-Gate 3\.3\.2_1855 from download: it is older than the installed C-Gate 3\.7\.1_2287/);
        expect(r.output).toMatch(/The built-in download is C-Gate 3\.3\.2\./);
        expect(read(path.join(env.cgateDir, 'cgate.jar'))).toBe('jar-3.7.1_2287');
        expect(read(path.join(env.cgateDir, '.version'))).toBe('3.7.1_2287\n');
        expect(read(path.join(env.cgateDir, 'Projects', 'HOME', 'HOME.db'))).toBe('live-project');
        expect(fs.existsSync(path.join(env.cgateDir, '.project-resync-pending'))).toBe(false);
    });

    test('still reinstalls from the download when the installed C-Gate is the same 3.3.2', () => {
        const env = setup('3.3.2_1855');
        const r = run(env, { cgate_install_source: 'download', cgate_force_reinstall: 'true' });
        // The stubbed curl fails, which proves the download was attempted.
        expect(r.curlCalls).toBeGreaterThan(0);
        expect(r.output).not.toMatch(/Not installing C-Gate/);
    });

    test('refuses an automatic upload upgrade to an older zip, and does not retry it next boot', () => {
        const env = setup('3.7.1_2287');
        writeUploadZip(env.shareDir, '3.3.2_1855');
        const first = run(env, { cgate_install_source: 'upload' });
        expect(first.status).toBe(0);
        expect(first.output).toMatch(/Not installing C-Gate 3\.3\.2_1855 from upload/);
        expect(read(path.join(env.cgateDir, 'cgate.jar'))).toBe('jar-3.7.1_2287');
        expect(read(path.join(env.cgateDir, '.version'))).toBe('3.7.1_2287\n');
        expect(fs.existsSync(path.join(env.cgateDir, '.project-resync-pending'))).toBe(false);

        const second = run(env, { cgate_install_source: 'upload' });
        expect(second.output).not.toMatch(/Not installing C-Gate/);
        expect(second.output).toMatch(/C-Gate already installed/);
    });

    test('installs an older uploaded zip when force reinstall asks for it, keeping C-Gate\'s project copy', () => {
        const env = setup('3.7.1_2287');
        writeUploadZip(env.shareDir, '3.3.2_1855');
        const r = run(env, { cgate_install_source: 'upload', cgate_force_reinstall: 'true' });
        expect(r.status).toBe(0);
        expect(r.output).toMatch(/Installing C-Gate 3\.3\.2_1855 over the newer 3\.7\.1_2287/);
        expect(read(path.join(env.cgateDir, 'cgate.jar'))).toBe('jar-3.3.2_1855');
        expect(read(path.join(env.cgateDir, '.version'))).toBe('3.3.2_1855\n');
        expect(read(path.join(env.cgateDir, 'Projects', 'HOME', 'HOME.db'))).toBe('live-project');
        expect(fs.existsSync(path.join(env.cgateDir, '.project-resync-pending'))).toBe(false);
    });

    test('upgrades to a newer uploaded zip as before, marking the project for reload', () => {
        const env = setup('3.7.1_2287');
        writeUploadZip(env.shareDir, '3.8.0_2348');
        const r = run(env, { cgate_install_source: 'upload' });
        expect(r.status).toBe(0);
        expect(r.output).not.toMatch(/Not installing C-Gate/);
        expect(read(path.join(env.cgateDir, 'cgate.jar'))).toBe('jar-3.8.0_2348');
        expect(read(path.join(env.cgateDir, '.version'))).toBe('3.8.0_2348\n');
        expect(read(path.join(env.cgateDir, '.project-resync-pending'))).toBe('3.7.1_2287\n');
        const leftoverPreserves = fs.readdirSync(env.dir).filter((f) => f.startsWith('cgate-upgrade-preserve.'));
        expect(leftoverPreserves).toEqual([]);
    });

    test('keeps user project DBs in persistent preserve dir if restore fails during upgrade', () => {
        const env = setup('3.7.1_2287');
        writeUploadZip(env.shareDir, '3.8.0_2348');
        const bashEnv = {
            ...process.env,
            CGW_INSTALL_SCRIPT: SCRIPT,
            CGATEWEB_SERIAL_DEVICE_LIB: SERIAL_DEVICE_LIB,
            CGATEWEB_SUPERVISOR_WAIT_LIB: SUPERVISOR_WAIT_LIB,
            CGATEWEB_SHARE_CGATE_DIR: env.shareDir,
            CGATE_DIR: env.cgateDir,
            CGW_TEST_cgate_mode: 'managed',
            CGW_TEST_cgate_install_source: 'upload'
        };
        const script = `
            set -u
            ${BASHIO_STUB_WITH_LOGS}
            sleep() { :; }
            ${SHA256SUM_SHIM}
            mv() {
                if [[ "$1" == */cgate-upgrade-preserve.*/Projects ]]; then
                    echo "mv: I/O error" >&2
                    return 1
                fi
                command mv "$@"
            }
            source "$CGW_INSTALL_SCRIPT"
        `;
        let status = 0;
        let output;
        try {
            output = execFileSync('bash', ['-c', script], { encoding: 'utf8', env: bashEnv, stdio: 'pipe' });
        } catch (err) {
            status = err.status;
            output = `${err.stdout || ''}${err.stderr || ''}`;
        }
        expect(status).not.toBe(0);
        expect(output).toMatch(/Failed to restore Projects/);
        expect(output).not.toMatch(/Preserved existing project DBs and C-Gate config across the upgrade/);

        const preserves = fs.readdirSync(env.dir).filter((f) => f.startsWith('cgate-upgrade-preserve.'));
        expect(preserves).toHaveLength(1);
        expect(read(path.join(env.dir, preserves[0], 'Projects', 'HOME', 'HOME.db'))).toBe('live-project');

        const next = run(env, { cgate_install_source: 'upload' });
        expect(next.status).toBe(0);
        expect(read(path.join(env.cgateDir, 'Projects', 'HOME', 'HOME.db'))).toBe('live-project');
        expect(fs.readdirSync(env.dir).filter((f) => f.startsWith('cgate-upgrade-'))).toEqual([]);
    });

    describe('recovering an interrupted upgrade on the next boot', () => {
        const leftovers = (env) => fs.readdirSync(env.dir).filter((f) => f.startsWith('cgate-upgrade-'));
        const db = (env) => path.join(env.cgateDir, 'Projects', 'HOME', 'HOME.db');

        // Leaves env as an upgrade that stopped with these markers would.
        function interrupt(env, markers) {
            fs.writeFileSync(path.join(env.cgateDir, 'config', 'C-GateConfig.txt'), 'user-setting=yes\n');
            const preserve = path.join(env.dir, 'cgate-upgrade-preserve.abc123');
            fs.mkdirSync(preserve);
            fs.renameSync(path.join(env.cgateDir, 'Projects'), path.join(preserve, 'Projects'));
            fs.renameSync(path.join(env.cgateDir, 'config'), path.join(preserve, 'config'));
            for (const m of markers) fs.writeFileSync(path.join(preserve, m), '');
            return preserve;
        }

        const expectRecovered = (env, r) => {
            expect(r.output).toMatch(/last C-Gate upgrade did not finish/);
            expect(r.status).toBe(0);
            expect(read(db(env))).toBe('live-project');
            expect(read(path.join(env.cgateDir, 'config', 'C-GateConfig.txt'))).toMatch(/user-setting=yes/);
            expect(leftovers(env)).toEqual([]);
        };

        test('stopped while moving user data: puts it back and keeps the working install', () => {
            const env = setup('3.7.1_2287');
            interrupt(env, ['.upgrade-started']);
            expectRecovered(env, run(env, { cgate_install_source: 'upload' }));
            expect(read(path.join(env.cgateDir, 'cgate.jar'))).toBe('jar-3.7.1_2287');
        });

        test('stopped while copying program files: reinstalls and keeps user data over package defaults', () => {
            const env = setup('3.7.1_2287');
            interrupt(env, ['.upgrade-started', '.files-replacing']);
            fs.writeFileSync(path.join(env.cgateDir, 'cgate.jar'), 'half-copied');
            fs.mkdirSync(path.dirname(db(env)), { recursive: true });
            fs.writeFileSync(db(env), 'package-default');
            writeUploadZip(env.shareDir, '3.8.0_2348');
            expectRecovered(env, run(env, { cgate_install_source: 'upload' }));
            expect(read(path.join(env.cgateDir, 'cgate.jar'))).toBe('jar-3.8.0_2348');
        });

        test('a failed reinstall after recovery still leaves the projects in place', () => {
            const env = setup('3.7.1_2287');
            interrupt(env, ['.upgrade-started', '.files-replacing']);
            expect(run(env, { cgate_install_source: 'upload' }).status).not.toBe(0);
            expect(read(db(env))).toBe('live-project');

            writeUploadZip(env.shareDir, '3.8.0_2348');
            expect(run(env, { cgate_install_source: 'upload' }).status).toBe(0);
            expect(read(db(env))).toBe('live-project');
            expect(read(path.join(env.cgateDir, 'config', 'C-GateConfig.txt'))).toMatch(/user-setting=yes/);
        });

        describe('does not finish an upgrade with an older C-Gate', () => {
            const halfCopied = (env) => interrupt(env, ['.upgrade-started', '.files-replacing']);
            const jar = (env) => path.join(env.cgateDir, 'cgate.jar');

            test.each([
                ['the built-in download', {}],
                ['the built-in download with force reinstall', { cgate_force_reinstall: 'true' }]
            ])('stops before %s', (_name, extra) => {
                const env = setup('3.7.1_2287');
                halfCopied(env);
                const r = run(env, { cgate_install_source: 'download', ...extra });
                expect(r.status).not.toBe(0);
                expect(r.output).toMatch(/3\.3\.2_1855 is older than the 3\.7\.1_2287/);
                expect(r.curlCalls).toBe(0);
                expect(read(db(env))).toBe('live-project');
            });

            test('stops on an older uploaded zip, and again on the next start', () => {
                const env = setup('3.8.0_2348');
                halfCopied(env);
                writeUploadZip(env.shareDir, '3.7.1_2287');
                for (let boot = 0; boot < 2; boot++) {
                    const r = run(env, { cgate_install_source: 'upload' });
                    expect(r.status).not.toBe(0);
                    expect(r.output).toMatch(/3\.7\.1_2287 is older than the 3\.8\.0_2348/);
                    expect(fs.existsSync(jar(env))).toBe(false);
                    expect(read(db(env))).toBe('live-project');
                }
            });

            test('allows it when force reinstall is on with that zip', () => {
                const env = setup('3.8.0_2348');
                halfCopied(env);
                writeUploadZip(env.shareDir, '3.7.1_2287');
                expectRecovered(env, run(env, { cgate_install_source: 'upload', cgate_force_reinstall: 'true' }));
                expect(read(jar(env))).toBe('jar-3.7.1_2287');
            });

            test('finishes with a newer zip on a later start and reloads the project', () => {
                const env = setup('3.7.1_2287');
                halfCopied(env);
                expect(run(env, { cgate_install_source: 'download' }).status).not.toBe(0);
                writeUploadZip(env.shareDir, '3.8.0_2348');
                expect(run(env, { cgate_install_source: 'upload' }).status).toBe(0);
                expect(read(jar(env))).toBe('jar-3.8.0_2348');
                expect(read(db(env))).toBe('live-project');
                expect(read(path.join(env.cgateDir, '.project-resync-pending'))).toBe('3.7.1_2287\n');
            });
        });

        test('stopped while restoring: replaces a truncated project copy without reinstalling', () => {
            const env = setup('3.8.0_2348');
            interrupt(env, ['.upgrade-started', '.files-replacing', '.files-installed']);
            fs.mkdirSync(path.dirname(db(env)), { recursive: true });
            fs.writeFileSync(db(env), 'live-');
            expectRecovered(env, run(env, { cgate_install_source: 'upload' }));
            expect(read(path.join(env.cgateDir, 'cgate.jar'))).toBe('jar-3.8.0_2348');
        });

        test('a 1.41.1 backup is restored when there are no projects', () => {
            const env = setup('3.8.0_2348');
            interrupt(env, []);
            expectRecovered(env, run(env, { cgate_install_source: 'upload' }));
        });

        test('a 1.41.1 backup never overwrites current projects', () => {
            const env = setup('3.8.0_2348');
            const preserve = interrupt(env, []);
            fs.mkdirSync(path.dirname(db(env)), { recursive: true });
            fs.writeFileSync(db(env), 'newer-project');
            const r = run(env, { cgate_install_source: 'upload' });
            expect(r.status).toBe(0);
            expect(r.output).toMatch(/It was not restored/);
            expect(read(db(env))).toBe('newer-project');
            expect(read(path.join(preserve, 'Projects', 'HOME', 'HOME.db'))).toBe('live-project');
        });

        test('a finished backup that was only half deleted is discarded, not restored', () => {
            const env = setup('3.8.0_2348');
            const done = path.join(env.dir, 'cgate-upgrade-complete.abc123', 'Projects', 'HOME');
            fs.mkdirSync(done, { recursive: true });
            fs.writeFileSync(path.join(done, 'HOME.db'), 'old');
            expect(run(env, { cgate_install_source: 'upload' }).status).toBe(0);
            expect(read(db(env))).toBe('live-project');
            expect(leftovers(env)).toEqual([]);
        });
    });

    test('payload-pin verification installs only the verified inner zip and ignores rogue outer files', () => {
        const crypto = require('crypto');
        const env = setup('3.7.1_2287');

        const verifiedPayload = new AdmZip();
        verifiedPayload.addFile('cgate/cgate.jar', Buffer.from('verified-jar-3.8.0_2348'));
        verifiedPayload.addFile('cgate/BuildInfo.txt', Buffer.from('Version: 3.8.0\nBuild: 2348\n'));
        const verifiedPayloadBuf = verifiedPayload.toBuffer();
        const payloadSha = crypto.createHash('sha256').update(verifiedPayloadBuf).digest('hex');

        const rogueNested = new AdmZip();
        rogueNested.addFile('cgate/cgate.jar', Buffer.from('rogue-nested-jar'));

        const outer = new AdmZip();
        outer.addFile('cgate.jar', Buffer.from('rogue-top-level-jar'));
        outer.addFile('aaa.zip', rogueNested.toBuffer());
        outer.addFile('lib/evil.jar', Buffer.from('evil'));
        outer.addFile('cgate-3.8.0_2348.zip', verifiedPayloadBuf);

        const uploadZip = path.join(env.shareDir, 'C-Gate_3.8.0_2348.zip');
        fs.writeFileSync(uploadZip, outer.toBuffer());
        fs.utimesSync(uploadZip, 5000, 5000);

        const r = run(env, {
            cgate_install_source: 'upload',
            cgate_download_sha256: payloadSha
        });
        expect(r.status).toBe(0);
        expect(read(path.join(env.cgateDir, 'cgate.jar'))).toBe('verified-jar-3.8.0_2348');
        expect(fs.existsSync(path.join(env.cgateDir, 'lib', 'evil.jar'))).toBe(false);
    });
});
