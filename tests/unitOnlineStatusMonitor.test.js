const {
    UnitOnlineStatusMonitor,
    collectUnitOnlineStatuses
} = require('../src/unitOnlineStatusMonitor');
const { CGATE_CMD_TREEXMLDETAIL, NEWLINE } = require('../src/constants');

const DETAIL_XML =
    '<Network>' +
    '<Unit><Type>PCINT4</Type><Address>1</Address><State>ok</State><OnlineStatus>online</OnlineStatus></Unit>' +
    '<Unit><Type>RELDN12</Type><Address>13</Address><State>ok</State><OnlineStatus>missing</OnlineStatus></Unit>' +
    '<Unit><Error>DUPLICATE</Error><Address>3</Address></Unit>' +
    '</Network>';

function flushParse() {
    return new Promise((resolve) => setImmediate(resolve));
}

async function waitFor(predicate) {
    for (let i = 0; i < 30; i++) {
        if (predicate()) return;
        await flushParse();
    }
}

describe('collectUnitOnlineStatuses', () => {
    it('reads Address and OnlineStatus from a TREEXMLDETAIL document', (done) => {
        const { parseTreeXmlDetail } = require('../src/unitOnlineStatusMonitor');
        parseTreeXmlDetail(DETAIL_XML, (err, result) => {
            expect(err).toBeNull();
            const units = collectUnitOnlineStatuses(result, '254');
            expect(units).toEqual([
                { address: '1', type: 'PCINT4', state: 'ok', onlineStatus: 'online' },
                { address: '13', type: 'RELDN12', state: 'ok', onlineStatus: 'missing' }
            ]);
            done();
        });
    });

    it('prefers UnitAddress and accepts the structured TREEXML shape', () => {
        const units = collectUnitOnlineStatuses({
            Network: {
                NetworkNumber: '254',
                Unit: {
                    UnitAddress: '10',
                    Address: '99',
                    Type: 'DIMDN8',
                    State: 'ok',
                    OnlineStatus: 'Online'
                }
            }
        }, '254');
        expect(units).toEqual([
            { address: '10', type: 'DIMDN8', state: 'ok', onlineStatus: 'online' }
        ]);
    });
});

