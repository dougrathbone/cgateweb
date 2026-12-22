// tests/cgateConnectionPool.test.js - Tests for CgateConnectionPool class

const EventEmitter = require('events');
const CgateConnectionPool = require('../src/cgateConnectionPool');
const CgateConnection = require('../src/cgateConnection');

// Mock CgateConnection
jest.mock('../src/cgateConnection');

// Mock net module to prevent actual connections
jest.mock('net', () => ({
    createConnection: jest.fn()
}));

/**
 * Creates a mock CgateConnection that emits 'connect' asynchronously.
 * Pass { failConnect: true } to emit 'error' instead.
 */
function makeMockConnection({ failConnect = false } = {}) {
    const conn = new EventEmitter();
    conn.connect = jest.fn(() => {
        if (failConnect) {
            conn.emit('error', new Error('ECONNREFUSED'));
            conn.emit('close', true);
        } else {
            conn.connected = true;
            conn.emit('connect');
        }
    });
    conn.disconnect = jest.fn(() => {
        conn.connected = false;
        conn.isDestroyed = true;
        conn.emit('close', false);
    });
    conn.send = jest.fn().mockReturnValue(true);
    conn.sendWithBackpressure = jest.fn().mockResolvedValue(true);
    conn.connected = false;
    conn.isDestroyed = false;
    conn.isWritable = true;
    conn.poolIndex = -1;
    conn.lastActivity = Date.now();
    return conn;
}

