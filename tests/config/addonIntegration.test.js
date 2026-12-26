const fs = require('fs');
const os = require('os');
const path = require('path');
const yaml = require('yaml');

/**
 * Integration tests that validate the addon configuration files
 * are consistent with the ConfigLoader and CgateManager expectations.
 */
describe('Addon Configuration Integration', () => {
    let configYaml;

    beforeAll(() => {
        const configPath = path.join(__dirname, '../../homeassistant-addon/config.yaml');
        const configContent = fs.readFileSync(configPath, 'utf8');
        configYaml = yaml.parse(configContent);
    });

    describe('config.yaml structure', () => {
        test('should have required addon metadata', () => {
            expect(configYaml.name).toBe('C-Gate Web Bridge');
            expect(configYaml.slug).toBe('cgateweb');
            expect(configYaml.version).toBeDefined();
            expect(configYaml.description).toBeDefined();
            expect(configYaml.arch).toBeInstanceOf(Array);
            expect(configYaml.arch.length).toBeGreaterThan(0);
        });

        test('should support common architectures', () => {
            expect(configYaml.arch).toContain('aarch64');
            expect(configYaml.arch).toContain('amd64');
        });

        test('should not require host networking', () => {
            expect(configYaml.host_network).toBe(false);
        });

        test('should publish managed C-Gate ports on the host by default (#104)', () => {
            expect(configYaml.ports['8080/tcp']).toBeNull();
            expect(configYaml.ports['20023/tcp']).toBe(20023);
            expect(configYaml.ports['20024/tcp']).toBe(20024);
            expect(configYaml.ports['20025/tcp']).toBe(20025);
            expect(configYaml.ports['20123/tcp']).toBe(20123);
            expect(configYaml.ports['20124/tcp']).toBe(20124);
            expect(configYaml.ports['20125/tcp']).toBe(20125);
        });

        test('should mount share for C-Gate uploads and ssl for MQTT CA certificates', () => {
            expect(configYaml.map).toContain('share:ro');
            expect(configYaml.map).toContain('ssl:ro');
        });

        test('should exclude managed C-Gate logs from Home Assistant backups', () => {
            expect(configYaml.backup_exclude).toEqual(
                expect.arrayContaining(['cgate/logs/*', 'cgate/log/*', 'cgate/event*.log'])
            );
        });
    });

    describe('options and schema consistency', () => {
        test('every option should have a corresponding schema entry', () => {
            const options = Object.keys(configYaml.options);
            const schema = Object.keys(configYaml.schema);

            for (const opt of options) {
                expect(schema).toContain(opt);
            }
        });

        test('every required schema entry should have a corresponding option', () => {
            const options = Object.keys(configYaml.options);
            const schema = configYaml.schema;
            // Every non-optional schema field (including array/object-list fields,
            // which cannot use ?) must have a default in options for HA upgrades.
            for (const [key, type] of Object.entries(schema)) {
                const isOptional = typeof type === 'string' && type.trim().endsWith('?');
                if (!isOptional) {
                    expect(options).toContain(key);
                }
            }
        });

        test('every optional schema entry should still have a translation', () => {
            const translations = require('yaml').parse(
                fs.readFileSync(path.join(__dirname, '../../homeassistant-addon/translations/en.yaml'), 'utf8')
            );
            const translated = Object.keys(translations.configuration);
            const schema = Object.keys(configYaml.schema);
            const nonUiSchemaKeys = new Set();

            for (const sch of schema) {
                if (nonUiSchemaKeys.has(sch)) continue;
                expect(translated).toContain(sch);
            }
        });

        test('cgate_mode should have remote and managed options', () => {
            expect(configYaml.options.cgate_mode).toBe('remote');
            expect(configYaml.schema.cgate_mode).toContain('remote');
            expect(configYaml.schema.cgate_mode).toContain('managed');
        });

        test('cgate_install_source should have download and upload options in schema', () => {
            expect(configYaml.schema.cgate_install_source).toContain('download');
            expect(configYaml.schema.cgate_install_source).toContain('upload');
        });
    });

    describe('translations consistency', () => {
        let translations;

        beforeAll(() => {
            const translationsPath = path.join(__dirname, '../../homeassistant-addon/translations/en.yaml');
            const translationsContent = fs.readFileSync(translationsPath, 'utf8');
            translations = yaml.parse(translationsContent);
        });

        test('every config option should have a translation', () => {
            const options = Object.keys(configYaml.options);
            const translated = Object.keys(translations.configuration);
            const nonUiOptionKeys = new Set();

            for (const opt of options) {
                if (nonUiOptionKeys.has(opt)) continue;
                expect(translated).toContain(opt);
            }
        });

        test('every translation should correspond to a schema entry', () => {
            const schema = Object.keys(configYaml.schema);
            const translated = Object.keys(translations.configuration);

            for (const key of translated) {
                expect(schema).toContain(key);
            }
        });

        test('translations should have name and description', () => {
            for (const [_key, value] of Object.entries(translations.configuration)) {
                expect(value.name).toBeDefined();
                expect(value.description).toBeDefined();
                expect(typeof value.name).toBe('string');
                expect(typeof value.description).toBe('string');
                expect(value.name.length).toBeGreaterThan(0);
                expect(value.description.length).toBeGreaterThan(0);
            }
        });
    });

    describe('build.yaml', () => {
        let buildYaml;

        beforeAll(() => {
            const buildPath = path.join(__dirname, '../../homeassistant-addon/build.yaml');
            const buildContent = fs.readFileSync(buildPath, 'utf8');
            buildYaml = yaml.parse(buildContent);
        });

        // Supervisor warns that build.yaml is deprecated, but it is kept on
        // purpose: a Dockerfile ARG default can only name one base image, and
        // the only multi-arch HA base is amd64/arm64 — so folding it in would
        // silently drop the 32-bit arches below (#44). This test is the guard:
        // every arch config.yaml claims must have a base image to build from.
        test('should have build_from for all supported architectures', () => {
            for (const arch of configYaml.arch) {
                expect(buildYaml.build_from[arch]).toBeDefined();
                expect(buildYaml.build_from[arch]).toContain('ghcr.io/home-assistant/');
            }
        });

        test('should define required build args', () => {
            expect(buildYaml.args).toBeDefined();
            expect(buildYaml.args.BUILD_DATE).toBeDefined();
            expect(buildYaml.args.BUILD_REF).toBeDefined();
            expect(buildYaml.args.BUILD_VERSION).toBeDefined();
        });
    });

    describe('host directory mapping', () => {
        test('uses homeassistant_config rather than the deprecated config option', () => {
            // The `config` map option is deprecated; `homeassistant_config`
            // mounts the same directory at /homeassistant (#44).
            expect(configYaml.map).toContain('homeassistant_config:rw');
            expect(configYaml.map).not.toContain('config:rw');
        });
    });

    describe('ConfigLoader addon options mapping', () => {
        // A private temp dir per run, not a fixed .tmp-test-options.json in the
        // repo root: the old shared name meant two concurrent jest runs over the
        // same checkout clobbered each other's options file, and a crash between
        // write and unlink left an untracked, un-ignored file behind.
        let tmpDir;

        beforeEach(() => {
            tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgateweb-addon-options-'));
        });

        afterEach(() => {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        });

        test('should reject config.yaml defaults with empty cgate_host in remote mode', () => {
            const ConfigLoader = require('../../src/config/ConfigLoader');

            const optionsJson = JSON.stringify(configYaml.options);
            const tmpPath = path.join(tmpDir, 'options.json');

            fs.writeFileSync(tmpPath, optionsJson);

            try {
                const mockDetector = {
                    detect: () => ({
                        type: 'addon',
                        isAddon: true,
                        optionsPath: tmpPath
                    }),
                    getEnvironmentInfo: () => ({ type: 'addon', isAddon: true }),
                    reset: () => {}
                };

                const loader = new ConfigLoader({ environmentDetector: mockDetector });
                expect(() => loader.load()).toThrow('C-Gate host address is required when running in remote mode');
            } finally {
                fs.unlinkSync(tmpPath);
            }
        });

        test('should correctly map all config.yaml defaults to cgateweb settings when cgate_host is provided', () => {
            const ConfigLoader = require('../../src/config/ConfigLoader');

            const optionsWithHost = { ...configYaml.options, cgate_host: '192.168.1.100' };
            const optionsJson = JSON.stringify(optionsWithHost);
            const tmpPath = path.join(tmpDir, 'options.json');

            fs.writeFileSync(tmpPath, optionsJson);

            try {
                const mockDetector = {
                    detect: () => ({
                        type: 'addon',
                        isAddon: true,
                        optionsPath: tmpPath
                    }),
                    getEnvironmentInfo: () => ({ type: 'addon', isAddon: true }),
                    reset: () => {}
                };

                const loader = new ConfigLoader({ environmentDetector: mockDetector });
                const config = loader.load();

                expect(config.cbusip).toBe('192.168.1.100');
                expect(config.cbuscommandport).toBe(20023);
                expect(config.cbuseventport).toBe(20025);
                expect(config.cbusname).toBe(configYaml.options.cgate_project);
                expect(config.cgate_mode).toBe(configYaml.options.cgate_mode);
                expect(config.ha_discovery_enabled).toBe(configYaml.options.ha_discovery_enabled);
            } finally {
                fs.unlinkSync(tmpPath);
            }
        });
    });
});
