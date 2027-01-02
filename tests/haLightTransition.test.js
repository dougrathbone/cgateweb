const CBusCommand = require('../src/cbusCommand');
const MqttCommandRouter = require('../src/mqttCommandRouter');
const DeviceStateManager = require('../src/deviceStateManager');
const EventPublisher = require('../src/eventPublisher');
const CBusEvent = require('../src/cbusEvent');
const {
    makeDiscovery,
    payloadFor,
    findDiscoveryPayload
} = require('./helpers/discovery');

const LIGHT_TREE = {
    Network: {
        NetworkNumber: '254',
        Unit: [
            {
                UnitAddress: '10',
                Type: 'DIMDN8',
                Application: {
                    ApplicationAddress: '56',
                    Group: [{ GroupAddress: '1', Label: 'Kitchen' }]
                }
            },
            {
                UnitAddress: '11',
                Type: 'RELDN12',
                Application: {
                    ApplicationAddress: '56',
                    Group: [{ GroupAddress: '2', Label: 'Irrigation' }]
                }
            }
        ]
    }
};

describe('HA light transition → C-Gate timed ramp', () => {
    describe('CBusCommand JSON payloads', () => {
        it('parses HA JSON turn_on with brightness and transition', () => {
            const command = new CBusCommand(
                'cbus/write/254/56/1/ramp',
                '{"state":"ON","brightness":75,"transition":2}'
            );

            expect(command.isValid()).toBe(true);
            expect(command.isHaJsonLight()).toBe(true);
            expect(command.getHaJsonState()).toBe('ON');
            expect(command.haJsonHasBrightness()).toBe(true);
            expect(command.getLevel()).toBe(Math.round(75 * 255 / 100));
            expect(command.getRampTime()).toBe('2s');
        });

        it('parses HA JSON turn_off with transition as a ramp to 0', () => {
            const command = new CBusCommand(
                'cbus/write/254/56/1/ramp',
                '{"state":"OFF","transition":2.5}'
            );

            expect(command.isValid()).toBe(true);
            expect(command.getHaJsonState()).toBe('OFF');
            expect(command.getLevel()).toBe(0);
            expect(command.getRampTime()).toBe('2.5s');
        });

        it('treats JSON turn_on without brightness or transition as instant ON', () => {
            const command = new CBusCommand(
                'cbus/write/254/56/1/ramp',
                '{"state":"ON"}'
            );

            expect(command.isValid()).toBe(true);
            expect(command.getHaJsonState()).toBe('ON');
            expect(command.haJsonHasBrightness()).toBe(false);
            expect(command.getRampTime()).toBeNull();
        });

        it('treats transition 0 as instant', () => {
            const command = new CBusCommand(
                'cbus/write/254/56/1/ramp',
                '{"state":"ON","brightness":40,"transition":0}'
            );

            expect(command.isValid()).toBe(true);
            expect(command.getRampTime()).toBeNull();
            expect(command.getLevel()).toBe(Math.round(40 * 255 / 100));
        });

        it('rejects invalid JSON light payloads', () => {
            expect(new CBusCommand('cbus/write/254/56/1/ramp', '{').isValid()).toBe(false);
            expect(new CBusCommand('cbus/write/254/56/1/ramp', '{"state":"TOGGLE"}').isValid()).toBe(false);
            expect(new CBusCommand('cbus/write/254/56/1/ramp', '{"state":"ON","transition":-1}').isValid()).toBe(false);
            expect(new CBusCommand('cbus/write/254/56/1/ramp', '{"state":"ON","transition":"2s\\nOFF"}').isValid()).toBe(false);
        });

        it('still parses legacy MQTT ramp payloads', () => {
            const command = new CBusCommand('cbus/write/254/56/1/ramp', '75,2s');
            expect(command.isValid()).toBe(true);
            expect(command.isHaJsonLight()).toBe(false);
            expect(command.getRampTime()).toBe('2s');
            expect(command.getLevel()).toBe(Math.round(75 * 255 / 100));
        });
    });

    describe('discovery', () => {
        it('publishes dimmable lights with the JSON schema so HA can send transition', () => {
            const { d, publish } = makeDiscovery();
            d._publishDiscoveryFromTree('254', LIGHT_TREE);
            const payload = payloadFor(publish, 'light', 1);

            expect(payload.schema).toBe('json');
            expect(payload.command_topic).toBe('cbus/write/254/56/1/ramp');
            expect(payload.state_topic).toBe('cbus/read/254/56/1/json');
            expect(payload.brightness).toBe(true);
            expect(payload.brightness_scale).toBe(100);
            expect(payload.supported_color_modes).toEqual(['brightness']);
            expect(payload.flash).toBe(false);
            expect(payload.transition).toBe(true);
            expect(payload).not.toHaveProperty('brightness_command_topic');
            expect(payload).not.toHaveProperty('on_command_type');
        });

        it('leaves relay on/off lights on the default switch schema', () => {
            const { d, publish } = makeDiscovery({ ha_discovery_type_from_unit: true });
            d._publishDiscoveryFromTree('254', LIGHT_TREE);
            const payload = payloadFor(publish, 'light', 2);

            expect(payload.schema).toBeUndefined();
            expect(payload.command_topic).toBe('cbus/write/254/56/2/switch');
            expect(payload).not.toHaveProperty('brightness');
            expect(payload).not.toHaveProperty('transition');
        });

        it('does not change cover discovery', () => {
            const { d, publish } = makeDiscovery({ ha_discovery_cover_app_id: '203' });
            d._publishDiscoveryFromTree('254', {
                Network: {
                    NetworkNumber: '254',
                    Unit: [{
                        UnitAddress: '100',
                        Application: {
                            ApplicationAddress: '203',
                            Group: [{ GroupAddress: '15', Label: 'Blind 1' }]
                        }
                    }]
                }
            });
            const payload = findDiscoveryPayload(
                publish,
                'testhomeassistant/cover/cgateweb_254_203_15/config'
            );
            expect(payload.schema).toBeUndefined();
            expect(payload.command_topic).toBe('cbus/write/254/203/15/switch');
            expect(payload.set_position_topic).toBe('cbus/write/254/203/15/position');
        });
    });

    describe('command routing', () => {
        let router;
        let mockQueue;
        let deviceStateManager;
        let queueSpy;

        beforeEach(() => {
            mockQueue = { add: jest.fn() };
            deviceStateManager = new DeviceStateManager({ settings: {} });
            router = new MqttCommandRouter({
                cbusname: 'TestProject',
                ha_discovery_enabled: true,
                internalEventEmitter: deviceStateManager.getEventEmitter(),
                deviceStateManager,
                cgateCommandQueue: mockQueue,
                settings: { ha_discovery_enabled: true }
            });
            queueSpy = jest.spyOn(mockQueue, 'add');
        });

        afterEach(() => {
            deviceStateManager.shutdown();
            queueSpy.mockRestore();
        });

        it('maps HA JSON brightness plus transition to a timed C-Gate RAMP', () => {
            router.routeMessage(
                'cbus/write/254/56/1/ramp',
                '{"state":"ON","brightness":75,"transition":2}'
            );
            expect(queueSpy).toHaveBeenCalledWith('RAMP //TestProject/254/56/1 191 2s\n');
        });

        it('maps HA JSON turn_off with transition to a timed RAMP to 0', () => {
            router.routeMessage(
                'cbus/write/254/56/1/ramp',
                '{"state":"OFF","transition":4}'
            );
            expect(queueSpy).toHaveBeenCalledWith('RAMP //TestProject/254/56/1 0 4s\n');
        });

        it('keeps JSON turn_on without transition as an instant level ramp', () => {
            router.routeMessage(
                'cbus/write/254/56/1/ramp',
                '{"state":"ON","brightness":75}'
            );
            expect(queueSpy).toHaveBeenCalledWith('RAMP //TestProject/254/56/1 191\n');
        });

        it('keeps JSON turn_on without brightness or transition as instant ON', () => {
            router.routeMessage('cbus/write/254/56/1/ramp', '{"state":"ON"}');
            expect(queueSpy).toHaveBeenCalledWith('ON //TestProject/254/56/1\n');
        });

        it('keeps JSON turn_off without transition as instant OFF', () => {
            router.routeMessage('cbus/write/254/56/1/ramp', '{"state":"OFF"}');
            expect(queueSpy).toHaveBeenCalledWith('OFF //TestProject/254/56/1\n');
        });

        it('ramps to the last known level when turn_on has transition but no brightness', () => {
            deviceStateManager._deviceLevels.set('254/56/1', 128);
            router.routeMessage(
                'cbus/write/254/56/1/ramp',
                '{"state":"ON","transition":3}'
            );
            expect(queueSpy).toHaveBeenCalledWith('RAMP //TestProject/254/56/1 128 3s\n');
        });

        it('still accepts legacy MQTT duration ramps', () => {
            router.routeMessage('cbus/write/254/56/1/ramp', '50,5s');
            expect(queueSpy).toHaveBeenCalledWith('RAMP //TestProject/254/56/1 128 5s\n');
        });

        it('does not treat switch-topic JSON as a light transition', () => {
            router.routeMessage('cbus/write/254/56/1/switch', '{"state":"ON","transition":2}');
            expect(queueSpy).not.toHaveBeenCalled();
        });

        it('echoes JSON light state for HA before the C-Gate event', () => {
            const publish = jest.fn();
            router.mqttClient = { publish };
            router.routeMessage(
                'cbus/write/254/56/1/ramp',
                '{"state":"ON","brightness":75,"transition":2}'
            );
            expect(publish).toHaveBeenCalledWith('cbus/read/254/56/1/state', 'ON', { qos: 0 });
            expect(publish).toHaveBeenCalledWith('cbus/read/254/56/1/level', '75', { qos: 0 });
            expect(publish).toHaveBeenCalledWith(
                'cbus/read/254/56/1/json',
                '{"state":"ON","brightness":75}',
                { qos: 0 }
            );
        });
    });

    describe('event publishing', () => {
        it('publishes JSON light state when HA discovery is enabled', () => {
            const publishFn = jest.fn();
            const eventPublisher = new EventPublisher({
                settings: {
                    ha_discovery_enabled: true,
                    ha_discovery_pir_app_id: '202',
                    ha_discovery_cover_app_id: '203'
                },
                publishFn,
                mqttOptions: { retain: true, qos: 0 },
                logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), isLevelEnabled: () => false }
            });

            eventPublisher.publishEvent(new CBusEvent('lighting ramp 254/56/16 128'), '(Test)');

            expect(publishFn).toHaveBeenCalledWith(
                'cbus/read/254/56/16/state', 'ON', { retain: true, qos: 0 }
            );
            expect(publishFn).toHaveBeenCalledWith(
                'cbus/read/254/56/16/level', '50', { retain: true, qos: 0 }
            );
            expect(publishFn).toHaveBeenCalledWith(
                'cbus/read/254/56/16/json',
                '{"state":"ON","brightness":50}',
                { retain: true, qos: 0 }
            );
            eventPublisher.shutdown();
        });

        it('does not publish JSON light state when HA discovery is off', () => {
            const publishFn = jest.fn();
            const eventPublisher = new EventPublisher({
                settings: {
                    ha_discovery_pir_app_id: '202',
                    ha_discovery_cover_app_id: '203'
                },
                publishFn,
                mqttOptions: { retain: true, qos: 0 },
                logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), isLevelEnabled: () => false }
            });

            eventPublisher.publishEvent(new CBusEvent('lighting ramp 254/56/16 128'), '(Test)');

            expect(publishFn.mock.calls.some((call) => String(call[0]).endsWith('/json'))).toBe(false);
            eventPublisher.shutdown();
        });
    });
});
