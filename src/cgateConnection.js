// @ts-check
const net = require('net');
const { EventEmitter } = require('events');
const { createLogger } = require('./logger');
const { scheduleReconnect } = require('./backoff');
const { resolveSetting, resolveClampedSetting } = require('./config/schema');
const { 
    CGATE_CMD_EVENT_MODE_L6, 
    CGATE_CMD_LOGIN, 
    NEWLINE 
} = require('./constants');
const { isValidCgateUsername, isValidCgatePassword, normalizeOptionalSecret } = require('./config/validationRules');
const { looksLikeTlsRecord } = require('./utils');

class CgateConnection extends EventEmitter {
    /**
     * Creates a new CgateConnection instance.
     * @param {string} type - Connection type ('command' or 'event')
     * @param {string} host - C-Gate server host
     * @param {number} port - C-Gate server port
     * @param {Object} settings - Connection configuration settings
     * @param {number} [settings.cgateMaxReconnectAttempts] - Max reconnect attempts before backoff-only mode (default: 10)
     * @param {number} [settings.reconnectinitialdelay] - Initial reconnect backoff delay in ms (default: 1000)
     * @param {number} [settings.reconnectmaxdelay] - Maximum reconnect backoff delay in ms (default: 60000)
     * @param {number} [settings.connectionTimeout] - Connection establishment timeout in ms (default: 5000)
     * @param {number} [settings.eventConnectionKeepAliveInterval] - Event connection keep-alive interval in ms (default: 60000)
     * @param {number} [settings.keepAliveInterval] - Fallback keep-alive interval in ms (default: 60000)
     * @param {string} [settings.cgateusername] - C-Gate login username (sent on command connections)
     * @param {string} [settings.cgatepassword] - C-Gate login password (sent on command connections)
     */
    constructor(type, host, port, settings = {}) {
        super();
        this.type = type; // 'command' or 'event'
        this.host = host;
        this.port = port;
        this.settings = settings;
        
        this.socket = null;
        this.connected = false;
        this.reconnectAttempts = 0;
        this.reconnectTimeout = null;
        this.maxReconnectAttempts = resolveSetting(settings, 'cgateMaxReconnectAttempts');
        this.reconnectInitialDelay = resolveSetting(settings, 'reconnectinitialdelay');
        this.reconnectMaxDelay = resolveSetting(settings, 'reconnectmaxdelay');
        this.connectionTimeout = resolveClampedSetting(settings, 'connectionTimeout', { min: 1000 });
        this.logger = createLogger({ component: `CgateConnection-${type}` });
        
        // Pool support properties
        this.poolIndex = -1;
        this.lastActivity = Date.now();
        this.retryCount = 0;
        this.isDestroyed = false;
        this.isWritable = true;
        this._drainWaiters = [];

        // Keep-alive for event connection. eventConnectionKeepAliveInterval
        // wins when present; otherwise keepAliveInterval (add-on sets both).
        this.keepAliveTimer = null;
        let keepAliveMs;
        if (Object.prototype.hasOwnProperty.call(settings, 'eventConnectionKeepAliveInterval')) {
            keepAliveMs = resolveSetting(settings, 'eventConnectionKeepAliveInterval');
        } else if (Object.prototype.hasOwnProperty.call(settings, 'keepAliveInterval')) {
            keepAliveMs = resolveSetting(settings, 'keepAliveInterval');
        } else {
            keepAliveMs = resolveSetting(settings, 'eventConnectionKeepAliveInterval');
        }
        this.keepAliveInterval = type === 'event'
            ? Math.max(resolveSetting(settings, 'keepAliveIntervalMinMs'), keepAliveMs)
            : null;
    }

    connect() {
        if (this.socket && !this.socket.destroyed) {
            this.logger.info(`${this.type} socket already exists and is not destroyed. Destroying it first.`);
            this.socket.destroy();
        }

        this.logger.info(`Connecting to C-Gate ${this.type} port: ${this.host}:${this.port}`);
        
        this.socket = net.createConnection(this.port, this.host);
        this.socket.setTimeout(this.connectionTimeout);
        
        this.socket.on('connect', () => this._handleConnect());
        this.socket.on('close', (hadError) => this._handleClose(hadError));
        this.socket.on('error', (err) => this._handleError(err));
        this.socket.on('data', (data) => this._handleData(data));
        this.socket.on('timeout', () => this._handleTimeout());
        this.socket.on('drain', () => this._handleDrain());
        
        return this;
    }

