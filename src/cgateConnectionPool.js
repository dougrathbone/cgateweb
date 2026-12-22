// @ts-check
const { EventEmitter } = require('events');
const CgateConnection = require('./cgateConnection');
const { createLogger } = require('./logger');
const { NEWLINE } = require('./constants');
const { scheduleReconnect } = require('./backoff');
const { resolveClampedSetting, resolveSetting } = require('./config/schema');

/**
 * Connection pool for C-Gate command connections.
 * 
 * Manages a pool of persistent TCP connections to C-Gate for improved performance:
 * - Eliminates connection setup overhead (50-80% faster command execution)
 * - Provides automatic failover and health monitoring
 * - Load balances commands across healthy connections
 * - Maintains connection health with keep-alive pings
 * 
 * Event connections remain singular due to their broadcast nature.
 * 
 * @example
 * const pool = new CgateConnectionPool('command', '192.168.1.100', 20023, {
 *   connectionPoolSize: 3,
 *   healthCheckInterval: 30000,
 *   keepAliveInterval: 60000
 * });
 * 
 * pool.execute('GET //PROJECT/254/56/1 level');
 */
class CgateConnectionPool extends EventEmitter {
    /**
     * Creates a new connection pool for C-Gate communications.
     * 
     * @param {string} type - Connection type ('command' only - events use single connection)
     * @param {string} host - C-Gate server host
     * @param {number} port - C-Gate server port  
     * @param {Object} settings - Pool configuration settings
     * @param {number} [settings.connectionPoolSize] - Number of connections in pool (default: 3)
     * @param {number} [settings.healthCheckInterval] - Health check frequency in ms (default: 30000)
     * @param {number} [settings.keepAliveInterval] - Keep-alive ping frequency in ms (default: 60000)
     * @param {number} [settings.connectionTimeout] - Connection establishment timeout in ms (default: 5000)
     * @param {number} [settings.maxRetries] - Maximum connection retry attempts (default: 3)
     * @param {number} [settings.reconnectinitialdelay] - Initial reconnect backoff delay in ms (default: 1000)
     * @param {number} [settings.reconnectmaxdelay] - Maximum reconnect backoff delay in ms (default: 60000)
     */
    constructor(type, host, port, settings = {}) {
        super();
        
        if (type !== 'command') {
            throw new Error('Connection pool only supports command connections. Event connections should remain singular.');
        }
        
        this.type = type;
        this.host = host;
        this.port = port;
        this.settings = settings;
        
        // Pool configuration (schema defaults, then connection floors)
        this.poolSize = resolveClampedSetting(settings, 'connectionPoolSize', { min: 1 });
        this.healthCheckInterval = resolveClampedSetting(settings, 'healthCheckInterval', { min: 5000 });
        this.keepAliveInterval = resolveClampedSetting(settings, 'keepAliveInterval', {
            min: resolveSetting(settings, 'keepAliveIntervalMinMs')
        });
        this.connectionTimeout = resolveClampedSetting(settings, 'connectionTimeout', { min: 1000 });
        this.maxRetries = resolveClampedSetting(settings, 'maxRetries', { min: 1 });
        // Reuse the same reconnect backoff knobs as the standalone event connection.
        this.reconnectInitialDelay = resolveClampedSetting(settings, 'reconnectinitialdelay', { min: 100 });
        this.reconnectMaxDelay = Math.max(
            this.reconnectInitialDelay,
            resolveSetting(settings, 'reconnectmaxdelay')
        );
        this.shutdownForceCloseMs = resolveSetting(settings, 'connectionPoolShutdownForceCloseMs');
        this.unhealthyRecheckMs = resolveSetting(settings, 'connectionPoolUnhealthyRecheckMs');
        
        // Pool state
        this.connections = [];
        this.healthyConnections = new Set();
        this._healthyArray = null; // Cached array of healthy connections
        this.retryCounts = new Array(this.poolSize).fill(0);
        this.pendingReconnects = new Set(); // Tracks indices with scheduled reconnection
        this._reconnectTimers = new Map(); // index → reconnection timeout handle
        this.connectionInFlight = new Map(); // Tracks in-flight writes per connection
        this.isStarted = false;
        this.isShuttingDown = false;
        
        // Timers
        this.healthCheckTimer = null;
        this.keepAliveTimer = null;
        
        this.logger = createLogger({ component: `CgateConnectionPool-${type}` });
        
        this.logger.info(`Initializing connection pool: ${this.poolSize} connections to ${host}:${port}`);
    }
    