describe('UnitOnlineStatusMonitor', () => {
    let mqttClient;
    let sendCommand;
    let monitor;

    const settings = {
        ha_unit_online_status_enabled: true,
        ha_unit_online_status_interval_sec: 60,
        ha_discovery_enabled: true,
        ha_discovery_prefix: 'homeassistant',
        cbusname: 'PROJECT',
        haDiscoveryTreeRequestTimeoutMs: 8000,
        haDiscoveryTreeStreamStallMs: 8000
    };

    beforeEach(() => {
        mqttClient = { publish: jest.fn() };
        sendCommand = jest.fn();
        monitor = new UnitOnlineStatusMonitor({
            settings,
            mqttClient,
            sendCommand,
            getNetworkIds: () => ['254'],
            isDiscoveryTreeBusy: () => false
        });
        jest.spyOn(console, 'log').mockImplementation(() => {});
        jest.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        monitor.stop();
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    it('does nothing when the option is off', () => {
        const off = new UnitOnlineStatusMonitor({
            settings: { ...settings, ha_unit_online_status_enabled: false },
            mqttClient,
            sendCommand,
            getNetworkIds: () => ['254']
        });
        off.start();
        expect(sendCommand).not.toHaveBeenCalled();
        off.stop();
    });

    it('sends a project-qualified TREEXMLDETAIL and claims the tree stream', () => {
        monitor.start();
        expect(sendCommand).toHaveBeenCalledWith(`${CGATE_CMD_TREEXMLDETAIL} //PROJECT/254${NEWLINE}`);
        expect(monitor.claimsTreeResponses()).toBe(true);
    });

    it('publishes one connectivity binary_sensor per unit and maps OnlineStatus to ON/OFF', async () => {
        monitor.start();
        monitor.handleTreeStart('343-Begin XML snippet');
        monitor.handleTreeData(DETAIL_XML);
        monitor.handleTreeEnd('344 End XML snippet');
        await waitFor(() => mqttClient.publish.mock.calls.some(c => c[0] === 'cbus/read/254/unit/13/online'));

        expect(mqttClient.publish).toHaveBeenCalledWith(
            'cbus/read/254/unit/1/online',
            'ON',
            { retain: true, qos: 0 }
        );
        expect(mqttClient.publish).toHaveBeenCalledWith(
            'cbus/read/254/unit/13/online',
            'OFF',
            { retain: true, qos: 0 }
        );

        const discovery = mqttClient.publish.mock.calls.find(
            c => c[0] === 'homeassistant/binary_sensor/cgateweb_254_unit_13/config'
        );
        expect(discovery).toBeDefined();
        const payload = JSON.parse(discovery[1]);
        expect(payload.unique_id).toBe('cgateweb_254_unit_13');
        expect(payload.device_class).toBe('connectivity');
        expect(payload.entity_category).toBe('diagnostic');
        expect(payload.state_topic).toBe('cbus/read/254/unit/13/online');
        expect(payload.json_attributes_topic).toBe('cbus/read/254/unit/13/attributes');
        expect(payload.payload_on).toBe('ON');
        expect(payload.payload_off).toBe('OFF');
        expect(payload.name).toBe('Unit 13 RELDN12 Online');
        expect(payload.device.identifiers).toEqual(['cgateweb_network_254']);

        const attrs = mqttClient.publish.mock.calls.find(c => c[0] === 'cbus/read/254/unit/13/attributes');
        expect(JSON.parse(attrs[1])).toEqual({
            online_status: 'missing',
            state: 'ok',
            type: 'RELDN12'
        });
        expect(monitor.claimsTreeResponses()).toBe(false);
    });

    it('does not publish HA discovery when ha_discovery_enabled is false', async () => {
        monitor.settings = { ...settings, ha_discovery_enabled: false };
        monitor.start();
        monitor.handleTreeStart('start');
        monitor.handleTreeData(DETAIL_XML);
        monitor.handleTreeEnd('end');
        await waitFor(() => mqttClient.publish.mock.calls.some(c => c[0] === 'cbus/read/254/unit/1/online'));

        const discoveryCalls = mqttClient.publish.mock.calls.filter(c => String(c[0]).includes('/config'));
        expect(discoveryCalls).toHaveLength(0);
        expect(mqttClient.publish).toHaveBeenCalledWith(
            'cbus/read/254/unit/1/online',
            'ON',
            { retain: true, qos: 0 }
        );
    });

    it('marks a previously seen unit OFF if it disappears from a later tree', async () => {
        monitor.start();
        monitor.handleTreeStart('start');
        monitor.handleTreeData(DETAIL_XML);
        monitor.handleTreeEnd('end');
        await waitFor(() => mqttClient.publish.mock.calls.some(c => c[0] === 'cbus/read/254/unit/13/online'));
        mqttClient.publish.mockClear();

        monitor.pollNow();
        monitor.handleTreeStart('start');
        monitor.handleTreeData(
            '<Network><Unit><Type>PCINT4</Type><Address>1</Address><State>ok</State><OnlineStatus>online</OnlineStatus></Unit></Network>'
        );
        monitor.handleTreeEnd('end');
        await waitFor(() => mqttClient.publish.mock.calls.some(
            c => c[0] === 'cbus/read/254/unit/13/online' && c[1] === 'OFF'
        ));

        expect(mqttClient.publish).toHaveBeenCalledWith(
            'cbus/read/254/unit/13/online',
            'OFF',
            { retain: true, qos: 0 }
        );
    });

    it('republishes discovery configs after they have been announced', async () => {
        monitor.start();
        monitor.handleTreeStart('start');
        monitor.handleTreeData(DETAIL_XML);
        monitor.handleTreeEnd('end');
        await waitFor(() => mqttClient.publish.mock.calls.some(
            c => c[0] === 'homeassistant/binary_sensor/cgateweb_254_unit_1/config'
        ));
        mqttClient.publish.mockClear();
        monitor.republishDiscovery();
        const topics = mqttClient.publish.mock.calls.map(c => c[0]);
        expect(topics).toEqual(expect.arrayContaining([
            'homeassistant/binary_sensor/cgateweb_254_unit_1/config',
            'homeassistant/binary_sensor/cgateweb_254_unit_13/config'
        ]));
    });
});