    disconnect() {
        if (this.reconnectTimeout) {
            clearTimeout(this.reconnectTimeout);
            this.reconnectTimeout = null;
        }

        this._stopKeepAlive();

        if (this.socket && !this.socket.destroyed) {
            this.socket.removeAllListeners();
            this.socket.destroy();
        }

        this.socket = null;
        this.connected = false;
        this.reconnectAttempts = 0;
        this.isDestroyed = true;
        this.isWritable = false;
        this._resolveDrainWaiters(false);
    }

    send(data) {
        if (!this.socket || this.socket.destroyed || !this.connected) {
            this.logger.warn(`Cannot send data on ${this.type} socket: not connected`);
            return false;
        }

        if (!this.isWritable) {
            return false;
        }

        try {
            const writable = this.socket.write(data);
            this.lastActivity = Date.now(); // Update activity timestamp for pool health monitoring
            this.isWritable = writable;
            if (!writable) {
                this.emit('backpressure', { poolIndex: this.poolIndex });
            }
            return writable;
        } catch (error) {
            this.logger.error(`Error writing to ${this.type} socket:`, { error });
            return false;
        }
    }

    async sendWithBackpressure(data) {
        if (!this.socket || this.socket.destroyed || !this.connected) {
            return false;
        }

        // Nothing has been written for this call yet. Wait until the previous
        // write drains, then fall through to the single write + post-write
        // drain handling below so a second backpressured write is not reported
        // as a failed send and retried on another pool connection.
        if (!this.isWritable) {
            const drained = await this._waitForDrain();
            if (!drained || !this.connected || !this.socket || this.socket.destroyed) {
                return false;
            }
        }

        const accepted = this.send(data);
        if (accepted) {
            return true;
        }
        // socket.write() returns false when the kernel buffer is full, but the
        // bytes are already queued and isWritable is now false. A thrown write
        // leaves isWritable true and queues nothing. Writing again after drain,
        // or reporting failure so the pool tries another connection, sends the
        // same C-Gate command twice.
        if (this.isWritable || !this.connected || !this.socket || this.socket.destroyed) {
            return false;
        }

        await this._waitForDrain();
        if (!this.connected || !this.socket || this.socket.destroyed) {
            return false;
        }
        return true;
    }

    _handleConnect() {
        this.connected = true;
        this.reconnectAttempts = 0;
        this.isWritable = true;
        this._tlsChecked = false;

        if (this.reconnectTimeout) {
            clearTimeout(this.reconnectTimeout);
            this.reconnectTimeout = null;
        }
        
        // Disable socket idle timeout now that we're connected. The timeout is only
        // needed during initial connection establishment; once connected, the pool's
        // keep-alive pings and health checks manage connection liveness.
        if (this.socket) {
            this.socket.setTimeout(0);
        }
        
        this.logger.info(`CONNECTED TO C-GATE ${this.type.toUpperCase()} PORT: ${this.host}:${this.port}`);

        // Send initial commands for command connection
        if (this.type === 'command') {
            this._sendInitialCommands();
        }

        // Start keep-alive pings for event connection
        if (this.type === 'event') {
            this._startKeepAlive();
        }

        this.emit('connect');
    }

    _handleClose(hadError) {
        this.connected = false;
        this._stopKeepAlive();

        if (this.socket) {
            this.socket.removeAllListeners();
            this.socket = null;
        }

        this.logger.warn(`${this.type.toUpperCase()} PORT DISCONNECTED${hadError ? ' with error' : ''}`);
        this.isWritable = false;
        this._resolveDrainWaiters(false);
        this.emit('close', hadError);
        
        // Only self-reconnect if NOT managed by a connection pool.
        // Pool-managed connections (poolIndex >= 0) are reconnected by the pool.
        if (this.poolIndex < 0) {
            this._scheduleReconnect();
        }
    }

