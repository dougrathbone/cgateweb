const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { posixBashAvailable } = require('./helpers/posixBash');
const { addonPath } = require('./helpers/addonPaths');
const { BASHIO_STUB_WITH_LOGS } = require('./helpers/bashioStub');

const describeBash = posixBashAvailable() ? describe : describe.skip;

const SCRIPT = addonPath('etc', 'services.d', 'cgateweb', 'run');

describeBash('services.d/cgateweb/run', () => {
    let root;
    beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'cgateweb-service-run-')); });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    // `exec` bypasses shell functions, so the commands are real stubs on PATH.
    // nc answers from its `upOnProbe`th call on; 0 means C-Gate never comes up.
    // Returns the steps in the order they happened.
    function runService({ mode = 'managed', upOnProbe = 1, nodeSeconds = 0 } = {}) {
        const bin = path.join(root, 'bin');
        const log = path.join(root, 'steps');
        const probes = path.join(root, 'probes');
        fs.mkdirSync(bin);
        fs.writeFileSync(log, '');
        const stub = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
        stub('nc', `echo x >> "${probes}"; n=$(wc -l < "${probes}"); [ ${upOnProbe} -gt 0 ] && [ "$n" -ge ${upOnProbe} ]`);
        stub('sleep', 'exec /bin/sleep 0.01');
        stub('node', `echo bridge >> "${log}"; /bin/sleep ${nodeSeconds}; echo bridge-exit >> "${log}"`);
        stub('cgateweb-migrate-project', `echo migrate >> "${log}"`);
        stub('cgateweb-serial-diagnostics', 'exit 0');

        // spawnSync returns once every holder of stdout is gone, so a waiter
        // that outlived the bridge would show up here as a timeout.
        const result = spawnSync('bash', ['-c', `
            ${BASHIO_STUB_WITH_LOGS}
            source "$CGW_SERVICE_SCRIPT"
        `], {
            encoding: 'utf8',
            timeout: 10000,
            env: {
                ...process.env,
                PATH: `${bin}${path.delimiter}${process.env.PATH}`,
                CGATEWEB_APP_DIR: root,
                CGW_SERVICE_SCRIPT: SCRIPT,
                CGW_TEST_cgate_mode: mode
            }
        });
        const steps = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
        return { status: result.status, output: result.stdout, error: result.error, steps };
    }

    test('migrates the project before the bridge starts when C-Gate comes up in time', () => {
        const r = runService({ upOnProbe: 3 });
        expect(r.status).toBe(0);
        expect(r.steps).toEqual(['migrate', 'bridge', 'bridge-exit']);
        expect(r.output).not.toMatch(/WARNING/);
    });

    test('starts the bridge when C-Gate never comes up, and leaves no waiter behind', () => {
        const r = runService({ upOnProbe: 0 });
        expect(r.error).toBeUndefined();
        expect(r.status).toBe(0);
        expect(r.output).toMatch(/WARNING: C-Gate is not answering on port 20023 yet/);
        expect(r.steps).toEqual(['bridge', 'bridge-exit']);
    });

    test('still migrates the project when C-Gate comes up after the bridge', () => {
        const r = runService({ upOnProbe: 60, nodeSeconds: 2 });
        expect(r.status).toBe(0);
        expect(r.steps).toEqual(['bridge', 'migrate', 'bridge-exit']);
    });

    test('does not wait for or migrate C-Gate in remote mode', () => {
        const r = runService({ mode: 'remote', upOnProbe: 0 });
        expect(r.status).toBe(0);
        expect(r.output).not.toMatch(/Waiting for C-Gate/);
        expect(r.steps).toEqual(['bridge', 'bridge-exit']);
    });
});