    /**
     * Starts the connection pool by creating all connections and beginning health monitoring.
     * 
     * @returns {Promise<void>} Resolves when pool is ready with at least one healthy connection
     */
    async start() {
        if (this.isStarted) {
            this.logger.warn('Connection pool already started');
            return;
        }
        
        this.isStarted = true;
        this.isShuttingDown = false;
        
        this.logger.info(`Starting connection pool with ${this.poolSize} connections`);
        
        // Create initial connections
        const connectionPromises = [];
        for (let i = 0; i < this.poolSize; i++) {
            connectionPromises.push(this._createConnection(i));
        }
        
        // Wait for initial connection attempts to settle
        const results = await Promise.allSettled(connectionPromises);
        const successfulConnections = results.filter(r => r.status === 'fulfilled').length;
        
        if (successfulConnections === 0) {
            this.logger.warn('No connections established during startup -- will keep retrying in the background');
            // Schedule background reconnection for each failed connection
            for (let i = 0; i < this.poolSize; i++) {
                if (results[i].status === 'rejected' && this.connections[i]) {
                    this.retryCounts[i] = 0;
                    this._scheduleReconnection(this.connections[i], i);
                }
            }
        } else {
            this.logger.info(`Connection pool started: ${successfulConnections}/${this.poolSize} connections healthy`);
        }
        
        // Always start health monitoring regardless of initial connection state
        this._startHealthMonitoring();
        this._startKeepAlive();
        
        this.emit('started', { healthy: successfulConnections, total: this.poolSize });
    }
    
    /**
     * Stops the connection pool and closes all connections.
     * 
     * @returns {Promise<void>} Resolves when all connections are closed
     */
    async stop() {
        if (!this.isStarted || this.isShuttingDown) {
            return;
        }
        
        this.isShuttingDown = true;
        this.logger.info('Stopping connection pool...');
        
        // Stop monitoring
        if (this.healthCheckTimer) {
            clearInterval(this.healthCheckTimer);
            this.healthCheckTimer = null;
        }
        
        if (this.keepAliveTimer) {
            clearInterval(this.keepAliveTimer);
            this.keepAliveTimer = null;
        }

        // Cancel any scheduled reconnection attempts so a timer queued before
        // stop() cannot fire afterwards and resurrect a connection on a
        // stopped pool (isShuttingDown is reset below, so the callback's own
        // guard alone could not catch this).
        for (const handle of this._reconnectTimers.values()) {
            clearTimeout(handle);
        }
        this._reconnectTimers.clear();
        
        // Close all connections
        const closePromises = this.connections.map(conn => {
            if (conn && !conn.isDestroyed) {
                return new Promise(resolve => {
                    conn.once('close', resolve);
                    conn.disconnect();
                    // Force close after timeout
                    setTimeout(() => resolve(undefined), this.shutdownForceCloseMs);
                });
            }
            return Promise.resolve();
        });
        
        await Promise.allSettled(closePromises);
        
        this.connections = [];
        this.healthyConnections.clear();
        this._healthyArray = null;
        this.pendingReconnects.clear();
        this.connectionInFlight.clear();
        this.retryCounts.fill(0);
        this.isStarted = false;
        this.isShuttingDown = false;
        
        this.logger.info('Connection pool stopped');
        this.emit('stopped');
    }
    
    /**
     * Executes a command using the next available healthy connection.
     * 
     * @param {string} command - C-Gate command to execute
     * @returns {Promise<boolean>} True if command was sent successfully
     */
    async execute(command) {
        if (!this.isStarted || this.isShuttingDown) {
            throw new Error('Connection pool is not started');
        }

        // C-Gate runs every line it receives, so a line break inside a command
        // would run a second command. Only the single trailing terminator is allowed.
        const body = command.endsWith(NEWLINE) ? command.slice(0, -NEWLINE.length) : command;
        if (/[\r\n]/.test(body)) {
            throw new Error('Refusing to send C-Gate command containing a line break');
        }

        const healthyConnections = this._getHealthyConnectionsSorted();
        if (healthyConnections.length === 0) {
            throw new Error('No healthy connections available in pool');
        }

        let lastError = null;
        for (const connection of healthyConnections) {
            const inFlight = this.connectionInFlight.get(connection) || 0;
            this.connectionInFlight.set(connection, inFlight + 1);
            try {
                const success = connection.sendWithBackpressure
                    ? await connection.sendWithBackpressure(command)
                    : connection.send(command);

                if (success) {
                    return true;
                }

                this._markConnectionUnhealthy(connection);
                lastError = new Error('Failed to send command through connection');
            } catch (error) {
                this._markConnectionUnhealthy(connection);
                lastError = error;
            } finally {
                const remainingInFlight = (this.connectionInFlight.get(connection) || 1) - 1;
                if (remainingInFlight <= 0) {
                    this.connectionInFlight.delete(connection);
                } else {
                    this.connectionInFlight.set(connection, remainingInFlight);
                }
            }
        }

        throw lastError || new Error('Failed to send command through all healthy connections');
    }
    