    _handleError(err) {
        this.logger.error(`C-Gate ${this.type} Socket Error:`, { error: err });
        this.connected = false;
        this._stopKeepAlive();

        if (this.socket && !this.socket.destroyed) {
            this.socket.destroy();
        }
        this.socket = null;
        this.isWritable = false;
        this._resolveDrainWaiters(false);
        
        this.emit('error', err);
    }

    _handleData(data) {
        this.lastActivity = Date.now(); // Update activity timestamp for pool health monitoring

        // Checked once per connection: if the peer is a TLS listener, the very
        // first bytes are a TLS record and nothing after it is usable.
        if (!this._tlsChecked) {
            this._tlsChecked = true;
            if (looksLikeTlsRecord(data)) {
                this._reportTlsPort();
                return;
            }
        }

        // Emit raw data for processing by parent classes
        this.emit('data', data);
    }

    /**
     * Explain a TLS listener and drop the socket.
     *
     * Without this, pointing cgateweb at one of C-Gate's SSL ports produced
     * `Could not parse C-Bus event: ^U^C^C^B^B` followed by an endless
     * disconnect/reconnect loop, with every reconnect re-running discovery. The
     * reporter on #52 reasonably read that as the add-on struggling with too
     * many devices, and lost a day to it. The bytes are a TLS alert; the cause
     * is a port number.
     *
     * @private
     */
    _reportTlsPort() {
        // C-Gate's SSL ports are the plaintext ones plus 100: 20023/20123
        // command, 20024/20124 event, 20025/20125 SCP, 20026/20126 CCP
        // (C-Gate manual §3, TCP/IP interfaces).
        const plaintextPort = this.port >= 20123 && this.port <= 20126 ? this.port - 100 : null;
        const hint = plaintextPort
            ? ` Port ${this.port} is C-Gate's SSL port for that interface; the plaintext equivalent is ${plaintextPort}.`
            : '';
        this.logger.error(
            `C-Gate ${this.type} port ${this.host}:${this.port} is speaking TLS, but cgateweb connects in plaintext and has no TLS support for C-Gate.${hint} `
            + 'Point this connection at a plaintext C-Gate port, or disable SSL on it. Until then this connection cannot work and will keep reconnecting.'
        );
        if (this.socket && !this.socket.destroyed) {
            this.socket.destroy();
        }
    }

    _handleTimeout() {
        // The idle timeout is disabled in _handleConnect (setTimeout(0)), so a timeout
        // here means the TCP connection never established within connectionTimeout. A
        // silent timeout (rather than ECONNREFUSED via _handleError) means SYN packets
        // are not being answered: typically a firewall dropping inbound traffic, C-Gate's
        // access.txt not permitting this host, or an unreachable/incorrect host address.
        if (this.connected) {
            this.logger.warn(`C-Gate ${this.type} socket timed out after ${this.connectionTimeout}ms (connection idle)`);
        } else {
            this.logger.warn(`C-Gate ${this.type} connection to ${this.host}:${this.port} timed out after ${this.connectionTimeout}ms (could not establish connection). The host did not respond. Check that the host/port are correct and reachable, the C-Gate machine's firewall allows inbound TCP on this port, and C-Gate's access.txt permits this client.`);
        }
        if (this.socket && !this.socket.destroyed) {
            this.socket.destroy();
        }
    }

    _handleDrain() {
        this.isWritable = true;
        this._resolveDrainWaiters(true);
        this.emit('writable', { poolIndex: this.poolIndex });
    }

    _waitForDrain(timeoutMs = this.connectionTimeout) {
        if (this.isWritable) {
            return Promise.resolve(true);
        }

        return new Promise((resolve) => {
            const timeout = setTimeout(() => {
                this._drainWaiters = this._drainWaiters.filter(waiter => waiter !== waiterRef);
                resolve(false);
            }, timeoutMs);

            const waiterRef = {
                resolve: (value) => {
                    clearTimeout(timeout);
                    resolve(value);
                }
            };
            this._drainWaiters.push(waiterRef);
        });
    }

