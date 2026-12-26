const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const WebServer = require('../src/webServer');
const LabelLoader = require('../src/labelLoader');
const CbusProjectParser = require('../src/cbusProjectParser');
const RateLimiter = require('../src/web/rateLimiter');
const StaticFileServer = require('../src/web/staticFiles');
const { readRequestBody, BODY_TOO_LARGE } = require('../src/web/bodyReader');
const { resolveSetting } = require('../src/config/schema');

// Ingress tests talk to the server over loopback, so loopback stands in for
// the Supervisor's proxy address in those servers.
const LOOPBACK_INGRESS_PROXY = ['127.0.0.1', '::1'];

describe('WebServer', () => {
    let tmpDir, labelFile, labelLoader, server, port;

    beforeEach(async () => {
        jest.spyOn(console, 'log').mockImplementation(() => {});
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        jest.spyOn(console, 'error').mockImplementation(() => {});

        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webserver-test-'));
        labelFile = path.join(tmpDir, 'labels.json');
        fs.writeFileSync(labelFile, JSON.stringify({
            version: 1,
            source: 'test',
            labels: { '254/56/10': 'Kitchen', '254/56/11': 'Living Room' }
        }));

        labelLoader = new LabelLoader(labelFile);
        labelLoader.load();

        // Use port 0 for random available port
        port = 0;
        server = new WebServer({
            port,
            labelLoader,
            allowUnauthenticatedMutations: true,
            maxReadRequestsPerWindow: 10000,
            getStatus: () => ({ test: true })
        });
        await server.start();
        port = server._server.address().port;
    });

    afterEach(async () => {
        jest.restoreAllMocks();
        await server.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    function request(method, urlPath, body = null, extraHeaders = {}) {
        return new Promise((resolve, reject) => {
            const options = {
                hostname: '127.0.0.1',
                port,
                path: urlPath,
                method,
                headers: { ...extraHeaders }
            };
            if (body && typeof body === 'string') {
                options.headers['Content-Type'] = 'application/json';
            }
            const req = http.request(options, (res) => {
                let data = '';
                res.on('data', (chunk) => { data += chunk; });
                res.on('end', () => {
                    try {
                        resolve({ status: res.statusCode, body: JSON.parse(data), headers: res.headers });
                    } catch {
                        resolve({ status: res.statusCode, body: data, headers: res.headers });
                    }
                });
            });
            req.on('error', reject);
            if (body) req.write(typeof body === 'string' ? body : body);
            req.end();
        });
    }


    function rawRequest(targetPort, method, urlPath, { body = null, headers = {}, parseJson = true } = {}) {
        return new Promise((resolve, reject) => {
            const options = {
                hostname: '127.0.0.1',
                port: targetPort,
                path: urlPath,
                method,
                headers: { ...headers }
            };
            if (body && typeof body === 'string' && !options.headers['Content-Type']) {
                options.headers['Content-Type'] = 'application/json';
            }
            const req = http.request(options, (res) => {
                let data = '';
                res.on('data', (chunk) => { data += chunk; });
                res.on('end', () => {
                    if (!parseJson) {
                        resolve({ status: res.statusCode, body: data, headers: res.headers });
                        return;
                    }
                    try {
                        resolve({ status: res.statusCode, body: JSON.parse(data), headers: res.headers });
                    } catch {
                        resolve({ status: res.statusCode, body: data, headers: res.headers });
                    }
                });
            });
            req.on('error', reject);
            if (body) req.write(typeof body === 'string' ? body : body);
            req.end();
        });
    }

    describe('GET /api/labels', () => {
        it('should return current labels', async () => {
            const res = await request('GET', '/api/labels');
            expect(res.status).toBe(200);
            expect(res.body.labels).toEqual({ '254/56/10': 'Kitchen', '254/56/11': 'Living Room' });
            expect(res.body.count).toBe(2);
        });

        it('should return type_overrides, entity_ids, and exclude when present', async () => {
            fs.writeFileSync(labelFile, JSON.stringify({
                version: 1,
                source: 'test',
                labels: { '254/56/10': 'Kitchen' },
                type_overrides: { '254/56/10': 'cover' },
                entity_ids: { '254/56/10': 'kitchenblind' },
                exclude: ['254/56/99']
            }));
            labelLoader.load();

            const res = await request('GET', '/api/labels');
            expect(res.status).toBe(200);
            expect(res.body.type_overrides).toEqual({ '254/56/10': 'cover' });
            expect(res.body.entity_ids).toEqual({ '254/56/10': 'kitchenblind' });
            expect(res.body.exclude).toEqual(['254/56/99']);
        });

        it('should omit type_overrides, entity_ids, exclude when not present', async () => {
            const res = await request('GET', '/api/labels');
            expect(res.status).toBe(200);
            expect(res.body.type_overrides).toBeUndefined();
            expect(res.body.entity_ids).toBeUndefined();
            expect(res.body.exclude).toBeUndefined();
        });

        it('should omit trigger_app_id when not configured', async () => {
            const res = await request('GET', '/api/labels');
            expect(res.status).toBe(200);
            expect(res.body.trigger_app_id).toBeUndefined();
        });

        it('should include trigger_app_id when configured', async () => {
            await server.close();
            const triggerServer = new WebServer({
                port: 0,
                labelLoader,
                allowUnauthenticatedMutations: true,
                triggerAppId: '202'
            });
            await triggerServer.start();
            const triggerPort = triggerServer._server.address().port;

            try {
                const res = await new Promise((resolve, reject) => {
                    const options = { hostname: '127.0.0.1', port: triggerPort, path: '/api/labels', method: 'GET' };
                    const req = http.request(options, (r) => {
                        let data = '';
                        r.on('data', (c) => { data += c; });
                        r.on('end', () => resolve({ status: r.statusCode, body: JSON.parse(data) }));
                    });
                    req.on('error', reject);
                    req.end();
                });
                expect(res.status).toBe(200);
                expect(res.body.trigger_app_id).toBe('202');
            } finally {
                await triggerServer.close();
            }
        });
    });

    describe('PUT /api/labels', () => {
        it('should replace all labels', async () => {
            const res = await request('PUT', '/api/labels',
                JSON.stringify({ labels: { '254/56/10': 'New Kitchen', '254/56/12': 'Bedroom' } }));

            expect(res.status).toBe(200);
            expect(res.body.saved).toBe(true);
            expect(res.body.labels['254/56/10']).toBe('New Kitchen');
            expect(res.body.labels['254/56/12']).toBe('Bedroom');
            expect(res.body.labels['254/56/11']).toBeUndefined();
        });

        it('should reject invalid JSON', async () => {
            const res = await request('PUT', '/api/labels', 'not json');
            expect(res.status).toBe(400);
        });

        it('should reject missing labels key', async () => {
            const res = await request('PUT', '/api/labels', JSON.stringify({ foo: 'bar' }));
            expect(res.status).toBe(400);
        });

        it.each([
            [{ labels: { '254/56/10': { nested: true } } }, 'Label values must be strings'],
            [{ labels: { '254/56/10': 42 } }, 'Label values must be strings'],
            [{ labels: { '254/56/10': 'Kitchen' }, exclude: '254/56/99' }, 'exclude must be an array of strings'],
            [{ labels: { '254/56/10': 'Kitchen' }, exclude: [1, 2] }, 'exclude must be an array of strings'],
        ])('rejects invalid label payload %#', async (payload, message) => {
            const res = await request('PUT', '/api/labels', JSON.stringify(payload));
            expect(res.status).toBe(400);
            expect(res.body.error).toBe(message);
        });

        it('returns 413 when PUT body exceeds maxBodySizeBytes', async () => {
            await server.close();
            server = new WebServer({
                port: 0,
                labelLoader,
                allowUnauthenticatedMutations: true,
                maxBodySizeBytes: 64,
                getStatus: () => ({})
            });
            await server.start();
            port = server._server.address().port;
            const big = JSON.stringify({ labels: { '254/56/10': 'x'.repeat(200) } });
            const res = await request('PUT', '/api/labels', big);
            expect(res.status).toBe(413);
            expect(res.body).toEqual({ error: 'Payload too large' });
        });

        it('returns stable 500 when save fails without leaking err.message', async () => {
            jest.spyOn(labelLoader, 'save').mockImplementationOnce(() => {
                throw new Error('/tmp/secret/path/labels.json EACCES');
            });
            const res = await request('PUT', '/api/labels', JSON.stringify({
                labels: { '254/56/10': 'Kitchen' }
            }));
            expect(res.status).toBe(500);
            expect(res.body).toEqual({ error: 'Failed to save labels' });
            expect(JSON.stringify(res.body)).not.toMatch(/secret|EACCES|\/tmp/);
        });

        it('should save type_overrides, entity_ids, and exclude', async () => {
            const res = await request('PUT', '/api/labels', JSON.stringify({
                labels: { '254/56/10': 'Kitchen Blind', '254/56/6': 'Pond Pump' },
                type_overrides: { '254/56/10': 'cover', '254/56/6': 'switch' },
                entity_ids: { '254/56/10': 'kitchenblind', '254/56/6': 'pondpump' },
                exclude: ['254/56/255']
            }));

            expect(res.status).toBe(200);
            expect(res.body.saved).toBe(true);

            const saved = JSON.parse(fs.readFileSync(labelFile, 'utf8'));
            expect(saved.type_overrides).toEqual({ '254/56/10': 'cover', '254/56/6': 'switch' });
            expect(saved.entity_ids).toEqual({ '254/56/10': 'kitchenblind', '254/56/6': 'pondpump' });
            expect(saved.exclude).toEqual(['254/56/255']);
        });

        it('should not write empty type_overrides/entity_ids/exclude sections', async () => {
            const res = await request('PUT', '/api/labels', JSON.stringify({
                labels: { '254/56/10': 'Kitchen' }
            }));

            expect(res.status).toBe(200);
            const saved = JSON.parse(fs.readFileSync(labelFile, 'utf8'));
            expect(saved.type_overrides).toBeUndefined();
            expect(saved.entity_ids).toBeUndefined();
            expect(saved.exclude).toBeUndefined();
        });
    });

    describe('PATCH /api/labels', () => {
        it('should merge label updates', async () => {
            const res = await request('PATCH', '/api/labels',
                JSON.stringify({ '254/56/10': 'Updated Kitchen', '254/56/12': 'New Entry' }));

            expect(res.status).toBe(200);
            expect(res.body.labels['254/56/10']).toBe('Updated Kitchen');
            expect(res.body.labels['254/56/11']).toBe('Living Room');
            expect(res.body.labels['254/56/12']).toBe('New Entry');
        });

        it('rejects non-string PATCH values with 400', async () => {
            const res = await request('PATCH', '/api/labels',
                JSON.stringify({ '254/56/10': ['array'] }));
            expect(res.status).toBe(400);
            expect(res.body.error).toBe('Label values must be strings');
        });

        it('should remove labels when value is null', async () => {
            const res = await request('PATCH', '/api/labels',
                JSON.stringify({ '254/56/10': null }));

            expect(res.status).toBe(200);
            expect(res.body.labels['254/56/10']).toBeUndefined();
            expect(res.body.labels['254/56/11']).toBe('Living Room');
        });

        it('ignores prototype-polluting keys and does not pollute Object.prototype', async () => {
            const res = await request('PATCH', '/api/labels',
                JSON.stringify({ '__proto__': 'x', 'constructor': 'y', 'prototype': 'z', '254/56/13': 'Hall' }));

            expect(res.status).toBe(200);
            // The legitimate key is written; the dangerous ones are skipped (no own props).
            expect(res.body.labels['254/56/13']).toBe('Hall');
            const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
            expect(hasOwn(res.body.labels, '__proto__')).toBe(false);
            expect(hasOwn(res.body.labels, 'constructor')).toBe(false);
            expect(hasOwn(res.body.labels, 'prototype')).toBe(false);
            // Nothing leaked onto the global prototype.
            expect(({}).x).toBeUndefined();
            expect(({}).y).toBeUndefined();
        });
    });

    describe('PUT /api/labels pollution guard', () => {
        it('strips prototype-polluting keys from labels and nested maps', async () => {
            const res = await request('PUT', '/api/labels', JSON.stringify({
                labels: { '__proto__': { polluted: true }, '254/56/10': 'Kitchen' },
                type_overrides: { constructor: 'x', '254/56/10': 'light' },
                entity_ids: { prototype: 'y', '254/56/10': 'light.kitchen' },
                areas: { '__proto__': 'z', '254/56/10': 'Kitchen' }
            }));

            expect(res.status).toBe(200);
            expect(res.body.labels['254/56/10']).toBe('Kitchen');
            const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
            expect(hasOwn(res.body.labels, '__proto__')).toBe(false);
            expect(({}).polluted).toBeUndefined();
        });
    });

    describe('GET /api/status', () => {
        it('should return status info', async () => {
            const res = await request('GET', '/api/status');
            expect(res.status).toBe(200);
            expect(res.body.test).toBe(true);
            expect(res.body.labels.count).toBe(2);
            expect(res.body.labels).not.toHaveProperty('filePath');
        });
    });

    describe('GET /healthz and /readyz', () => {
        it('should return healthy status from /healthz', async () => {
            const res = await request('GET', '/healthz');
            expect(res.status).toBe(200);
            expect(res.body.ok).toBe(true);
        });

        it('should return 503 from /readyz when bridge is not ready', async () => {
            const unreadyServer = new WebServer({
                port: 0,
                labelLoader,
                getStatus: () => ({ ready: false, lifecycle: { state: 'booting' } })
            });
            await unreadyServer.start();
            const unreadyPort = unreadyServer._server.address().port;
            const res = await new Promise((resolve, reject) => {
                const req = http.request({
                    hostname: '127.0.0.1',
                    port: unreadyPort,
                    path: '/readyz',
                    method: 'GET'
                }, (response) => {
                    let data = '';
                    response.on('data', (chunk) => { data += chunk; });
                    response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(data) }));
                });
                req.on('error', reject);
                req.end();
            });
            await unreadyServer.close();

            expect(res.status).toBe(503);
            expect(res.body.ready).toBe(false);
        });
    });

    describe('GET / (static file)', () => {
        it('should serve index.html', async () => {
            const res = await request('GET', '/');
            expect(res.status).toBe(200);
            expect(res.headers['content-type']).toContain('text/html');
        });

        it('should contain all four tab buttons', async () => {
            const res = await request('GET', '/');
            expect(res.body).toContain('data-tab="status"');
            expect(res.body).toContain('data-tab="labels"');
            expect(res.body).toContain('data-tab="events"');
            expect(res.body).toContain('data-tab="import"');
        });

        it('should contain all four tab panels', async () => {
            const res = await request('GET', '/');
            expect(res.body).toContain('id="tabStatus"');
            expect(res.body).toContain('id="tabLabels"');
            expect(res.body).toContain('id="tabEvents"');
            expect(res.body).toContain('id="tabImport"');
        });

        it('should have status tab active by default', async () => {
            const res = await request('GET', '/');
            // The status tab button should have class="tab-btn active"
            expect(res.body).toMatch(/tab-btn active[^"]*" data-tab="status"/);
            // The status panel should have class="tab-panel active"
            expect(res.body).toMatch(/tab-panel active[^"]*" id="tabStatus"/);
        });

        it('should persist active tab via localStorage in client JS', async () => {
            const res = await request('GET', '/');
            expect(res.body).toContain("localStorage.getItem('activeTab')");
            expect(res.body).toContain("localStorage.setItem('activeTab'");
        });
    });

    describe('Ingress base path', () => {
        let ingressServer;
        let ingressPort;

        afterEach(async () => {
            if (ingressServer) await ingressServer.close();
        });

        it('should strip ingress base path from API requests', async () => {
            const BASE = '/api/hassio_ingress/abc123';
            ingressServer = new WebServer({
                port: 0,
                basePath: BASE,
                _ingressProxyAddresses: LOOPBACK_INGRESS_PROXY,
                labelLoader,
                getStatus: () => ({})
            });
            await ingressServer.start();
            ingressPort = ingressServer._server.address().port;

            const res = await new Promise((resolve, reject) => {
                const req = http.request({
                    hostname: '127.0.0.1',
                    port: ingressPort,
                    path: `${BASE}/api/labels`,
                    method: 'GET',
                    headers: {
                        'X-Ingress-Path': BASE,
                        'X-Hass-Source': 'core.ingress'
                    }
                }, (res) => {
                    let data = '';
                    res.on('data', (chunk) => { data += chunk; });
                    res.on('end', () => {
                        resolve({ status: res.statusCode, body: JSON.parse(data) });
                    });
                });
                req.on('error', reject);
                req.end();
            });

            expect(res.status).toBe(200);
            expect(res.body.labels).toBeDefined();
        });
    });

    describe('CORS', () => {
        it('should handle OPTIONS preflight without an Origin allowlist', async () => {
            const res = await rawRequest(port, 'OPTIONS', '/api/labels', { parseJson: false });
            expect(res.status).toBe(204);
            expect(res.headers['access-control-allow-origin']).toBeUndefined();
        });

        it.each([
            ['OPTIONS', '/api/labels', 'https://ha.local', 'https://ha.local', 'https://ha.local'],
            ['OPTIONS', '/api/labels', 'https://ha.local', 'https://evil.example', undefined],
            ['GET', '/api/status', 'http://trusted.local', 'http://trusted.local', 'http://trusted.local'],
            ['GET', '/api/status', 'http://trusted.local', 'http://evil.com', undefined],
        ])('%s %s allowlist=%s origin=%s => Allow-Origin %s', async (method, pathName, allowlist, origin, expected) => {
            const corsServer = new WebServer({
                port: 0,
                labelLoader,
                allowUnauthenticatedMutations: true,
                maxReadRequestsPerWindow: 1000,
                allowedOrigins: [allowlist],
                getStatus: () => ({})
            });
            await corsServer.start();
            const corsPort = corsServer._server.address().port;
            try {
                const res = await rawRequest(corsPort, method, pathName, {
                    headers: { Origin: origin },
                    parseJson: false
                });
                expect(res.headers['access-control-allow-origin']).toBe(expected);
                if (method === 'OPTIONS') expect(res.status).toBe(204);
            } finally {
                await corsServer.close();
            }
        });
    });

    describe('API key protection', () => {
        let protectedServer;
        let protectedPort;

        afterEach(async () => {
            if (protectedServer) await protectedServer.close();
        });

        it('should require API key for mutating routes', async () => {
            protectedServer = new WebServer({
                port: 0,
                labelLoader,
                apiKey: 'secret-key',
                getStatus: () => ({})
            });
            await protectedServer.start();
            protectedPort = protectedServer._server.address().port;

            const makeReq = (headers = {}) => new Promise((resolve, reject) => {
                const req = http.request({
                    hostname: '127.0.0.1',
                    port: protectedPort,
                    path: '/api/labels',
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json', ...headers }
                }, (res) => {
                    let data = '';
                    res.on('data', (chunk) => { data += chunk; });
                    res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
                });
                req.on('error', reject);
                req.write(JSON.stringify({ '254/56/10': 'Patched' }));
                req.end();
            });

            const unauthorized = await makeReq();
            expect(unauthorized.status).toBe(401);

            const authorized = await makeReq({ 'X-API-Key': 'secret-key' });
            expect(authorized.status).toBe(200);
        });

        // Unit-level coverage of the authorization logic (no live server needed).
        // Requests come from the Supervisor's address unless a test says otherwise.
        const mkReq = (headers = {}, remoteAddress = '172.30.32.2') => ({ headers, socket: { remoteAddress } });

        it('rejects sensitive GET routes without auth on a direct port', async () => {
            const locked = new WebServer({
                port: 0,
                labelLoader,
                getStatus: () => ({ test: true })
            });
            await locked.start();
            const lockedPort = locked._server.address().port;

            const get = (urlPath) => new Promise((resolve, reject) => {
                http.get({ hostname: '127.0.0.1', port: lockedPort, path: urlPath }, (res) => {
                    let data = '';
                    res.on('data', (c) => { data += c; });
                    res.on('end', () => resolve({ status: res.statusCode, body: data }));
                }).on('error', reject);
            });

            expect((await get('/api/labels')).status).toBe(401);
            expect((await get('/api/status')).status).toBe(401);
            expect((await get('/api/dashboard')).status).toBe(401);
            expect((await get('/api/events/stream')).status).toBe(401);
            // Health probes stay public for Supervisor/Docker.
            expect((await get('/healthz')).status).toBe(200);

            await locked.close();
        });

        it('opens the sensitive GET routes as well as writes when the unauthenticated override is on (loopback)', async () => {
            const open = new WebServer({
                port: 0,
                bindHost: '127.0.0.1',
                allowUnauthenticatedMutations: true,
                labelLoader,
                getStatus: () => ({ test: true })
            });
            await open.start();
            const openPort = open._server.address().port;

            const get = (urlPath) => new Promise((resolve, reject) => {
                http.get({ hostname: '127.0.0.1', port: openPort, path: urlPath }, (res) => {
                    res.resume();
                    res.on('end', () => resolve(res.statusCode));
                }).on('error', reject);
            });

            expect(await get('/api/labels')).toBe(200);
            expect(await get('/api/status')).toBe(200);
            expect(await get('/api/dashboard')).toBe(200);
            expect(open._apiAuth.isMutatingRoute('/api/labels', 'PUT')).toBe(true);
            expect(open._apiAuth.isAuthorized(mkReq({}, '127.0.0.1'))).toBe(true);

            await open.close();
        });

        it('allows sensitive GET routes via HA ingress headers without an API key', async () => {
            const BASE = '/api/hassio_ingress/abc123';
            const ingress = new WebServer({
                port: 0,
                basePath: BASE,
                _ingressProxyAddresses: LOOPBACK_INGRESS_PROXY,
                labelLoader,
                getStatus: () => ({ test: true })
            });
            await ingress.start();
            const ingressPort = ingress._server.address().port;

            const res = await new Promise((resolve, reject) => {
                http.get({
                    hostname: '127.0.0.1',
                    port: ingressPort,
                    path: `${BASE}/api/labels`,
                    headers: {
                        'X-Ingress-Path': BASE,
                        'X-Hass-Source': 'core.ingress'
                    }
                }, (response) => {
                    // Drain the body so the socket can close cleanly.
                    response.on('data', () => {});
                    response.on('end', () => resolve({ status: response.statusCode }));
                }).on('error', reject);
            });
            expect(res.status).toBe(200);
            await ingress.close();
        });

        it('does not let a spoofed X-Ingress-Path bypass auth on a standalone deployment', () => {
            // No api key, no ingress basePath, no unauthenticated override.
            const standalone = new WebServer({ port: 0, labelLoader, getStatus: () => ({}) });
            expect(standalone._apiAuth.isAuthorized(mkReq({ 'x-ingress-path': '/api/hassio_ingress/abc' }))).toBe(false);
        });

        it('trusts matching X-Ingress-Path only with X-Hass-Source from HA Core', () => {
            const ingress = new WebServer({ port: 0, labelLoader, getStatus: () => ({}), basePath: '/api/hassio_ingress/abc' });
            expect(ingress._apiAuth.isAuthorized(mkReq({
                'x-ingress-path': '/api/hassio_ingress/abc',
                'x-hass-source': 'core.ingress'
            }))).toBe(true);
            expect(ingress._apiAuth.isAuthorized(mkReq({
                'x-ingress-path': '/api/hassio_ingress/abc'
            }))).toBe(false);
            expect(ingress._apiAuth.isAuthorized(mkReq({
                'x-ingress-path': 'x',
                'x-hass-source': 'core.ingress'
            }))).toBe(false);
            expect(ingress._apiAuth.isAuthorized(mkReq({}))).toBe(false);
        });

        it.each([
            ['the Docker gateway a host-mapped port NATs through', '172.30.32.1'],
            ['another add-on', '172.30.33.5'],
            ['a LAN client', '192.168.1.50'],
            ['loopback', '127.0.0.1'],
            ['an unknown peer', null]
        ])('refuses valid ingress headers from %s', (_label, remoteAddress) => {
            const ingress = new WebServer({ port: 0, labelLoader, getStatus: () => ({}), basePath: '/api/hassio_ingress/abc' });
            expect(ingress._apiAuth.isAuthorized(mkReq({
                'x-ingress-path': '/api/hassio_ingress/abc',
                'x-hass-source': 'core.ingress'
            }, remoteAddress))).toBe(false);
        });

        it('accepts the Supervisor address in its IPv4-mapped IPv6 form', () => {
            const ingress = new WebServer({ port: 0, labelLoader, getStatus: () => ({}), basePath: '/api/hassio_ingress/abc' });
            expect(ingress._apiAuth.isAuthorized(mkReq({
                'x-ingress-path': '/api/hassio_ingress/abc',
                'x-hass-source': 'core.ingress'
            }, '::ffff:172.30.32.2'))).toBe(true);
        });

        it('rejects forged ingress headers sent straight to the port when no API key is set', async () => {
            const BASE = '/api/hassio_ingress/abc123';
            const exposed = new WebServer({ port: 0, basePath: BASE, labelLoader, getStatus: () => ({}) });
            await exposed.start();
            const exposedPort = exposed._server.address().port;

            const res = await new Promise((resolve, reject) => {
                http.get({
                    hostname: '127.0.0.1',
                    port: exposedPort,
                    path: '/api/labels',
                    headers: { 'X-Ingress-Path': BASE, 'X-Hass-Source': 'core.ingress' }
                }, (response) => {
                    response.on('data', () => {});
                    response.on('end', () => resolve({ status: response.statusCode }));
                }).on('error', reject);
            });

            await exposed.close();
            expect(res.status).toBe(401);
        });

        it('accepts the API key via Bearer or X-API-Key and rejects wrong/short keys', () => {
            const s = new WebServer({ port: 0, labelLoader, getStatus: () => ({}), apiKey: 'secret-key' });
            expect(s._apiAuth.isAuthorized(mkReq({ authorization: 'Bearer secret-key' }))).toBe(true);
            expect(s._apiAuth.isAuthorized(mkReq({ 'x-api-key': 'secret-key' }))).toBe(true);
            expect(s._apiAuth.isAuthorized(mkReq({ authorization: 'Bearer nope' }))).toBe(false);
            expect(s._apiAuth.isAuthorized(mkReq({ 'x-api-key': 'short' }))).toBe(false);
            expect(s._apiAuth.isAuthorized(mkReq({ 'x-api-key': 'secret-key-extra' }))).toBe(false);
            expect(s._apiAuth.isAuthorized(mkReq({}))).toBe(false);
        });

        it('trims configured API keys so padded secrets still authenticate', () => {
            const s = new WebServer({
                port: 0,
                labelLoader,
                getStatus: () => ({}),
                apiKey: '  secret-key  '
            });
            expect(s.apiKey).toBe('secret-key');
            expect(s._apiAuth.apiKey).toBe('secret-key');
            expect(s._apiAuth.isAuthorized(mkReq({ 'x-api-key': 'secret-key' }))).toBe(true);
            expect(s._apiAuth.isAuthorized(mkReq({ authorization: 'Bearer secret-key' }))).toBe(true);
        });

        it('treats whitespace-only API keys as unset (401 on mutation without ingress)', async () => {
            protectedServer = new WebServer({
                port: 0,
                labelLoader,
                apiKey: '   ',
                getStatus: () => ({})
            });
            expect(protectedServer.apiKey).toBeNull();
            await protectedServer.start();
            protectedPort = protectedServer._server.address().port;

            const res = await new Promise((resolve, reject) => {
                const req = http.request({
                    hostname: '127.0.0.1',
                    port: protectedPort,
                    path: '/api/labels',
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' }
                }, (response) => {
                    let data = '';
                    response.on('data', (chunk) => { data += chunk; });
                    response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(data) }));
                });
                req.on('error', reject);
                req.write(JSON.stringify({ '254/56/10': 'Patched' }));
                req.end();
            });
            expect(res.status).toBe(401);
        });

        it('warns once when a configured API key trims to empty', () => {
            const warnSpy = jest.spyOn(console, 'warn');
            const blank = new WebServer({ port: 0, labelLoader, getStatus: () => ({}), apiKey: '   ' });
            expect(blank.apiKey).toBeNull();
            const blankWarnings = warnSpy.mock.calls.filter(
                (args) => typeof args[0] === 'string' && args[0].includes('empty after trimming')
            );
            expect(blankWarnings).toHaveLength(1);
        });

        it('should honor maxBodySizeBytes override for body-size enforcement', () => {
            const tiny = new WebServer({
                port: 0,
                labelLoader,
                getStatus: () => ({}),
                maxBodySizeBytes: 4096
            });
            expect(tiny.maxBodySizeBytes).toBe(4096);

            const defaultBody = new WebServer({
                port: 0,
                labelLoader,
                getStatus: () => ({})
            });
            expect(defaultBody.maxBodySizeBytes).toBe(resolveSetting({}, 'webMaxBodySizeBytes'));
        });

        it('honors web timeout/window overrides and falls back to documented defaults', () => {
            const custom = new WebServer({
                port: 0,
                labelLoader,
                getStatus: () => ({}),
                activeDeviceWindowMs: 3600000,
                haAreasCacheTtlMs: 5000,
                haApiTimeoutMs: 1000
            });
            expect(custom.activeDeviceWindowMs).toBe(3600000);
            expect(custom.haAreasCacheTtlMs).toBe(5000);
            expect(custom.haApiTimeoutMs).toBe(1000);

            const defaults = new WebServer({ port: 0, labelLoader, getStatus: () => ({}) });
            expect(defaults.activeDeviceWindowMs).toBe(resolveSetting({}, 'web_active_device_window_ms'));
            expect(defaults.haAreasCacheTtlMs).toBe(resolveSetting({}, 'web_ha_areas_cache_ttl_ms'));
            expect(defaults.haApiTimeoutMs).toBe(resolveSetting({}, 'web_ha_api_timeout_ms'));
            expect(defaults.rateLimitWindowMs).toBe(resolveSetting({}, 'webRateLimitWindowMs'));
            expect(defaults.maxMutationRequestsPerWindow).toBe(resolveSetting({}, 'web_mutation_rate_limit_per_minute'));
            expect(defaults.maxReadRequestsPerWindow).toBe(resolveSetting({}, 'web_read_rate_limit_per_minute'));
            expect(defaults.maxAuthFailuresPerWindow).toBe(resolveSetting({}, 'web_auth_failure_rate_limit_per_minute'));
            expect(defaults.maxTrackedSources).toBe(resolveSetting({}, 'webRateLimitMaxTrackedSources'));
            expect(defaults.maxDashboardDevices).toBe(resolveSetting({}, 'webDashboardMaxDevices'));
            expect(defaults._rateLimiter.maxTrackedSources).toBe(defaults.maxTrackedSources);
            expect(defaults._readRateLimiter.maxTrackedSources).toBe(defaults.maxTrackedSources);
            expect(defaults._authFailureLimiter.maxTrackedSources).toBe(defaults.maxTrackedSources);
        });

        it('passes SQLite import limits to the project parser, defaulting from the schema', () => {
            const defaults = new WebServer({ port: 0, labelLoader: {} })._labelRoutes._parser;
            expect(defaults.sqliteTimeoutMs).toBe(resolveSetting({}, 'labelImportSqliteTimeoutMs'));
            expect(defaults.maxSqliteRows).toBe(resolveSetting({}, 'labelImportSqliteMaxRows'));

            const custom = new WebServer({ port: 0, labelLoader: {}, sqliteTimeoutMs: 90000, maxSqliteRows: 7 })._labelRoutes._parser;
            expect(custom.sqliteTimeoutMs).toBe(90000);
            expect(custom.maxSqliteRows).toBe(7);
        });

        it('honors webRateLimitMaxTrackedSources override for all three limiters', () => {
            const custom = new WebServer({
                port: 0,
                labelLoader,
                getStatus: () => ({}),
                maxTrackedSources: 42
            });
            expect(custom.maxTrackedSources).toBe(42);
            expect(custom._rateLimiter.maxTrackedSources).toBe(42);
            expect(custom._readRateLimiter.maxTrackedSources).toBe(42);
            expect(custom._authFailureLimiter.maxTrackedSources).toBe(42);
        });

        it('should reject mutating routes by default when no API key is configured', async () => {
            const defaultServer = new WebServer({
                port: 0,
                labelLoader,
                getStatus: () => ({})
            });
            await defaultServer.start();
            const defaultPort = defaultServer._server.address().port;

            const res = await new Promise((resolve, reject) => {
                const req = http.request({
                    hostname: '127.0.0.1',
                    port: defaultPort,
                    path: '/api/labels',
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' }
                }, (response) => {
                    let data = '';
                    response.on('data', (chunk) => { data += chunk; });
                    response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(data) }));
                });
                req.on('error', reject);
                req.write(JSON.stringify({ '254/56/10': 'Patched' }));
                req.end();
            });
            await defaultServer.close();

            expect(res.status).toBe(401);
        });

        it('should allow unauthenticated mutating routes only with explicit override', async () => {
            protectedServer = new WebServer({
                port: 0,
                labelLoader,
                allowUnauthenticatedMutations: true,
                getStatus: () => ({})
            });
            await protectedServer.start();
            protectedPort = protectedServer._server.address().port;

            const res = await new Promise((resolve, reject) => {
                const req = http.request({
                    hostname: '127.0.0.1',
                    port: protectedPort,
                    path: '/api/labels',
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' }
                }, (response) => {
                    let data = '';
                    response.on('data', (chunk) => { data += chunk; });
                    response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(data) }));
                });
                req.on('error', reject);
                req.write(JSON.stringify({ '254/56/10': 'Patched' }));
                req.end();
            });

            expect(res.status).toBe(200);
        });
    });

    describe('Ingress authentication (HA-authenticated requests)', () => {
        let ingressServer;
        let ingressPort;
        const BASE = '/api/hassio_ingress/abc123';

        afterEach(async () => {
            if (ingressServer) await ingressServer.close();
            ingressServer = null;
        });

        const patchThroughIngress = (port, headers = {}) => new Promise((resolve, reject) => {
            const req = http.request({
                hostname: '127.0.0.1',
                port,
                path: `${BASE}/api/labels`,
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json', ...headers }
            }, (res) => {
                let data = '';
                res.on('data', (chunk) => { data += chunk; });
                res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
            });
            req.on('error', reject);
            req.write(JSON.stringify({ '254/56/10': 'Patched' }));
            req.end();
        });

        it('allows a mutation that arrives via HA Ingress when no API key is set (default add-on install)', async () => {
            // Reproduces the user bug: a default HA add-on install has no
            // web_api_key and web_allow_unauthenticated_mutations=false. The
            // bundled UI is served through ingress, which HA has already
            // authenticated, so the Supervisor-injected X-Ingress-Path header
            // must be trusted. Previously this returned 401 "Unauthorized".
            ingressServer = new WebServer({
                port: 0,
                basePath: BASE,
                _ingressProxyAddresses: LOOPBACK_INGRESS_PROXY,
                labelLoader,
                getStatus: () => ({})
            });
            await ingressServer.start();
            ingressPort = ingressServer._server.address().port;

            const res = await patchThroughIngress(ingressPort, {
                'X-Ingress-Path': BASE,
                'X-Hass-Source': 'core.ingress'
            });
            expect(res.status).toBe(200);
        });

        it('rejects a spoofed non-matching X-Ingress-Path even in ingress mode', async () => {
            ingressServer = new WebServer({
                port: 0,
                basePath: BASE,
                _ingressProxyAddresses: LOOPBACK_INGRESS_PROXY,
                labelLoader,
                getStatus: () => ({})
            });
            await ingressServer.start();
            ingressPort = ingressServer._server.address().port;

            const res = await patchThroughIngress(ingressPort, {
                'X-Ingress-Path': 'x',
                'X-Hass-Source': 'core.ingress'
            });
            expect(res.status).toBe(401);
        });

        it('rejects matching X-Ingress-Path without X-Hass-Source', async () => {
            ingressServer = new WebServer({
                port: 0,
                basePath: BASE,
                _ingressProxyAddresses: LOOPBACK_INGRESS_PROXY,
                labelLoader,
                getStatus: () => ({})
            });
            await ingressServer.start();
            ingressPort = ingressServer._server.address().port;

            const res = await patchThroughIngress(ingressPort, { 'X-Ingress-Path': BASE });
            expect(res.status).toBe(401);
        });

        it('still rejects a non-ingress unauthenticated mutation when no API key is set', async () => {
            // A direct request (no X-Ingress-Path) must remain blocked so an
            // exposed port is not opened up by the ingress trust.
            ingressServer = new WebServer({
                port: 0,
                basePath: BASE,
                _ingressProxyAddresses: LOOPBACK_INGRESS_PROXY,
                labelLoader,
                getStatus: () => ({})
            });
            await ingressServer.start();
            ingressPort = ingressServer._server.address().port;

            const res = await patchThroughIngress(ingressPort);
            expect(res.status).toBe(401);
        });

        it('ignores X-Ingress-Path when the server is not running in ingress mode', async () => {
            // Without basePath the server is not behind ingress; a spoofed
            // X-Ingress-Path header must not grant access.
            ingressServer = new WebServer({
                port: 0,
                labelLoader,
                getStatus: () => ({})
            });
            await ingressServer.start();
            ingressPort = ingressServer._server.address().port;

            const res = await new Promise((resolve, reject) => {
                const req = http.request({
                    hostname: '127.0.0.1',
                    port: ingressPort,
                    path: '/api/labels',
                    method: 'PATCH',
                    headers: {
                        'Content-Type': 'application/json',
                        'X-Ingress-Path': '/spoofed',
                        'X-Hass-Source': 'core.ingress'
                    }
                }, (response) => {
                    let data = '';
                    response.on('data', (chunk) => { data += chunk; });
                    response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(data) }));
                });
                req.on('error', reject);
                req.write(JSON.stringify({ '254/56/10': 'Patched' }));
                req.end();
            });

            expect(res.status).toBe(401);
        });

        it('allows genuine ingress requests even when an API key is configured', async () => {
            // web_api_key hardens the host-mapped port; the bundled UI never
            // sends it, so Ingress must still work with only HA's ingress
            // markers (plus the Supervisor proxy peer check).
            ingressServer = new WebServer({
                port: 0,
                basePath: BASE,
                _ingressProxyAddresses: LOOPBACK_INGRESS_PROXY,
                labelLoader,
                apiKey: 'secret-key',
                getStatus: () => ({})
            });
            await ingressServer.start();
            ingressPort = ingressServer._server.address().port;

            const ok = await patchThroughIngress(ingressPort, {
                'X-Ingress-Path': BASE,
                'X-Hass-Source': 'core.ingress'
            });
            expect(ok.status).toBe(200);
        });

        it('still requires the API key on non-ingress requests when configured', async () => {
            ingressServer = new WebServer({
                port: 0,
                basePath: BASE,
                _ingressProxyAddresses: LOOPBACK_INGRESS_PROXY,
                labelLoader,
                apiKey: 'secret-key',
                getStatus: () => ({})
            });
            await ingressServer.start();
            ingressPort = ingressServer._server.address().port;

            const denied = await new Promise((resolve, reject) => {
                const req = http.request({
                    hostname: '127.0.0.1',
                    port: ingressPort,
                    path: '/api/labels',
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json', 'Content-Length': 2 }
                }, (response) => {
                    response.resume();
                    response.on('end', () => resolve({ status: response.statusCode }));
                });
                req.on('error', reject);
                req.write('{}');
                req.end();
            });
            expect(denied.status).toBe(401);

            const ok = await new Promise((resolve, reject) => {
                const body = JSON.stringify({ '254/56/10': 'Patched' });
                const req = http.request({
                    hostname: '127.0.0.1',
                    port: ingressPort,
                    path: '/api/labels',
                    method: 'PATCH',
                    headers: {
                        'Content-Type': 'application/json',
                        'Content-Length': Buffer.byteLength(body),
                        'X-API-Key': 'secret-key'
                    }
                }, (response) => {
                    response.resume();
                    response.on('end', () => resolve({ status: response.statusCode }));
                });
                req.on('error', reject);
                req.write(body);
                req.end();
            });
            expect(ok.status).toBe(200);
        });
    });

    describe('Ingress base path applied after startup (GitHub #33)', () => {
        // Reproduces the add-on lifecycle: the web server starts before the
        // Supervisor API lookup completes, so basePath is initially empty and
        // every gated route 401s; once discovery returns the ingress entry it
        // is applied via setBasePath() and ingress-authenticated requests pass.
        // Note: the Supervisor ingress proxy strips the entry prefix before
        // forwarding, so real ingress traffic arrives at unprefixed paths with
        // X-Ingress-Path carrying the entry.
        let lateServer;
        let latePort;
        const BASE = '/api/hassio_ingress/discovered456';

        afterEach(async () => {
            if (lateServer) await lateServer.close();
            lateServer = null;
        });

        const startLateServer = async () => {
            lateServer = new WebServer({
                port: 0,
                _ingressProxyAddresses: LOOPBACK_INGRESS_PROXY,
                labelLoader,
                getStatus: () => ({})
            });
            await lateServer.start();
            latePort = lateServer._server.address().port;
        };

        const putViaIngress = (headers = {}) => new Promise((resolve, reject) => {
            const req = http.request({
                hostname: '127.0.0.1',
                port: latePort,
                path: '/api/labels',
                method: 'PUT',
                headers: { 'Content-Type': 'application/json', ...headers }
            }, (res) => {
                let data = '';
                res.on('data', (chunk) => { data += chunk; });
                res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
            });
            req.on('error', reject);
            req.write(JSON.stringify({ labels: { '254/56/10': 'Saved via ingress' } }));
            req.end();
        });

        const getViaIngress = (route, headers = {}) => new Promise((resolve, reject) => {
            const req = http.request({
                hostname: '127.0.0.1',
                port: latePort,
                path: route,
                method: 'GET',
                headers: { ...headers }
            }, (res) => {
                let data = '';
                res.on('data', (chunk) => { data += chunk; });
                res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
            });
            req.on('error', reject);
            req.end();
        });

        it('denies ingress-looking requests until the base path is known, then allows them once applied', async () => {
            await startLateServer();

            // Discovery not yet complete: even a well-formed ingress request 401s.
            const early = await putViaIngress({
                'X-Ingress-Path': BASE,
                'X-Hass-Source': 'core.ingress'
            });
            expect(early.status).toBe(401);

            lateServer.setBasePath(BASE);

            const after = await putViaIngress({
                'X-Ingress-Path': BASE,
                'X-Hass-Source': 'core.ingress'
            });
            expect(after.status).toBe(200);
            expect(after.body.labels['254/56/10']).toBe('Saved via ingress');

            // Sensitive reads (e.g. the Status tab) work through ingress too.
            const status = await getViaIngress('/api/status', {
                'X-Ingress-Path': BASE,
                'X-Hass-Source': 'core.ingress'
            });
            expect(status.status).toBe(200);
        });

        it('still rejects a spoofed X-Ingress-Path that does not match the discovered base path', async () => {
            await startLateServer();
            lateServer.setBasePath(BASE);

            const spoofed = await putViaIngress({
                'X-Ingress-Path': '/api/hassio_ingress/someone-else',
                'X-Hass-Source': 'core.ingress'
            });
            expect(spoofed.status).toBe(401);
        });

        it('normalizes a trailing slash on the applied base path', async () => {
            await startLateServer();
            lateServer.setBasePath(`${BASE}/`);

            const res = await putViaIngress({
                'X-Ingress-Path': BASE,
                'X-Hass-Source': 'core.ingress'
            });
            expect(res.status).toBe(200);
        });

        it('does not log the ingress session token when basePath is set at startup', async () => {
            const secretPath = '/api/hassio_ingress/super-secret-session-token';
            const ingressServer = new WebServer({
                port: 0,
                bindHost: '127.0.0.1',
                basePath: secretPath,
                labelLoader,
                getStatus: () => ({})
            });
            const infoSpy = jest.spyOn(ingressServer.logger, 'info');
            try {
                await ingressServer.start();
                const logged = infoSpy.mock.calls.map((c) => c.join(' ')).join('\n');
                expect(logged).toContain('(ingress path configured)');
                expect(logged).not.toContain('super-secret-session-token');
                expect(logged).not.toContain(secretPath);
            } finally {
                await ingressServer.close();
            }
        });
    });

    describe('Mutation rate limiting', () => {
        let limitedServer;
        let limitedPort;

        afterEach(async () => {
            if (limitedServer) await limitedServer.close();
        });

        it('returns 429 when mutating requests exceed per-minute limit', async () => {
            limitedServer = new WebServer({
                port: 0,
                labelLoader,
                allowUnauthenticatedMutations: true,
                maxMutationRequestsPerWindow: 1,
                getStatus: () => ({})
            });
            await limitedServer.start();
            limitedPort = limitedServer._server.address().port;

            const doPatch = () => new Promise((resolve, reject) => {
                const req = http.request({
                    hostname: '127.0.0.1',
                    port: limitedPort,
                    path: '/api/labels',
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' }
                }, (res) => {
                    let data = '';
                    res.on('data', (chunk) => { data += chunk; });
                    res.on('end', () => {
                        let body;
                        try {
                            body = JSON.parse(data);
                        } catch {
                            body = data;
                        }
                        resolve({ status: res.statusCode, body });
                    });
                });
                req.on('error', reject);
                req.write(JSON.stringify({ '254/56/10': 'Updated' }));
                req.end();
            });

            const first = await doPatch();
            expect(first.status).toBe(200);

            const second = await doPatch();
            expect(second.status).toBe(429);
            expect(second.body).toEqual({ error: 'Too many requests' });
        });

        it('does not apply the mutation limiter to sensitive GET traffic', async () => {
            // Mutation budget is 1 per window; reads use a separate bucket.
            limitedServer = new WebServer({
                port: 0,
                labelLoader,
                allowUnauthenticatedMutations: true,
                maxMutationRequestsPerWindow: 1,
                maxReadRequestsPerWindow: 1000,
                getStatus: () => ({})
            });
            await limitedServer.start();
            limitedPort = limitedServer._server.address().port;

            for (let i = 0; i < 5; i++) {
                const r = await rawRequest(limitedPort, 'GET', '/api/labels');
                expect(r.status).toBe(200);
            }
        });

        it.each([
            [2, 2, 200],
            [2, 3, 429],
        ])('sensitive GET rate limit: max=%i request#%i => %i', async (maxRead, requestNumber, expectedStatus) => {
            limitedServer = new WebServer({
                port: 0,
                labelLoader,
                allowUnauthenticatedMutations: true,
                maxReadRequestsPerWindow: maxRead,
                getStatus: () => ({})
            });
            await limitedServer.start();
            limitedPort = limitedServer._server.address().port;

            let last;
            for (let i = 1; i <= requestNumber; i++) {
                last = await rawRequest(limitedPort, 'GET', '/api/status');
            }
            expect(last.status).toBe(expectedStatus);
            if (expectedStatus === 429) {
                expect(last.body).toEqual({ error: 'Too many requests' });
            }
        });

        it('removes dormant source entries after the rate limit window passes', () => {
            const limiter = new RateLimiter({ windowMs: 1000, maxRequests: 5 });

            const ipA = { headers: {}, socket: { remoteAddress: '192.168.1.10' } };
            const ipB = { headers: {}, socket: { remoteAddress: '192.168.1.11' } };

            const nowSpy = jest.spyOn(Date, 'now');
            nowSpy.mockReturnValue(1000);
            expect(limiter.isLimited(ipA)).toBe(false);
            expect(limiter._requestLog.has('192.168.1.10')).toBe(true);

            nowSpy.mockReturnValue(2501);
            expect(limiter.isLimited(ipB)).toBe(false);
            expect(limiter._requestLog.has('192.168.1.10')).toBe(false);
            expect(limiter._requestLog.has('192.168.1.11')).toBe(true);
        });
    });

    describe('Constructor options', () => {
        it('warns when bound off loopback without an API key', () => {
            new WebServer({
                labelLoader,
                bindHost: '0.0.0.0',
                getStatus: () => ({})
            });
            expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('web_api_key'));
        });

        it('does not warn about a missing API key on loopback', () => {
            console.warn.mockClear();
            new WebServer({
                labelLoader,
                bindHost: '127.0.0.1',
                getStatus: () => ({})
            });
            expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining('web_api_key'));
        });

        it('warns that reads are unauthenticated too when the override is enabled', () => {
            console.warn.mockClear();
            new WebServer({
                labelLoader,
                bindHost: '127.0.0.1',
                allowUnauthenticatedMutations: true,
                getStatus: () => ({})
            });
            expect(console.warn).toHaveBeenCalledWith(
                expect.stringMatching(/label writes and the status, dashboard, labels and event-stream reads are unauthenticated/)
            );
        });

        it('refuses allowUnauthenticatedMutations when bindHost is not loopback', () => {
            const s = new WebServer({
                labelLoader,
                bindHost: '0.0.0.0',
                allowUnauthenticatedMutations: true,
                getStatus: () => ({})
            });
            expect(s.allowUnauthenticatedMutations).toBe(false);
            expect(s._apiAuth.allowUnauthenticatedMutations).toBe(false);
        });

        it.each(['127.0.0.1', '::1', 'localhost', '::ffff:127.0.0.1'])('allows unauthenticated mutations on loopback bindHost=%s', (bindHost) => {
            const s = new WebServer({
                labelLoader,
                bindHost,
                allowUnauthenticatedMutations: true,
                getStatus: () => ({})
            });
            expect(s.allowUnauthenticatedMutations).toBe(true);
        });

        it('accepts allowedOrigins as a comma-separated string', () => {
            const s = new WebServer({
                labelLoader,
                allowedOrigins: 'https://a.local, https://b.local',
                getStatus: () => ({})
            });
            expect(s.allowedOrigins).toEqual(['https://a.local', 'https://b.local']);
        });

        it('sets allowedOrigins to null for empty string', () => {
            const s = new WebServer({ labelLoader, allowedOrigins: '', getStatus: () => ({}) });
            expect(s.allowedOrigins).toBeNull();
        });
    });

    describe('Static file serving', () => {
        it('returns 200 and falls back to index.html for unknown SPA routes', async () => {
            const res = await request('GET', '/some-nonexistent-route');
            // SPA fallback: index.html exists, so should get 200 text/html
            expect(res.status).toBe(200);
            expect(res.headers['content-type']).toContain('text/html');
        });

        it('returns 404 when SPA fallback index.html does not exist', () => {
            const fakeRes = { writeHead: jest.fn(), end: jest.fn(), setHeader: jest.fn(), pipe: jest.fn() };
            const staticFiles = new StaticFileServer({ logger: { error: jest.fn() } });

            const existsSpy = jest.spyOn(fs, 'existsSync').mockReturnValue(false);
            staticFiles.serve('/no-such-file.json', fakeRes);
            existsSpy.mockRestore();

            expect(fakeRes.writeHead).toHaveBeenCalledWith(404);
            expect(fakeRes.end).toHaveBeenCalledWith('Not Found');
        });
    });

    describe('Error handling', () => {
        it('returns 500 when PUT /api/labels labelLoader.save throws', async () => {
            jest.spyOn(labelLoader, 'save').mockImplementationOnce(() => { throw new Error('disk full at /tmp/secret'); });
            const res = await request('PUT', '/api/labels', JSON.stringify({ labels: { '254/56/1': 'Test' } }));
            expect(res.status).toBe(500);
            expect(res.body.error).toBe('Failed to save labels');
            expect(JSON.stringify(res.body)).not.toMatch(/disk full|\/tmp\/secret/);
        });

        it('returns 500 when PATCH /api/labels labelLoader.save throws', async () => {
            jest.spyOn(labelLoader, 'save').mockImplementationOnce(() => { throw new Error('disk full at /tmp/secret'); });
            const res = await request('PATCH', '/api/labels', JSON.stringify({ '254/56/1': 'Test' }));
            expect(res.status).toBe(500);
            expect(res.body.error).toBe('Failed to save labels');
            expect(JSON.stringify(res.body)).not.toMatch(/disk full|\/tmp\/secret/);
        });

        it('returns 400 when PATCH body is null JSON', async () => {
            const res = await request('PATCH', '/api/labels', 'null');
            expect(res.status).toBe(400);
        });

        it('returns 400 when PATCH body is malformed JSON', async () => {
            const res = await request('PATCH', '/api/labels', '{bad json}');
            expect(res.status).toBe(400);
            expect(res.body.error).toBe('Invalid JSON');
        });
    });

    describe('POST /api/labels/import', () => {
        let parseSpy;

        beforeEach(() => {
            parseSpy = jest.spyOn(CbusProjectParser.prototype, 'parse').mockResolvedValue({
                labels: { '254/56/1': 'Imported Light' },
                networks: [254],
                stats: { total: 1 }
            });
        });

        afterEach(() => {
            parseSpy.mockRestore();
        });

        it('imports labels from raw body', async () => {
            const res = await new Promise((resolve, reject) => {
                const body = Buffer.from('<xml>fake</xml>');
                const req = http.request({
                    hostname: '127.0.0.1',
                    port,
                    path: '/api/labels/import',
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/octet-stream',
                        'Content-Length': body.length
                    }
                }, (response) => {
                    let data = '';
                    response.on('data', (chunk) => { data += chunk; });
                    response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(data) }));
                });
                req.on('error', reject);
                req.write(body);
                req.end();
            });
            expect(res.status).toBe(200);
            expect(res.body.imported).toBe(1);
            expect(res.body.saved).toBe(true);
        });

        it('returns a scope=labels-only notice so users do not assume the C-Gate project itself was loaded', async () => {
            const res = await new Promise((resolve, reject) => {
                const body = Buffer.from('<xml>fake</xml>');
                const req = http.request({
                    hostname: '127.0.0.1',
                    port,
                    path: '/api/labels/import',
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/octet-stream',
                        'Content-Length': body.length
                    }
                }, (response) => {
                    let data = '';
                    response.on('data', (chunk) => { data += chunk; });
                    response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(data) }));
                });
                req.on('error', reject);
                req.write(body);
                req.end();
            });
            expect(res.status).toBe(200);
            expect(res.body.scope).toBe('labels-only');
            expect(res.body.notice).toMatch(/labels only/i);
            expect(res.body.notice).toMatch(/managed mode/i);
            expect(res.body.notice).toMatch(/\/share\/cgate\/tag/);
        });

        it('merges imported labels with existing when merge=true', async () => {
            const res = await new Promise((resolve, reject) => {
                const body = Buffer.from('<xml>fake</xml>');
                const req = http.request({
                    hostname: '127.0.0.1',
                    port,
                    path: '/api/labels/import?merge=true',
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/octet-stream',
                        'Content-Length': body.length
                    }
                }, (response) => {
                    let data = '';
                    response.on('data', (chunk) => { data += chunk; });
                    response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(data) }));
                });
                req.on('error', reject);
                req.write(body);
                req.end();
            });
            expect(res.status).toBe(200);
            // merged: existing 2 labels + 1 imported (they may overlap, but total >= 1)
            expect(res.body.merged).toBe(true);
            expect(res.body.total).toBeGreaterThanOrEqual(1);
        });

        it('strips previously-saved group-255 terminator labels on import (GitHub issue #41)', async () => {
            // Simulate a label file polluted by an earlier import of a Toolkit
            // project DB, which writes a '<Unused>' group-255 row per app.
            fs.writeFileSync(labelFile, JSON.stringify({
                version: 1,
                source: 'test',
                labels: { '254/56/10': 'Kitchen', '254/56/255': '<Unused>' }
            }));
            labelLoader.load();

            const res = await request('POST', '/api/labels/import?merge=true', Buffer.from('<xml>fake</xml>'),
                { 'Content-Type': 'application/octet-stream' });

            expect(res.status).toBe(200);
            const saved = labelLoader.getLabelsObject();
            expect(saved['254/56/255']).toBeUndefined();
            expect(saved['254/56/10']).toBe('Kitchen');
            expect(saved['254/56/1']).toBe('Imported Light');
            expect(Object.keys(saved).some((k) => k.endsWith('/255'))).toBe(false);
        });

        it('returns 400 when parse throws', async () => {
            parseSpy.mockRejectedValueOnce(new Error('bad file'));
            const res = await new Promise((resolve, reject) => {
                const body = Buffer.from('garbage');
                const req = http.request({
                    hostname: '127.0.0.1',
                    port,
                    path: '/api/labels/import',
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/octet-stream',
                        'Content-Length': body.length
                    }
                }, (response) => {
                    let data = '';
                    response.on('data', (chunk) => { data += chunk; });
                    response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(data) }));
                });
                req.on('error', reject);
                req.write(body);
                req.end();
            });
            expect(res.status).toBe(400);
            expect(res.body.error).toBe('Invalid or unsupported project file');
        });

        it('returns 400 when no body is sent', async () => {
            const res = await new Promise((resolve, reject) => {
                const req = http.request({
                    hostname: '127.0.0.1',
                    port,
                    path: '/api/labels/import',
                    method: 'POST',
                    headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': 0 }
                }, (response) => {
                    let data = '';
                    response.on('data', (chunk) => { data += chunk; });
                    response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(data) }));
                });
                req.on('error', reject);
                req.end();
            });
            expect(res.status).toBe(400);
        });

        it('imports labels from multipart/form-data upload', async () => {
            const fileContent = Buffer.from('<xml>fake</xml>');
            const boundary = 'TestBoundary123';
            const body = Buffer.concat([
                Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="labels.xml"\r\n\r\n`),
                fileContent,
                Buffer.from(`\r\n--${boundary}--\r\n`)
            ]);

            const res = await new Promise((resolve, reject) => {
                const req = http.request({
                    hostname: '127.0.0.1',
                    port,
                    path: '/api/labels/import',
                    method: 'POST',
                    headers: {
                        'Content-Type': `multipart/form-data; boundary=${boundary}`,
                        'Content-Length': body.length
                    }
                }, (response) => {
                    let data = '';
                    response.on('data', (chunk) => { data += chunk; });
                    response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(data) }));
                });
                req.on('error', reject);
                req.write(body);
                req.end();
            });
            expect(res.status).toBe(200);
            expect(res.body.imported).toBe(1);
        });

        it('returns 400 for multipart with no file part', async () => {
            const boundary = 'TestBoundary456';
            // No Content-Disposition with filename
            const body = Buffer.from(
                `--${boundary}\r\nContent-Disposition: form-data; name="notafile"\r\n\r\nhello\r\n--${boundary}--\r\n`
            );

            const res = await new Promise((resolve, reject) => {
                const req = http.request({
                    hostname: '127.0.0.1',
                    port,
                    path: '/api/labels/import',
                    method: 'POST',
                    headers: {
                        'Content-Type': `multipart/form-data; boundary=${boundary}`,
                        'Content-Length': body.length
                    }
                }, (response) => {
                    let data = '';
                    response.on('data', (chunk) => { data += chunk; });
                    response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(data) }));
                });
                req.on('error', reject);
                req.write(body);
                req.end();
            });
            expect(res.status).toBe(400);
        });

        it('returns 400 with a helpful message when label file path is not configured', async () => {
            // GitHub issue #3: reach the import handler with no file path set.
            const originalFilePath = labelLoader.filePath;
            labelLoader.filePath = null;
            try {
                const res = await request('POST', '/api/labels/import', Buffer.from('<xml>fake</xml>'),
                    { 'Content-Type': 'application/octet-stream' });
                expect(res.status).toBe(400);
                expect(res.body.error).toMatch(/label file path not configured/i);
                expect(res.body.error).toMatch(/cbus_label_file/);
            } finally {
                labelLoader.filePath = originalFilePath;
            }
        });
    });

    describe('request body size limit', () => {
        it('destroys the request socket after sending 413', () => {
            const { sendJSONAndClose } = require('../src/web/httpHelpers');
            const req = { destroy: jest.fn() };
            const res = {
                writeHead: jest.fn(),
                end: jest.fn((body, cb) => { if (cb) cb(); })
            };
            sendJSONAndClose(req, res, 413, { error: 'Payload too large' });
            expect(res.writeHead).toHaveBeenCalledWith(413, expect.any(Object));
            expect(req.destroy).toHaveBeenCalled();
        });

        it('resolves BODY_TOO_LARGE and pauses the request when body exceeds 10MB', async () => {
            const EventEmitter = require('events');
            const mockReq = new EventEmitter();
            mockReq.pause = jest.fn();
            mockReq.destroy = jest.fn();

            const resultPromise = readRequestBody(mockReq);
            const bigChunk = Buffer.alloc(11 * 1024 * 1024);
            mockReq.emit('data', bigChunk);

            const result = await resultPromise;
            expect(result).toBe(BODY_TOO_LARGE);
            expect(mockReq.pause).toHaveBeenCalled();
            expect(mockReq.destroy).not.toHaveBeenCalled();
        });

        it('resolves BODY_TOO_LARGE for raw body when body exceeds 10MB', async () => {
            const EventEmitter = require('events');
            const mockReq = new EventEmitter();
            mockReq.pause = jest.fn();
            mockReq.destroy = jest.fn();

            const resultPromise = readRequestBody(mockReq, 10 * 1024 * 1024, { raw: true });
            mockReq.emit('data', Buffer.alloc(11 * 1024 * 1024));

            const result = await resultPromise;
            expect(result).toBe(BODY_TOO_LARGE);
            expect(mockReq.pause).toHaveBeenCalled();
        });

        it('resolves null on request error (distinct from too-large)', async () => {
            const EventEmitter = require('events');
            const mockReq = new EventEmitter();
            mockReq.destroy = jest.fn();
            const resultPromise = readRequestBody(mockReq);
            mockReq.emit('error', new Error('socket hang up'));
            expect(await resultPromise).toBeNull();
        });
    });

    describe('Server startup error', () => {
        it('rejects when server emits an error event during start', async () => {
            const badServer = new WebServer({ port: 0, labelLoader, getStatus: () => ({}) });
            // Start once to occupy the port
            await badServer.start();
            const occupiedPort = badServer._server.address().port;

            const dupServer = new WebServer({ port: occupiedPort, labelLoader, getStatus: () => ({}) });
            await expect(dupServer.start()).rejects.toThrow();
            await badServer.close();
        });

        it('applies Node-default HTTP headers and request timeouts', () => {
            expect(server._server.headersTimeout).toBe(60000);
            expect(server._server.requestTimeout).toBe(300000);
        });

        it('applies configured HTTP timeouts', async () => {
            const timed = new WebServer({
                port: 0,
                labelLoader,
                getStatus: () => ({}),
                headersTimeoutMs: 15000,
                requestTimeoutMs: 45000
            });
            await timed.start();
            try {
                expect(timed._server.headersTimeout).toBe(15000);
                expect(timed._server.requestTimeout).toBe(45000);
            } finally {
                await timed.close();
            }
        });
    });

    describe('Request error handler (catch block)', () => {
        it('returns 500 when _handleRequest throws unexpectedly', async () => {
            jest.spyOn(server._statusRoutes, 'handleGetStatus').mockImplementationOnce(() => { throw new Error('boom'); });
            const res = await request('GET', '/api/status');
            expect(res.status).toBe(500);
            expect(res.body.error).toBe('Internal server error');
        });
    });

    describe('PATCH empty body', () => {
        it('returns 400 when PATCH body is empty', async () => {
            const res = await new Promise((resolve, reject) => {
                const req = http.request({
                    hostname: '127.0.0.1',
                    port,
                    path: '/api/labels',
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json', 'Content-Length': 0 }
                }, (response) => {
                    let data = '';
                    response.on('data', (chunk) => { data += chunk; });
                    response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(data) }));
                });
                req.on('error', reject);
                req.end();
            });
            expect(res.status).toBe(400);
        });
    });

    // Verified DoS: _prune used to walk the whole map and reallocate an array
    // per entry on EVERY request, which is quadratic in distinct sources.
    // Measured 17.5s of blocked event loop at 50k addresses - and reachable
    // unauthenticated, because failed-auth requests are metered too.
    describe('RateLimiter resistance to source-address flooding', () => {
        it('caps the number of tracked sources', () => {
            const limiter = new RateLimiter({ windowMs: 60000, maxRequests: 5, maxTrackedSources: 100 });
            for (let i = 0; i < 5000; i++) {
                limiter.isLimited({ socket: { remoteAddress: `2001:db8::${i}` } });
            }
            expect(limiter._requestLog.size).toBeLessThanOrEqual(100);
        });

        it('processes a large address flood in bounded time', () => {
            // Absolute bound, not a ratio: the ratio between a below-cap and an
            // above-cap run is a constant-factor step, which measures nothing
            // useful. What matters is that the whole-map walk is gone. The
            // original implementation took ~17.5 SECONDS for this input;
            // measured at ~0.1s after the fix, so 5s fails loudly on a
            // regression while tolerating a slow CI runner.
            const limiter = new RateLimiter({ windowMs: 60000, maxRequests: 5 });
            const start = process.hrtime.bigint();
            for (let i = 0; i < 50000; i++) {
                limiter.isLimited({ socket: { remoteAddress: `2001:db8::${i}` } });
            }
            const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
            expect(elapsedMs).toBeLessThan(5000);
        });

        it('does not let a flood smaller than the cap clear a limited client', () => {
            // Eviction is least-recently-used, so a sufficiently large sustained
            // flood can eventually evict anyone - but it costs the attacker far
            // more requests than the allowance it buys back, which makes it a
            // losing trade rather than a bypass. What must hold is that a flood
            // smaller than the cap cannot flush a client's record.
            const limiter = new RateLimiter({ windowMs: 60000, maxRequests: 3, maxTrackedSources: 5000 });
            const victim = { socket: { remoteAddress: '10.0.0.1' } };
            expect([1, 2, 3].map(() => limiter.isLimited(victim))).toEqual([false, false, false]);
            for (let i = 0; i < 500; i++) {
                limiter.isLimited({ socket: { remoteAddress: `2001:db8::${i}` } });
            }
            expect(limiter.isLimited(victim)).toBe(true);
        });
    });

    describe('RateLimiter partial prune', () => {
        it('updates the log entry when some timestamps are stale but others are fresh', () => {
            const limiter = new RateLimiter({ windowMs: 60000, maxRequests: 5 });
            // Seed the log with a mix of old and new timestamps
            limiter._requestLog.set('10.0.0.1', [100, 200, 5000]);
            limiter._prune(1000); // window starts at 1000
            // 100 and 200 are evicted; 5000 remains
            expect(limiter._requestLog.get('10.0.0.1')).toEqual([5000]);
        });
    });

    describe('GET /api/labels (label export / backup)', () => {
        // The label export "Download backup" feature in the UI uses GET /api/labels directly.
        // No dedicated /api/labels/export endpoint is needed; the existing endpoint returns
        // a valid JSON payload that can be re-imported.

        it('returns valid JSON with labels, count, and no extra fields when minimal data is present', async () => {
            const res = await request('GET', '/api/labels');
            expect(res.status).toBe(200);
            expect(typeof res.body.labels).toBe('object');
            expect(typeof res.body.count).toBe('number');
            expect(res.body.count).toBe(Object.keys(res.body.labels).length);
        });

        it('returned payload contains areas when present, making it re-importable', async () => {
            fs.writeFileSync(labelFile, JSON.stringify({
                version: 1,
                source: 'test',
                labels: { '254/56/10': 'Kitchen Light' },
                areas: { '254/56/10': 'Kitchen' }
            }));
            labelLoader.load();

            const res = await request('GET', '/api/labels');
            expect(res.status).toBe(200);
            expect(res.body.areas).toEqual({ '254/56/10': 'Kitchen' });
            // Verify we can round-trip: PUT the export back and it succeeds
            const putRes = await request('PUT', '/api/labels',
                JSON.stringify({ labels: res.body.labels, areas: res.body.areas }));
            expect(putRes.status).toBe(200);
            expect(putRes.body.saved).toBe(true);
        });

        it('content-type is application/json for backup consumption', async () => {
            const res = await request('GET', '/api/labels');
            expect(res.headers['content-type']).toMatch(/application\/json/);
        });
    });

    describe('GET /api/labels/export.xml', () => {
        it('returns 200 with Content-Type application/xml', async () => {
            const res = await request('GET', '/api/labels/export.xml');
            expect(res.status).toBe(200);
            expect(res.headers['content-type']).toMatch(/application\/xml/);
        });

        it('response contains XML declaration', async () => {
            const res = await request('GET', '/api/labels/export.xml');
            expect(res.body).toContain('<?xml version');
        });

        it('response contains <Project> root element', async () => {
            const res = await request('GET', '/api/labels/export.xml');
            expect(res.body).toContain('<Project>');
            expect(res.body).toContain('</Project>');
        });

        it('response contains <Network address="254"> for labels in network 254', async () => {
            const res = await request('GET', '/api/labels/export.xml');
            expect(res.body).toContain('<Network address="254">');
        });

        it('response contains <Application address="56"> for lighting app', async () => {
            const res = await request('GET', '/api/labels/export.xml');
            expect(res.body).toContain('<Application address="56"');
        });

        it('response contains <Group> elements for known devices', async () => {
            const res = await request('GET', '/api/labels/export.xml');
            expect(res.body).toContain('<Group address="10" description="Kitchen"');
            expect(res.body).toContain('<Group address="11" description="Living Room"');
        });

        it('groups are sorted numerically by address within application', async () => {
            fs.writeFileSync(labelFile, JSON.stringify({
                version: 1,
                source: 'test',
                labels: {
                    '254/56/20': 'Bedroom',
                    '254/56/3': 'Hall',
                    '254/56/10': 'Kitchen'
                }
            }));
            labelLoader.load();
            const res = await request('GET', '/api/labels/export.xml');
            const hallIdx = res.body.indexOf('address="3"');
            const kitchenIdx = res.body.indexOf('address="10"');
            const bedroomIdx = res.body.indexOf('address="20"');
            expect(hallIdx).toBeLessThan(kitchenIdx);
            expect(kitchenIdx).toBeLessThan(bedroomIdx);
        });

        it('empty labels dataset returns a valid empty <Project></Project>', async () => {
            fs.writeFileSync(labelFile, JSON.stringify({ version: 1, source: 'test', labels: {} }));
            labelLoader.load();
            const res = await request('GET', '/api/labels/export.xml');
            expect(res.status).toBe(200);
            expect(res.body).toContain('<Project>');
            expect(res.body).toContain('</Project>');
            expect(res.body).not.toContain('<Network');
        });

        it('XML is well-formed (parseable by xml2js)', async () => {
            const { parseString } = require('xml2js');
            const res = await request('GET', '/api/labels/export.xml');
            await new Promise((resolve, reject) => {
                parseString(res.body, (err) => {
                    if (err) reject(err);
                    else resolve();
                });
            });
        });

        it('uses known app name descriptions (Lighting for app 56)', async () => {
            const res = await request('GET', '/api/labels/export.xml');
            expect(res.body).toContain('description="Lighting"');
        });

        it('includes Content-Disposition attachment header for browser download', async () => {
            const res = await request('GET', '/api/labels/export.xml');
            expect(res.headers['content-disposition']).toMatch(/attachment/);
            expect(res.headers['content-disposition']).toMatch(/cbus_labels\.xml/);
        });
    });

    describe('Path traversal guard', () => {
        it('sends 403 when path.relative reports an escape', () => {
            const staticFiles = new StaticFileServer({ logger: { error: jest.fn() } });
            const fakeRes = { writeHead: jest.fn(), end: jest.fn() };
            jest.spyOn(path, 'relative').mockReturnValue(`..${path.sep}passwd`);
            staticFiles.serve('/anything', fakeRes);
            expect(fakeRes.writeHead).toHaveBeenCalledWith(403);
            expect(fakeRes.end).toHaveBeenCalledWith('Forbidden');
        });

        it('rejects a relative path whose segments include .. after resolve', () => {
            const staticFiles = new StaticFileServer({ logger: { error: jest.fn() } });
            const fakeRes = { writeHead: jest.fn(), end: jest.fn() };
            jest.spyOn(path, 'relative').mockReturnValue(`..${path.sep}public_evil${path.sep}secret.txt`);
            staticFiles.serve('/secret.txt', fakeRes);
            expect(fakeRes.writeHead).toHaveBeenCalledWith(403);
        });
    });

    describe('Label mutation round-trip (undo/redo simulation)', () => {
        it('GET after PUT returns updated labels matching what was saved', async () => {
            // Simulate a save mutation then verify retrieval matches
            const saveRes = await request('PUT', '/api/labels', JSON.stringify({
                labels: { '254/56/10': 'Lounge Light', '254/56/20': 'Bedroom Light' },
                type_overrides: { '254/56/20': 'switch' }
            }));
            expect(saveRes.status).toBe(200);
            expect(saveRes.body.saved).toBe(true);

            const getRes = await request('GET', '/api/labels');
            expect(getRes.status).toBe(200);
            expect(getRes.body.labels['254/56/10']).toBe('Lounge Light');
            expect(getRes.body.labels['254/56/20']).toBe('Bedroom Light');
            expect(getRes.body.type_overrides['254/56/20']).toBe('switch');
        });

        it('re-saving original labels after a mutation restores the previous state', async () => {
            // Step 1: capture the initial server state (analogous to snapshot before mutation)
            const before = await request('GET', '/api/labels');
            expect(before.status).toBe(200);

            // Step 2: mutate labels (the "dirty" operation)
            const mutateRes = await request('PUT', '/api/labels', JSON.stringify({
                labels: { '254/56/10': 'Changed Label' }
            }));
            expect(mutateRes.status).toBe(200);
            expect(mutateRes.body.labels['254/56/10']).toBe('Changed Label');

            // Step 3: "undo" — re-save the original snapshot
            const undoRes = await request('PUT', '/api/labels', JSON.stringify({
                labels: before.body.labels,
                type_overrides: before.body.type_overrides,
                entity_ids: before.body.entity_ids,
                areas: before.body.areas,
                exclude: before.body.exclude
            }));
            expect(undoRes.status).toBe(200);

            // Step 4: verify the state matches the original snapshot
            const afterUndo = await request('GET', '/api/labels');
            expect(afterUndo.body.labels).toEqual(before.body.labels);
        });

        it('applying then reverting excludes produces original exclude list', async () => {
            // Initial: no excludes
            const initial = await request('GET', '/api/labels');
            expect(initial.body.exclude).toBeUndefined();

            // Exclude a key
            const withExclude = await request('PUT', '/api/labels', JSON.stringify({
                labels: initial.body.labels,
                exclude: ['254/56/10']
            }));
            expect(withExclude.status).toBe(200);

            const midState = await request('GET', '/api/labels');
            expect(midState.body.exclude).toContain('254/56/10');

            // Revert: remove the exclude (undo simulation) — pass exclude: [] to explicitly clear
            const revertRes = await request('PUT', '/api/labels', JSON.stringify({
                labels: initial.body.labels,
                exclude: []
            }));
            expect(revertRes.status).toBe(200);

            const afterRevert = await request('GET', '/api/labels');
            // labelLoader preserves sections that are explicitly provided as empty arrays
            expect(afterRevert.body.exclude ?? []).toEqual([]);
        });

        it('sequential PATCH mutations accumulate correctly and can be replaced via PUT', async () => {
            // PATCH 1: add a new label
            const patch1 = await request('PATCH', '/api/labels',
                JSON.stringify({ '254/56/30': 'Study Light' }));
            expect(patch1.status).toBe(200);
            expect(patch1.body.labels['254/56/30']).toBe('Study Light');

            // PATCH 2: update an existing label
            const patch2 = await request('PATCH', '/api/labels',
                JSON.stringify({ '254/56/10': 'Renamed Kitchen' }));
            expect(patch2.status).toBe(200);
            expect(patch2.body.labels['254/56/10']).toBe('Renamed Kitchen');
            expect(patch2.body.labels['254/56/30']).toBe('Study Light');

            // Simulate undo by restoring via PUT to the state before patch1
            const restore = await request('PUT', '/api/labels', JSON.stringify({
                labels: { '254/56/10': 'Kitchen', '254/56/11': 'Living Room' }
            }));
            expect(restore.status).toBe(200);

            const final = await request('GET', '/api/labels');
            expect(final.body.labels['254/56/10']).toBe('Kitchen');
            expect(final.body.labels['254/56/30']).toBeUndefined();
        });

        it('type_overrides and entity_ids round-trip without data loss', async () => {
            const payload = {
                labels: { '254/56/10': 'Kitchen Blind', '254/56/11': 'Garden Pump' },
                type_overrides: { '254/56/10': 'cover', '254/56/11': 'switch' },
                entity_ids: { '254/56/10': 'kitchen_blind', '254/56/11': 'garden_pump' },
                areas: { '254/56/10': 'Kitchen', '254/56/11': 'Garden' },
                exclude: ['254/56/99']
            };

            const saveRes = await request('PUT', '/api/labels', JSON.stringify(payload));
            expect(saveRes.status).toBe(200);

            const getRes = await request('GET', '/api/labels');
            expect(getRes.body.type_overrides).toEqual(payload.type_overrides);
            expect(getRes.body.entity_ids).toEqual(payload.entity_ids);
            expect(getRes.body.areas).toEqual(payload.areas);
            expect(getRes.body.exclude).toEqual(payload.exclude);

            // Re-PUT the fetched payload (simulating redo or save after undo)
            const redoRes = await request('PUT', '/api/labels', JSON.stringify({
                labels: getRes.body.labels,
                type_overrides: getRes.body.type_overrides,
                entity_ids: getRes.body.entity_ids,
                areas: getRes.body.areas,
                exclude: getRes.body.exclude
            }));
            expect(redoRes.status).toBe(200);
            expect(redoRes.body.saved).toBe(true);

            const afterRedo = await request('GET', '/api/labels');
            expect(afterRedo.body.labels).toEqual(payload.labels);
            expect(afterRedo.body.type_overrides).toEqual(payload.type_overrides);
        });

        it('removing a label via PUT null removal and re-adding via PATCH restores it', async () => {
            // Remove a label by omitting it in PUT
            const removeRes = await request('PUT', '/api/labels', JSON.stringify({
                labels: { '254/56/11': 'Living Room' }
            }));
            expect(removeRes.status).toBe(200);
            expect(removeRes.body.labels['254/56/10']).toBeUndefined();

            // Re-add via PATCH (simulate redo restoring the label)
            const readdRes = await request('PATCH', '/api/labels',
                JSON.stringify({ '254/56/10': 'Kitchen' }));
            expect(readdRes.status).toBe(200);
            expect(readdRes.body.labels['254/56/10']).toBe('Kitchen');
            expect(readdRes.body.labels['254/56/11']).toBe('Living Room');
        });
    });

    describe('GET /api/events/stream (SSE)', () => {
        /**
         * Helper that opens an SSE connection and collects data.
         * Returns { lines, res, destroy } where destroy() closes the connection.
         */
        function openSSE(ssePort, path = '/api/events/stream') {
            return new Promise((resolve, reject) => {
                const options = {
                    hostname: '127.0.0.1',
                    port: ssePort,
                    path,
                    method: 'GET',
                    headers: { Accept: 'text/event-stream' }
                };
                const req = http.request(options, (res) => {
                    const lines = [];
                    res.on('data', (chunk) => {
                        lines.push(...chunk.toString().split('\n').filter(Boolean));
                    });
                    resolve({ lines, res, destroy: () => req.destroy() });
                });
                req.on('error', (e) => {
                    // Ignore ECONNRESET from destroy()
                    if (e.code !== 'ECONNRESET') reject(e);
                });
                req.end();
            });
        }

        /**
         * Poll until `predicate()` is truthy, or fail with a message naming what
         * we were waiting for.
         *
         * These tests drive a real HTTP server over a real socket, so the events
         * they assert on (the server noticing a client hang-up, a chunk landing
         * in the client's buffer) arrive whenever the kernel and the event loop
         * get round to them. A fixed `setTimeout(..., 30)` encodes one machine's
         * timing as a correctness requirement: it passes on a laptop and becomes
         * a coin flip on a loaded CI runner. Polling asserts the same thing but
         * finishes as soon as it is true and only gives up after a margin no
         * healthy run will ever need.
         */
        async function waitFor(predicate, { label = 'condition', timeoutMs = 5000, intervalMs = 5 } = {}) {
            const deadline = Date.now() + timeoutMs;
            for (;;) {
                if (predicate()) return;
                if (Date.now() >= deadline) {
                    throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
                }
                await new Promise((r) => setTimeout(r, intervalMs));
            }
        }

        const countDataLines = (lines) => lines.filter((l) => l.startsWith('data:')).length;

        it('returns 200 with Content-Type text/event-stream', async () => {
            const { res, destroy } = await openSSE(port);
            expect(res.statusCode).toBe(200);
            expect(res.headers['content-type']).toBe('text/event-stream');
            destroy();
        });

        it('rejects new SSE clients when maxSseConnections is reached', async () => {
            const listeners = new Set();
            const mockStream = {
                subscribe: (fn) => listeners.add(fn),
                unsubscribe: (fn) => listeners.delete(fn),
                getRecent: () => []
            };
            const capped = new WebServer({
                port: 0,
                labelLoader,
                allowUnauthenticatedMutations: true,
                eventStream: mockStream,
                maxSseConnections: 1
            });
            await capped.start();
            const cappedPort = capped._server.address().port;

            const first = await openSSE(cappedPort);
            expect(first.res.statusCode).toBe(200);

            const second = await new Promise((resolve, reject) => {
                const req = http.request({
                    hostname: '127.0.0.1',
                    port: cappedPort,
                    path: '/api/events/stream',
                    method: 'GET',
                    headers: { Accept: 'text/event-stream' }
                }, (res) => {
                    let data = '';
                    res.on('data', (chunk) => { data += chunk; });
                    res.on('end', () => resolve({ status: res.statusCode, body: data }));
                });
                req.on('error', reject);
                req.end();
            });
            expect(second.status).toBe(503);

            first.destroy();
            await waitFor(() => listeners.size === 0, { label: 'the server to release the first SSE slot' });
            const third = await openSSE(cappedPort);
            expect(third.res.statusCode).toBe(200);
            third.destroy();
            await capped.close();
        });

        it('sends data: prefixed JSON lines for recent events on connect', async () => {
            // Build a server with an eventStream that has buffered recent events
            const sampleEvent = { ts: 1000, network: '254', app: '56', group: '5', level: 128, type: 'update' };
            const listeners = new Set();
            const mockStream = {
                subscribe: (fn) => listeners.add(fn),
                unsubscribe: (fn) => listeners.delete(fn),
                getRecent: () => [sampleEvent]
            };
            const sseServer = new WebServer({
                port: 0,
                labelLoader,
                allowUnauthenticatedMutations: true,
                eventStream: mockStream
            });
            await sseServer.start();
            const ssePort = sseServer._server.address().port;

            const { lines, destroy } = await openSSE(ssePort);
            await waitFor(() => countDataLines(lines) >= 1, { label: 'the buffered event to reach the client' });
            destroy();
            await sseServer.close();

            const dataLines = lines.filter((l) => l.startsWith('data:'));
            expect(dataLines.length).toBeGreaterThanOrEqual(1);
            const parsed = JSON.parse(dataLines[0].slice('data:'.length).trim());
            expect(parsed).toMatchObject({ ts: 1000, network: '254', app: '56', group: '5' });
        });

        it('SSE client receives new events pushed after connecting', async () => {
            const listeners = new Set();
            const mockStream = {
                subscribe: (fn) => listeners.add(fn),
                unsubscribe: (fn) => listeners.delete(fn),
                getRecent: () => []
            };
            const sseServer = new WebServer({
                port: 0,
                labelLoader,
                allowUnauthenticatedMutations: true,
                eventStream: mockStream
            });
            await sseServer.start();
            const ssePort = sseServer._server.address().port;

            const received = [];
            const req = await new Promise((resolve, reject) => {
                const request = http.request(
                    { hostname: '127.0.0.1', port: ssePort, path: '/api/events/stream', method: 'GET' },
                    (res) => {
                        res.on('data', (chunk) => {
                            received.push(...chunk.toString().split('\n').filter(Boolean));
                        });
                        resolve(request);
                    }
                );
                request.on('error', (e) => { if (e.code !== 'ECONNRESET') reject(e); });
                request.end();
            });

            // The response headers arriving does not mean the handler has
            // finished subscribing, so wait for the subscription itself before
            // pushing -- an event pushed too early goes to nobody.
            await waitFor(() => listeners.size === 1, { label: 'the SSE client to subscribe' });

            const liveEvent = { ts: 2000, network: '254', app: '56', group: '10', level: 255, type: 'on' };
            for (const fn of listeners) fn(liveEvent);

            await waitFor(() => countDataLines(received) >= 1, { label: 'the pushed event to reach the client' });

            req.destroy();
            await sseServer.close();

            const dataLines = received.filter((l) => l.startsWith('data:'));
            const parsed = JSON.parse(dataLines[dataLines.length - 1].slice('data:'.length).trim());
            expect(parsed).toMatchObject({ ts: 2000, group: '10', level: 255 });
        });

        it('disconnect cleans up the listener (no memory leak)', async () => {
            const listeners = new Set();
            const mockStream = {
                subscribe: (fn) => listeners.add(fn),
                unsubscribe: (fn) => listeners.delete(fn),
                getRecent: () => []
            };
            const sseServer = new WebServer({
                port: 0,
                labelLoader,
                allowUnauthenticatedMutations: true,
                eventStream: mockStream
            });
            await sseServer.start();
            const ssePort = sseServer._server.address().port;

            const { destroy } = await openSSE(ssePort);
            await waitFor(() => listeners.size === 1, { label: 'the SSE client to subscribe' });

            // Disconnect the SSE client
            destroy();
            await waitFor(() => listeners.size === 0, { label: 'the server to unsubscribe the closed client' });

            await sseServer.close();
        });

        it('works without an eventStream (no crash, returns 200)', async () => {
            const plainServer = new WebServer({
                port: 0,
                labelLoader,
                allowUnauthenticatedMutations: true
                // no eventStream
            });
            await plainServer.start();
            const plainPort = plainServer._server.address().port;

            const { res, destroy } = await openSSE(plainPort);
            expect(res.statusCode).toBe(200);
            expect(res.headers['content-type']).toBe('text/event-stream');
            destroy();
            await plainServer.close();
        });

        it('multiple simultaneous SSE clients each receive events', async () => {
            const listeners = new Set();
            const mockStream = {
                subscribe: (fn) => listeners.add(fn),
                unsubscribe: (fn) => listeners.delete(fn),
                getRecent: () => []
            };
            const sseServer = new WebServer({
                port: 0,
                labelLoader,
                allowUnauthenticatedMutations: true,
                eventStream: mockStream
            });
            await sseServer.start();
            const ssePort = sseServer._server.address().port;

            const client1Lines = [];
            const client2Lines = [];

            const makeClient = (lines) => new Promise((resolve, reject) => {
                const req = http.request(
                    { hostname: '127.0.0.1', port: ssePort, path: '/api/events/stream', method: 'GET' },
                    (res) => {
                        res.on('data', (chunk) => {
                            lines.push(...chunk.toString().split('\n').filter(Boolean));
                        });
                        resolve(req);
                    }
                );
                req.on('error', (e) => { if (e.code !== 'ECONNRESET') reject(e); });
                req.end();
            });

            const req1 = await makeClient(client1Lines);
            const req2 = await makeClient(client2Lines);

            await waitFor(() => listeners.size === 2, { label: 'both SSE clients to subscribe' });

            // Broadcast an event to all listeners
            const broadcastEvent = { ts: 3000, network: '254', app: '56', group: '7', level: 64, type: 'ramp' };
            for (const fn of listeners) fn(broadcastEvent);

            await waitFor(
                () => countDataLines(client1Lines) >= 1 && countDataLines(client2Lines) >= 1,
                { label: 'the broadcast to reach both clients' }
            );
            req1.destroy();
            req2.destroy();
            await sseServer.close();

            const c1data = client1Lines.filter((l) => l.startsWith('data:'));
            const c2data = client2Lines.filter((l) => l.startsWith('data:'));
            expect(c1data.length).toBeGreaterThanOrEqual(1);
            expect(c2data.length).toBeGreaterThanOrEqual(1);

            const p1 = JSON.parse(c1data[c1data.length - 1].slice('data:'.length).trim());
            const p2 = JSON.parse(c2data[c2data.length - 1].slice('data:'.length).trim());
            expect(p1).toMatchObject({ ts: 3000, group: '7' });
            expect(p2).toMatchObject({ ts: 3000, group: '7' });
        });

        it('keepalive comment is sent at interval', async () => {
            const listeners = new Set();
            const mockStream = {
                subscribe: (fn) => listeners.add(fn),
                unsubscribe: (fn) => listeners.delete(fn),
                getRecent: () => []
            };
            // Use a very short keepalive interval for the test
            const sseServer = new WebServer({
                port: 0,
                labelLoader,
                allowUnauthenticatedMutations: true,
                eventStream: mockStream,
                _sseKeepaliveMs: 80
            });
            await sseServer.start();
            const ssePort = sseServer._server.address().port;

            const received = [];
            const req = await new Promise((resolve, reject) => {
                const request = http.request(
                    { hostname: '127.0.0.1', port: ssePort, path: '/api/events/stream', method: 'GET' },
                    (res) => {
                        res.on('data', (chunk) => {
                            received.push(chunk.toString());
                        });
                        resolve(request);
                    }
                );
                request.on('error', (e) => { if (e.code !== 'ECONNRESET') reject(e); });
                request.end();
            });

            // Previously a flat 200ms wait for an 80ms keepalive: two and a half
            // periods of margin, which a stalled event loop eats easily.
            await waitFor(() => received.join('').includes(': keepalive'), { label: 'a keepalive comment' });

            req.destroy();
            await sseServer.close();
            expect(received.join('')).toContain(': keepalive');
        });

        it('close() resolves with a live SSE client and releases its event-log listener', async () => {
            const listeners = new Set();
            const mockStream = {
                subscribe: (fn) => listeners.add(fn),
                unsubscribe: (fn) => listeners.delete(fn),
                getRecent: () => []
            };
            const sseServer = new WebServer({
                port: 0,
                labelLoader,
                allowUnauthenticatedMutations: true,
                eventStream: mockStream
            });
            await sseServer.start();
            const ssePort = sseServer._server.address().port;

            await openSSE(ssePort);
            await waitFor(() => listeners.size === 1, { label: 'the SSE listener to be registered' });

            // Must not hang waiting for the never-ending SSE response, and the
            // client's event-log listener must be released.
            await sseServer.close();
            expect(listeners.size).toBe(0);
        });

        it('filter/search on client side does not affect SSE server-side streaming', async () => {
            // The SSE endpoint streams all events without filtering;
            // filtering is purely a client-side concern.
            const events = [
                { ts: 100, network: '254', app: '56', group: '1', level: 100, type: 'on' },
                { ts: 200, network: '254', app: '56', group: '2', level: 50, type: 'update' }
            ];
            const listeners = new Set();
            const mockStream = {
                subscribe: (fn) => listeners.add(fn),
                unsubscribe: (fn) => listeners.delete(fn),
                getRecent: () => events
            };
            const sseServer = new WebServer({
                port: 0,
                labelLoader,
                allowUnauthenticatedMutations: true,
                eventStream: mockStream
            });
            await sseServer.start();
            const ssePort = sseServer._server.address().port;

            const { lines, destroy } = await openSSE(ssePort);
            await waitFor(() => countDataLines(lines) >= 2, { label: 'both buffered events to reach the client' });
            destroy();
            await sseServer.close();

            // All buffered events should be sent; no server-side filtering
            const dataLines = lines.filter((l) => l.startsWith('data:'));
            expect(dataLines.length).toBeGreaterThanOrEqual(2);
        });
    });

    describe('GET /api/dashboard', () => {
        it('should return bridge status, devices, and labels', async () => {
            const now = Date.now();
            const mockDeviceStateManager = {
                getAllLastSeen: () => new Map([
                    ['254/56/10', now - 1000],
                    ['254/56/11', now - 100000000]
                ]),
                getAllLevels: () => new Map([
                    ['254/56/10', 128],
                    ['254/56/11', 0]
                ])
            };

            const dashServer = new WebServer({
                port: 0,
                labelLoader,
                allowUnauthenticatedMutations: true,
                deviceStateManager: mockDeviceStateManager,
                getStatus: () => ({
                    version: '1.5.3',
                    uptime: 3600,
                    ready: true,
                    lifecycle: { state: 'ready' },
                    connections: { mqtt: true, event: true },
                    metrics: {},
                    discovery: { count: 5 }
                })
            });
            await dashServer.start();
            const dashPort = dashServer._server.address().port;

            try {
                const res = await new Promise((resolve, reject) => {
                    http.get(`http://127.0.0.1:${dashPort}/api/dashboard`, (resp) => {
                        let data = '';
                        resp.on('data', (c) => { data += c; });
                        resp.on('end', () => resolve({ status: resp.statusCode, body: JSON.parse(data) }));
                    }).on('error', reject);
                });

                expect(res.status).toBe(200);
                expect(res.body.bridge.version).toBe('1.5.3');
                expect(res.body.bridge.ready).toBe(true);
                expect(res.body.labels.count).toBe(2);
                expect(res.body.devices.total).toBe(2);
                expect(res.body.devices.active).toBe(1); // only 254/56/10 within 24h
                expect(res.body.devices.list).toHaveLength(2);
                expect(res.body.devices.list[0].address).toBe('254/56/10');
                expect(res.body.devices.list[0].level).toBe(128);
                expect(res.body.devices.list[0].label).toBe('Kitchen');
                expect(res.body.devices.list[1].level).toBe(0);
                expect(res.body.devices.list[1].label).toBe('Living Room');
            } finally {
                await dashServer.close();
            }
        });

        it('should handle missing deviceStateManager gracefully', async () => {
            const res = await request('GET', '/api/dashboard');
            expect(res.status).toBe(200);
            expect(res.body.devices.total).toBe(0);
            expect(res.body.devices.list).toEqual([]);
        });
    });

    describe('GET /api/areas', () => {
        it('should return areas from label file', async () => {
            // Save labels with areas
            labelLoader.save({
                version: 1,
                labels: { '254/56/10': 'Kitchen', '254/56/11': 'Living Room' },
                areas: { '254/56/10': 'Kitchen', '254/56/11': 'Lounge' }
            });

            const res = await request('GET', '/api/areas');
            expect(res.status).toBe(200);
            expect(res.body.areas).toBeInstanceOf(Array);
            const names = res.body.areas.map(a => a.name);
            expect(names).toContain('Kitchen');
            expect(names).toContain('Lounge');
            res.body.areas.forEach(a => {
                expect(a).toHaveProperty('name');
                expect(a).toHaveProperty('source');
                expect(a.source).toBe('labels');
            });
        });

        it('should return empty array when no areas exist', async () => {
            const res = await request('GET', '/api/areas');
            expect(res.status).toBe(200);
            expect(res.body.areas).toEqual([]);
        });

        it('should deduplicate areas by name (case-insensitive)', async () => {
            labelLoader.save({
                version: 1,
                labels: { '254/56/10': 'Test', '254/56/11': 'Test2' },
                areas: { '254/56/10': 'Kitchen', '254/56/11': 'kitchen' }
            });

            const res = await request('GET', '/api/areas');
            expect(res.status).toBe(200);
            const kitchenAreas = res.body.areas.filter(a => a.name.toLowerCase() === 'kitchen');
            expect(kitchenAreas).toHaveLength(1);
        });

        it('should return areas sorted alphabetically', async () => {
            labelLoader.save({
                version: 1,
                labels: { '254/56/10': 'T1', '254/56/11': 'T2', '254/56/12': 'T3' },
                areas: { '254/56/10': 'Lounge', '254/56/11': 'Bedroom', '254/56/12': 'Kitchen' }
            });

            const res = await request('GET', '/api/areas');
            const names = res.body.areas.map(a => a.name);
            expect(names).toEqual(['Bedroom', 'Kitchen', 'Lounge']);
        });

        it('merges Supervisor HA areas with label areas and dedups case-insensitively', async () => {
            labelLoader.save({
                version: 1,
                labels: { '254/56/10': 'Kitchen Light' },
                areas: { '254/56/10': 'Kitchen' }
            });
            const EventEmitter = require('events');
            let requestCount = 0;
            const fakeHttp = {
                request: (_url, _opts, cb) => {
                    requestCount += 1;
                    const resp = new EventEmitter();
                    resp.statusCode = 200;
                    process.nextTick(() => {
                        cb(resp);
                        resp.emit('data', JSON.stringify(['Lounge', 'kitchen']));
                        resp.emit('end');
                    });
                    const req = new EventEmitter();
                    req.write = jest.fn();
                    req.end = jest.fn();
                    req.destroy = jest.fn();
                    return req;
                }
            };
            const prev = process.env.SUPERVISOR_TOKEN;
            process.env.SUPERVISOR_TOKEN = 'test-token';
            server._statusRoutes._http = fakeHttp;
            try {
                const res = await request('GET', '/api/areas');
                expect(res.status).toBe(200);
                const byName = Object.fromEntries(res.body.areas.map(a => [a.name.toLowerCase(), a]));
                expect(byName.kitchen.source).toBe('homeassistant');
                expect(byName.lounge).toEqual({ name: 'Lounge', source: 'homeassistant' });
                expect(requestCount).toBe(1);

                const cached = await request('GET', '/api/areas');
                expect(cached.status).toBe(200);
                expect(requestCount).toBe(1);
            } finally {
                if (prev === undefined) delete process.env.SUPERVISOR_TOKEN;
                else process.env.SUPERVISOR_TOKEN = prev;
            }
        });

        it('continues with label areas when Supervisor request errors or times out', async () => {
            labelLoader.save({
                version: 1,
                labels: { '254/56/10': 'X' },
                areas: { '254/56/10': 'OnlyLabels' }
            });
            const EventEmitter = require('events');
            const fakeHttp = {
                request: (_url, _opts, _cb) => {
                    const req = new EventEmitter();
                    req.write = jest.fn();
                    req.end = jest.fn(() => {
                        process.nextTick(() => req.emit('error', new Error('ECONNREFUSED')));
                    });
                    req.destroy = jest.fn();
                    return req;
                }
            };
            const prev = process.env.SUPERVISOR_TOKEN;
            process.env.SUPERVISOR_TOKEN = 'test-token';
            server._statusRoutes._http = fakeHttp;
            try {
                const res = await request('GET', '/api/areas');
                expect(res.status).toBe(200);
                expect(res.body.areas).toEqual([{ name: 'OnlyLabels', source: 'labels' }]);
            } finally {
                if (prev === undefined) delete process.env.SUPERVISOR_TOKEN;
                else process.env.SUPERVISOR_TOKEN = prev;
            }
        });
    });

    describe('Security headers', () => {
        it('should include X-Content-Type-Options: nosniff', async () => {
            const res = await request('GET', '/api/status');
            expect(res.headers['x-content-type-options']).toBe('nosniff');
        });
    });
});

