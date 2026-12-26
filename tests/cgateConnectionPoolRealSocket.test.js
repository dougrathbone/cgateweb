// Real-socket coverage for the command pool and ConnectionManager.
//
// Every other pool and bridge test drives a mocked pool or mocked sockets, so
// they cannot catch a break in how the real pool, the real connections and
// ConnectionManager fit together: the cold-start retry path, the loss of every
// connection, and the recovery after C-Gate comes back. These tests stand a
// small fake C-Gate on loopback and run the real classes against it. Only the
// MQTT manager is faked, because the broker is the one dependency out of scope.

const net = require('net');
const { EventEmitter } = require('events');
const CgateConnectionPool = require('../src/cgateConnectionPool');
const CgateConnection = require('../src/cgateConnection');
const ConnectionManager = require('../src/connectionManager');
const ThrottledQueue = require('../src/throttledQueue');
const { NEWLINE } = require('../src/constants');

const COMMAND = 'GET //TESTPROJECT/254/56/1 level';
const COMMAND_LINE = `${COMMAND}${NEWLINE}`;

const FAST_RECONNECT = {
    connectionTimeout: 1000,
    maxRetries: 3,
    reconnectinitialdelay: 100,
    reconnectmaxdelay: 200,
    connectionPoolShutdownForceCloseMs: 50
};

const POOL_SETTINGS = { ...FAST_RECONNECT, connectionPoolSize: 2 };

function createFakeCgate() {
    const sockets = new Set();
    const lines = [];
    let server = null;

    function onConnection(socket) {
        sockets.add(socket);
        let buffered = '';
        socket.on('data', (chunk) => {
            buffered += chunk.toString('utf8');
            const parts = buffered.split('\n');
            buffered = parts.pop();
            for (const part of parts) {
                lines.push(part.replace(/\r$/, ''));
            }
        });
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => {});
    }

    async function listen(port = 0) {
        server = net.createServer(onConnection);
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(port, '127.0.0.1', resolve);
        });
        return server.address().port;
    }

    async function close() {
        for (const socket of sockets) {
            socket.destroy();
        }
        sockets.clear();
        if (server) {
            const closing = server;
            server = null;
            await new Promise((resolve) => closing.close(resolve));
        }
    }

    // A port nothing is listening on yet, so the first connect attempts are refused.
    async function reserveUnusedPort() {
        const port = await listen(0);
        await close();
        return port;
    }

    return { lines, listen, close, reserveUnusedPort };
}

