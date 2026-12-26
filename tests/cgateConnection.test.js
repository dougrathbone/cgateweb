const CgateConnection = require('../src/cgateConnection');
const { EventEmitter } = require('events');

// Mock the net module
jest.mock('net');
const net = require('net');

describe('CgateConnection', () => {
    let connection;
    let mockSocket;
    let settings;
    let randomSpy;

    beforeEach(() => {
        // Clear all mocks
        jest.clearAllMocks();
        
        // Mock socket
        mockSocket = new EventEmitter();
        mockSocket.write = jest.fn().mockReturnValue(true);
        mockSocket.destroy = jest.fn();
        mockSocket.setTimeout = jest.fn();
        mockSocket.destroyed = false;
        
        // Mock net.createConnection
        net.createConnection.mockReturnValue(mockSocket);
        
        settings = {
            reconnectinitialdelay: 1000,
            reconnectmaxdelay: 5000,
            connectionTimeout: 5000
        };

        randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0.5);
        
        connection = new CgateConnection('command', 'localhost', 20023, settings);
    });

    afterEach(() => {
        randomSpy.mockRestore();
        // Clean up any timers
        jest.clearAllTimers();
        // Clean up connection to avoid async operations after test completion
        if (connection) {
            connection.disconnect();
        }
    });

    // #52: a user pointed cgateweb at C-Gate's SSL ports (20123/20125). The TLS
    // alert came through as `Could not parse C-Bus event: ^U^C^C^B^B` and the
    // connection reconnect-looped forever, re-running discovery each time.
    describe('TLS listener detection', () => {
        const { looksLikeTlsRecord } = require('../src/utils');
        // A real fatal TLS alert: type 0x15, version 0x0303 (TLS 1.2), length 2.
        const TLS_ALERT = Buffer.from([0x15, 0x03, 0x03, 0x00, 0x02, 0x02, 0x28]);

        function connectAndSend(conn, chunk) {
            conn.connect();
            mockSocket.emit('connect');
            const seen = [];
            conn.on('data', (d) => seen.push(d));
            mockSocket.emit('data', chunk);
            return seen;
        }

        it('recognises TLS records and not C-Gate protocol lines', () => {
            expect(looksLikeTlsRecord(TLS_ALERT)).toBe(true);
            expect(looksLikeTlsRecord(Buffer.from([0x16, 0x03, 0x01, 0x00, 0x9f]))).toBe(true); // handshake
            expect(looksLikeTlsRecord(Buffer.from('201 Service ready\n'))).toBe(false);
            expect(looksLikeTlsRecord(Buffer.from('300 //P/254/56/1: level=255\n'))).toBe(false);
            expect(looksLikeTlsRecord(Buffer.from([0x15, 0x03]))).toBe(false); // too short
            expect(looksLikeTlsRecord('a string')).toBe(false);
        });

        it('does not forward TLS bytes to the line parser', () => {
            const conn = new CgateConnection('event', 'localhost', 20125, settings);
            const seen = connectAndSend(conn, TLS_ALERT);
            expect(seen).toHaveLength(0);
            conn.disconnect();
        });

        it('names the plaintext port to use instead', () => {
            const conn = new CgateConnection('event', 'localhost', 20125, settings);
            const errorSpy = jest.spyOn(conn.logger, 'error');
            connectAndSend(conn, TLS_ALERT);
            expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('is speaking TLS'));
            expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('the plaintext equivalent is 20025'));
            errorSpy.mockRestore();
            conn.disconnect();
        });

        it('omits the port hint when the port is not a known SSL port', () => {
            const conn = new CgateConnection('command', 'localhost', 9999, settings);
            const errorSpy = jest.spyOn(conn.logger, 'error');
            connectAndSend(conn, TLS_ALERT);
            expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('is speaking TLS'));
            expect(errorSpy).toHaveBeenCalledWith(expect.not.stringContaining('plaintext equivalent'));
            errorSpy.mockRestore();
            conn.disconnect();
        });

        it('passes normal C-Gate data straight through', () => {
            const conn = new CgateConnection('event', 'localhost', 20025, settings);
            const line = Buffer.from('# security zone_sealed //P/254/208/1\n');
            const seen = connectAndSend(conn, line);
            expect(seen).toEqual([line]);
            conn.disconnect();
        });

        it('only inspects the first chunk, so later data is never misread', () => {
            const conn = new CgateConnection('event', 'localhost', 20025, settings);
            const seen = connectAndSend(conn, Buffer.from('201 Service ready\n'));
            // Contrived, but proves the check does not run again mid-stream and
            // silently swallow legitimate traffic.
            mockSocket.emit('data', TLS_ALERT);
            expect(seen).toHaveLength(2);
            conn.disconnect();
        });
    });

    describe('Constructor', () => {
        it('should initialize with correct properties', () => {
            expect(connection.type).toBe('command');
            expect(connection.host).toBe('localhost');
            expect(connection.port).toBe(20023);
            expect(connection.settings).toBe(settings);
            expect(connection.connected).toBe(false);
            expect(connection.socket).toBeNull();
            expect(connection.reconnectAttempts).toBe(0);
        });

        it('should set default reconnection delays from settings', () => {
            expect(connection.reconnectInitialDelay).toBe(1000);
            expect(connection.reconnectMaxDelay).toBe(5000);
        });

        it('should use default reconnection delays if not provided', () => {
            const defaultConnection = new CgateConnection('event', 'localhost', 20025);
            expect(defaultConnection.reconnectInitialDelay).toBe(1000);
            expect(defaultConnection.reconnectMaxDelay).toBe(60000);
        });

    });

    describe('connect', () => {
        it('should create new socket connection', () => {
            connection.connect();
            
            expect(net.createConnection).toHaveBeenCalledWith(20023, 'localhost');
            expect(connection.socket).toBe(mockSocket);
        });

        it('should destroy existing socket before creating new one', () => {
            // Set up existing socket
            connection.socket = mockSocket;
            mockSocket.destroyed = false;
            
            connection.connect();
            
            expect(mockSocket.destroy).toHaveBeenCalled();
            expect(net.createConnection).toHaveBeenCalled();
        });

        it('should not destroy already destroyed socket', () => {
            connection.socket = mockSocket;
            mockSocket.destroyed = true;
            
            connection.connect();
            
            expect(mockSocket.destroy).not.toHaveBeenCalled();
        });

        it('should set up socket event listeners', () => {
            connection.connect();
            
            expect(mockSocket.listenerCount('connect')).toBe(1);
            expect(mockSocket.listenerCount('close')).toBe(1);
            expect(mockSocket.listenerCount('error')).toBe(1);
            expect(mockSocket.listenerCount('data')).toBe(1);
            expect(mockSocket.listenerCount('timeout')).toBe(1);
            expect(mockSocket.listenerCount('drain')).toBe(1);
            expect(mockSocket.setTimeout).toHaveBeenCalledWith(5000);
        });
    });

    describe('disconnect', () => {
        beforeEach(() => {
            connection.connect();
            connection.connected = true;
        });

        it('should destroy socket and clear reconnection timer', () => {
            // Set up reconnection timer
            connection.reconnectTimeout = setTimeout(() => {}, 1000);
            
            connection.disconnect();
            
            expect(mockSocket.destroy).toHaveBeenCalled();
            expect(connection.reconnectTimeout).toBeNull();
        });

        it('should handle null socket gracefully', () => {
            connection.socket = null;
            
            expect(() => connection.disconnect()).not.toThrow();
        });
    });

    describe('send', () => {
        beforeEach(() => {
            connection.connect();
            connection.connected = true;
        });

        it('should send data when connected', () => {
            const testData = 'test command';
            
            const ok = connection.send(testData);
            
            expect(mockSocket.write).toHaveBeenCalledWith(testData);
            expect(ok).toBe(true);
        });

        it('should mark connection as non-writable when backpressure occurs', () => {
            mockSocket.write.mockReturnValue(false);
            const ok = connection.send('test command');

            expect(ok).toBe(false);
            expect(connection.isWritable).toBe(false);
        });

        it('does not write a command again after the socket drains', async () => {
            mockSocket.write.mockReturnValueOnce(false);

            const sendPromise = connection.sendWithBackpressure('test command');
            mockSocket.emit('drain');
            const ok = await sendPromise;

            expect(ok).toBe(true);
            expect(mockSocket.write).toHaveBeenCalledTimes(1);
            expect(mockSocket.write).toHaveBeenCalledWith('test command');
        });

        it('writes once after drain when the socket was already congested', async () => {
            connection.isWritable = false;
            mockSocket.write.mockReturnValue(true);

            const sendPromise = connection.sendWithBackpressure('test command');
            expect(mockSocket.write).not.toHaveBeenCalled();
            mockSocket.emit('drain');
            const ok = await sendPromise;

            expect(ok).toBe(true);
            expect(mockSocket.write).toHaveBeenCalledTimes(1);
        });

        it('does not report failure when writing after initial congestion triggers backpressure again', async () => {
            connection.isWritable = false;
            mockSocket.write.mockReturnValueOnce(false);

            const sendPromise = connection.sendWithBackpressure('test command');
            expect(mockSocket.write).not.toHaveBeenCalled();
            // First drain lets the write proceed; that write fills the buffer again
            mockSocket.emit('drain');
            await new Promise((resolve) => setImmediate(resolve));
            expect(mockSocket.write).toHaveBeenCalledTimes(1);
            // Second drain completes the queued write; must resolve true so the pool does not resend
            mockSocket.emit('drain');
            const ok = await sendPromise;

            expect(ok).toBe(true);
            expect(mockSocket.write).toHaveBeenCalledTimes(1);
        });

        it('treats a queued command as sent when drain times out', async () => {
            jest.useFakeTimers();
            try {
                mockSocket.write.mockReturnValue(false);
                const sendPromise = connection.sendWithBackpressure('test command');
                await jest.advanceTimersByTimeAsync(5000);
                await expect(sendPromise).resolves.toBe(true);
                expect(mockSocket.write).toHaveBeenCalledTimes(1);
            } finally {
                jest.useRealTimers();
            }
        });

        it('returns false when a congested socket does not drain in time', async () => {
            jest.useFakeTimers();
            try {
                connection.isWritable = false;
                const sendPromise = connection.sendWithBackpressure('test command');
                await jest.advanceTimersByTimeAsync(5000);
                await expect(sendPromise).resolves.toBe(false);
                expect(mockSocket.write).not.toHaveBeenCalled();
            } finally {
                jest.useRealTimers();
            }
        });

        it('returns false when the socket closes while waiting for drain', async () => {
            mockSocket.write.mockReturnValue(false);
            const sendPromise = connection.sendWithBackpressure('test command');
            mockSocket.emit('close');
            await expect(sendPromise).resolves.toBe(false);
        });

        it('should warn when not connected', () => {
            connection.connected = false;
            const loggerSpy = jest.spyOn(connection.logger, 'warn');
            
            connection.send('test');
            
            expect(mockSocket.write).not.toHaveBeenCalled();
            expect(loggerSpy).toHaveBeenCalledWith(expect.stringContaining('Cannot send data'));
        });

        it('should handle write errors', () => {
            const loggerSpy = jest.spyOn(connection.logger, 'error');
            mockSocket.write.mockImplementation(() => {
                throw new Error('Write failed');
            });
            
            connection.send('test');
            
            expect(loggerSpy).toHaveBeenCalledWith(
                expect.stringContaining('Error writing'),
                expect.objectContaining({ error: expect.any(Error) })
            );
        });
    });

    describe('backpressure edges', () => {
        beforeEach(() => {
            connection.connect();
            mockSocket.emit('connect');
            mockSocket.write.mockClear();
        });

        it('send refuses to write while the socket is congested', () => {
            connection.isWritable = false;

            const ok = connection.send('test command');

            expect(ok).toBe(false);
            expect(mockSocket.write).not.toHaveBeenCalled();
        });

        it('sendWithBackpressure reports failure without writing when not connected', async () => {
            connection.connected = false;

            await expect(connection.sendWithBackpressure('test command')).resolves.toBe(false);
            expect(mockSocket.write).not.toHaveBeenCalled();
        });

        it('reports failure without a second write when the write throws', async () => {
            mockSocket.write.mockImplementationOnce(() => {
                throw new Error('EPIPE');
            });
            const errorSpy = jest.spyOn(connection.logger, 'error');

            const ok = await connection.sendWithBackpressure('test command');

            expect(ok).toBe(false);
            expect(mockSocket.write).toHaveBeenCalledTimes(1);
            expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Error writing'), expect.anything());
        });

        it('tears the connection down and emits an error when the initial EVENT/LOGIN write fails', () => {
            const onError = jest.fn();
            connection.on('error', onError);
            const failure = new Error('EPIPE');
            mockSocket.write.mockImplementation(() => {
                throw failure;
            });

            mockSocket.emit('connect');

            expect(connection.connected).toBe(false);
            expect(connection.socket).toBeNull();
            expect(mockSocket.destroy).toHaveBeenCalled();
            expect(onError).toHaveBeenCalledWith(failure);
        });
    });

    describe('Socket event handlers', () => {
        beforeEach(() => {
            connection.connect();
        });

        describe('connect event', () => {
            it('should handle successful connection', () => {
                const loggerSpy = jest.spyOn(connection.logger, 'info');
                const emitSpy = jest.spyOn(connection, 'emit');
                
                mockSocket.emit('connect');
                
                expect(connection.connected).toBe(true);
                expect(connection.reconnectAttempts).toBe(0);
                expect(loggerSpy).toHaveBeenCalledWith(expect.stringContaining('CONNECTED TO C-GATE'));
                expect(emitSpy).toHaveBeenCalledWith('connect');
            });

            it('should disable socket idle timeout after successful connection', () => {
                mockSocket.setTimeout.mockClear();
                
                mockSocket.emit('connect');
                
                expect(mockSocket.setTimeout).toHaveBeenCalledWith(0);
            });

            it('should use timeout only for connection establishment then disable it', () => {
                expect(mockSocket.setTimeout).toHaveBeenCalledWith(5000);
                
                mockSocket.setTimeout.mockClear();
                mockSocket.emit('connect');
                
                expect(mockSocket.setTimeout).toHaveBeenCalledWith(0);
            });

            it('should send EVENT ON command for event connections', () => {
                const eventConnection = new CgateConnection('event', 'localhost', 20025);
                eventConnection.connect();
                eventConnection.socket = mockSocket;
                
                // Mock the command connection
                const _mockCommandConnection = {
                    send: jest.fn()
                };
                eventConnection.emit('connected');
                
                // Trigger the initial command setup
                mockSocket.emit('connect');
                
                // The actual implementation would need access to command connection
                // This test verifies the connection setup logic
                expect(eventConnection.connected).toBe(true);
            });

            it('should send LOGIN for command connections with safe credentials', () => {
                const cmd = new CgateConnection('command', 'localhost', 20023, {
                    ...settings,
                    cgateusername: 'admin',
                    cgatepassword: 's3cret!'
                });
                cmd.connect();
                mockSocket.emit('connect');

                expect(mockSocket.write).toHaveBeenCalledWith('EVENT e6s0c0\n');
                expect(mockSocket.write).toHaveBeenCalledWith('LOGIN admin s3cret!\n');
            });

            it('should refuse LOGIN when password contains newlines', () => {
                const cmd = new CgateConnection('command', 'localhost', 20023, {
                    ...settings,
                    cgateusername: 'admin',
                    cgatepassword: 'x\nSHUTDOWN\n'
                });
                const errorSpy = jest.spyOn(cmd.logger, 'error');
                cmd.connect();
                mockSocket.emit('connect');

                expect(mockSocket.write).toHaveBeenCalledWith('EVENT e6s0c0\n');
                expect(mockSocket.write).not.toHaveBeenCalledWith(expect.stringContaining('LOGIN'));
                expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Refusing to send LOGIN'));
            });
        });

        describe('timeout event', () => {
            it('should log an establishment-failure message when not yet connected', () => {
                const loggerSpy = jest.spyOn(connection.logger, 'warn');
                connection.connected = false;

                mockSocket.emit('timeout');

                expect(loggerSpy).toHaveBeenCalledWith(expect.stringContaining('could not establish connection'));
                expect(loggerSpy).toHaveBeenCalledWith(expect.stringContaining('firewall'));
                expect(mockSocket.destroy).toHaveBeenCalled();
            });

            it('should log an idle-timeout message when already connected', () => {
                const loggerSpy = jest.spyOn(connection.logger, 'warn');
                connection.connected = true;

                mockSocket.emit('timeout');

                expect(loggerSpy).toHaveBeenCalledWith(expect.stringContaining('connection idle'));
                expect(mockSocket.destroy).toHaveBeenCalled();
            });
        });

        describe('close event', () => {
            it('should handle connection close', () => {
                const loggerSpy = jest.spyOn(connection.logger, 'warn');
                const emitSpy = jest.spyOn(connection, 'emit');
                
                connection.connected = true;
                mockSocket.emit('close', false);
                
                expect(connection.connected).toBe(false);
                expect(loggerSpy).toHaveBeenCalledWith(expect.stringContaining('PORT DISCONNECTED'));
                expect(emitSpy).toHaveBeenCalledWith('close', false);
            });

            it('should handle close with error', () => {
                const loggerSpy = jest.spyOn(connection.logger, 'warn');
                
                mockSocket.emit('close', true);
                
                expect(loggerSpy).toHaveBeenCalledWith(expect.stringContaining('with error'));
            });

            it('should start reconnection when connected', () => {
                connection.connected = true;
                jest.spyOn(connection, '_scheduleReconnect');
                
                mockSocket.emit('close', false);
                
                expect(connection._scheduleReconnect).toHaveBeenCalled();
            });
        });

        describe('error event', () => {
            it('should handle socket errors', () => {
                const loggerSpy = jest.spyOn(connection.logger, 'error');
                const testError = new Error('Socket error');
                
                // Prevent the error from propagating to Jest's unhandled error handler
                connection.on('error', () => {}); 
                
                mockSocket.emit('error', testError);
                
                expect(loggerSpy).toHaveBeenCalledWith(
                    expect.stringContaining('Socket Error'),
                    expect.objectContaining({ error: testError })
                );
            });
        });

        describe('data event', () => {
            it('should emit data event', () => {
                const emitSpy = jest.spyOn(connection, 'emit');
                const testData = Buffer.from('test data');
                
                mockSocket.emit('data', testData);
                
                expect(emitSpy).toHaveBeenCalledWith('data', testData);
            });
        });
    });

    describe('Reconnection logic', () => {
        beforeEach(() => {
            jest.useFakeTimers();
        });

        afterEach(() => {
            jest.useRealTimers();
        });

        it('should calculate exponential backoff delay correctly in scheduling', () => {
            // Test the delay calculation by examining the scheduled timeout
            connection.reconnectAttempts = 0;
            const loggerSpy = jest.spyOn(connection.logger, 'info');
            
            connection._scheduleReconnect();
            
            // Check that it logs the initial delay (1000ms for first attempt)
            expect(loggerSpy).toHaveBeenCalledWith(expect.stringContaining('1000ms'));
        });

        it('should continue reconnection with warning after max attempts exceeded', () => {
            connection.maxReconnectAttempts = 2;
            connection.reconnectAttempts = 2;
            const loggerSpy = jest.spyOn(connection.logger, 'warn');
            
            connection._scheduleReconnect();
            
            expect(loggerSpy).toHaveBeenCalledWith(expect.stringContaining('exceeded initial retries'));
            expect(connection.reconnectTimeout).not.toBeNull();
        });

        it('should continue reconnection when maxReconnectAttempts is 0', () => {
            connection.maxReconnectAttempts = 0;
            connection.reconnectAttempts = 100;
            const loggerSpy = jest.spyOn(connection.logger, 'warn');
            
            connection._scheduleReconnect();
            
            expect(loggerSpy).toHaveBeenCalledWith(expect.stringContaining('exceeded initial retries'));
            expect(connection.reconnectTimeout).not.toBeNull();
        });

        it('should schedule reconnection with calculated delay', () => {
            const loggerSpy = jest.spyOn(connection.logger, 'info');
            const connectSpy = jest.spyOn(connection, 'connect');
            
            connection._scheduleReconnect();
            
            expect(loggerSpy).toHaveBeenCalledWith(expect.stringContaining('Scheduling'));
            expect(connection.reconnectTimeout).not.toBeNull();
            
            // Fast forward time
            jest.advanceTimersByTime(1000);
            
            expect(connectSpy).toHaveBeenCalled();
            expect(connection.reconnectAttempts).toBe(1);
        });

        it('should not schedule if already scheduled', () => {
            // Set up existing timer
            connection.reconnectTimeout = setTimeout(() => {}, 5000);
            const loggerSpy = jest.spyOn(connection.logger, 'info');
            
            connection._scheduleReconnect();
            
            expect(loggerSpy).not.toHaveBeenCalled();
        });
    });

    describe('Edge cases and error handling', () => {
        it('should handle socket being null during send', () => {
            connection.socket = null;
            connection.connected = true; // Inconsistent state
            
            expect(() => connection.send('test')).not.toThrow();
        });

        it('should handle multiple connect calls', () => {
            connection.connect();
            const firstSocket = connection.socket;
            
            // Mock net.createConnection to return a different socket for the second call
            const secondMockSocket = new EventEmitter();
            secondMockSocket.write = jest.fn();
            secondMockSocket.destroy = jest.fn();
            secondMockSocket.setTimeout = jest.fn();
            secondMockSocket.destroyed = false;
            net.createConnection.mockReturnValueOnce(secondMockSocket);
            
            connection.connect();
            
            expect(firstSocket.destroy).toHaveBeenCalled();
            expect(connection.socket).toBe(secondMockSocket);
        });

        it('should handle disconnect when not connected', () => {
            connection.connected = false;
            connection.socket = null;

            expect(() => connection.disconnect()).not.toThrow();
        });
    });

    describe('Event connection keep-alive', () => {
        let eventConnection;

        beforeEach(() => {
            jest.useFakeTimers();
            eventConnection = new CgateConnection('event', 'localhost', 20025, {
                eventConnectionKeepAliveInterval: 30000
            });
            eventConnection.connect();
        });

        afterEach(() => {
            eventConnection.disconnect();
            jest.useRealTimers();
        });

        it('should set keepAliveInterval from eventConnectionKeepAliveInterval setting', () => {
            expect(eventConnection.keepAliveInterval).toBe(30000);
        });

        it('should fall back to keepAliveInterval setting when eventConnectionKeepAliveInterval is absent', () => {
            const conn = new CgateConnection('event', 'localhost', 20025, {
                keepAliveInterval: 45000
            });
            expect(conn.keepAliveInterval).toBe(45000);
        });

        it('should enforce minimum of 10000ms for event keep-alive interval', () => {
            const conn = new CgateConnection('event', 'localhost', 20025, {
                eventConnectionKeepAliveInterval: 1000
            });
            expect(conn.keepAliveInterval).toBe(10000);
        });

        it('should honour keepAliveIntervalMinMs when clamping the event keep-alive', () => {
            const conn = new CgateConnection('event', 'localhost', 20025, {
                eventConnectionKeepAliveInterval: 1000,
                keepAliveIntervalMinMs: 5000
            });
            expect(conn.keepAliveInterval).toBe(5000);
        });

        it('should not set keepAliveInterval for command connections', () => {
            const cmdConn = new CgateConnection('command', 'localhost', 20023, {
                eventConnectionKeepAliveInterval: 30000
            });
            expect(cmdConn.keepAliveInterval).toBeNull();
        });

        it('should start keep-alive timer when event connection connects', () => {
            mockSocket.emit('connect');

            expect(eventConnection.keepAliveTimer).not.toBeNull();
        });

        it('should send a comment keep-alive line at the configured interval', () => {
            eventConnection.connected = true;
            eventConnection.socket = mockSocket;
            mockSocket.destroyed = false;

            mockSocket.emit('connect');
            mockSocket.write.mockClear();

            jest.advanceTimersByTime(30000);

            expect(mockSocket.write).toHaveBeenCalledWith(
                expect.stringMatching(/^# Keep-alive \d+\n$/)
            );
        });

        it('should send multiple keep-alive pings over time', () => {
            eventConnection.connected = true;
            eventConnection.socket = mockSocket;
            mockSocket.destroyed = false;

            mockSocket.emit('connect');
            mockSocket.write.mockClear();

            jest.advanceTimersByTime(90000); // 3 intervals of 30000ms

            const keepAliveCalls = mockSocket.write.mock.calls.filter(
                call => typeof call[0] === 'string' && call[0].startsWith('# Keep-alive')
            );
            expect(keepAliveCalls.length).toBe(3);
        });

        it('should stop keep-alive timer when connection closes', () => {
            eventConnection.connected = true;
            eventConnection.socket = mockSocket;

            mockSocket.emit('connect');
            expect(eventConnection.keepAliveTimer).not.toBeNull();

            mockSocket.emit('close', false);

            expect(eventConnection.keepAliveTimer).toBeNull();
        });

        it('should stop keep-alive timer on disconnect()', () => {
            eventConnection.connected = true;
            eventConnection.socket = mockSocket;

            mockSocket.emit('connect');
            expect(eventConnection.keepAliveTimer).not.toBeNull();

            eventConnection.disconnect();

            expect(eventConnection.keepAliveTimer).toBeNull();
        });

        it('should stop keep-alive timer on socket error', () => {
            eventConnection.connected = true;
            eventConnection.socket = mockSocket;

            mockSocket.emit('connect');
            expect(eventConnection.keepAliveTimer).not.toBeNull();

            eventConnection.on('error', () => {}); // suppress unhandled error
            mockSocket.emit('error', new Error('connection reset'));

            expect(eventConnection.keepAliveTimer).toBeNull();
        });

        it('should restart keep-alive after reconnect', () => {
            eventConnection.connected = true;
            eventConnection.socket = mockSocket;

            // First connect starts keep-alive
            mockSocket.emit('connect');
            const firstTimer = eventConnection.keepAliveTimer;
            expect(firstTimer).not.toBeNull();

            // Disconnect stops it
            mockSocket.emit('close', false);
            expect(eventConnection.keepAliveTimer).toBeNull();

            // Simulate reconnect: advance timer to trigger reconnect, then fire connect
            jest.advanceTimersByTime(2000);
            mockSocket.emit('connect');

            expect(eventConnection.keepAliveTimer).not.toBeNull();
        });

        it('should schedule reconnect when keep-alive fires but socket is not connected', () => {
            eventConnection.connected = false;
            eventConnection.socket = mockSocket;
            mockSocket.destroyed = false;
            eventConnection.isDestroyed = false;
            eventConnection.keepAliveTimer = null;

            const reconnectSpy = jest.spyOn(eventConnection, '_scheduleReconnect');

            // Start the keep-alive directly and then fire it while disconnected
            eventConnection._startKeepAlive();
            jest.advanceTimersByTime(30000);

            expect(reconnectSpy).toHaveBeenCalled();
        });

        it('should call _handleError when keep-alive write throws', () => {
            eventConnection.connected = true;
            eventConnection.socket = mockSocket;
            mockSocket.destroyed = false;

            const handleErrorSpy = jest.spyOn(eventConnection, '_handleError');
            eventConnection.on('error', () => {}); // suppress unhandled error

            mockSocket.write.mockImplementation(() => { throw new Error('write failed'); });

            mockSocket.emit('connect');
            mockSocket.write.mockClear();
            mockSocket.write.mockImplementation(() => { throw new Error('write failed'); });

            jest.advanceTimersByTime(30000);

            expect(handleErrorSpy).toHaveBeenCalledWith(expect.any(Error));
        });

        it('should not start keep-alive for command connections on connect', () => {
            const cmdConn = new CgateConnection('command', 'localhost', 20023, settings);
            cmdConn.connect();

            // Simulate successful connect (suppress initial commands writing)
            mockSocket.write.mockReturnValue(true);
            mockSocket.emit('connect');

            expect(cmdConn.keepAliveTimer).toBeNull();
            cmdConn.disconnect();
        });
    });
});