describe('WebServer — auth failure rate limiting', () => {
    const labelLoaderStub = { getLabelData: () => null, addListener: () => {}, getLabelsObject: () => ({}), filePath: null };
    let srv;
    let port;

    afterEach(async () => {
        if (srv) await srv.close();
        srv = null;
    });

    it('returns 429 after the failed-auth bucket is exhausted, while valid keys keep working', async () => {
        srv = new WebServer({
            port: 0,
            labelLoader: labelLoaderStub,
            apiKey: 'secret-key',
            maxAuthFailuresPerWindow: 3,
            getStatus: () => ({})
        });
        await srv.start();
        port = srv._server.address().port;

        const attempt = (headers = {}) => new Promise((resolve, reject) => {
            const req = http.request({
                hostname: '127.0.0.1', port, path: '/api/status', method: 'GET',
                headers
            }, (res) => {
                res.resume();
                res.on('end', () => resolve(res.statusCode));
            });
            req.on('error', reject);
            req.end();
        });

        expect(await attempt()).toBe(401);
        expect(await attempt()).toBe(401);
        expect(await attempt()).toBe(401);
        expect(await attempt()).toBe(429);
        // A correctly-authenticated request is unaffected by the failure bucket.
        expect(await attempt({ 'X-API-Key': 'secret-key' })).toBe(200);
    });
});

describe('WebServer — error handling after the response head is written', () => {
    const labelLoaderStub = { getLabelData: () => null, addListener: () => {}, getLabelsObject: () => ({}), filePath: null };

    it('ends the response instead of throwing ERR_HTTP_HEADERS_SENT', async () => {
        const srv = new WebServer({ port: 0, labelLoader: labelLoaderStub, getStatus: () => ({}) });
        const req = { url: '/healthz', method: 'GET', socket: {}, headers: {} };
        const res = {
            headersSent: false,
            statusCode: null,
            ended: false,
            writeHead(code) {
                if (this.headersSent) {
                    const err = new Error('writeHead after end');
                    err.code = 'ERR_HTTP_HEADERS_SENT';
                    throw err;
                }
                this.headersSent = true;
                this.statusCode = code;
            },
            setHeader() {},
            end() { this.ended = true; }
        };
        // A handler that writes the head and THEN throws (like the SSE handler).
        srv._statusRoutes.handleHealth = (rq, rs) => {
            rs.writeHead(200);
            throw new Error('boom after headers');
        };

        await srv._handleRequest(req, res);

        expect(res.ended).toBe(true);
        expect(res.statusCode).toBe(200); // the head is not overwritten with a 500
    });
});