async function waitFor(predicate, label, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Timed out waiting for ${label}`);
}

describe('command pool against a real socket', () => {
    let consoleSpies;
    let cgate;
    let pool;

    beforeAll(() => {
        consoleSpies = ['log', 'info', 'warn', 'error', 'debug'].map(
            (method) => jest.spyOn(console, method).mockImplementation(() => {})
        );
    });

    afterAll(() => {
        consoleSpies.forEach((spy) => spy.mockRestore());
    });

    beforeEach(() => {
        cgate = createFakeCgate();
        pool = null;
    });

    afterEach(async () => {
        if (pool) await pool.stop();
        await cgate.close();
    });

    it('starts with no C-Gate listening, then turns healthy and delivers commands once C-Gate is up', async () => {
        const port = await cgate.reserveUnusedPort();
        pool = new CgateConnectionPool('command', '127.0.0.1', port, POOL_SETTINGS);

        const started = new Promise((resolve) => pool.once('started', resolve));
        await pool.start();

        await expect(started).resolves.toEqual({ healthy: 0, total: 2 });
        expect(pool.getStats().healthyConnections).toBe(0);
        await expect(pool.execute(COMMAND)).rejects.toThrow('No healthy connections available in pool');

        await cgate.listen(port);
        await waitFor(() => pool.getStats().healthyConnections === 2, 'both pool connections to recover');

        await expect(pool.execute(COMMAND_LINE)).resolves.toBe(true);
        await waitFor(() => cgate.lines.includes(COMMAND), 'C-Gate to receive the command');
    }, 15000);

    it('reports every connection lost when C-Gate goes away and recovers when it returns', async () => {
        const port = await cgate.listen(0);
        pool = new CgateConnectionPool('command', '127.0.0.1', port, POOL_SETTINGS);
        await pool.start();
        expect(pool.getStats().healthyConnections).toBe(2);

        const allUnhealthy = jest.fn();
        pool.on('allConnectionsUnhealthy', allUnhealthy);

        await cgate.close();
        await waitFor(() => allUnhealthy.mock.calls.length === 1, 'the pool to report every connection lost');
        expect(pool.getStats().healthyConnections).toBe(0);
        await expect(pool.execute(COMMAND)).rejects.toThrow('No healthy connections available in pool');

        await cgate.listen(port);
        await waitFor(() => pool.getStats().healthyConnections === 2, 'both pool connections to be replaced');

        await expect(pool.execute(COMMAND_LINE)).resolves.toBe(true);
        await waitFor(() => cgate.lines.includes(COMMAND), 'the restarted C-Gate to receive the command');
    }, 15000);

    it('holds queued commands in ThrottledQueue while C-Gate is down and flushes them in priority order after reconnect', async () => {
        const port = await cgate.listen(0);
        pool = new CgateConnectionPool('command', '127.0.0.1', port, POOL_SETTINGS);
        await pool.start();

        const queue = new ThrottledQueue(
            async (cmd) => { await pool.execute(cmd); },
            10,
            'RealPoolTestQueue',
            { canProcessFn: () => pool.getStats().healthyConnections > 0 }
        );

        try {
            const allUnhealthy = jest.fn();
            pool.on('allConnectionsUnhealthy', allUnhealthy);

            await cgate.close();
            await waitFor(() => allUnhealthy.mock.calls.length === 1, 'the pool to drop all connections');
            expect(pool.getStats().healthyConnections).toBe(0);

            queue.add('GET //HOME/254/56/1 level\n', { priority: 'bulk' });
            queue.add('ON //HOME/254/56/2\n', { priority: 'interactive' });
            queue.add('OFF //HOME/254/56/3\n', { priority: 'interactive' });

            // Allow a few ticks to confirm commands remain queued while offline
            await new Promise((resolve) => setTimeout(resolve, 60));
            expect(queue.length).toBe(3);

            const queuedCommands = () => cgate.lines.filter((line) => !line.startsWith('EVENT '));
            await cgate.listen(port);
            await waitFor(() => pool.getStats().healthyConnections === 2, 'both pool connections to reconnect');
            await waitFor(() => queuedCommands().length === 3, 'all queued commands to reach restarted C-Gate');

            expect(queue.length).toBe(0);
            expect(queuedCommands()).toEqual([
                'ON //HOME/254/56/2',
                'OFF //HOME/254/56/3',
                'GET //HOME/254/56/1 level'
            ]);
        } finally {
            queue.clear();
        }
    }, 15000);
});

describe('ConnectionManager with the real pool and event connection', () => {
    let consoleSpies;
    let commandCgate;
    let eventCgate;
    let pool;
    let eventConnection;
    let manager;
    let mqttManager;

    beforeAll(() => {
        consoleSpies = ['log', 'info', 'warn', 'error', 'debug'].map(
            (method) => jest.spyOn(console, method).mockImplementation(() => {})
        );
    });

    afterAll(() => {
        consoleSpies.forEach((spy) => spy.mockRestore());
    });

    beforeEach(() => {
        commandCgate = createFakeCgate();
        eventCgate = createFakeCgate();
        pool = null;
        eventConnection = null;
        manager = null;
        mqttManager = Object.assign(new EventEmitter(), {
            connected: false,
            connect: jest.fn(),
            disconnect: jest.fn()
        });
    });

    afterEach(async () => {
        if (manager) {
            await manager.stop();
        } else {
            if (pool) await pool.stop();
            if (eventConnection) eventConnection.disconnect();
        }
        await commandCgate.close();
        await eventCgate.close();
    });

    it('reports allConnected only when MQTT, pool and event connection are up, and again after C-Gate restarts', async () => {
        const commandPort = await commandCgate.listen(0);
        const eventPort = await eventCgate.listen(0);
        const settings = {
            ...FAST_RECONNECT,
            mqtt: 'localhost:1883',
            cbusip: '127.0.0.1',
            cbuscommandport: commandPort,
            cbuseventport: eventPort
        };
        pool = new CgateConnectionPool('command', '127.0.0.1', commandPort, { ...settings, connectionPoolSize: 2 });
        eventConnection = new CgateConnection('event', '127.0.0.1', eventPort, settings);
        manager = new ConnectionManager(
            { mqttManager, commandConnectionPool: pool, eventConnection },
            settings
        );
        const allConnected = jest.fn();
        manager.on('allConnected', allConnected);

        await manager.start();
        await waitFor(() => eventConnection.connected && pool.getStats().healthyConnections === 2, 'C-Gate connections');

        // C-Gate is fully up but the broker is not: the bridge must not report ready.
        expect(manager.isAllConnected).toBe(false);
        expect(allConnected).not.toHaveBeenCalled();

        mqttManager.connected = true;
        mqttManager.emit('connect');
        expect(manager.isAllConnected).toBe(true);
        expect(allConnected).toHaveBeenCalledTimes(1);

        await commandCgate.close();
        await waitFor(() => manager.isAllConnected === false, 'the manager to notice the command pool is gone');

        await commandCgate.listen(commandPort);
        await waitFor(() => manager.isAllConnected === true, 'the manager to report all connected again');
        expect(allConnected).toHaveBeenCalledTimes(2);

        await expect(pool.execute(COMMAND_LINE)).resolves.toBe(true);
        await waitFor(() => commandCgate.lines.includes(COMMAND), 'the restarted C-Gate to receive the command');
    }, 20000);
});
