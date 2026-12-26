const fs = require('fs');
const path = require('path');
const ConfigLoader = require('../../src/config/ConfigLoader');
const EnvironmentDetector = require('../../src/config/EnvironmentDetector');

jest.mock('fs');
jest.mock('../../src/config/EnvironmentDetector');

describe('ConfigLoader', () => {
    let configLoader;
    let mockEnvironmentDetector;

    beforeEach(() => {
        jest.clearAllMocks();
        delete process.env.ALLOW_DEFAULT_FALLBACK;
        
        mockEnvironmentDetector = {
            detect: jest.fn(),
            getEnvironmentInfo: jest.fn(),
            reset: jest.fn()
        };

        EnvironmentDetector.mockImplementation(() => mockEnvironmentDetector);
        
        configLoader = new ConfigLoader();
    });

    describe('load() - Home Assistant Addon Configuration', () => {
        const mockAddonOptions = {
            cgate_mode: 'remote',
            cgate_host: '192.168.1.100',
            cgate_port: 20023,
            cgate_event_port: 20025,
            cgate_project: 'MyHome',
            mqtt_host: '192.168.1.50',
            mqtt_port: 1883,
            mqtt_username: 'testuser',
            mqtt_password: 'testpass',
            getall_networks: [254, 255],
            getall_on_start: true,
            getall_period: 3600,
            retain_reads: true,
            message_interval: 150,
            log_level: 'debug',
            ha_discovery_enabled: true,
            ha_discovery_prefix: 'homeassistant',
            ha_discovery_networks: [254],
            ha_discovery_cover_app_id: 203,
            ha_discovery_switch_app_id: 201,
            ha_bridge_diagnostics_enabled: true,
            ha_bridge_diagnostics_interval_sec: 45
        };

        beforeEach(() => {
            mockEnvironmentDetector.detect.mockReturnValue({
                type: 'addon',
                isAddon: true,
                isStandalone: false,
                optionsPath: '/data/options.json',
                dataPath: '/data',
                configPath: '/config'
            });
        });

        test('should load and convert addon configuration correctly', () => {
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(mockAddonOptions));

            const config = configLoader.load();

            expect(config.cgate_mode).toBe('remote');
            expect(config.cbusip).toBe('192.168.1.100');
            expect(config.cbuscommandport).toBe(20023);
            expect(config.cbuseventport).toBe(20025);
            expect(config.cbusname).toBe('MyHome');
            expect(config.mqtt).toBe('192.168.1.50:1883');
            expect(config.mqttusername).toBe('testuser');
            expect(config.mqttpassword).toBe('testpass');
            expect(config.getallnetapp).toBe('254/56');
            expect(config.getall_networks).toEqual([254, 255]);
            expect(config.getallonstart).toBe(true);
            expect(config.getallperiod).toBe(3600);
            expect(config.retainreads).toBe(true);
            expect(config.messageinterval).toBe(150);
            expect(config.log_level).toBe('debug');
            expect(config.logging).toBe(true);
            expect(config.ha_discovery_enabled).toBe(true);
            expect(config.ha_discovery_prefix).toBe('homeassistant');
            expect(config.ha_discovery_networks).toEqual([254]);
            expect(config.ha_discovery_cover_app_id).toBe('203');
            expect(config.ha_discovery_switch_app_id).toBe('201');
            expect(config.ha_bridge_diagnostics_enabled).toBe(true);
            expect(config.ha_bridge_diagnostics_interval_sec).toBe(45);
            expect(config.web_bind_host).toBe('0.0.0.0');
            expect(config._environment.type).toBe('addon');
        });

        test('trims MQTT credentials and treats whitespace-only passwords as unset', () => {
            const options = { ...mockAddonOptions, mqtt_username: '  user  ', mqtt_password: '   ' };
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.mqttusername).toBe('user');
            expect(config.mqttpassword).toBeNull();
        });

        test('should handle minimal addon configuration', () => {
            const minimalOptions = {
                cgate_host: '127.0.0.1',
                mqtt_host: '127.0.0.1'
            };

            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(minimalOptions));

            const config = configLoader.load();

            expect(config.cbusip).toBe('127.0.0.1');
            expect(config.cbuscommandport).toBe(20023);
            expect(config.cbuseventport).toBe(20025);
            // Schema default when cgate_project is omitted (config.yaml still
            // presents HOME for new add-on installs via options).
            expect(config.cbusname).toBe('CLIPSAL');
            expect(config.mqtt).toBe('127.0.0.1:1883');
            expect(config.messageinterval).toBe(200);
            expect(config.log_level).toBe('info');
            expect(config.logging).toBe(true);
            expect(config.cgate_mode).toBe('remote');
        });

        test('should bind web server to 0.0.0.0 in addon mode for HA ingress', () => {
            // Regression test: web server was binding to 127.0.0.1 in addon mode,
            // causing 502 Bad Gateway because the HA ingress proxy connects from
            // outside the container loopback interface.
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify({
                cgate_host: '192.168.1.100',
                mqtt_host: 'core-mosquitto'
            }));

            const config = configLoader.load();

            expect(config.web_bind_host).toBe('0.0.0.0');
        });

        test('should map bridge diagnostics options when disabled', () => {
            const options = {
                ...mockAddonOptions,
                ha_bridge_diagnostics_enabled: false,
                ha_bridge_diagnostics_interval_sec: 120
            };
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.ha_bridge_diagnostics_enabled).toBe(false);
            expect(config.ha_bridge_diagnostics_interval_sec).toBe(120);
        });

        test('should throw error when options file is missing', () => {
            fs.existsSync.mockReturnValue(false);

            expect(() => configLoader.load()).toThrow('Addon options file not found');
        });

        test('should throw error when options file is invalid JSON', () => {
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue('invalid json');

            expect(() => configLoader.load()).toThrow('Failed to parse addon options');
        });

        test('should handle empty getall_networks array', () => {
            const optionsWithEmptyNetworks = {
                ...mockAddonOptions,
                getall_networks: [],
                getall_on_start: true,
                getall_period: 3600
            };

            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(optionsWithEmptyNetworks));

            const config = configLoader.load();

            expect(config.getallnetapp).toBeUndefined();
            expect(config.getallonstart).toBe(true);
            expect(config.getallperiod).toBe(3600);
        });

        test('should fall back ha_discovery_networks to getall_networks when empty', () => {
            const optionsWithEmptyDiscoveryNetworks = {
                ...mockAddonOptions,
                ha_discovery_networks: [],
                getall_networks: [254, 255]
            };

            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(optionsWithEmptyDiscoveryNetworks));

            const config = configLoader.load();

            expect(config.ha_discovery_networks).toEqual([254, 255]);
        });

        test('should fall back ha_discovery_networks to getall_networks when undefined', () => {
            const optionsWithoutDiscoveryNetworks = {
                ...mockAddonOptions,
                getall_networks: [254]
            };
            delete optionsWithoutDiscoveryNetworks.ha_discovery_networks;

            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(optionsWithoutDiscoveryNetworks));

            const config = configLoader.load();

            expect(config.ha_discovery_networks).toEqual([254]);
        });

        test('should not set ha_discovery_networks when both it and getall_networks are empty', () => {
            const optionsWithNoNetworks = {
                ...mockAddonOptions,
                ha_discovery_networks: [],
                getall_networks: []
            };

            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(optionsWithNoNetworks));

            const config = configLoader.load();

            expect(config.ha_discovery_networks).toBeUndefined();
        });

        test('should force cbusip to 127.0.0.1 in managed mode', () => {
            const managedOptions = {
                ...mockAddonOptions,
                cgate_mode: 'managed',
                cgate_host: '192.168.1.100'
            };

            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(managedOptions));

            const config = configLoader.load();

            expect(config.cgate_mode).toBe('managed');
            expect(config.cbusip).toBe('127.0.0.1');
            expect(config.cgate_install_source).toBe('download');
        });

        test('should include managed mode settings when mode is managed', () => {
            const managedOptions = {
                ...mockAddonOptions,
                cgate_mode: 'managed',
                cgate_install_source: 'upload',
                cgate_download_url: 'https://example.com/cgate.zip'
            };

            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(managedOptions));

            const config = configLoader.load();

            expect(config.cgate_mode).toBe('managed');
            expect(config.cgate_install_source).toBe('upload');
            expect(config.cgate_download_url).toBe('https://example.com/cgate.zip');
        });

        test('should not include managed mode settings when mode is remote', () => {
            const remoteOptions = {
                ...mockAddonOptions,
                cgate_mode: 'remote'
            };

            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(remoteOptions));

            const config = configLoader.load();

            expect(config.cgate_mode).toBe('remote');
            expect(config.cgate_install_source).toBeUndefined();
            expect(config.cgate_download_url).toBeUndefined();
        });

        test('should enable logging when log_level is info', () => {
            const infoLevelOptions = {
                ...mockAddonOptions,
                log_level: 'info'
            };

            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(infoLevelOptions));

            const config = configLoader.load();

            expect(config.log_level).toBe('info');
            expect(config.logging).toBe(true);
        });

        test('should disable logging when log_level is warn', () => {
            const warnLevelOptions = {
                ...mockAddonOptions,
                log_level: 'warn'
            };

            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(warnLevelOptions));

            const config = configLoader.load();

            expect(config.log_level).toBe('warn');
            expect(config.logging).toBe(false);
        });

        test('should pass through log_level to config for all valid levels', () => {
            const levels = ['error', 'warn', 'info', 'debug', 'trace'];
            const expectedLogging = { error: false, warn: false, info: true, debug: true, trace: true };

            for (const level of levels) {
                const opts = { ...mockAddonOptions, log_level: level };
                fs.existsSync.mockReturnValue(true);
                fs.readFileSync.mockReturnValue(JSON.stringify(opts));

                configLoader._cachedConfig = null;
                const config = configLoader.load();

                expect(config.log_level).toBe(level);
                expect(config.logging).toBe(expectedLogging[level]);
            }
        });

        test('should default log_level to info for invalid values', () => {
            const opts = { ...mockAddonOptions, log_level: 'invalid' };
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(opts));

            const config = configLoader.load();

            expect(config.log_level).toBe('info');
            expect(config.logging).toBe(true);
        });

        test('should throw clear error when cgate_host is empty in remote mode', () => {
            const optionsWithEmptyHost = {
                cgate_mode: 'remote',
                cgate_host: '',
                mqtt_host: '127.0.0.1'
            };

            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(optionsWithEmptyHost));

            expect(() => configLoader.load()).toThrow('C-Gate host address is required when running in remote mode');
            expect(() => configLoader.load(true)).toThrow('cgate_host');
        });

        test('should throw clear error when cgate_host is missing in remote mode', () => {
            const optionsNoHost = {
                cgate_mode: 'remote',
                mqtt_host: '127.0.0.1'
            };

            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(optionsNoHost));

            expect(() => configLoader.load()).toThrow('C-Gate host address is required when running in remote mode');
            expect(() => configLoader.load(true)).toThrow('cgate_host');
        });

        test('should use core-mosquitto as default MQTT host for addon', () => {
            const optionsNoMqtt = {
                cgate_host: '192.168.1.100'
            };

            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(optionsNoMqtt));

            const config = configLoader.load();

            expect(config.mqtt).toBe('core-mosquitto:1883');
        });

        test('should map connection_pool_size to connectionPoolSize', () => {
            const options = { ...mockAddonOptions, connection_pool_size: 1 };
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.connectionPoolSize).toBe(1);
        });

        test('should map connection_health_check_interval_sec to healthCheckInterval in milliseconds', () => {
            const options = { ...mockAddonOptions, connection_health_check_interval_sec: 15 };
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.healthCheckInterval).toBe(15000);
        });

        test('should map connection_keep_alive_interval_sec to keepAliveInterval in milliseconds', () => {
            const options = { ...mockAddonOptions, connection_keep_alive_interval_sec: 120 };
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.keepAliveInterval).toBe(120000);
        });

        test('should not set connection pool settings when options are not provided', () => {
            const options = { ...mockAddonOptions };
            delete options.connection_pool_size;
            delete options.connection_health_check_interval_sec;
            delete options.connection_keep_alive_interval_sec;

            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.connectionPoolSize).toBeUndefined();
            expect(config.healthCheckInterval).toBeUndefined();
            expect(config.keepAliveInterval).toBeUndefined();
        });

        test('should map cbus_aircon_app_id to config as a string', () => {
            const options = { ...mockAddonOptions, cbus_aircon_app_id: 172 };
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.cbus_aircon_app_id).toBe('172');
        });

        test('should not set cbus_aircon_app_id when option is absent', () => {
            const options = { ...mockAddonOptions };
            delete options.cbus_aircon_app_id;
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.cbus_aircon_app_id).toBeUndefined();
        });

        test('should map cbus_security_app_id to config as a string', () => {
            const options = { ...mockAddonOptions, cbus_security_app_id: 208 };
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.cbus_security_app_id).toBe('208');
        });

        test('should map cbus_security_control_enabled as a boolean, even with HA discovery disabled', () => {
            const options = { ...mockAddonOptions, ha_discovery_enabled: false, cbus_security_control_enabled: true };
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.cbus_security_control_enabled).toBe(true);
        });

        test('should map cbus_security_disarm_enabled as a boolean, even with HA discovery disabled', () => {
            // Same reasoning as control: the disarm write path is plain MQTT and
            // must survive with discovery off.
            const options = { ...mockAddonOptions, ha_discovery_enabled: false, cbus_security_disarm_enabled: true };
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.cbus_security_disarm_enabled).toBe(true);
        });

        test('should not set cbus_security_control_enabled when the option is absent (default false applies)', () => {
            const options = { ...mockAddonOptions };
            delete options.cbus_security_control_enabled;
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.cbus_security_control_enabled).toBeUndefined();
        });

        test('should map an explicit cbus_security_app_id of 0 to "0" (disables the default-on feature)', () => {
            const options = { ...mockAddonOptions, cbus_security_app_id: 0 };
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.cbus_security_app_id).toBe('0');
        });

        test('should honour cbus_security_app_id 0 even when HA discovery is disabled (regression: option was gated on discovery)', () => {
            // The security app publishes zone state to MQTT independently of
            // HA discovery, so its kill switch must apply either way. Gated on
            // discovery, an explicit 0 was dropped and the default '208' kept
            // the feature (and its MQTT publishes) on against the user's wish.
            const options = { ...mockAddonOptions, ha_discovery_enabled: false, cbus_security_app_id: 0 };
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.cbus_security_app_id).toBe('0');
        });

        test('should honour cbus_aircon_app_id even when HA discovery is disabled (aircon readings publish to MQTT regardless)', () => {
            // Aircon temperature readings publish to MQTT independently of HA
            // discovery, so the app id must apply either way. Gated on
            // discovery, an MQTT-only install could not enable aircon at all.
            const options = { ...mockAddonOptions, ha_discovery_enabled: false, cbus_aircon_app_id: 172 };
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.cbus_aircon_app_id).toBe('172');
        });

        test('should not set cbus_security_app_id when option is absent (default applies)', () => {
            const options = { ...mockAddonOptions };
            delete options.cbus_security_app_id;
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.cbus_security_app_id).toBeUndefined();
        });

        test('should map cbus_measurement_app_id to config as a string', () => {
            const options = { ...mockAddonOptions, cbus_measurement_app_id: 228 };
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.cbus_measurement_app_id).toBe('228');
        });

        test('should not set cbus_measurement_app_id when option is absent', () => {
            const options = { ...mockAddonOptions };
            delete options.cbus_measurement_app_id;
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.cbus_measurement_app_id).toBeUndefined();
        });

        test('should honour cbus_measurement_app_id even when HA discovery is disabled (measurement works over plain MQTT regardless)', () => {
            const options = { ...mockAddonOptions, ha_discovery_enabled: false, cbus_measurement_app_id: 228 };
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.cbus_measurement_app_id).toBe('228');
        });

        test('should map cbus_enable_control_app_id to config as a string even when HA discovery is disabled', () => {
            const options = { ...mockAddonOptions, ha_discovery_enabled: false, cbus_enable_control_app_id: 203 };
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.cbus_enable_control_app_id).toBe('203');
        });
    });

    describe('load() - Standalone Configuration', () => {
        const mockSettingsPath = path.join(process.cwd(), 'settings.js');
        const mockSettings = {
            cbusip: '10.0.0.1',
            cbuscommandport: 20023,
            cbuseventport: 20025,
            cbusname: 'TestProject',
            mqtt: '10.0.0.2:1884',
            mqttusername: 'user',
            mqttpassword: 'pass',
            getallnetapp: '255/56',
            getallonstart: true,
            retainreads: false,
            messageinterval: 300,
            logging: true,
            ha_discovery_enabled: false
        };

        let originalResolve;
        let originalCache;

        beforeEach(() => {
            originalResolve = require.resolve;
            originalCache = require.cache;
            mockEnvironmentDetector.detect.mockReturnValue({
                type: 'standalone',
                isAddon: false,
                isStandalone: true,
                settingsPath: mockSettingsPath,
                workingDirectory: process.cwd()
            });
        });

        afterEach(() => {
            require.resolve = originalResolve;
            require.cache = originalCache;
        });

        test('should load standalone configuration from settings.js', () => {
            fs.existsSync.mockReturnValue(true);
            
            const mockResolve = jest.fn().mockReturnValue(mockSettingsPath);
            require.resolve = mockResolve;
            require.cache = { [mockSettingsPath]: { exports: mockSettings } };
            
            jest.doMock(mockSettingsPath, () => mockSettings, { virtual: true });

            const config = configLoader.load();

            expect(config.cbusip).toBe('10.0.0.1');
            expect(config.cbuscommandport).toBe(20023);
            expect(config.cbuseventport).toBe(20025);
            expect(config.cbusname).toBe('TestProject');
            expect(config.mqtt).toBe('10.0.0.2:1884');
            expect(config.mqttusername).toBe('user');
            expect(config.mqttpassword).toBe('pass');
            expect(config.getallnetapp).toBe('255/56');
            expect(config.getallonstart).toBe(true);
            expect(config.retainreads).toBe(false);
            expect(config.messageinterval).toBe(300);
            expect(config.logging).toBe(true);
            expect(config.ha_discovery_enabled).toBe(false);
            expect(config._environment.type).toBe('standalone');
        });

        test('should handle string boolean values in settings.js', () => {
            const settingsWithStringBooleans = {
                ...mockSettings,
                getallonstart: 'true',
                retainreads: 'false',
                logging: 'true',
                ha_discovery_enabled: 'false'
            };

            fs.existsSync.mockReturnValue(true);
            jest.doMock(mockSettingsPath, () => settingsWithStringBooleans, { virtual: true });

            const config = configLoader.load();

            expect(config.getallonstart).toBe(true);
            expect(config.retainreads).toBe(false);
            expect(config.logging).toBe(true);
            expect(config.ha_discovery_enabled).toBe(false);
        });

        test('should return default config when settings.js is missing', () => {
            fs.existsSync.mockReturnValue(false);

            const config = configLoader.load();

            expect(config.cbusip).toBe('127.0.0.1');
            expect(config.cbuscommandport).toBe(20023);
            expect(config.cbuseventport).toBe(20025);
            expect(config.cbusname).toBe('CLIPSAL');
            expect(config.mqtt).toBe('127.0.0.1:1883');
            expect(config.messageinterval).toBe(200);
            expect(config.logging).toBe(false);
            expect(config._environment.type).toBe('default');
        });

        test('should fail fast on module load errors by default', () => {
            fs.existsSync.mockReturnValue(true);
            mockEnvironmentDetector.detect.mockReturnValue({
                type: 'standalone',
                isAddon: false,
                isStandalone: true,
                settingsPath: '/tmp/nonexistent-settings.js',
                workingDirectory: process.cwd()
            });
            
            expect(() => configLoader.load()).toThrow('Set ALLOW_DEFAULT_FALLBACK=true');
        });

        test('should allow fallback when ALLOW_DEFAULT_FALLBACK=true', () => {
            fs.existsSync.mockReturnValue(true);
            process.env.ALLOW_DEFAULT_FALLBACK = 'true';
            mockEnvironmentDetector.detect.mockReturnValue({
                type: 'standalone',
                isAddon: false,
                isStandalone: true,
                settingsPath: '/tmp/nonexistent-settings.js',
                workingDirectory: process.cwd()
            });

            const config = configLoader.load();
            expect(config).toBeDefined();
            expect(config._environment.type).toBe('default');
            delete process.env.ALLOW_DEFAULT_FALLBACK;
        });
    });

    describe('validation', () => {
        beforeEach(() => {
            mockEnvironmentDetector.detect.mockReturnValue({
                type: 'addon',
                isAddon: true,
                optionsPath: '/data/options.json'
            });
        });

        test('should validate required fields', () => {
            const invalidConfig = {
                cbusip: '',
                mqtt: ''
            };

            expect(() => configLoader.validate(invalidConfig)).toThrow('Configuration validation failed');
        });

        test('should reject placeholder cbusip values', () => {
            const placeholders = ['your-cgate-ip', 'your.cgate.ip', 'x.x.x.x'];

            for (const placeholder of placeholders) {
                const config = {
                    cbusip: placeholder,
                    mqtt: '127.0.0.1:1883'
                };

                expect(() => configLoader.validate(config)).toThrow('C-Gate IP address (cbusip) is required');
            }
        });

        test('should validate command port range', () => {
            const configWithInvalidPort = {
                cbusip: '127.0.0.1',
                mqtt: '127.0.0.1:1883',
                cbuscommandport: 70000
            };

            expect(() => configLoader.validate(configWithInvalidPort)).toThrow('C-Gate command port must be between 1 and 65535');
        });

        test('should validate event port range', () => {
            const configWithInvalidPort = {
                cbusip: '127.0.0.1',
                mqtt: '127.0.0.1:1883',
                cbuseventport: 70000
            };

            expect(() => configLoader.validate(configWithInvalidPort)).toThrow('C-Gate event port must be between 1 and 65535');
        });

        test('should reject unsafe cbusname values', () => {
            const config = {
                cbusip: '127.0.0.1',
                mqtt: '127.0.0.1:1883',
                cbusname: 'HOME/254'
            };
            expect(() => configLoader.validate(config)).toThrow(/cbusname/);
        });

        test('should reject LOGIN credentials that could inject commands', () => {
            const config = {
                cbusip: '127.0.0.1',
                mqtt: '127.0.0.1:1883',
                cbusname: 'HOME',
                cgateusername: 'admin',
                cgatepassword: 'x\nSHUTDOWN\n'
            };
            expect(() => configLoader.validate(config)).toThrow(/cgatepassword/);
        });

        test('should accept clean cbusname and credentials', () => {
            const config = {
                cbusip: '127.0.0.1',
                mqtt: '127.0.0.1:1883',
                cbusname: '5COGAN',
                cgateusername: 'admin',
                cgatepassword: 's3cret!'
            };
            expect(() => configLoader.validate(config)).not.toThrow();
        });

        test('should pass validation for valid configuration', () => {
            const validConfig = {
                cbusip: '127.0.0.1',
                cbuscommandport: 20023,
                cbuseventport: 20025,
                mqtt: '127.0.0.1:1883'
            };

            expect(() => configLoader.validate(validConfig)).not.toThrow();
        });

        test('should validate external config object', () => {
            const externalConfig = {
                cbusip: '127.0.0.1',
                mqtt: '127.0.0.1:1883'
            };

            expect(() => configLoader.validate(externalConfig)).not.toThrow();
        });

        test('should warn about missing upload zip in managed mode', () => {
            fs.existsSync.mockImplementation((p) => p === '/share/cgate');
            fs.readdirSync.mockReturnValue([]);

            const managedConfig = {
                cbusip: '127.0.0.1',
                mqtt: '127.0.0.1:1883',
                cgate_mode: 'managed',
                cgate_install_source: 'upload'
            };

            expect(() => configLoader.validate(managedConfig)).not.toThrow();
        });
    });

    describe('detectMqttConfig', () => {
        test('should return null when no SUPERVISOR_TOKEN is set', async () => {
            delete process.env.SUPERVISOR_TOKEN;
            const result = await configLoader.detectMqttConfig();
            expect(result).toBeNull();
        });

        test('should return MQTT config from Supervisor API', async () => {
            process.env.SUPERVISOR_TOKEN = 'test-token';
            
            const mockReq = {
                on: jest.fn(),
                setTimeout: jest.fn()
            };

            const mockHttp = {
                get: jest.fn((url, options, callback) => {
                    const res = {
                        statusCode: 200,
                        on: jest.fn((event, handler) => {
                            if (event === 'data') {
                                handler(JSON.stringify({
                                    data: {
                                        host: 'core-mosquitto',
                                        port: 1883,
                                        username: 'mqtt_user',
                                        password: 'mqtt_pass',
                                        ssl: false
                                    }
                                }));
                            }
                            if (event === 'end') {
                                handler();
                            }
                        })
                    };
                    callback(res);
                    return mockReq;
                })
            };

            const loader = new ConfigLoader({ httpGet: mockHttp });
            EnvironmentDetector.mockImplementation(() => mockEnvironmentDetector);

            const result = await loader.detectMqttConfig();

            expect(result).toEqual({
                host: 'core-mosquitto',
                port: 1883,
                username: 'mqtt_user',
                password: 'mqtt_pass',
                ssl: false
            });

            delete process.env.SUPERVISOR_TOKEN;
        });

        test('should return null on API error', async () => {
            process.env.SUPERVISOR_TOKEN = 'test-token';

            const mockReq = {
                on: jest.fn((event, handler) => {
                    if (event === 'error') {
                        handler(new Error('Connection refused'));
                    }
                }),
                setTimeout: jest.fn()
            };

            const mockHttp = {
                get: jest.fn(() => mockReq)
            };

            const loader = new ConfigLoader({ httpGet: mockHttp });
            EnvironmentDetector.mockImplementation(() => mockEnvironmentDetector);

            const result = await loader.detectMqttConfig();
            expect(result).toBeNull();

            delete process.env.SUPERVISOR_TOKEN;
        });
    });

    describe('applyMqttAutoDetection', () => {
        function createLoaderWithMockApi(apiResponse) {
            const mockReq = { on: jest.fn(), setTimeout: jest.fn() };
            const mockHttp = {
                get: jest.fn((url, options, callback) => {
                    const res = {
                        statusCode: 200,
                        on: jest.fn((event, handler) => {
                            if (event === 'data') handler(JSON.stringify(apiResponse));
                            if (event === 'end') handler();
                        })
                    };
                    callback(res);
                    return mockReq;
                })
            };
            return new ConfigLoader({ httpGet: mockHttp });
        }

        beforeEach(() => {
            process.env.SUPERVISOR_TOKEN = 'test-token';
        });

        afterEach(() => {
            delete process.env.SUPERVISOR_TOKEN;
        });

        test('should fill in missing username and password', async () => {
            const loader = createLoaderWithMockApi({
                data: { host: 'core-mosquitto', port: 1883, username: 'mqtt_user', password: 'mqtt_pass', ssl: false }
            });
            EnvironmentDetector.mockImplementation(() => mockEnvironmentDetector);

            const settings = { mqtt: 'core-mosquitto:1883' };
            await loader.applyMqttAutoDetection(settings);

            expect(settings.mqttusername).toBe('mqtt_user');
            expect(settings.mqttpassword).toBe('mqtt_pass');
        });

        test('should not overwrite explicitly configured credentials', async () => {
            const loader = createLoaderWithMockApi({
                data: { host: 'core-mosquitto', port: 1883, username: 'auto_user', password: 'auto_pass', ssl: false }
            });
            EnvironmentDetector.mockImplementation(() => mockEnvironmentDetector);

            const settings = { mqtt: 'core-mosquitto:1883', mqttusername: 'manual_user', mqttpassword: 'manual_pass' };
            await loader.applyMqttAutoDetection(settings);

            expect(settings.mqttusername).toBe('manual_user');
            expect(settings.mqttpassword).toBe('manual_pass');
        });

        test('should update mqtt host when set to default', async () => {
            const loader = createLoaderWithMockApi({
                data: { host: '10.0.0.5', port: 1884, username: 'u', password: 'p', ssl: false }
            });
            EnvironmentDetector.mockImplementation(() => mockEnvironmentDetector);

            const settings = { mqtt: 'core-mosquitto:1883' };
            await loader.applyMqttAutoDetection(settings);

            expect(settings.mqtt).toBe('10.0.0.5:1884');
        });

        test('should not change mqtt host when explicitly configured', async () => {
            const loader = createLoaderWithMockApi({
                data: { host: 'core-mosquitto', port: 1883, username: 'u', password: 'p', ssl: false }
            });
            EnvironmentDetector.mockImplementation(() => mockEnvironmentDetector);

            const settings = { mqtt: 'my-broker.local:1883' };
            await loader.applyMqttAutoDetection(settings);

            expect(settings.mqtt).toBe('my-broker.local:1883');
        });

        test('should apply mqtt broker when settings.mqtt is undefined', async () => {
            const loader = createLoaderWithMockApi({
                data: { host: 'core-mosquitto', port: 1883, username: 'u', password: 'p', ssl: false }
            });
            EnvironmentDetector.mockImplementation(() => mockEnvironmentDetector);

            const settings = {};
            await loader.applyMqttAutoDetection(settings);

            expect(settings.mqtt).toBe('core-mosquitto:1883');
            expect(settings.mqttusername).toBe('u');
            expect(settings.mqttpassword).toBe('p');
        });

        test('should apply mqtt broker when settings.mqtt is empty string', async () => {
            const loader = createLoaderWithMockApi({
                data: { host: 'core-mosquitto', port: 1883, username: 'u', password: 'p', ssl: false }
            });
            EnvironmentDetector.mockImplementation(() => mockEnvironmentDetector);

            const settings = { mqtt: '' };
            await loader.applyMqttAutoDetection(settings);

            expect(settings.mqtt).toBe('core-mosquitto:1883');
        });

        test('should return settings unchanged when no SUPERVISOR_TOKEN', async () => {
            delete process.env.SUPERVISOR_TOKEN;
            const loader = new ConfigLoader();
            EnvironmentDetector.mockImplementation(() => mockEnvironmentDetector);

            const settings = { mqtt: '127.0.0.1:1883' };
            const result = await loader.applyMqttAutoDetection(settings);

            expect(result).toBe(settings);
            expect(settings.mqttusername).toBeUndefined();
        });

        test('should warn when auto-detection fails and default broker has no credentials', async () => {
            delete process.env.SUPERVISOR_TOKEN;
            const loader = new ConfigLoader();
            EnvironmentDetector.mockImplementation(() => mockEnvironmentDetector);
            const warnSpy = jest.spyOn(loader.logger, 'warn');

            const settings = { mqtt: 'core-mosquitto:1883' };
            await loader.applyMqttAutoDetection(settings);

            expect(warnSpy).toHaveBeenCalledWith(
                expect.stringContaining('MQTT auto-detection from Supervisor API failed')
            );
            expect(warnSpy).toHaveBeenCalledWith(
                expect.stringContaining('Restart the Mosquitto broker add-on first')
            );
            expect(warnSpy).toHaveBeenCalledWith(
                expect.stringContaining('mqtt_username/mqtt_password')
            );
        });

        test('should not warn when auto-detection fails but credentials are configured', async () => {
            delete process.env.SUPERVISOR_TOKEN;
            const loader = new ConfigLoader();
            EnvironmentDetector.mockImplementation(() => mockEnvironmentDetector);
            const warnSpy = jest.spyOn(loader.logger, 'warn');

            const settings = { mqtt: 'core-mosquitto:1883', mqttusername: 'user', mqttpassword: 'pass' };
            await loader.applyMqttAutoDetection(settings);

            expect(warnSpy).not.toHaveBeenCalled();
        });

        test('should not warn when auto-detection fails but broker is explicitly configured', async () => {
            delete process.env.SUPERVISOR_TOKEN;
            const loader = new ConfigLoader();
            EnvironmentDetector.mockImplementation(() => mockEnvironmentDetector);
            const warnSpy = jest.spyOn(loader.logger, 'warn');

            const settings = { mqtt: 'my-broker.local:1883' };
            await loader.applyMqttAutoDetection(settings);

            expect(warnSpy).not.toHaveBeenCalled();
        });

        test('should enable mqttUseTls when Supervisor reports ssl: true on default broker', async () => {
            const loader = createLoaderWithMockApi({
                data: { host: 'core-mosquitto', port: 8883, username: 'u', password: 'p', ssl: true }
            });
            EnvironmentDetector.mockImplementation(() => mockEnvironmentDetector);

            const settings = { mqtt: 'core-mosquitto:1883', mqttUseTls: false };
            await loader.applyMqttAutoDetection(settings);

            expect(settings.mqtt).toBe('core-mosquitto:8883');
            expect(settings.mqttUseTls).toBe(true);
        });

        test('should respect explicit mqtt_use_tls: false even when Supervisor reports ssl: true', async () => {
            const loader = createLoaderWithMockApi({
                data: { host: 'core-mosquitto', port: 8883, username: 'u', password: 'p', ssl: true }
            });
            EnvironmentDetector.mockImplementation(() => mockEnvironmentDetector);

            const settings = { mqtt: 'core-mosquitto:1883', mqttUseTls: false, _mqtt_use_tls_explicit: true };
            await loader.applyMqttAutoDetection(settings);

            expect(settings.mqttUseTls).toBe(false);
        });

        test('should not enable mqttUseTls from Supervisor when broker is explicitly configured', async () => {
            const loader = createLoaderWithMockApi({
                data: { host: 'core-mosquitto', port: 8883, username: 'u', password: 'p', ssl: true }
            });
            EnvironmentDetector.mockImplementation(() => mockEnvironmentDetector);

            const settings = { mqtt: 'my-broker.local:1883', mqttUseTls: false };
            await loader.applyMqttAutoDetection(settings);

            expect(settings.mqttUseTls).toBe(false);
        });
    });

    describe('caching and reloading', () => {
        beforeEach(() => {
            mockEnvironmentDetector.detect.mockReturnValue({
                type: 'addon',
                isAddon: true,
                optionsPath: '/data/options.json'
            });
        });

        test('should cache configuration on first load', () => {
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify({ cgate_host: '127.0.0.1', mqtt_host: '127.0.0.1' }));

            const config1 = configLoader.load();
            const config2 = configLoader.load();

            expect(config1).toBe(config2);
            expect(fs.readFileSync).toHaveBeenCalledTimes(1);
        });

        test('should reload configuration when forced', () => {
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify({ cgate_host: '127.0.0.1', mqtt_host: '127.0.0.1' }));

            configLoader.load();
            configLoader.load(true);

            expect(fs.readFileSync).toHaveBeenCalledTimes(2);
        });

        test('reload() should clear cache and reload', () => {
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify({ cgate_host: '127.0.0.1', mqtt_host: '127.0.0.1' }));

            configLoader.load();
            configLoader.reload();

            expect(mockEnvironmentDetector.reset).toHaveBeenCalled();
            expect(fs.readFileSync).toHaveBeenCalledTimes(2);
        });
    });

    describe('utility methods', () => {
        beforeEach(() => {
            mockEnvironmentDetector.detect.mockReturnValue({
                type: 'addon',
                isAddon: true,
                optionsPath: '/data/options.json'
            });

            mockEnvironmentDetector.getEnvironmentInfo.mockReturnValue({
                type: 'addon',
                isAddon: true
            });
        });

        test('getConfig() should return cached config or load new one', () => {
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify({ cgate_host: '127.0.0.1', mqtt_host: '127.0.0.1' }));

            const config = configLoader.getConfig();

            expect(config.cbusip).toBe('127.0.0.1');
            expect(config._environment.type).toBe('addon');
        });

        test('getEnvironment() should return environment info', () => {
            const envInfo = configLoader.getEnvironment();

            expect(envInfo.type).toBe('addon');
            expect(envInfo.isAddon).toBe(true);
            expect(mockEnvironmentDetector.getEnvironmentInfo).toHaveBeenCalled();
        });
    });

    describe('_getDefaultConfig()', () => {
        test('should return sensible defaults', () => {
            mockEnvironmentDetector.detect.mockReturnValue({
                type: 'standalone',
                isStandalone: true,
                settingsPath: '/nonexistent/settings.js'
            });

            fs.existsSync.mockReturnValue(false);

            const config = configLoader.load();

            expect(config.cbusip).toBe('127.0.0.1');
            expect(config.cbuscommandport).toBe(20023);
            expect(config.cbuseventport).toBe(20025);
            expect(config.cbusname).toBe('CLIPSAL');
            expect(config.mqtt).toBe('127.0.0.1:1883');
            expect(config.messageinterval).toBe(200);
            expect(config.logging).toBe(false);
            expect(config.ha_discovery_enabled).toBe(false);
            expect(config.ha_discovery_prefix).toBe('homeassistant');
            expect(config._environment.type).toBe('default');
        });
    });

    describe('getDefaultConfig() public method', () => {
        test('should return same result as _getDefaultConfig()', () => {
            const result = configLoader.getDefaultConfig();

            expect(result.cbusip).toBe('127.0.0.1');
            expect(result.cbuscommandport).toBe(20023);
            expect(result.cbuseventport).toBe(20025);
            expect(result.cbusname).toBe('CLIPSAL');
            expect(result.mqtt).toBe('127.0.0.1:1883');
            expect(result.messageinterval).toBe(200);
            expect(result.logging).toBe(false);
            expect(result.ha_discovery_enabled).toBe(false);
            expect(result._environment.type).toBe('default');
        });
    });

    describe('load() - Addon Config optional fields', () => {
        const baseAddonOptions = {
            cgate_host: '192.168.1.100',
            mqtt_host: 'core-mosquitto'
        };

        beforeEach(() => {
            mockEnvironmentDetector.detect.mockReturnValue({
                type: 'addon',
                isAddon: true,
                isStandalone: false,
                optionsPath: '/data/options.json',
                dataPath: '/data',
                configPath: '/config'
            });
        });

        test('should set cbus_label_file from explicit options.cbus_label_file', () => {
            const options = { ...baseAddonOptions, cbus_label_file: '/config/my-labels.json' };
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.cbus_label_file).toBe('/config/my-labels.json');
        });

        test('should set web_port when provided in addon options', () => {
            const options = { ...baseAddonOptions, web_port: 8080 };
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.web_port).toBe(8080);
        });

        test('should not set web_port when not provided in addon options', () => {
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(baseAddonOptions));

            const config = configLoader.load();

            expect(config.web_port).toBeUndefined();
        });

        test('should set web_api_key when provided in addon options', () => {
            const options = { ...baseAddonOptions, web_api_key: 'secret-key-123' };
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.web_api_key).toBe('secret-key-123');
        });

        test('should not set web_api_key when not provided in addon options', () => {
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(baseAddonOptions));

            const config = configLoader.load();

            expect(config.web_api_key).toBeUndefined();
        });

        test('should set web_allow_unauthenticated_mutations to true when provided as true', () => {
            const options = { ...baseAddonOptions, web_allow_unauthenticated_mutations: true };
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.web_allow_unauthenticated_mutations).toBe(true);
        });

        test('should set web_allow_unauthenticated_mutations to false when provided as false', () => {
            const options = { ...baseAddonOptions, web_allow_unauthenticated_mutations: false };
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.web_allow_unauthenticated_mutations).toBe(false);
        });

        test('should filter and set web_allowed_origins when provided', () => {
            const options = { ...baseAddonOptions, web_allowed_origins: ['http://192.168.1.10', '', '  ', 'http://ha.local'] };
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.web_allowed_origins).toEqual(['http://192.168.1.10', 'http://ha.local']);
        });

        test('should set web_mutation_rate_limit_per_minute when provided', () => {
            const options = { ...baseAddonOptions, web_mutation_rate_limit_per_minute: 60 };
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.web_mutation_rate_limit_per_minute).toBe(60);
        });

        test('should enable MQTT TLS when mqtt_use_tls is true', () => {
            const options = { ...baseAddonOptions, mqtt_use_tls: true };
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.mqttUseTls).toBe(true);
        });

        test('should not set mqttUseTls when mqtt_use_tls is false, and mark it explicit', () => {
            const options = { ...baseAddonOptions, mqtt_use_tls: false };
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.mqttUseTls).toBeUndefined();
            expect(config._mqtt_use_tls_explicit).toBe(true);
        });

        test('should map cbus_aircon_control_enabled even when ha_discovery_enabled is false', () => {
            const options = {
                ...baseAddonOptions,
                ha_discovery_enabled: false,
                cbus_aircon_app_id: 172,
                cbus_aircon_control_enabled: true
            };
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.cbus_aircon_app_id).toBe('172');
            expect(config.cbus_aircon_control_enabled).toBe(true);
        });

        test('should set mqttCaFile when mqtt_ca_file is provided', () => {
            const options = { ...baseAddonOptions, mqtt_use_tls: true, mqtt_ca_file: '/ssl/ca.crt' };
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.mqttCaFile).toBe('/ssl/ca.crt');
        });

        test('should not set mqttCaFile when mqtt_ca_file is empty', () => {
            const options = { ...baseAddonOptions, mqtt_ca_file: '' };
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.mqttCaFile).toBeUndefined();
        });

        test('should set mqttRejectUnauthorized false when mqtt_reject_unauthorized is false', () => {
            const options = { ...baseAddonOptions, mqtt_use_tls: true, mqtt_reject_unauthorized: false };
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.mqttRejectUnauthorized).toBe(false);
        });

        test('should not set mqttRejectUnauthorized when mqtt_reject_unauthorized is true', () => {
            const options = { ...baseAddonOptions, mqtt_use_tls: true, mqtt_reject_unauthorized: true };
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.mqttRejectUnauthorized).toBeUndefined();
        });

        test('should auto-detect a legacy /config label file left by an older add-on version', () => {
            // Supervisor deprecated the `config` map (mounted at /config) for
            // `homeassistant_config` (/homeassistant). An install that saved
            // labels under the old mount must keep them (#44).
            fs.existsSync.mockImplementation((p) => {
                if (p === '/data/options.json') return true;
                if (p === '/config/cgateweb-labels.json') return true;
                return false;
            });
            fs.readFileSync.mockReturnValue(JSON.stringify(baseAddonOptions));

            const config = configLoader.load();

            expect(config.cbus_label_file).toBe('/config/cgateweb-labels.json');
        });

        test('should prefer the /homeassistant label file when both mounts have one', () => {
            fs.existsSync.mockImplementation((p) => {
                if (p === '/data/options.json') return true;
                if (p === '/homeassistant/cgateweb-labels.json') return true;
                if (p === '/config/cgateweb-labels.json') return true;
                return false;
            });
            fs.readFileSync.mockReturnValue(JSON.stringify(baseAddonOptions));

            const config = configLoader.load();

            expect(config.cbus_label_file).toBe('/homeassistant/cgateweb-labels.json');
        });

        test('should default cbus_label_file to /homeassistant/cgateweb-labels.json when unset and no files exist (fresh addon install)', () => {
            // Only the options file itself exists — no pre-existing label files anywhere.
            fs.existsSync.mockImplementation((p) => p === '/data/options.json');
            fs.readFileSync.mockReturnValue(JSON.stringify(baseAddonOptions));

            const config = configLoader.load();

            // Even without an existing label file, the addon must fall back to a writable default
            // so the first-time "Import" flow can create the file rather than throwing
            // "No label file path configured". See GitHub issue #3.
            expect(config.cbus_label_file).toBe('/homeassistant/cgateweb-labels.json');
        });

        test('should redirect an explicit /config label path onto the /homeassistant mount', () => {
            // Users who set cbus_label_file followed the old docs and have
            // "/config/..." saved. After the map change that path is no longer
            // mounted, so without the redirect their labels read as missing.
            fs.existsSync.mockImplementation((p) => {
                if (p === '/data/options.json') return true;
                if (p === '/homeassistant/my-labels.json') return true;
                return false; // /config/my-labels.json is gone with the old mount
            });
            fs.readFileSync.mockReturnValue(JSON.stringify({
                ...baseAddonOptions,
                cbus_label_file: '/config/my-labels.json'
            }));

            const config = configLoader.load();

            expect(config.cbus_label_file).toBe('/homeassistant/my-labels.json');
        });

        test('should leave an explicit /config label path alone while it still resolves', () => {
            fs.existsSync.mockImplementation((p) => {
                if (p === '/data/options.json') return true;
                if (p === '/config/my-labels.json') return true;
                return false;
            });
            fs.readFileSync.mockReturnValue(JSON.stringify({
                ...baseAddonOptions,
                cbus_label_file: '/config/my-labels.json'
            }));

            const config = configLoader.load();

            expect(config.cbus_label_file).toBe('/config/my-labels.json');
        });

        test('should not invent a /homeassistant path when neither mount has the file', () => {
            // Nothing to migrate to: keep what the user configured so the first
            // Import creates it, rather than silently writing somewhere else.
            fs.existsSync.mockImplementation((p) => p === '/data/options.json');
            fs.readFileSync.mockReturnValue(JSON.stringify({
                ...baseAddonOptions,
                cbus_label_file: '/config/my-labels.json'
            }));

            const config = configLoader.load();

            expect(config.cbus_label_file).toBe('/config/my-labels.json');
        });

        test('should map ha_discovery_trigger_app_id as string when provided', () => {
            const options = {
                ...baseAddonOptions,
                ha_discovery_enabled: true,
                ha_discovery_trigger_app_id: 202
            };
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(options));

            const config = configLoader.load();

            expect(config.ha_discovery_trigger_app_id).toBe('202');
        });

        test('should not set ha_discovery_trigger_app_id when not provided', () => {
            fs.existsSync.mockReturnValue(true);
            fs.readFileSync.mockReturnValue(JSON.stringify(baseAddonOptions));

            const config = configLoader.load();

            expect(config.ha_discovery_trigger_app_id).toBeUndefined();
        });
    });

    describe('_convertSettingsToStandardFormat() - eventPublishCoalesce', () => {
        test('should convert eventPublishCoalesce string "true" to boolean true', () => {
            const settings = {
                cbusip: '10.0.0.1',
                mqtt: '10.0.0.1:1883',
                eventPublishCoalesce: 'true'
            };

            const result = configLoader._convertSettingsToStandardFormat(settings);

            expect(result.eventPublishCoalesce).toBe(true);
        });

        test('should convert eventPublishCoalesce string "false" to boolean false', () => {
            const settings = {
                cbusip: '10.0.0.1',
                mqtt: '10.0.0.1:1883',
                eventPublishCoalesce: 'false'
            };

            const result = configLoader._convertSettingsToStandardFormat(settings);

            expect(result.eventPublishCoalesce).toBe(false);
        });

        test('should leave non-string eventPublishCoalesce unchanged', () => {
            const settings = { eventPublishCoalesce: true };
            const result = configLoader._convertSettingsToStandardFormat(settings);
            expect(result.eventPublishCoalesce).toBe(true);
        });

        test('should convert getallonstart string "true" to boolean true via direct call', () => {
            const result = configLoader._convertSettingsToStandardFormat({ getallonstart: 'true' });
            expect(result.getallonstart).toBe(true);
        });

        test('should convert retainreads string "false" to boolean false via direct call', () => {
            const result = configLoader._convertSettingsToStandardFormat({ retainreads: 'false' });
            expect(result.retainreads).toBe(false);
        });

        test('should convert logging string "true" to boolean true via direct call', () => {
            const result = configLoader._convertSettingsToStandardFormat({ logging: 'true' });
            expect(result.logging).toBe(true);
        });

        test('should convert ha_discovery_enabled string "true" to boolean true via direct call', () => {
            const result = configLoader._convertSettingsToStandardFormat({ ha_discovery_enabled: 'true' });
            expect(result.ha_discovery_enabled).toBe(true);
        });
    });

    describe('detectMqttConfig - non-200 status', () => {
        test('should return null when Supervisor API returns non-200 status', async () => {
            process.env.SUPERVISOR_TOKEN = 'test-token';

            const mockReq = {
                on: jest.fn(),
                setTimeout: jest.fn()
            };

            const mockHttp = {
                get: jest.fn((url, options, callback) => {
                    const res = {
                        statusCode: 403,
                        on: jest.fn((event, handler) => {
                            if (event === 'data') {
                                handler('Forbidden');
                            }
                            if (event === 'end') {
                                handler();
                            }
                        })
                    };
                    callback(res);
                    return mockReq;
                })
            };

            const loader = new ConfigLoader({ httpGet: mockHttp });
            EnvironmentDetector.mockImplementation(() => mockEnvironmentDetector);

            const result = await loader.detectMqttConfig();
            expect(result).toBeNull();

            delete process.env.SUPERVISOR_TOKEN;
        });
    });

    describe('validation - warning thresholds', () => {
        beforeEach(() => {
            mockEnvironmentDetector.detect.mockReturnValue({
                type: 'addon',
                isAddon: true,
                optionsPath: '/data/options.json'
            });
        });

        test('should warn when messageinterval is below minimum', () => {
            const warn = jest.spyOn(configLoader.logger, 'warn').mockImplementation(() => {});
            const config = {
                cbusip: '127.0.0.1',
                mqtt: '127.0.0.1:1883',
                messageinterval: 5 // below 10
            };

            // Should not throw - just warn
            expect(() => configLoader.validate(config)).not.toThrow();
            expect(warn).toHaveBeenCalledWith('Message interval should be between 10 and 10000 milliseconds');
        });

        test('should warn when messageinterval is above maximum', () => {
            const warn = jest.spyOn(configLoader.logger, 'warn').mockImplementation(() => {});
            const config = {
                cbusip: '127.0.0.1',
                mqtt: '127.0.0.1:1883',
                messageinterval: 15000 // above 10000
            };

            expect(() => configLoader.validate(config)).not.toThrow();
            expect(warn).toHaveBeenCalledWith('Message interval should be between 10 and 10000 milliseconds');
        });

        test('should warn when commandMinIntervalMs is out of range', () => {
            const warn = jest.spyOn(configLoader.logger, 'warn').mockImplementation(() => {});
            const config = {
                cbusip: '127.0.0.1',
                mqtt: '127.0.0.1:1883',
                commandMinIntervalMs: 5000 // above 1000
            };

            expect(() => configLoader.validate(config)).not.toThrow();
            expect(warn).toHaveBeenCalledWith('commandMinIntervalMs should be between 1 and 1000 milliseconds');
        });

        test('should warn when commandMinIntervalMs is above maximum', () => {
            const warn = jest.spyOn(configLoader.logger, 'warn').mockImplementation(() => {});
            const config = {
                cbusip: '127.0.0.1',
                mqtt: '127.0.0.1:1883',
                commandMinIntervalMs: 2000 // above 1000
            };

            expect(() => configLoader.validate(config)).not.toThrow();
            expect(warn).toHaveBeenCalledWith('commandMinIntervalMs should be between 1 and 1000 milliseconds');
        });

        test('should warn when eventPublishDedupWindowMs is out of range', () => {
            const warn = jest.spyOn(configLoader.logger, 'warn').mockImplementation(() => {});
            const config = {
                cbusip: '127.0.0.1',
                mqtt: '127.0.0.1:1883',
                eventPublishDedupWindowMs: 90000 // above 60000
            };

            expect(() => configLoader.validate(config)).not.toThrow();
            expect(warn).toHaveBeenCalledWith('eventPublishDedupWindowMs should be between 0 and 60000 milliseconds');
        });

        test('should warn when eventPublishDedupMaxEntries is below minimum', () => {
            const warn = jest.spyOn(configLoader.logger, 'warn').mockImplementation(() => {});
            const config = {
                cbusip: '127.0.0.1',
                mqtt: '127.0.0.1:1883',
                eventPublishDedupMaxEntries: 50 // below 100
            };

            expect(() => configLoader.validate(config)).not.toThrow();
            expect(warn).toHaveBeenCalledWith('eventPublishDedupMaxEntries should be at least 100');
        });

        test('should warn when topicCacheMaxEntries is below minimum', () => {
            const warn = jest.spyOn(configLoader.logger, 'warn').mockImplementation(() => {});
            const config = {
                cbusip: '127.0.0.1',
                mqtt: '127.0.0.1:1883',
                topicCacheMaxEntries: 10 // below 100
            };

            expect(() => configLoader.validate(config)).not.toThrow();
            expect(warn).toHaveBeenCalledWith('topicCacheMaxEntries should be at least 100');
        });
    });
});