    _resolveDrainWaiters(value) {
        if (this._drainWaiters.length === 0) return;
        const waiters = this._drainWaiters.splice(0, this._drainWaiters.length);
        for (const waiter of waiters) {
            waiter.resolve(value);
        }
    }

    _sendInitialCommands() {
        try {
            if (this.socket && !this.socket.destroyed) {
                // 1. Enable events at level 6 so the session receives the
                // "762 Network sync ok" async event (level 6; absent from the
                // default EVENT ON / e+s0c0 stream — C-Gate manual §4.5.83).
                const eventCmd = CGATE_CMD_EVENT_MODE_L6 + NEWLINE;
                this.socket.write(eventCmd);
                this.logger.info(`C-Gate Sent: ${CGATE_CMD_EVENT_MODE_L6}`);
                
                // 2. Send LOGIN if credentials provided
                const user = normalizeOptionalSecret(this.settings.cgateusername);
                const pass = normalizeOptionalSecret(this.settings.cgatepassword);
                if (user && typeof pass === 'string') {
                    if (!isValidCgateUsername(user) || !isValidCgatePassword(pass)) {
                        this.logger.error(
                            'Refusing to send LOGIN: username/password contain unsafe characters '
                            + '(spaces, newlines, or non-printable). Fix cgateusername/cgatepassword in settings.'
                        );
                    } else {
                        const loginCmd = `${CGATE_CMD_LOGIN} ${user} ${pass}${NEWLINE}`;
                        this.logger.info(`Sending LOGIN command for user '${user}'...`);
                        this.socket.write(loginCmd);
                    }
                }
            } else {
                this.logger.warn(`Command socket not available to send initial commands (EVENT / LOGIN).`);
            }
        } catch (e) {
            this.logger.error(`Error sending initial commands (EVENT / LOGIN):`, { error: e });
            this._handleError(e);
        }
    }

    _scheduleReconnect() {
        if (this.reconnectTimeout) {
            return; // Already scheduled
        }

        const retryNumber = this.reconnectAttempts;
        this.reconnectAttempts++;
        this.reconnectTimeout = scheduleReconnect({
            logger: this.logger,
            retryNumber,
            attempt: this.reconnectAttempts,
            maxInitialAttempts: this.maxReconnectAttempts,
            initialMs: this.reconnectInitialDelay,
            maxMs: this.reconnectMaxDelay,
            infoLine: (delay) => `Scheduling ${this.type} reconnection attempt ${this.reconnectAttempts}/${this.maxReconnectAttempts} in ${delay}ms`,
            warnLine: (delay) => `${this.type} connection exceeded initial retries, continuing with ${delay}ms backoff (attempt ${this.reconnectAttempts})`,
            onFire: () => {
                this.reconnectTimeout = null;
                this.connect();
            }
        });
    }

    _startKeepAlive() {
        if (!this.keepAliveInterval) return;

        this._stopKeepAlive();

        this.keepAliveTimer = setInterval(() => {
            this._sendKeepAlive();
        }, this.keepAliveInterval).unref();

        this.logger.debug(`Event keep-alive started: pinging every ${this.keepAliveInterval}ms`);
    }

    _stopKeepAlive() {
        if (this.keepAliveTimer) {
            clearInterval(this.keepAliveTimer);
            this.keepAliveTimer = null;
        }
    }

    _sendKeepAlive() {
        if (!this.connected || !this.socket || this.socket.destroyed) {
            this.logger.warn('Event keep-alive: not connected, skipping ping and scheduling reconnect');
            this._stopKeepAlive();
            if (!this.isDestroyed && this.poolIndex < 0) {
                this._scheduleReconnect();
            }
            return;
        }

        try {
            this.socket.write(`# Keep-alive ${Date.now()}${NEWLINE}`);
            this.lastActivity = Date.now();
            this.logger.debug('Event keep-alive ping sent');
        } catch (error) {
            this.logger.error('Event keep-alive ping failed:', { error });
            this._stopKeepAlive();
            this._handleError(error);
        }
    }

    // Logging methods that can be overridden
}

module.exports = CgateConnection;