    /**
     * Gets pool statistics.
     * 
     * @returns {Object} Pool statistics
     */
    getStats() {
        return {
            poolSize: this.poolSize,
            totalConnections: this.connections.length,
            healthyConnections: this.healthyConnections.size,
            pendingReconnects: this.pendingReconnects.size,
            writableConnections: this._getHealthyConnectionsSorted().filter(connection => connection.isWritable !== false).length,
            retryCounts: [...this.retryCounts],
            isStarted: this.isStarted,
            isShuttingDown: this.isShuttingDown
        };
    }
    
    /**
     * Creates a new connection for the pool.
     * 
     * @private
     * @param {number} index - Connection index in pool
     * @returns {Promise<CgateConnection>} The created connection
     */
    async _createConnection(index) {
        return new Promise((resolve, reject) => {
            const connection = new CgateConnection(this.type, this.host, this.port, {
                ...this.settings,
                connectionTimeout: this.connectionTimeout
            });
            
            connection.poolIndex = index;
            connection.lastActivity = Date.now();

            // Wrap resolve/reject BEFORE connect() and BEFORE the 'connect'
            // handler. connect() can emit synchronously (tests do; a reused
            // socket can too), and assigning the wrappers afterwards left the
            // establishment timer running after a successful connect.
            let settled = false;
            const timeoutId = setTimeout(() => {
                if (settled) return;
                settled = true;
                reject(new Error(
                    `Connection ${index} establishment timed out after ${this.connectionTimeout}ms`
                ));
            }, this.connectionTimeout);
            const finish = (cb) => {
                if (settled) return;
                settled = true;
                clearTimeout(timeoutId);
                cb();
            };
            // A refused connect reports error then close almost immediately. Settling
            // here lets start() proceed without waiting out connectionTimeout; the
            // close handler still owns scheduling the retry.
            const failEstablishment = (error) => finish(() => reject(error));

            // Connection event handlers
            connection.on('connect', () => {
                this.logger.info(`Pool connection ${index} established`);
                this._addHealthy(connection);
                this.connectionInFlight.set(connection, 0);
                connection.lastActivity = Date.now();
                this.emit('connectionAdded', { index, connection });
                finish(() => resolve(connection));
            });
            
            connection.on('close', (hadError) => {
                this.logger.warn(`Pool connection ${index} closed ${hadError ? 'with error' : 'normally'}`);
                const wasHealthy = this._removeHealthy(connection);
                this.connectionInFlight.delete(connection);
                this.emit('connectionLost', { index, connection, hadError });
                failEstablishment(new Error(`Connection ${index} closed before it was established`));
                this._signalIfPoolEmptied(wasHealthy);

                // Attempt to reconnect if pool is still active
                if (!this.isShuttingDown) {
                    this._scheduleReconnection(connection, index);
                }
            });
            
            connection.on('error', (error) => {
                this.logger.error(`Pool connection ${index} error:`, { error });
                // An error (ECONNRESET when C-Gate drops the socket) arrives before
                // the close and removes the connection here, so the close handler
                // no longer sees it as healthy. The signal has to come from this
                // path too, or the pool stays silent until the next health check.
                const wasHealthy = this._removeHealthy(connection);
                this.connectionInFlight.delete(connection);
                this.emit('connectionError', { index, connection, error });
                failEstablishment(error);
                this._signalIfPoolEmptied(wasHealthy);
            });
            
            connection.on('data', (data) => {
                connection.lastActivity = Date.now();
                // Forward data events to pool listeners
                this.emit('data', data, connection);
            });

            connection.on('backpressure', () => {
                // isWritable is already false on the connection; drop the
                // healthy-array cache so the next execute() re-sorts.
                this._healthyArray = null;
                this.emit('connectionBackpressure', { index, connection });
            });

            connection.on('writable', () => {
                this._healthyArray = null;
                this.emit('connectionWritable', { index, connection });
            });
            
            // Store connection and attempt to connect
            this.connections[index] = connection;
            connection.connect();
        });
    }
    