describe('CgateConnectionPool', () => {
    let pool;
    let mockSettings;
    let randomSpy;

    beforeEach(() => {
        // Per-test timers, not module-scope: a leftover useFakeTimers() here
        // used to leak into later files that need real clocks (labelLoader watch).
        jest.useFakeTimers();
        jest.clearAllMocks();
        jest.clearAllTimers();
        randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0.5);
        
        mockSettings = {
            connectionPoolSize: 3,
            healthCheckInterval: 30000,
            keepAliveInterval: 60000,
            connectionTimeout: 5000,
            maxRetries: 3
        };

        // Simple mock for constructor tests
        CgateConnection.mockImplementation(() => ({
            connect: jest.fn(),
            disconnect: jest.fn(),
            send: jest.fn().mockReturnValue(true),
            connected: false,
            isDestroyed: false,
            poolIndex: -1,
            lastActivity: Date.now()
        }));

        pool = new CgateConnectionPool('command', '192.168.1.100', 20023, mockSettings);
    });

    afterEach(async () => {
        randomSpy.mockRestore();
        if (pool.isStarted) {
            await pool.stop();
        }
        jest.useRealTimers();
    });

    describe('Constructor', () => {
        it('should initialize with correct settings', () => {
            expect(pool.type).toBe('command');
            expect(pool.host).toBe('192.168.1.100');
            expect(pool.port).toBe(20023);
            expect(pool.poolSize).toBe(3);
            expect(pool.healthCheckInterval).toBe(30000);
            expect(pool.keepAliveInterval).toBe(60000);
        });

        it('should throw error for non-command type', () => {
            expect(() => {
                new CgateConnectionPool('event', '192.168.1.100', 20023, mockSettings);
            }).toThrow('Connection pool only supports command connections');
        });

        it('should apply minimums to configuration values', () => {
            const badSettings = {
                connectionPoolSize: 0,
                healthCheckInterval: 1000,
                keepAliveInterval: 5000,
                connectionTimeout: 500,
                maxRetries: 0
            };
            const poolBad = new CgateConnectionPool('command', '192.168.1.100', 20023, badSettings);
            
            expect(poolBad.poolSize).toBe(1); // Math.max(1, 0) = 1
            expect(poolBad.healthCheckInterval).toBe(5000); // Math.max(5000, 1000) = 5000
            expect(poolBad.keepAliveInterval).toBe(10000); // Math.max(10000, 5000) = 10000
            expect(poolBad.connectionTimeout).toBe(1000); // Math.max(1000, 500) = 1000  
            expect(poolBad.maxRetries).toBe(1); // Math.max(1, 0) = 1
        });

        it('should honour keepAliveIntervalMinMs when clamping pool keep-alive', () => {
            const poolCustom = new CgateConnectionPool('command', '192.168.1.100', 20023, {
                keepAliveInterval: 5000,
                keepAliveIntervalMinMs: 2000
            });
            expect(poolCustom.keepAliveInterval).toBe(5000);
        });
    });

    describe('getStats()', () => {
        it('should return correct statistics', () => {
            const stats = pool.getStats();
            expect(stats).toEqual({
                poolSize: 3,
                totalConnections: 0,
                healthyConnections: 0,
                pendingReconnects: 0,
                writableConnections: 0,
                retryCounts: [0, 0, 0],
                isStarted: false,
                isShuttingDown: false
            });
        });
    });

    describe('Healthy connection caching', () => {
        it('should cache healthy array and prefer stable writable least-loaded connection selection', () => {
            pool.isStarted = true;
            const conn0 = { poolIndex: 0, connected: true, send: jest.fn().mockReturnValue(true) };
            const conn1 = { poolIndex: 1, connected: true, send: jest.fn().mockReturnValue(true) };
            pool._addHealthy(conn0);
            pool._addHealthy(conn1);

            const first = pool._getHealthyConnection();
            const second = pool._getHealthyConnection();
            expect([conn0, conn1]).toContain(first);
            expect([conn0, conn1]).toContain(second);
            expect(first.poolIndex).toBe(0);
        });

        it('_getHealthyConnectionsSorted prefers writable connections over non-writable', () => {
            pool.isStarted = true;
            const unwritable = { poolIndex: 0, connected: true, isWritable: false };
            const writable = { poolIndex: 1, connected: true, isWritable: true };
            pool._addHealthy(unwritable);
            pool._addHealthy(writable);

            expect(pool._getHealthyConnectionsSorted()).toEqual([writable, unwritable]);
            expect(pool._getHealthyConnection()).toBe(writable);
        });

        it('_getHealthyConnectionsSorted prefers lower in-flight among equally writable connections', () => {
            pool.isStarted = true;
            const busy = { poolIndex: 0, connected: true, isWritable: true };
            const idle = { poolIndex: 1, connected: true, isWritable: true };
            pool._addHealthy(busy);
            pool._addHealthy(idle);
            pool.connectionInFlight.set(busy, 4);
            pool.connectionInFlight.set(idle, 1);

            expect(pool._getHealthyConnectionsSorted()).toEqual([idle, busy]);
            expect(pool._getHealthyConnection()).toBe(idle);
        });

        it('_getHealthyConnectionsSorted breaks ties with lower poolIndex', () => {
            pool.isStarted = true;
            const later = { poolIndex: 2, connected: true, isWritable: true };
            const earlier = { poolIndex: 0, connected: true, isWritable: true };
            pool._addHealthy(later);
            pool._addHealthy(earlier);
            pool.connectionInFlight.set(later, 0);
            pool.connectionInFlight.set(earlier, 0);

            expect(pool._getHealthyConnectionsSorted()).toEqual([earlier, later]);
        });

        it('should invalidate cache when a connection is added', () => {
            const conn0 = { poolIndex: 0 };
            pool._addHealthy(conn0);
            pool._getHealthyConnection(); // populates cache
            expect(pool._healthyArray).not.toBeNull();

            const conn1 = { poolIndex: 1 };
            pool._addHealthy(conn1);
            expect(pool._healthyArray).toBeNull();
        });

        it('should invalidate cache when a connection is removed', () => {
            const conn0 = { poolIndex: 0 };
            pool._addHealthy(conn0);
            pool._getHealthyConnection(); // populates cache
            expect(pool._healthyArray).not.toBeNull();

            pool._removeHealthy(conn0);
            expect(pool._healthyArray).toBeNull();
        });

        it('should return null when no healthy connections exist', () => {
            expect(pool._getHealthyConnection()).toBeNull();
        });

        it('should clear cache on stop', async () => {
            const conn0 = { poolIndex: 0 };
            pool._addHealthy(conn0);
            pool._getHealthyConnection();
            expect(pool._healthyArray).not.toBeNull();

            pool.isStarted = true;
            await pool.stop();
            expect(pool._healthyArray).toBeNull();
        });
    });

    describe('Exponential backoff', () => {
        it('should increment pool-level retry count on each reconnection schedule', () => {
            pool.isStarted = true;
            const conn = { poolIndex: 0 };
            pool.connections[0] = conn;

            pool._scheduleReconnection(conn, 0);
            expect(pool.retryCounts[0]).toBe(1);

            pool.pendingReconnects.delete(0);
            pool._scheduleReconnection(conn, 0);
            expect(pool.retryCounts[0]).toBe(2);

            pool.pendingReconnects.delete(0);
            pool._scheduleReconnection(conn, 0);
            expect(pool.retryCounts[0]).toBe(3);
        });

        it('should compute exponentially increasing delays from pool-level retry counts', () => {
            pool.isStarted = true;
            const conn = { poolIndex: 0 };
            pool.connections[0] = conn;
            const spy = jest.spyOn(global, 'setTimeout');

            // retryCount 0 -> 1: delay = 1000 * 2^0 = 1000ms
            pool._scheduleReconnection(conn, 0);
            expect(spy).toHaveBeenLastCalledWith(expect.any(Function), 1000);

            // retryCount 1 -> 2: delay = 1000 * 2^1 = 2000ms
            pool.pendingReconnects.delete(0);
            pool._scheduleReconnection(conn, 0);
            expect(spy).toHaveBeenLastCalledWith(expect.any(Function), 2000);

            // retryCount 2 -> 3: delay = 1000 * 2^2 = 4000ms
            pool.pendingReconnects.delete(0);
            pool._scheduleReconnection(conn, 0);
            expect(spy).toHaveBeenLastCalledWith(expect.any(Function), 4000);

            // retryCount 3 -> 4: delay = 1000 * 2^3 = 8000ms
            pool.pendingReconnects.delete(0);
            pool._scheduleReconnection(conn, 0);
            expect(spy).toHaveBeenLastCalledWith(expect.any(Function), 8000);

            spy.mockRestore();
        });

        it('should cap backoff delay at 60 seconds', () => {
            pool.isStarted = true;
            pool.retryCounts[0] = 10;

            const conn = { poolIndex: 0 };
            pool.connections[0] = conn;

            const spy = jest.spyOn(global, 'setTimeout');
            pool._scheduleReconnection(conn, 0);

            // 1000 * 2^10 = 1024000, capped to 60000
            expect(spy).toHaveBeenLastCalledWith(expect.any(Function), 60000);
            expect(pool.retryCounts[0]).toBe(11);

            spy.mockRestore();
        });

        it('should honour reconnectinitialdelay / reconnectmaxdelay settings', () => {
            const customPool = new CgateConnectionPool('command', 'localhost', 20023, {
                connectionPoolSize: 1,
                reconnectinitialdelay: 500,
                reconnectmaxdelay: 2000
            });
            customPool.isStarted = true;
            customPool.retryCounts[0] = 10;
            const conn = { poolIndex: 0 };
            customPool.connections[0] = conn;

            const spy = jest.spyOn(global, 'setTimeout');
            customPool._scheduleReconnection(conn, 0);

            expect(spy).toHaveBeenLastCalledWith(expect.any(Function), 2000);
            spy.mockRestore();
        });

        it('should reset retry counts when pool is stopped', async () => {
            pool.isStarted = true;
            pool.retryCounts[0] = 5;
            pool.retryCounts[1] = 3;
            pool.retryCounts[2] = 7;

            await pool.stop();

            expect(pool.retryCounts).toEqual([0, 0, 0]);
        });

        it('should use independent retry counts per connection index', () => {
            pool.isStarted = true;

            const conn0 = { poolIndex: 0 };
            const conn1 = { poolIndex: 1 };
            pool.connections[0] = conn0;
            pool.connections[1] = conn1;

            pool._scheduleReconnection(conn0, 0);
            pool.pendingReconnects.delete(0);
            pool._scheduleReconnection(conn0, 0);
            pool._scheduleReconnection(conn1, 1);

            expect(pool.retryCounts[0]).toBe(2);
            expect(pool.retryCounts[1]).toBe(1);
            expect(pool.retryCounts[2]).toBe(0);
        });

        it('should not schedule reconnection when pool is shutting down', () => {
            pool.isStarted = true;
            pool.isShuttingDown = true;

            const conn = { poolIndex: 0 };
            pool.connections[0] = conn;

            const spy = jest.spyOn(global, 'setTimeout');
            pool._scheduleReconnection(conn, 0);

            expect(pool.retryCounts[0]).toBe(0);
            expect(spy).not.toHaveBeenCalledWith(expect.any(Function), expect.any(Number));

            spy.mockRestore();
        });

        it('should reset retry count on successful reconnection', async () => {
            pool.isStarted = true;
            pool.retryCounts[0] = 5;

            const failedConn = { poolIndex: 0 };
            pool.connections[0] = failedConn;

            const mockNewConn = { poolIndex: 0 };
            jest.spyOn(pool, '_createConnection').mockResolvedValue(mockNewConn);

            pool._scheduleReconnection(failedConn, 0);
            expect(pool.retryCounts[0]).toBe(6);

            // Advance past the backoff delay: min(1000 * 2^5, 60000) = 32000ms
            jest.advanceTimersByTime(32000);
            // Flush the async promise resolution
            await Promise.resolve();
            await Promise.resolve();

            expect(pool.retryCounts[0]).toBe(0);

            pool._createConnection.mockRestore();
        });

        it('should not resurrect a connection when stop() runs before a scheduled reconnect fires', async () => {
            pool.isStarted = true;

            const conn = { poolIndex: 0, isDestroyed: true };
            pool.connections[0] = conn;

            const createSpy = jest.spyOn(pool, '_createConnection').mockResolvedValue({ poolIndex: 0 });

            pool._scheduleReconnection(conn, 0);
            expect(pool.pendingReconnects.has(0)).toBe(true);

            await pool.stop();

            // Advance well past any backoff delay: the queued timer must have
            // been cancelled by stop(), and even a late fire must not create a
            // connection on a stopped pool.
            jest.advanceTimersByTime(120000);
            await Promise.resolve();
            await Promise.resolve();

            expect(createSpy).not.toHaveBeenCalled();
            expect(pool.pendingReconnects.size).toBe(0);
            expect(pool._reconnectTimers.size).toBe(0);

            createSpy.mockRestore();
        });

        it('destroys the old socket and logs when reconnection create fails', async () => {
            pool.isStarted = true;
            const errorSpy = jest.spyOn(pool.logger, 'error').mockImplementation(() => {});
            const destroy = jest.fn();
            const removeAllListeners = jest.fn();
            const failedConn = {
                poolIndex: 0,
                removeAllListeners,
                socket: { destroyed: false, destroy }
            };
            pool.connections[0] = failedConn;

            const createSpy = jest.spyOn(pool, '_createConnection').mockRejectedValue(new Error('connect refused'));

            pool._scheduleReconnection(failedConn, 0);
            jest.advanceTimersByTime(2000);
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();

            expect(removeAllListeners).toHaveBeenCalled();
            expect(destroy).toHaveBeenCalled();
            expect(errorSpy).toHaveBeenCalledWith(
                expect.stringContaining('reconnection failed'),
                expect.objectContaining({ error: 'connect refused' })
            );

            createSpy.mockRestore();
            errorSpy.mockRestore();
        });
    });

    // Helper: configure mock to capture connections and start the pool
    async function startWithConnections() {
        const connections = [];
        CgateConnection.mockImplementation(() => {
            const c = makeMockConnection();
            connections.push(c);
            return c;
        });
        await pool.start();
        return connections;
    }

    describe('start()', () => {
        beforeEach(() => {
            CgateConnection.mockImplementation(() => makeMockConnection());
        });

        it('starts pool and emits started event when connections succeed', async () => {
            const startedSpy = jest.fn();
            pool.on('started', startedSpy);
            await pool.start();
            expect(pool.isStarted).toBe(true);
            expect(pool.healthyConnections.size).toBe(3);
            expect(startedSpy).toHaveBeenCalledWith({ healthy: 3, total: 3 });
        });

        it('marks itself started even when all connections fail', async () => {
            CgateConnection.mockImplementation(() => makeMockConnection({ failConnect: true }));
            const startedSpy = jest.fn();
            pool.on('started', startedSpy);
            const startPromise = pool.start();
            jest.advanceTimersByTime(pool.connectionTimeout + 100);
            await startPromise;
            expect(pool.isStarted).toBe(true);
            expect(pool.healthyConnections.size).toBe(0);
            expect(startedSpy).toHaveBeenCalledWith({ healthy: 0, total: 3 });
        });

        it('does nothing when already started', async () => {
            await pool.start();
            const createSpy = jest.spyOn(pool, '_createConnection');
            await pool.start();
            expect(createSpy).not.toHaveBeenCalled();
        });

        it('starts health monitoring and keep-alive timers', async () => {
            await pool.start();
            expect(pool.healthCheckTimer).not.toBeNull();
            expect(pool.keepAliveTimer).not.toBeNull();
        });

        it('sets poolIndex on each connection', async () => {
            const connections = await startWithConnections();
            expect(connections[0].poolIndex).toBe(0);
            expect(connections[1].poolIndex).toBe(1);
            expect(connections[2].poolIndex).toBe(2);
        });

        it('emits connectionAdded for each successful connection', async () => {
            const addedSpy = jest.fn();
            pool.on('connectionAdded', addedSpy);
            await pool.start();
            expect(addedSpy).toHaveBeenCalledTimes(3);
        });

        it('forwards data events from connections', async () => {
            const connections = await startWithConnections();
            const dataSpy = jest.fn();
            pool.on('data', dataSpy);
            connections[0].emit('data', Buffer.from('hello'));
            expect(dataSpy).toHaveBeenCalledWith(Buffer.from('hello'), connections[0]);
        });

        it('schedules reconnect when a connection closes after start', async () => {
            const connections = await startWithConnections();
            const scheduleSpy = jest.spyOn(pool, '_scheduleReconnection');
            connections[0].emit('close', false);
            expect(scheduleSpy).toHaveBeenCalledWith(connections[0], 0);
        });

        it('emits allConnectionsUnhealthy immediately when the last healthy connection closes', async () => {
            const connections = await startWithConnections();
            expect(pool.healthyConnections.size).toBe(3);
            const unhealthySpy = jest.fn();
            pool.on('allConnectionsUnhealthy', unhealthySpy);

            connections[0].emit('close', false);
            connections[1].emit('close', false);
            expect(unhealthySpy).not.toHaveBeenCalled(); // one connection still healthy

            connections[2].emit('close', false);
            expect(unhealthySpy).toHaveBeenCalledTimes(1); // pool now empty -> immediate signal
        });

        it('emits allConnectionsUnhealthy once when the last healthy connection errors before it closes', async () => {
            // A reset (ECONNRESET) raises 'error' first, which already removes the
            // connection from the healthy set, so the following 'close' no longer
            // sees it as healthy. The signal must come from the error path.
            const connections = await startWithConnections();
            const unhealthySpy = jest.fn();
            pool.on('allConnectionsUnhealthy', unhealthySpy);

            connections[0].emit('error', new Error('ECONNRESET'));
            connections[1].emit('error', new Error('ECONNRESET'));
            expect(unhealthySpy).not.toHaveBeenCalled();

            connections[2].emit('error', new Error('ECONNRESET'));
            expect(unhealthySpy).toHaveBeenCalledTimes(1);

            connections[0].emit('close', true);
            connections[1].emit('close', true);
            connections[2].emit('close', true);
            expect(unhealthySpy).toHaveBeenCalledTimes(1);
        });

        it('does not emit allConnectionsUnhealthy when a never-healthy connection closes', async () => {
            // All connections fail to connect: start() handles that path; closing
            // a connection that was never in the healthy set must not emit.
            CgateConnection.mockImplementation(() => makeMockConnection({ failConnect: true }));
            const unhealthySpy = jest.fn();
            const startPromise = pool.start();
            pool.on('allConnectionsUnhealthy', unhealthySpy);
            jest.advanceTimersByTime(pool.connectionTimeout + 100);
            await startPromise;
            expect(unhealthySpy).not.toHaveBeenCalled();
        });

        it('rejects connection establishment when connect never completes before timeout', async () => {
            // connect() deliberately never emits 'connect' or 'error', so the
            // establishment timer is the only path that settles the promise.
            CgateConnection.mockImplementation(() => {
                const conn = makeMockConnection();
                conn.connect = jest.fn();
                return conn;
            });
            const smallPool = new CgateConnectionPool('command', '192.168.1.100', 20023, {
                ...mockSettings,
                connectionPoolSize: 1,
                connectionTimeout: 2000
            });
            const startPromise = smallPool.start();
            jest.advanceTimersByTime(1999);
            let settled = false;
            startPromise.then(() => { settled = true; });
            await Promise.resolve();
            expect(settled).toBe(false);

            jest.advanceTimersByTime(1);
            await startPromise;
            expect(smallPool.isStarted).toBe(true);
            expect(smallPool.healthyConnections.size).toBe(0);

            await smallPool.stop();
        });

        it('finishes start() as soon as every refused connect fails, without waiting out connectionTimeout', async () => {
            CgateConnection.mockImplementation(() => makeMockConnection({ failConnect: true }));
            const refusedPool = new CgateConnectionPool('command', '192.168.1.100', 20023, {
                ...mockSettings,
                connectionPoolSize: 2,
                connectionTimeout: 30000
            });
            const startedSpy = jest.fn();
            refusedPool.on('started', startedSpy);

            await refusedPool.start();

            expect(startedSpy).toHaveBeenCalledWith({ healthy: 0, total: 2 });
            expect(refusedPool.pendingReconnects.size).toBe(2);
            await refusedPool.stop();
        });

        it('clears the establishment timeout so a later timer fire cannot reject a live connection', async () => {
            CgateConnection.mockImplementation(() => makeMockConnection());
            const smallPool = new CgateConnectionPool('command', '192.168.1.100', 20023, {
                ...mockSettings,
                connectionPoolSize: 1,
                connectionTimeout: 2000
            });
            const clearSpy = jest.spyOn(global, 'clearTimeout');

            await smallPool.start();
            expect(smallPool.healthyConnections.size).toBe(1);
            expect(clearSpy).toHaveBeenCalled();

            jest.advanceTimersByTime(5000);
            await Promise.resolve();
            expect(smallPool.healthyConnections.size).toBe(1);
            expect(smallPool.healthyConnections.has(smallPool.connections[0])).toBe(true);

            clearSpy.mockRestore();
            await smallPool.stop();
        });
    });

    describe('stop()', () => {
        beforeEach(() => {
            CgateConnection.mockImplementation(() => makeMockConnection());
        });

        it('stops pool, clears timers, and emits stopped', async () => {
            await pool.start();
            const stoppedSpy = jest.fn();
            pool.on('stopped', stoppedSpy);
            const stopPromise = pool.stop();
            jest.runAllTimers();
            await stopPromise;
            expect(pool.isStarted).toBe(false);
            expect(pool.healthyConnections.size).toBe(0);
            expect(pool.healthCheckTimer).toBeNull();
            expect(pool.keepAliveTimer).toBeNull();
            expect(stoppedSpy).toHaveBeenCalled();
        });

        it('does nothing when pool is not started', async () => {
            const stoppedSpy = jest.fn();
            pool.on('stopped', stoppedSpy);
            await pool.stop();
            expect(stoppedSpy).not.toHaveBeenCalled();
        });

        it('does nothing when pool is already shutting down', async () => {
            await pool.start();
            pool.isShuttingDown = true;
            const stoppedSpy = jest.fn();
            pool.on('stopped', stoppedSpy);
            await pool.stop();
            expect(stoppedSpy).not.toHaveBeenCalled();
        });
    });

    describe('execute()', () => {
        beforeEach(() => {
            CgateConnection.mockImplementation(() => makeMockConnection());
        });

        it('throws when pool is not started', async () => {
            await expect(pool.execute('GET //HOME/254/56/* level\n')).rejects.toThrow('not started');
        });

        it('throws when shutting down', async () => {
            await pool.start();
            pool.isShuttingDown = true;
            await expect(pool.execute('cmd\n')).rejects.toThrow('not started');
        });

        it('sends command via a healthy connection and returns true', async () => {
            const connections = await startWithConnections();
            const result = await pool.execute('GET //HOME/254/56/* level\n');
            expect(result).toBe(true);
            expect(connections.some(c => c.sendWithBackpressure.mock.calls.length > 0)).toBe(true);
        });

        it('throws when no healthy connections are available', async () => {
            await pool.start();
            pool.healthyConnections.clear();
            pool._healthyArray = null;
            await expect(pool.execute('cmd\n')).rejects.toThrow('No healthy connections');
        });

        it.each([
            ['an embedded newline', 'RAMP //HOME/254/56/1 255\nOFF //HOME/254/56/2\n'],
            ['an embedded carriage return', 'RAMP //HOME/254/56/1 255\rOFF //HOME/254/56/2\n'],
            ['a CRLF terminator', 'RAMP //HOME/254/56/1 255\r\n'],
            ['two trailing newlines', 'RAMP //HOME/254/56/1 255\n\n']
        ])('rejects a command with %s without sending it or marking connections unhealthy', async (_label, command) => {
            const connections = await startWithConnections();
            const healthyBefore = pool.healthyConnections.size;

            await expect(pool.execute(command)).rejects.toThrow(/line break/i);

            for (const c of connections) {
                expect(c.sendWithBackpressure).not.toHaveBeenCalled();
            }
            expect(pool.healthyConnections.size).toBe(healthyBefore);
        });

        it('accepts a command without a trailing newline', async () => {
            const connections = await startWithConnections();

            await expect(pool.execute('GET //HOME/254/56/1 level')).resolves.toBe(true);

            expect(connections.some(c => c.sendWithBackpressure.mock.calls.length > 0)).toBe(true);
        });

        it('cleans up in-flight count after successful send', async () => {
            const connections = await startWithConnections();
            await pool.execute('cmd\n');
            for (const c of connections) {
                expect(pool.connectionInFlight.get(c) || 0).toBe(0);
            }
        });

        it('marks connection unhealthy and tries next when send fails', async () => {
            const connections = await startWithConnections();
            for (const c of connections) {
                c.sendWithBackpressure = jest.fn().mockResolvedValue(false);
            }
            const markSpy = jest.spyOn(pool, '_markConnectionUnhealthy');
            await expect(pool.execute('cmd\n')).rejects.toThrow();
            expect(markSpy).toHaveBeenCalled();
        });

        it('drains the pool when every connection fails during a single execute()', async () => {
            // Walk the cascading-failure path end-to-end: start fully healthy,
            // make every connection refuse the send, assert execute() rejects
            // and every healthy connection was marked unhealthy in turn.
            // _markConnectionUnhealthy defers the actual removal via setTimeout;
            // we advance fake timers so _checkConnectionHealth then prunes the
            // unwritable/destroyed connections from the healthy set, and a
            // follow-up execute surfaces the canonical "No healthy connections"
            // error - proving the cascade path drains the pool, not just the
            // first failed connection.
            const connections = await startWithConnections();
            const poolSize = connections.length;
            expect(poolSize).toBeGreaterThan(0);
            for (const c of connections) {
                c.sendWithBackpressure = jest.fn().mockResolvedValue(false);
                c.isWritable = false;
                c.isDestroyed = true;
            }
            const markSpy = jest.spyOn(pool, '_markConnectionUnhealthy');

            await expect(pool.execute('cmd\n')).rejects.toThrow();

            expect(markSpy).toHaveBeenCalledTimes(poolSize);

            // Drive the deferred health checks queued by _markConnectionUnhealthy.
            jest.advanceTimersByTime(1100);
            expect(pool.healthyConnections.size).toBe(0);

            await expect(pool.execute('cmd\n')).rejects.toThrow('No healthy connections available in pool');
        });

        it('spreads concurrent execute() calls across least-loaded connections', async () => {
            // Hold each sendWithBackpressure pending so in-flight counts stay
            // elevated while the next execute() picks the next least-loaded
            // connection. Proves load spreads rather than pinning one socket.
            const connections = await startWithConnections();
            const resolvers = [];
            for (const c of connections) {
                c.sendWithBackpressure = jest.fn().mockImplementation(() => new Promise((resolve) => {
                    resolvers.push(resolve);
                }));
            }

            const p0 = pool.execute('cmd-0\n');
            await Promise.resolve();
            expect(pool.connectionInFlight.get(connections[0])).toBe(1);
            expect(connections[0].sendWithBackpressure).toHaveBeenCalledWith('cmd-0\n');

            const p1 = pool.execute('cmd-1\n');
            await Promise.resolve();
            expect(pool.connectionInFlight.get(connections[1])).toBe(1);
            expect(connections[1].sendWithBackpressure).toHaveBeenCalledWith('cmd-1\n');

            const p2 = pool.execute('cmd-2\n');
            await Promise.resolve();
            expect(pool.connectionInFlight.get(connections[2])).toBe(1);
            expect(connections[2].sendWithBackpressure).toHaveBeenCalledWith('cmd-2\n');

            // Three distinct connections each hold one in-flight command
            expect(resolvers).toHaveLength(3);
            for (const c of connections) {
                expect(pool.connectionInFlight.get(c)).toBe(1);
                expect(c.sendWithBackpressure).toHaveBeenCalledTimes(1);
            }

            for (const resolve of resolvers) resolve(true);
            await expect(Promise.all([p0, p1, p2])).resolves.toEqual([true, true, true]);
            for (const c of connections) {
                expect(pool.connectionInFlight.get(c) || 0).toBe(0);
            }
        });

        it('stacks a fourth concurrent execute() on the least-loaded socket instead of opening another connection', async () => {
            // Pool size is 3. After each healthy connection already has one
            // in-flight command, the next execute must reuse the lowest-index
            // (tie-broken) socket rather than growing the pool.
            const connections = await startWithConnections();
            const resolvers = [];
            for (const c of connections) {
                c.sendWithBackpressure = jest.fn().mockImplementation(() => new Promise((resolve) => {
                    resolvers.push(resolve);
                }));
            }

            const pending = [
                pool.execute('cmd-0\n'),
                pool.execute('cmd-1\n'),
                pool.execute('cmd-2\n')
            ];
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();

            const overflow = pool.execute('cmd-3\n');
            await Promise.resolve();

            expect(connections).toHaveLength(3);
            expect(pool.connections).toHaveLength(3);
            expect(pool.connectionInFlight.get(connections[0])).toBe(2);
            expect(pool.connectionInFlight.get(connections[1])).toBe(1);
            expect(pool.connectionInFlight.get(connections[2])).toBe(1);
            expect(connections[0].sendWithBackpressure).toHaveBeenCalledTimes(2);
            expect(connections[0].sendWithBackpressure).toHaveBeenNthCalledWith(2, 'cmd-3\n');
            expect(connections[1].sendWithBackpressure).toHaveBeenCalledTimes(1);
            expect(connections[2].sendWithBackpressure).toHaveBeenCalledTimes(1);
            expect(resolvers).toHaveLength(4);

            for (const resolve of resolvers) resolve(true);
            await expect(Promise.all([...pending, overflow])).resolves.toEqual([true, true, true, true]);
            for (const c of connections) {
                expect(pool.connectionInFlight.get(c) || 0).toBe(0);
            }
        });

        it('prefers a writable connection over a backpressured one in execute()', async () => {
            const connections = await startWithConnections();
            connections[0].isWritable = false;
            connections[1].isWritable = true;
            connections[2].isWritable = true;
            for (const c of connections) {
                c.sendWithBackpressure.mockClear();
            }

            await expect(pool.execute('cmd\n')).resolves.toBe(true);

            expect(connections[1].sendWithBackpressure).toHaveBeenCalledWith('cmd\n');
            expect(connections[0].sendWithBackpressure).not.toHaveBeenCalled();
        });

        it('forwards backpressure and writable events from pooled connections', async () => {
            const connections = await startWithConnections();
            const backpressure = jest.fn();
            const writable = jest.fn();
            pool.on('connectionBackpressure', backpressure);
            pool.on('connectionWritable', writable);

            connections[0].emit('backpressure');
            connections[0].emit('writable');

            expect(backpressure).toHaveBeenCalledWith({ index: 0, connection: connections[0] });
            expect(writable).toHaveBeenCalledWith({ index: 0, connection: connections[0] });
        });

        it('falls back to send() when sendWithBackpressure is absent', async () => {
            const connections = await startWithConnections();
            for (const c of connections) {
                delete c.sendWithBackpressure;
                c.send = jest.fn().mockReturnValue(true);
            }

            const result = await pool.execute('cmd\n');

            expect(result).toBe(true);
            expect(connections[0].send).toHaveBeenCalledWith('cmd\n');
            expect(connections[1].send).not.toHaveBeenCalled();
            expect(connections[2].send).not.toHaveBeenCalled();
        });

        it('falls back to send() and tries the next connection when send() returns false', async () => {
            const connections = await startWithConnections();
            for (const c of connections) {
                delete c.sendWithBackpressure;
            }
            connections[0].send = jest.fn().mockReturnValue(false);
            connections[1].send = jest.fn().mockReturnValue(true);
            connections[2].send = jest.fn().mockReturnValue(true);

            const markSpy = jest.spyOn(pool, '_markConnectionUnhealthy');
            const result = await pool.execute('cmd\n');

            expect(result).toBe(true);
            expect(markSpy).toHaveBeenCalledWith(connections[0]);
            expect(connections[0].send).toHaveBeenCalled();
            expect(connections[1].send).toHaveBeenCalled();
            expect(connections[2].send).not.toHaveBeenCalled();
        });

        it('marks connection unhealthy and tries next when sendWithBackpressure throws', async () => {
            const connections = await startWithConnections();
            connections[0].sendWithBackpressure = jest.fn().mockRejectedValue(new Error('socket write failed'));
            connections[1].sendWithBackpressure = jest.fn().mockResolvedValue(true);
            connections[2].sendWithBackpressure = jest.fn().mockResolvedValue(true);

            const markSpy = jest.spyOn(pool, '_markConnectionUnhealthy');
            const result = await pool.execute('cmd\n');

            expect(result).toBe(true);
            expect(markSpy).toHaveBeenCalledWith(connections[0]);
            expect(connections[0].sendWithBackpressure).toHaveBeenCalled();
            expect(connections[1].sendWithBackpressure).toHaveBeenCalled();
            expect(pool.connectionInFlight.get(connections[0]) || 0).toBe(0);
        });
    });

    describe('Health monitoring', () => {
        beforeEach(() => {
            CgateConnection.mockImplementation(() => makeMockConnection());
        });

        it('_performHealthCheck emits allConnectionsUnhealthy when no healthy connections', async () => {
            await pool.start();
            pool.healthyConnections.clear();
            pool._healthyArray = null;
            const spy = jest.fn();
            pool.on('allConnectionsUnhealthy', spy);
            pool._performHealthCheck();
            expect(spy).toHaveBeenCalled();
        });

        it('_performHealthCheck emits healthCheck event with stats', async () => {
            await pool.start();
            const spy = jest.fn();
            pool.on('healthCheck', spy);
            pool._performHealthCheck();
            expect(spy).toHaveBeenCalledWith(expect.objectContaining({ healthyConnections: 3 }));
        });

        it('_checkConnectionHealth removes destroyed connections from healthy set', async () => {
            await pool.start();
            const [conn] = pool.connections;
            conn.isDestroyed = true;
            pool._checkConnectionHealth(conn);
            expect(pool.healthyConnections.has(conn)).toBe(false);
        });

        it('_checkConnectionHealth removes disconnected connections from healthy set', async () => {
            await pool.start();
            const [conn] = pool.connections;
            conn.connected = false;
            pool._checkConnectionHealth(conn);
            expect(pool.healthyConnections.has(conn)).toBe(false);
        });

        it('_checkConnectionHealth pings when inactive longer than twice keep-alive', async () => {
            await pool.start();
            const [conn] = pool.connections;
            conn.lastActivity = Date.now() - (pool.keepAliveInterval * 2 + 1);
            pool._checkConnectionHealth(conn);
            expect(conn.send).toHaveBeenCalledWith(expect.stringContaining('Health check ping'));
            expect(pool.healthyConnections.has(conn)).toBe(true);
        });

        it('_checkConnectionHealth removes the connection when the health ping throws', async () => {
            await pool.start();
            const [conn] = pool.connections;
            conn.lastActivity = Date.now() - (pool.keepAliveInterval * 2 + 1);
            conn.send = jest.fn().mockImplementation(() => { throw new Error('write failed'); });
            pool._checkConnectionHealth(conn);
            expect(pool.healthyConnections.has(conn)).toBe(false);
        });

        it('fires health check on interval', async () => {
            await pool.start();
            const spy = jest.spyOn(pool, '_performHealthCheck');
            jest.advanceTimersByTime(pool.healthCheckInterval);
            expect(spy).toHaveBeenCalled();
        });

        it('_markConnectionUnhealthy schedules a deferred health check', async () => {
            await pool.start();
            const [conn] = pool.connections;
            const healthSpy = jest.spyOn(pool, '_checkConnectionHealth');
            pool._markConnectionUnhealthy(conn);
            jest.advanceTimersByTime(1000);
            expect(healthSpy).toHaveBeenCalledWith(conn);
        });
    });

    describe('Keep-alive', () => {
        beforeEach(() => {
            CgateConnection.mockImplementation(() => makeMockConnection());
        });

        it('sends keep-alive pings to healthy connections on interval', async () => {
            const connections = await startWithConnections();
            jest.advanceTimersByTime(pool.keepAliveInterval);
            for (const c of connections) {
                expect(c.send).toHaveBeenCalledWith(expect.stringContaining('Keep-alive'));
            }
        });

        it('does not ping when shutting down', async () => {
            const connections = await startWithConnections();
            pool.isShuttingDown = true;
            pool._sendKeepAlive();
            for (const c of connections) {
                expect(c.send).not.toHaveBeenCalled();
            }
        });

        it('removes connection from healthy set when keep-alive send throws', async () => {
            const connections = await startWithConnections();
            connections[0].send = jest.fn().mockImplementation(() => { throw new Error('write failed'); });
            pool._sendKeepAlive();
            expect(pool.healthyConnections.has(connections[0])).toBe(false);
        });
    });
});