    /**
     * Schedules reconnection for a failed connection.
     * 
     * @private
     * @param {CgateConnection} connection - Failed connection
     * @param {number} index - Connection index
     */
    _scheduleReconnection(connection, index) {
        if (!this.isStarted || this.isShuttingDown) return;

        // Prevent multiple reconnection timers for the same index
        if (this.pendingReconnects.has(index)) return;
        this.pendingReconnects.add(index);
        
        this.retryCounts[index] = (this.retryCounts[index] || 0) + 1;

        const retryCount = this.retryCounts[index];
        const handle = scheduleReconnect({
            logger: this.logger,
            retryNumber: retryCount - 1,
            attempt: retryCount,
            maxInitialAttempts: this.maxRetries,
            initialMs: this.reconnectInitialDelay,
            maxMs: this.reconnectMaxDelay,
            infoLine: (delay) => `Scheduling pool connection ${index} reconnection in ${delay}ms (attempt ${retryCount}/${this.maxRetries})`,
            warnLine: (delay) => `Pool connection ${index} exceeded initial retries, continuing with ${delay}ms backoff (attempt ${retryCount})`,
            onFire: async () => {
                this._reconnectTimers.delete(index);
                this.pendingReconnects.delete(index);
                // Re-check liveness: stop() may have run (and reset isShuttingDown)
                // while this timer was queued.
                if (!this.isStarted || this.isShuttingDown) return;

                // Clean up old connection before creating replacement
                const oldConn = this.connections[index];
                if (oldConn) {
                    oldConn.removeAllListeners?.();
                    if (oldConn.socket && !oldConn.socket.destroyed) {
                        try { oldConn.socket.destroy(); } catch { /* ignore */ }
                    }
                }

                try {
                    await this._createConnection(index);
                    this.retryCounts[index] = 0;
                    this.logger.info(`Pool connection ${index} successfully reconnected`);
                } catch (error) {
                    this.logger.error(`Pool connection ${index} reconnection failed:`, { error: error.message });
                    // The close event from the failed connection will trigger the
                    // next reconnection attempt via the close handler.
                }
            }
        });
        this._reconnectTimers.set(index, handle);
    }
    
    /**
     * Adds a connection to the healthy set and invalidates the cached array.
     * @private
     */
    _addHealthy(connection) {
        this.healthyConnections.add(connection);
        this._healthyArray = null;
    }

    /**
     * Removes a connection from the healthy set and invalidates the cached array.
     * @private
     * @returns {boolean} Whether the connection was in the healthy set.
     */
    _removeHealthy(connection) {
        const wasHealthy = this.healthyConnections.delete(connection);
        this._healthyArray = null;
        return wasHealthy;
    }

    /**
     * Emits allConnectionsUnhealthy when removing a healthy connection left the
     * pool empty, so readiness and failover react at once instead of waiting up
     * to healthCheckInterval for the next periodic check. Guarded on wasHealthy
     * so startup connect failures (never healthy) and a connection already
     * removed by an earlier error do not signal again.
     * @private
     * @param {boolean} wasHealthy
     */
    _signalIfPoolEmptied(wasHealthy) {
        if (wasHealthy && this.healthyConnections.size === 0 && this.isStarted && !this.isShuttingDown) {
            this.logger.error('No healthy connections in pool!');
            this.emit('allConnectionsUnhealthy');
        }
    }

    /**
     * Gets the best healthy connection using writable + inflight heuristics.
     * 
     * @private
     * @returns {CgateConnection|null} Next healthy connection or null if none available
     */
    _getHealthyConnection() {
        const sorted = this._getHealthyConnectionsSorted();
        return sorted.length > 0 ? sorted[0] : null;
    }

    _getHealthyConnectionsSorted() {
        if (this.healthyConnections.size === 0) {
            return [];
        }

        if (!this._healthyArray) {
            this._healthyArray = Array.from(this.healthyConnections);
        }

        // Single healthy connection: the sort is identity, so skip the copy.
        if (this._healthyArray.length === 1) {
            return this._healthyArray;
        }

        return [...this._healthyArray].sort((a, b) => {
            const aWritable = a.isWritable !== false ? 1 : 0;
            const bWritable = b.isWritable !== false ? 1 : 0;
            if (aWritable !== bWritable) return bWritable - aWritable;

            const aInFlight = this.connectionInFlight.get(a) || 0;
            const bInFlight = this.connectionInFlight.get(b) || 0;
            if (aInFlight !== bInFlight) return aInFlight - bInFlight;

            const aIndex = typeof a.poolIndex === 'number' ? a.poolIndex : 0;
            const bIndex = typeof b.poolIndex === 'number' ? b.poolIndex : 0;
            return aIndex - bIndex;
        });
    }
    
    /**
     * Marks a connection as potentially unhealthy and schedules health check.
     * 
     * @private
     * @param {CgateConnection} connection - Connection to mark
     */
    _markConnectionUnhealthy(connection) {
        this.logger.warn(`Marking pool connection ${connection.poolIndex} as potentially unhealthy`);
        
        // Don't immediately remove, but schedule a health check
        setTimeout(() => {
            this._checkConnectionHealth(connection);
        }, this.unhealthyRecheckMs);
    }
    
    /**
     * Starts periodic health monitoring of all connections.
     * 
     * @private
     */
    _startHealthMonitoring() {
        if (this.healthCheckTimer) {
            clearInterval(this.healthCheckTimer);
        }
        
        this.healthCheckTimer = setInterval(() => {
            this._performHealthCheck();
        }, this.healthCheckInterval).unref();
        
        this.logger.info(`Health monitoring started: checking every ${this.healthCheckInterval}ms`);
    }
    
    /**
     * Starts periodic keep-alive pings to maintain connections.
     * 
     * @private
     */
    _startKeepAlive() {
        if (this.keepAliveTimer) {
            clearInterval(this.keepAliveTimer);
        }
        
        this.keepAliveTimer = setInterval(() => {
            this._sendKeepAlive();
        }, this.keepAliveInterval).unref();

        this.logger.info(`Keep-alive started: pinging every ${this.keepAliveInterval}ms`);
    }
    
    /**
     * Performs health check on all connections.
     * 
     * @private
     */
    _performHealthCheck() {
        if (this.isShuttingDown) return;
        
        this.logger.debug(`Performing health check on ${this.connections.length} connections`);
        
        for (const connection of this.connections) {
            if (connection) {
                this._checkConnectionHealth(connection);
            }
        }
        
        const stats = this.getStats();
        this.emit('healthCheck', stats);
        
        if (stats.healthyConnections === 0) {
            this.logger.error('No healthy connections in pool!');
            this.emit('allConnectionsUnhealthy');
        }
    }
    
    /**
     * Checks health of a specific connection.
     * 
     * @private
     * @param {CgateConnection} connection - Connection to check
     */
    _checkConnectionHealth(connection) {
        if (!connection || connection.isDestroyed) {
            this._removeHealthy(connection);
            return;
        }
        
        // Check if connection is responsive
        if (!connection.connected || connection.socket?.destroyed) {
            this.logger.warn(`Pool connection ${connection.poolIndex} is not connected, removing from healthy set`);
            this._removeHealthy(connection);
            return;
        }
        
        // Check for activity timeout (connection might be stale)
        const timeSinceActivity = Date.now() - connection.lastActivity;
        if (timeSinceActivity > this.keepAliveInterval * 2) {
            this.logger.warn(`Pool connection ${connection.poolIndex} has been inactive for ${timeSinceActivity}ms, testing with ping`);
            
            // Send a lightweight test command
            try {
                connection.send(`# Health check ping${NEWLINE}`);
                connection.lastActivity = Date.now();
            } catch (error) {
                this.logger.error(`Health check ping failed for connection ${connection.poolIndex}:`, { error });
                this._removeHealthy(connection);
            }
        }
    }
    
    /**
     * Sends keep-alive pings to all healthy connections.
     * 
     * @private
     */
    _sendKeepAlive() {
        if (this.isShuttingDown || this.healthyConnections.size === 0) return;
        
        this.logger.debug(`Sending keep-alive to ${this.healthyConnections.size} healthy connections`);
        
        for (const connection of this.healthyConnections) {
            try {
                // Send a comment as keep-alive (C-Gate ignores comments)
                connection.send(`# Keep-alive ${Date.now()}${NEWLINE}`);
                connection.lastActivity = Date.now();
            } catch (error) {
                this.logger.error(`Keep-alive failed for connection ${connection.poolIndex}:`, { error });
                this._removeHealthy(connection);
            }
        }
    }
}

module.exports = CgateConnectionPool;